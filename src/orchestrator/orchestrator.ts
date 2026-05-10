/**
 * The Orchestrator — the "PM / tech lead" agent that coordinates the mission.
 *
 * Phases:
 * 1. RESEARCH — investigate codebase, clarify requirements → research.md → human gate
 * 2. PLANNING — create verification contract, decompose features → planning.md → human gate
 * 3. IMPLEMENTATION — loop: worker implements → validators check → fix if needed
 * 4. COMPLETE — all milestones passed → final human review
 *
 * Key constraints (our 7 design principles):
 * - SEQUENTIAL WRITES: only one worker mutates the codebase at a time
 * - PARALLEL READS: multiple validators can read concurrently
 * - ALL I/O THROUGH GONDOLIN VM: host filesystem is never touched directly
 * - SMART FRIEND: workers can escalate to a smarter agent when stuck
 * - COMPRESSED CONTEXT: agents share decisions + failures only, not full reasoning
 * - NO AGENT TALKS DIRECTLY TO ANOTHER: orchestrator is the communication bridge
 * - VERIFICATION CONTRACT BEFORE FEATURES: prevents testing bias
 */

import type {
	AgentResult,
	CombinedValidationReport,
	Feature,
	Milestone,
	MissionConfig,
	MissionPhase,
	MissionState,
	OrchestrationResult,
	OrchestratorConfig,
	OrchestratorEvent,
	StructuredHandoff,
} from "../types.js";
import {
	ADVISOR_SYSTEM_PROMPT,
	ORCHESTRATOR_SYSTEM_PROMPT,
	SCRUTINY_VALIDATOR_SYSTEM_PROMPT,
	USER_TESTING_VALIDATOR_SYSTEM_PROMPT,
	WORKER_SYSTEM_PROMPT,
	DISTILL_HANDOFF_PROMPT,
	DISTILL_VALIDATION_PROMPT,
	assembleContextForRole,
} from "../communication/context-transfer.js";
import { MessageBus } from "../communication/message-bus.js";
import {
	appendKnowledge,
	appendValidationReport,
	initSharedState,
	persistState,
} from "../communication/shared-state.js";
import { createGateRequest, type HumanGateHandler, autoApproveGate } from "../handoff/human-gate.js";
import { Sandbox } from "../sandbox/sandbox.js";
import { AgentSlot } from "../agents/agent-slot.js";
import { parsePlanningOutput, PLANNING_PROMPT_SUFFIX } from "./planning-parser.js";
import { parseScrutinyOutput, parseUserTestOutput, combineValidationReports, SCRUTINY_VALIDATION_PROMPT_SUFFIX, USER_TESTING_VALIDATION_PROMPT_SUFFIX } from "./validation-parser.js";
import type { Model } from "@earendil-works/pi-ai";
import type { AgentRole } from "../types.js";

export class Orchestrator {
	private config: OrchestratorConfig;
	private missionConfig: MissionConfig;
	private state!: MissionState;
	private sandbox!: Sandbox;
	private messageBus = new MessageBus();
	private humanGate: HumanGateHandler;
	private slots = new Map<string, AgentSlot>();
	private agentResults = new Map<string, AgentResult>();
	private abortController = new AbortController();
	private humanIntervened = false;
	private missionGoal = "";

	constructor(config: OrchestratorConfig) {
		this.config = config;
		this.missionConfig = config.pattern as MissionConfig;
		this.humanGate = config.humanGate ?? autoApproveGate;
	}

	async run(goal: string): Promise<OrchestrationResult> {
		this.missionGoal = goal;

		// One Gondolin VM for the entire mission.
		// Sequential writes enforced at application level (WriteLockCoordinator).
		// Parallel reads allowed. All I/O goes through this VM.
		this.sandbox = new Sandbox({
			cwd: this.config.cwd,
			image: this.config.sandboxImage,
			noVm: this.config.noVm ?? false,
		});

		this.state = await initSharedState(this.config.cwd, goal);
		this.emit({ type: "orchestrator_start", pattern: this.config.pattern });

		try {
			await this.runResearchPhase(goal);
			await this.runPlanningPhase();
			await this.runImplementationPhase();
			await this.runCompletionPhase();
		} catch (error) {
			if (!this.abortController.signal.aborted) throw error;
		} finally {
			for (const slot of this.slots.values()) await slot.dispose();
			await this.sandbox.dispose();
		}

		const result: OrchestrationResult = {
			output: this.state.humanHandoffRequested
				? `Mission blocked: ${this.state.humanHandoffReason}`
				: "Mission complete — all milestones passed validation.",
			validationCycles: this.state.validationReports.length,
			fixFeaturesCreated: this.state.planning?.features.filter((f) => f.isFix).length ?? 0,
			totalIssues: this.state.validationReports.reduce((s, r) => s + r.allIssues.length, 0),
			humanIntervened: this.humanIntervened,
			totalTokens: this.sumTokens(),
			totalCost: this.sumCost(),
			agentResults: this.agentResults,
			missionState: this.state,
		};

		this.emit({ type: "orchestrator_end", result });
		return result;
	}

	abort(): void {
		this.abortController.abort();
		for (const slot of this.slots.values()) slot.abort();
	}

	// ============================================================================
	// Phase 1: Research
	// ============================================================================

	private async runResearchPhase(goal: string): Promise<void> {
		this.setPhase("research");

		const slot = await this.createSlot("orchestrator-research", "orchestrator", this.missionConfig.orchestratorModel);

		// Orchestrator reads the codebase (READ lock)
		await slot.acquireLock();
		try {
			const researchOutput = await slot.prompt(
				`Research the following goal in this codebase:\n\n${goal}\n\n` +
				"Investigate: existing structure, patterns, conventions, dependencies, constraints, risks.\n" +
				"List any clarifying questions for the user.\n" +
				"Write findings as research.md.",
			);

			this.state.research = {
				codebaseStructure: "",
				findings: "",
				clarifyingQuestions: [],
				constraints: "",
				dependencies: "",
				markdown: researchOutput,
			};
			await persistState(this.config.cwd, this.state);
			this.emit({ type: "research_complete", artifact: this.state.research });
		} finally {
			slot.releaseLock();
		}

		// Human gate
		if (this.missionConfig.humanApprovalOfResearch !== false) {
			const approved = await this.runHumanGate(
				slot.id,
				"research_review",
				"Review research findings before planning.",
				this.state.research?.markdown ?? "",
				".mithril/research.md",
			);
			if (approved === "blocked") return;
		}
	}

	// ============================================================================
	// Phase 2: Planning
	// ============================================================================

	private async runPlanningPhase(): Promise<void> {
		this.setPhase("planning");

		const slot = await this.createSlot("orchestrator-planning", "orchestrator", this.missionConfig.orchestratorModel);

		// Orchestrator reads research + codebase (READ lock)
		await slot.acquireLock();
		try {
			const planningOutput = await slot.prompt(
				`Based on this research, create a plan.\n\n# Research\n${this.state.research?.markdown ?? ""}\n\n` +
				"Create:\n" +
				"1. Verification contract — assertions that define 'correct' BEFORE any features (prevents testing bias)\n" +
				"2. Feature decomposition — focused features, each claiming which assertions it fulfills\n" +
				"3. Milestones — logical groups of features\n" +
				"4. Worker guidelines — test-first, commit, scope rules\n\n" +
				"The verification contract is the single source of truth." +
				PLANNING_PROMPT_SUFFIX,
			);

			// Parse the structured plan from the LLM output
			const plan = parsePlanningOutput(planningOutput);

			// If the LLM didn't produce a structured plan, create a single
			// fallback feature covering the entire goal. This way the mission
			// still proceeds even if the LLM can't produce valid YAML.
			if (plan.features.length === 0) {
				this.emit({
					type: "planning_fallback",
					reason: plan.milestones.length === 0
						? "No ```plan block found in LLM output"
						: "No features parsed from plan block",
				});

				plan.features.push({
					id: "impl-goal",
					name: this.missionGoal.slice(0, 80),
					description: `Implement the full goal: ${this.missionGoal}`,
					claimAssertions: plan.contract.assertions.map((a) => a.id),
					status: "pending",
					milestoneId: "m-main",
				});
				plan.milestones.push({
					id: "m-main",
					name: "Implementation",
					description: `Implement: ${this.missionGoal}`,
					featureIds: ["impl-goal"],
					status: "pending",
					validationRounds: 0,
				});
			}

			this.state.planning = {
				approach: "",
				validationContract: plan.contract,
				features: plan.features,
				milestones: plan.milestones,
				workerGuidelines: plan.workerGuidelines,
				markdown: planningOutput,
			};

			await persistState(this.config.cwd, this.state);
			this.emit({ type: "planning_complete", artifact: this.state.planning });
			this.emit({ type: "contract_created", contract: plan.contract });
			this.emit({ type: "features_planned", features: plan.features, milestones: plan.milestones });
		} finally {
			slot.releaseLock();
		}

		// Human gate
		if (this.missionConfig.humanApprovalOfPlan !== false) {
			const approved = await this.runHumanGate(
				slot.id,
				"planning_review",
				"Review plan, verification contract, and feature decomposition.",
				this.state.planning?.markdown ?? "",
				".mithril/planning.md",
			);
			if (approved === "blocked") return;
		}
	}

	// ============================================================================
	// Phase 3: Implementation
	// ============================================================================

	private async runImplementationPhase(): Promise<void> {
		this.setPhase("implementation");
		if (!this.state.planning) return;

		const maxRounds = this.missionConfig.maxValidationRounds ?? 5;

		for (const milestone of this.state.planning.milestones) {
			this.emit({ type: "milestone_start", milestone });

			let passed = false;
			let round = 0;

			while (!passed && round < maxRounds) {
				round++;
				milestone.validationRounds = round;

				// IMPLEMENT: workers run sequentially (one writer at a time)
				await this.implementMilestoneFeatures(milestone);

				// VALIDATE: validators run in parallel (read-only)
				const report = await this.validateMilestone(milestone, round);
				await appendValidationReport(this.config.cwd, this.state, report);
				this.emit({ type: "validation_end", report });

				if (report.passed) {
					passed = true;
					milestone.status = "passed";
				} else {
					// Agent-driven distillation: orchestrator reviews validation and compresses knowledge
					await this.distillValidationReport(milestone, report);

					// Create targeted fix features
					const fixFeatures = await this.createFixFeatures(milestone, report);
					this.emit({ type: "fix_cycle", fixFeatures, round });
				}
			}

			this.emit({ type: "milestone_end", milestone, passed });

			if (!passed) {
				milestone.status = "blocked";
				this.state.humanHandoffRequested = true;
				this.state.humanHandoffReason = `Milestone "${milestone.name}" failed after ${maxRounds} rounds`;
				await persistState(this.config.cwd, this.state);
				return;
			}
		}
	}

	/**
	 * Implement features SEQUENTIALLY — one writer at a time.
	 * Each worker gets a FRESH CONTEXT for its feature.
	 *
	 * Write lock enforcement:
	 * - Worker acquires WRITE lock before prompting
	 * - Only one writer at a time (enforced by Sandbox's WriteLockCoordinator)
	 * - Lock released in finally block (even on error)
	 */
	private async implementMilestoneFeatures(milestone: Milestone): Promise<void> {
		milestone.status = "implementing";
		const features = this.state.planning!.features.filter(
			(f) => milestone.featureIds.includes(f.id) && f.status !== "validated",
		);

		for (const feature of features) {
			feature.status = "in_progress";
			const slotId = `worker-${feature.id}`;
			this.emit({ type: "feature_start", feature, agentId: slotId });

			// Fresh worker slot per feature (clean context — no drift)
			const workerSlot = await this.createSlot(slotId, "worker", this.missionConfig.workerModel);
			workerSlot.setSystemPrompt(WORKER_SYSTEM_PROMPT);

			// SEQUENTIAL WRITE: acquire exclusive write lock
			await workerSlot.acquireLock();
			try {
				const contextForWorker = assembleContextForRole("worker", this.state, { feature });
				const output = await workerSlot.prompt(contextForWorker);

				feature.status = "implemented";

				// Check if worker escalated (smart friend pattern)
				const escalation = this.extractEscalation(output);
				if (escalation) {
					const guidance = await this.runSmartFriendEscalation(slotId, feature, escalation);
					// Re-prompt worker with the guidance (still holding write lock)
					await workerSlot.prompt(
						`An advisor suggests:\n\n${guidance}\n\nContinue implementing your feature with this guidance.`,
					);
				}

				const handoff = workerSlot.lastHandoff ?? this.defaultHandoff(feature);
				this.emit({ type: "feature_end", feature, handoff });
			} finally {
				// SEQUENTIAL WRITE: release lock so next worker can write
				workerSlot.releaseLock();
				this.agentResults.set(slotId, workerSlot.toResult());
			}

			// Distill AFTER releasing the write lock — distillation only needs RO access
			await this.distillHandoff(slotId, workerSlot.lastHandoff, feature);
		}
	}

	/**
	 * Validate a milestone — both validators run in PARALLEL (read-only).
	 *
	 * Read lock enforcement:
	 * - Both validators acquire READ locks simultaneously
	 * - Multiple readers allowed (enforced by Sandbox's WriteLockCoordinator)
	 * - Reads happen in parallel via Promise.all()
	 */
	private async validateMilestone(milestone: Milestone, round: number): Promise<CombinedValidationReport> {
		milestone.status = "validating";
		this.emit({ type: "validation_start", milestoneId: milestone.id, round });

		const features = this.state.planning!.features.filter(
			(f) => milestone.featureIds.includes(f.id),
		);
		const lastWorkerSlot = this.slots.get(`worker-${features[features.length - 1]?.id}`);
		const handoff = lastWorkerSlot?.lastHandoff;

		// Create both validator slots
		const scrutinySlot = await this.createSlot(
			`scrutiny-${milestone.id}-r${round}`,
			"scrutiny_validator",
			this.missionConfig.validatorModel,
		);
		scrutinySlot.setSystemPrompt(SCRUTINY_VALIDATOR_SYSTEM_PROMPT + SCRUTINY_VALIDATION_PROMPT_SUFFIX);

		const userTestSlot = await this.createSlot(
			`usertest-${milestone.id}-r${round}`,
			"user_testing_validator",
			this.missionConfig.validatorModel,
		);
		userTestSlot.setSystemPrompt(USER_TESTING_VALIDATOR_SYSTEM_PROMPT + USER_TESTING_VALIDATION_PROMPT_SUFFIX);

		// PARALLEL READS: both validators acquire RO locks simultaneously
		await Promise.all([scrutinySlot.acquireLock(), userTestSlot.acquireLock()]);

		try {
			const scrutinyContext = assembleContextForRole("scrutiny_validator", this.state, {
				feature: features[0]!,
				handoff,
			});
			const userTestContext = assembleContextForRole("user_testing_validator", this.state, {
				milestoneId: milestone.id,
			});

			// Run both validators in parallel
			const [scrutinyOutput, userTestOutput] = await Promise.all([
				scrutinySlot.prompt(scrutinyContext),
				userTestSlot.prompt(userTestContext),
			]);

			// Parse outputs into structured reports
			const scrutinyReport = parseScrutinyOutput(scrutinyOutput, milestone.id, round);
			const userTestReport = parseUserTestOutput(userTestOutput, milestone.id, round);
			return combineValidationReports(scrutinyReport, userTestReport, milestone.id, round);
		} finally {
			// Release both RO locks
			scrutinySlot.releaseLock();
			userTestSlot.releaseLock();
		}
	}

	/**
	 * Smart Friend escalation — worker calls out to a smarter agent.
	 *
	 * From Cognition: "The smart friend looks beyond the question and suggests
	 * important guidance based on the agent trajectory, even if the primary
	 * model didn't ask for it."
	 *
	 * The advisor gets compressed context: key decisions + failed attempts
	 * + the escalation question. No workspace access needed.
	 */
	private async runSmartFriendEscalation(
		workerId: string,
		feature: Feature,
		question: string,
	): Promise<string> {
		const advisorId = `advisor-${feature.id}`;
		this.emit({ type: "escalation", agentId: workerId, reason: question });

		const advisorSlot = await this.createSlot(advisorId, "advisor", this.missionConfig.orchestratorModel);
		advisorSlot.setSystemPrompt(ADVISOR_SYSTEM_PROMPT);

		// Advisor acquires READ lock (may need to read code to give good advice)
		await advisorSlot.acquireLock();
		try {
			const contextForAdvisor = assembleContextForRole("advisor", this.state, {
				escalationQuestion: question,
			});

			const guidance = await advisorSlot.prompt(contextForAdvisor);
			this.agentResults.set(advisorId, advisorSlot.toResult());
			return guidance;
		} finally {
			advisorSlot.releaseLock();
		}
	}

	/**
	 * Extract an escalation request from a worker's output.
	 * Workers signal escalation with "ESCALATE: <question>".
	 */
	private extractEscalation(output: string): string | null {
		const match = output.match(/ESCALATE:\s*(.+?)(?:\n|$)/);
		return match?.[1]?.trim() ?? null;
	}

	/**
	 * Create fix features from validation issues.
	 */
	private async createFixFeatures(milestone: Milestone, report: CombinedValidationReport): Promise<Feature[]> {
		const fixFeatures: Feature[] = [];
		const blocking = report.allIssues.filter((i) => i.severity === "blocking");

		for (const issue of blocking) {
			fixFeatures.push({
				id: `fix-${Date.now()}-${fixFeatures.length}`,
				name: `Fix: ${issue.description.slice(0, 60)}`,
				description: `Fix validation issue:\n\n${issue.description}${issue.suggestedFix ? `\n\nSuggested: ${issue.suggestedFix}` : ""}`,
				claimAssertions: issue.assertionId ? [issue.assertionId] : [],
				status: "pending",
				milestoneId: milestone.id,
				isFix: true,
				fixFor: issue.featureId,
			});
		}

		if (this.state.planning) {
			this.state.planning.features.push(...fixFeatures);
			milestone.featureIds.push(...fixFeatures.map((f) => f.id));
			await persistState(this.config.cwd, this.state);
		}

		return fixFeatures;
	}

	// ============================================================================
	// Phase 4: Completion
	// ============================================================================

	private async runCompletionPhase(): Promise<void> {
		this.setPhase("complete");

		const gateRequest = createGateRequest(
			"orchestrator",
			"final_review",
			"All milestones passed validation. Review the final result.",
			"Mission complete.",
		);
		this.emit({ type: "human_gate_requested", request: gateRequest });
		await this.humanGate(gateRequest);
	}

	// ============================================================================
	// Human Gate
	// ============================================================================

	private async runHumanGate(
		agentId: string,
		gateType: "research_review" | "planning_review",
		description: string,
		content: string,
		artifactPath?: string,
	): Promise<"approved" | "modified" | "blocked"> {
		const request = createGateRequest(agentId, gateType, description, content, artifactPath);
		this.emit({ type: "human_gate_requested", request });

		const response = await this.humanGate(request);
		this.emit({ type: "human_gate_resolved", response });
		this.humanIntervened = true;

		if (response.decision === "reject") {
			throw new Error(`Rejected at ${gateType}: ${response.reason ?? "no reason"}`);
		}
		if (response.decision === "modify" && response.modifiedContent) {
			if (gateType === "research_review" && this.state.research) {
				this.state.research.markdown = response.modifiedContent;
			} else if (gateType === "planning_review" && this.state.planning) {
				this.state.planning.markdown = response.modifiedContent;
			}
			await persistState(this.config.cwd, this.state);
			return "modified";
		}
		if (response.decision === "takeover") {
			this.state.humanHandoffRequested = true;
			this.state.humanHandoffReason = `Human took over at ${gateType}`;
			await persistState(this.config.cwd, this.state);
			return "blocked";
		}

		return "approved";
	}

	// ============================================================================
	// Helpers
	// ============================================================================

	private async createSlot(id: string, role: AgentRole, model: Model<any>): Promise<AgentSlot> {
		const slot = new AgentSlot({
			id,
			role,
			model,
			cwd: this.config.cwd,
			sandbox: this.sandbox,
			signal: this.abortController.signal,
			systemPrompt: "",
		});
		this.slots.set(id, slot);
		this.emit({ type: "agent_start", agentId: id, role });
		return slot;
	}

	private setPhase(phase: MissionPhase): void {
		const prev = this.state.phase;
		this.state.phase = phase;
		this.emit({ type: "phase_change", from: prev, to: phase });
	}

	private emit(event: OrchestratorEvent): void {
		this.config.onEvent?.(event);
	}

	/**
	 * Agent-driven distillation: orchestrator reviews a worker's handoff
	 * and writes compressed knowledge entries.
	 *
	 * The ORCHESTRATOR AGENT decides what's important — we just parse
	 * the [DECISION]/[FINDING]/[FAILED] tags it produces.
	 */
	private async distillHandoff(
		sourceAgentId: string,
		handoff: StructuredHandoff | undefined,
		feature: Feature,
	): Promise<void> {
		if (!handoff) return;

		const distillSlot = await this.createSlot(
			`distill-${feature.id}`,
			"orchestrator",
			this.missionConfig.orchestratorModel,
		);
		distillSlot.setSystemPrompt(ORCHESTRATOR_SYSTEM_PROMPT);

		// Distillation is read-only (reviewing handoff data)
		await distillSlot.acquireLock();
		try {
			const handoffSummary = [
				`Feature: ${feature.name} (${feature.id})`,
				`Completed: ${handoff.completed.join(", ") || "none"}`,
				`Not completed: ${handoff.notCompleted.join(", ") || "none"}`,
				`Issues found: ${handoff.issuesFound.join(", ") || "none"}`,
				`Commands run: ${handoff.commandsExecuted.join(", ") || "none"}`,
				`Compliance: committed=${handoff.procedureCompliance.committedChanges}, tests_passed=${handoff.procedureCompliance.testsPassedLocally}, tests_first=${handoff.procedureCompliance.testsWrittenFirst}, in_scope=${handoff.procedureCompliance.stayedInScope}`,
			].join("\n");

			const distillOutput = await distillSlot.prompt(
				`${DISTILL_HANDOFF_PROMPT}\n\n# Worker Handoff\n\n${handoffSummary}`,
			);

			const entries = this.parseKnowledgeEntries(distillOutput);
			if (entries.length > 0) {
				await appendKnowledge(this.config.cwd, this.state, entries);
			}
		} finally {
			distillSlot.releaseLock();
		}
	}

	/**
	 * Agent-driven distillation: orchestrator reviews a validation report
	 * and writes compressed knowledge entries.
	 */
	private async distillValidationReport(
		milestone: Milestone,
		report: CombinedValidationReport,
	): Promise<void> {
		const distillSlot = await this.createSlot(
			`distill-val-${milestone.id}-r${report.round}`,
			"orchestrator",
			this.missionConfig.orchestratorModel,
		);
		distillSlot.setSystemPrompt(ORCHESTRATOR_SYSTEM_PROMPT);

		await distillSlot.acquireLock();
		try {
			const reportSummary = [
				`Milestone: ${milestone.name} (round ${report.round})`,
				`Passed: ${report.passed}`,
				`Issues:`,
				...report.allIssues.map((i) => `  [${i.severity}] ${i.description}${i.suggestedFix ? ` — fix: ${i.suggestedFix}` : ""}`),
				`Scrutiny assessment: ${report.scrutinyReport.testCoverageAssessment.slice(0, 500)}`,
				`E2E results: ${report.userTestingReport.e2eResults.join(", ").slice(0, 500)}`,
			].join("\n");

			const distillOutput = await distillSlot.prompt(
				`${DISTILL_VALIDATION_PROMPT}\n\n# Validation Report\n\n${reportSummary}`,
			);

			const entries = this.parseKnowledgeEntries(distillOutput);
			if (entries.length > 0) {
				await appendKnowledge(this.config.cwd, this.state, entries);
			}
		} finally {
			distillSlot.releaseLock();
		}
	}

	/**
	 * Parse [DECISION], [FINDING], [FAILED] entries from agent output.
	 * This is just structured output parsing — the agent did the thinking.
	 */
	private parseKnowledgeEntries(text: string): string[] {
		const entries: string[] = [];
		for (const line of text.split("\n")) {
			const trimmed = line.trim();
			if (trimmed.startsWith("[DECISION]") || trimmed.startsWith("[FINDING]") || trimmed.startsWith("[FAILED]")) {
				entries.push(trimmed);
			}
		}
		return entries;
	}

	private defaultHandoff(feature: Feature): StructuredHandoff {
		return {
			completed: [feature.name],
			notCompleted: [],
			commandsExecuted: [],
			issuesFound: [],
			procedureCompliance: { committedChanges: false, testsPassedLocally: false, testsWrittenFirst: false, stayedInScope: true },
			filesModified: [],
			filesCreated: [],
		};
	}

	private sumTokens(): number {
		let total = 0;
		for (const r of this.agentResults.values()) total += r.tokensUsed;
		return total;
	}

	private sumCost(): number {
		let total = 0;
		for (const r of this.agentResults.values()) total += r.cost;
		return total;
	}
}
