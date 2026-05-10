#!/usr/bin/env node

/**
 * Mithril CLI — command-line interface for running multi-agent coding missions.
 *
 * When QEMU is installed, all I/O goes through a Gondolin VM.
 * When QEMU is not installed, tools operate on the host filesystem
 * with lock coordination still enforced.
 * Sequential writes / parallel reads enforced at application level.
 */

import { Command } from "commander";
import { createInterface } from "node:readline";
import { Orchestrator } from "../orchestrator/orchestrator.js";
import { createCliGateHandler } from "../handoff/human-gate.js";
import { resolveModel, getAvailableModels } from "../sdk/pi-bridge.js";
import type { MissionConfig, GeneratorVerifierConfig, SmartFriendConfig, OrchestratorEvent } from "../types.js";

const DEFAULT_MODEL = "zai/glm-5-turbo";

const program = new Command();

program
	.name("mithril")
	.description("Multi-agent coding harness built on pi, gondolin, and multi-agent research learnings")
	.version("0.1.0");

// ============================================================================
// mithril mission
// ============================================================================

program
	.command("mission")
	.description("Run a full mission: research → plan → implement → validate → fix → loop")
	.argument("<goal>", "What to build")
	.option("--orchestrator-model <model>", "Model for the orchestrator (planning/judgment)", DEFAULT_MODEL)
	.option("--worker-model <model>", "Model for workers (code generation)", DEFAULT_MODEL)
	.option("--validator-model <model>", "Model for validators (review/testing)", DEFAULT_MODEL)
	.option("--max-rounds <n>", "Max validation rounds per milestone", "5")
	.option("--no-research-gate", "Skip human review of research.md")
	.option("--no-plan-gate", "Skip human review of planning.md")
	.option("--no-vm", "Skip Gondolin VM, use host filesystem directly")
	.option("--json", "Output results as JSON")
	.action(async (goal, opts) => {
		const missionConfig: MissionConfig = {
			type: "mission",
			orchestratorModel: resolveModel(opts.orchestratorModel).model,
			workerModel: resolveModel(opts.workerModel).model,
			validatorModel: resolveModel(opts.validatorModel).model,
			maxValidationRounds: parseInt(opts.maxRounds, 10),
			humanApprovalOfResearch: opts.researchGate !== false,
			humanApprovalOfPlan: opts.planGate !== false,
		};

		await runWithCli(goal, missionConfig, opts);
	});

// ============================================================================
// mithril verify
// ============================================================================

program
	.command("verify")
	.description("Run generator-verifier loop for a single task")
	.argument("<prompt>", "What to fix/implement")
	.option("--coder-model <model>", "Model for the coder", DEFAULT_MODEL)
	.option("--reviewer-model <model>", "Model for the reviewer", DEFAULT_MODEL)
	.option("--max-cycles <n>", "Max review cycles", "3")
	.option("--json", "Output results as JSON")
	.action(async (prompt, opts) => {
		const verifyConfig: GeneratorVerifierConfig = {
			type: "generator-verifier",
			coderModel: resolveModel(opts.coderModel).model,
			reviewerModel: resolveModel(opts.reviewerModel).model,
			maxCycles: parseInt(opts.maxCycles, 10),
		};

		await runWithCli(prompt, verifyConfig, opts);
	});

// ============================================================================
// mithril smart-friend
// ============================================================================

program
	.command("smart-friend")
	.description("Run with smart-friend pattern — primary + advisor escalation")
	.argument("<prompt>", "What to work on")
	.option("--primary-model <model>", "Model for the primary (cheaper/faster)", DEFAULT_MODEL)
	.option("--advisor-model <model>", "Model for the advisor (smarter/more capable)", DEFAULT_MODEL)
	.option("--json", "Output results as JSON")
	.action(async (prompt, opts) => {
		const sfConfig: SmartFriendConfig = {
			type: "smart-friend",
			primaryModel: resolveModel(opts.primaryModel).model,
			advisorModel: resolveModel(opts.advisorModel).model,
			overscopedAdvice: true,
		};

		await runWithCli(prompt, sfConfig, opts);
	});

// ============================================================================
// mithril models
// ============================================================================

program
	.command("models")
	.description("List available models (those with valid API keys)")
	.action(async () => {
		const models = await getAvailableModels();
		for (const m of models) {
			console.log(`  ${m.displayName}`);
		}
		console.log(`\n${models.length} models available`);
	});

// ============================================================================
// Shared runner
// ============================================================================

async function runWithCli(goal: string, pattern: any, opts: any): Promise<void> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const promptFn = (q: string) => new Promise<string>((resolve) => rl.question(q, resolve));

	const humanGate = createCliGateHandler(
		() => promptFn(""),
		(text: string) => process.stdout.write(text + "\n"),
	);

	const orchestrator = new Orchestrator({
		cwd: process.cwd(),
		pattern,
		humanGate,
		noVm: opts.noVm ?? false,
		onEvent: (event: OrchestratorEvent) => {
			if (opts.json) return;

			switch (event.type) {
				case "phase_change":
					process.stdout.write(`\n▶ Phase: ${event.to.replace(/_/g, " ")}\n`);
					break;
				case "agent_start":
					process.stdout.write(`  → ${event.role.replace(/_/g, " ")} started\n`);
					break;
				case "feature_start":
					process.stdout.write(`  🔧 Implementing: ${event.feature.name}\n`);
					break;
				case "feature_end":
					process.stdout.write(`  ✓ Feature done: ${event.feature.name}\n`);
					break;
				case "milestone_start":
					process.stdout.write(`\n📦 Milestone: ${event.milestone.name}\n`);
					break;
				case "milestone_end":
					process.stdout.write(`  ${event.passed ? "✅" : "❌"} Milestone ${event.passed ? "passed" : "failed"}: ${event.milestone.name}\n`);
					break;
				case "validation_end":
					process.stdout.write(`  🔍 Validation round ${event.report.round}: ${event.report.passed ? "PASSED" : "FAILED"}\n`);
					break;
				case "escalation":
					process.stdout.write(`  💡 Worker escalated: ${event.reason}\n`);
					break;
				case "human_gate_requested":
					process.stdout.write(`\n⏸ Human review needed: ${event.request.gateType.replace(/_/g, " ")}\n`);
					break;
				case "fix_cycle":
					process.stdout.write(`  🔧 Creating ${event.fixFeatures.length} fix feature(s)\n`);
					break;
				case "planning_fallback":
					process.stdout.write(`  ⚠️ Plan fallback: ${event.reason} — using single-feature fallback\n`);
					break;
			}
		},
	});

	try {
		const result = await orchestrator.run(goal);

		if (opts.json) {
			console.log(JSON.stringify({
				output: result.output,
				validationCycles: result.validationCycles,
				fixFeaturesCreated: result.fixFeaturesCreated,
				totalIssues: result.totalIssues,
				humanIntervened: result.humanIntervened,
				totalTokens: result.totalTokens,
				totalCost: result.totalCost,
			}, null, 2));
		} else {
			console.log(`\n${"═".repeat(60)}`);
			console.log(result.output);
			console.log(`  Cycles: ${result.validationCycles}`);
			console.log(`  Fix features: ${result.fixFeaturesCreated}`);
			console.log(`  Issues found: ${result.totalIssues}`);
			console.log(`  Human intervened: ${result.humanIntervened}`);
			console.log(`  Tokens: ${result.totalTokens}`);
			console.log(`  Cost: $${result.totalCost.toFixed(4)}`);
		}
	} finally {
		rl.close();
	}
}

program.parse();
