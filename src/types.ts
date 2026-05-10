/**
 * Core type definitions for Mithril.
 *
 * Architecture: Human → Research → Plan → Implement → Validate → Fix → Loop
 *
 * Key design decisions:
 * 1. Verification contract before implementation — prevents testing bias
 * 2. Two validator types (scrutiny + user-testing), both with clean context
 * 3. Structured handoff between agents — no context loss across long runs
 * 4. Sequential writes, parallel reads — one mutator at a time
 * 5. Prompt-driven orchestration — not a state machine
 * 6. Model routing per role — different provider for validation reduces correlated bias
 * 7. Research + Planning phases validated by human before any code is written
 */

import type { AgentMessage, AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";

// ============================================================================
// Agent Roles
// ============================================================================

/**
 * Role an agent plays. Each role has a single goal and the system ensures
 * nothing in the agent's trajectory pulls it away from that goal.
 *
 * - Orchestrator: plans, decomposes, steers. Does NOT implement or validate.
 * - Worker: implements features with clear success criteria. Does NOT judge correctness.
 * - ScrutinyValidator: reviews code changes, static quality. Does NOT implement fixes.
 * - UserTestingValidator: tests behavior as black box. Does NOT read code.
 * - Advisor: smart-friend escalation. Provides guidance, does not act.
 */
export type AgentRole = "orchestrator" | "worker" | "scrutiny_validator" | "user_testing_validator" | "advisor";

/** What an agent is allowed to do. Enforced by sandbox mount mode + tool set. */
export interface AgentPermissions {
	canWrite: boolean;
	canEdit: boolean;
	canExecute: boolean;
	canRead: boolean;
	/** Start with fresh (minimal) context rather than inheriting history. */
	freshContext: boolean;
	/** Mount workspace read-write (workers) or read-only (validators). */
	workspaceMountMode: "rw" | "ro" | "none";
}

export const ROLE_PERMISSIONS: Record<AgentRole, AgentPermissions> = {
	orchestrator:          { canWrite: false, canEdit: false, canExecute: false, canRead: true,  freshContext: false, workspaceMountMode: "ro" },
	worker:                { canWrite: true,  canEdit: true,  canExecute: true,  canRead: true,  freshContext: true,  workspaceMountMode: "rw" },
	scrutiny_validator:    { canWrite: false, canEdit: false, canExecute: true,  canRead: true,  freshContext: true,  workspaceMountMode: "ro" },
	user_testing_validator:{ canWrite: false, canEdit: false, canExecute: true,  canRead: true,  freshContext: true,  workspaceMountMode: "ro" },
	advisor:               { canWrite: false, canEdit: false, canExecute: false, canRead: true,  freshContext: true,  workspaceMountMode: "none" },
};

export interface AgentSlotConfig {
	id: string;
	role: AgentRole;
	model: Model<any>;
	thinkingLevel?: ThinkingLevel;
	systemPrompt?: string;
	tools?: AgentTool<any>[];
	permissions?: Partial<AgentPermissions>;
	label?: string;
	featureSpec?: string;
}

export type AgentSlotState = "idle" | "starting" | "streaming" | "waiting" | "done" | "error" | "aborted";

// ============================================================================
// Orchestrator Phases
// ============================================================================

/**
 * The orchestrator runs through distinct phases. Each phase produces an
 * artifact that is validated by the human before proceeding.
 */
export type MissionPhase =
	| "research"      // Investigate codebase, clarify requirements
	| "planning"      // Create verification contract + feature decomposition
	| "implementation"// Workers implement, validators check, loop until pass
	| "complete"      // All milestones passed, final human review
	| "blocked";      // Stuck, needs human intervention

/** Artifact produced by the research phase. */
export interface ResearchArtifact {
	/** Understanding of the existing codebase structure. */
	codebaseStructure: string;
	/** Relevant existing code, patterns, conventions found. */
	findings: string;
	/** Clarifying questions for the human (if any). */
	clarifyingQuestions: string[];
	/** Constraints or risks identified. */
	constraints: string;
	/** Dependencies and related systems. */
	dependencies: string;
	/** Raw markdown content of research.md. */
	markdown: string;
}

/** Artifact produced by the planning phase. */
export interface PlanningArtifact {
	/** High-level approach to solving the user's goal. */
	approach: string;
	/** The verification contract — defines success BEFORE code exists. */
	validationContract: ValidationContract;
	/** Decomposed features grouped into milestones. */
	features: Feature[];
	/** Milestones ordering the features. */
	milestones: Milestone[];
	/** Operational guidelines for workers. */
	workerGuidelines: string;
	/** Raw markdown content of planning.md. */
	markdown: string;
}

// ============================================================================
// Validation Contracts
// ============================================================================

/**
 * A verification contract defines what "correct" looks like before any code
 * is written. This is the single source of truth that validators check against.
 *
 * Includes both behavioral assertions (user-testing validator) and static
 * assertions (scrutiny validator).
 */
export interface ValidationContract {
	id: string;
	description: string;
	assertions: ValidationAssertion[];
	createdAt: number;
}

export type AssertionType = "behavior" | "static_analysis" | "test" | "architectural";

export interface ValidationAssertion {
	id: string;
	type: AssertionType;
	description: string;
	/** What the expected outcome is. */
	expectedOutput?: string;
	/** How to verify this assertion (tool, steps). */
	testProcedure?: string;
	/** What evidence proves this passes. */
	expectedEvidence?: string;
	status: "pending" | "passing" | "failing" | "blocked";
	/** Which features claim to fulfill this assertion. */
	fulfilledByFeatures: string[];
}

// ============================================================================
// Feature Decomposition
// ============================================================================

export interface Feature {
	id: string;
	name: string;
	description: string;
	claimAssertions: string[];
	status: "pending" | "in_progress" | "implemented" | "validated" | "fix_needed";
	milestoneId: string;
	isFix?: boolean;
	fixFor?: string;
}

export interface Milestone {
	id: string;
	name: string;
	description: string;
	featureIds: string[];
	status: "pending" | "implementing" | "validating" | "fixing" | "passed" | "blocked";
	validationRounds: number;
}

// ============================================================================
// Structured Handoff
// ============================================================================

/**
 * After a worker completes a task, it produces a structured handoff.
 * This is how the system avoids context loss across long runs — the handoff
 * + shared state files carry the signal forward.
 */
export interface StructuredHandoff {
	/** What was completed. */
	completed: string[];
	/** What was not completed. */
	notCompleted: string[];
	/** Commands executed during the work. */
	commandsExecuted: string[];
	/** Issues or discoveries made during implementation. */
	issuesFound: string[];
	/** Whether the worker followed required procedures. */
	procedureCompliance: ProcedureCompliance;
	/** Git commit hash (if changes were committed). */
	commitHash?: string;
	/** Files modified. */
	filesModified: string[];
	/** Files created. */
	filesCreated: string[];
}

export interface ProcedureCompliance {
	/** Did the worker commit changes? */
	committedChanges: boolean;
	/** Did tests pass locally? */
	testsPassedLocally: boolean;
	/** Did the worker write tests before code? */
	testsWrittenFirst: boolean;
	/** Did the worker stay within the feature scope? */
	stayedInScope: boolean;
}

// ============================================================================
// Validation Reports
// ============================================================================

/** Report from a scrutiny validator — code review, static analysis. */
export interface ScrutinyReport {
	id: string;
	milestoneId: string;
	round: number;
	timestamp: number;
	/** Code quality issues found. */
	codeQualityIssues: ValidationIssue[];
	/** Static analysis results (typecheck, lint, etc.). */
	staticAnalysisResults: StaticAnalysisResult[];
	/** Test coverage assessment. */
	testCoverageAssessment: string;
	/** Architectural consistency assessment. */
	architecturalAssessment: string;
	/** Knowledge updates for the shared knowledge base. */
	knowledgeUpdates: string[];
}

/** Report from a user-testing validator — E2E behavior, contract checking. */
export interface UserTestingReport {
	id: string;
	milestoneId: string;
	round: number;
	timestamp: number;
	/** Behavioral assertion results. */
	assertionResults: AssertionResult[];
	/** Whether the app starts and runs. */
	appStarts: boolean;
	/** E2E flow results. */
	e2eResults: string[];
	/** Issues found during user testing. */
	issuesFound: ValidationIssue[];
	/** Knowledge updates. */
	knowledgeUpdates: string[];
}

export interface ValidationIssue {
	description: string;
	assertionId?: string;
	featureId?: string;
	severity: "blocking" | "non_blocking" | "suggestion";
	suggestedFix?: string;
	filePath?: string;
	lineNumber?: number;
}

export interface StaticAnalysisResult {
	tool: string;
	passed: boolean;
	output?: string;
}

export interface AssertionResult {
	assertionId: string;
	passed: boolean;
	evidence?: string;
	failureReason?: string;
}

/** Combined validation report from both validators for a milestone round. */
export interface CombinedValidationReport {
	milestoneId: string;
	round: number;
	scrutinyReport: ScrutinyReport;
	userTestingReport: UserTestingReport;
	/** Overall pass/fail. */
	passed: boolean;
	/** All issues from both validators. */
	allIssues: ValidationIssue[];
}

// ============================================================================
// Externalized State (Shared Across Agents)
// ============================================================================

/**
 * No single agent holds the complete picture. State is distributed across
 * shared artifacts. Each agent reads only what's relevant to its current job.
 */
export interface MissionState {
	goal: string;
	phase: MissionPhase;

	/** Research phase output. */
	research: ResearchArtifact | null;

	/** Planning phase output. */
	planning: PlanningArtifact | null;

	/** Evolving knowledge base from validators. */
	knowledgeBase: string;

	/** Validation reports from each round. */
	validationReports: CombinedValidationReport[];

	/** Whether human handoff is needed. */
	humanHandoffRequested: boolean;
	humanHandoffReason?: string;
}

// ============================================================================
// Human Gates
// ============================================================================

export type GateDecision = "approve" | "reject" | "modify" | "takeover" | "redirect";

export type GateType =
	| "research_review"          // Human reviews research.md
	| "planning_review"          // Human reviews planning.md + contract
	| "blocked_handoff"          // Agent is stuck, needs human
	| "ambiguous_requirements"   // Need clarification
	| "milestone_review"         // Review milestone results
	| "escalation_confirmation"  // Confirm advisor escalation
	| "final_review";            // Review final output

export interface HumanGateRequest {
	id: string;
	agentId: string;
	gateType: GateType;
	description: string;
	content: string;
	/** Path to the artifact being reviewed (e.g., research.md). */
	artifactPath?: string;
	timestamp: number;
}

export interface HumanGateResponse {
	requestId: string;
	decision: GateDecision;
	modifiedContent?: string;
	reason?: string;
}

// ============================================================================
// Pattern Configurations
// ============================================================================

export interface MissionConfig {
	type: "mission";
	orchestratorModel: Model<any>;
	workerModel: Model<any>;
	validatorModel: Model<any>;
	/** Use a different provider for validators than workers (Droid Whispering). Default: true. */
	crossProviderValidation?: boolean;
	maxConcurrentWorkers?: number;
	maxValidationRounds?: number;
	humanApprovalOfResearch?: boolean;
	humanApprovalOfPlan?: boolean;
	humanMilestoneReview?: boolean;
}

export interface GeneratorVerifierConfig {
	type: "generator-verifier";
	coderModel: Model<any>;
	reviewerModel: Model<any>;
	maxCycles?: number;
	humanApprovalOfFeedback?: boolean;
}

export interface SmartFriendConfig {
	type: "smart-friend";
	primaryModel: Model<any>;
	advisorModel: Model<any>;
	alwaysConsult?: boolean;
	overscopedAdvice?: boolean;
}

export type PatternConfig = MissionConfig | GeneratorVerifierConfig | SmartFriendConfig;

// ============================================================================
// Orchestrator Events
// ============================================================================

export type OrchestratorEvent =
	| { type: "orchestrator_start"; pattern: PatternConfig }
	| { type: "orchestrator_end"; result: OrchestrationResult }
	| { type: "phase_change"; from: MissionPhase; to: MissionPhase }
	| { type: "agent_start"; agentId: string; role: AgentRole }
	| { type: "agent_end"; agentId: string; role: AgentRole }
	| { type: "agent_error"; agentId: string; error: Error }
	| { type: "research_complete"; artifact: ResearchArtifact }
	| { type: "planning_complete"; artifact: PlanningArtifact }
	| { type: "contract_created"; contract: ValidationContract }
	| { type: "features_planned"; features: Feature[]; milestones: Milestone[] }
	| { type: "milestone_start"; milestone: Milestone }
	| { type: "milestone_end"; milestone: Milestone; passed: boolean }
	| { type: "feature_start"; feature: Feature; agentId: string }
	| { type: "feature_end"; feature: Feature; handoff: StructuredHandoff }
	| { type: "validation_start"; milestoneId: string; round: number }
	| { type: "validation_end"; report: CombinedValidationReport }
	| { type: "fix_cycle"; fixFeatures: Feature[]; round: number }
	| { type: "human_gate_requested"; request: HumanGateRequest }
	| { type: "human_gate_resolved"; response: HumanGateResponse }
	| { type: "escalation"; agentId: string; reason: string }
	| { type: "planning_fallback"; reason: string };

export interface OrchestrationResult {
	output: string;
	validationCycles: number;
	fixFeaturesCreated: number;
	totalIssues: number;
	humanIntervened: boolean;
	totalTokens: number;
	totalCost: number;
	agentResults: Map<string, AgentResult>;
	missionState: MissionState;
}

export interface AgentResult {
	agentId: string;
	role: AgentRole;
	output: string;
	tokensUsed: number;
	cost: number;
	error?: string;
}

export interface OrchestratorConfig {
	cwd: string;
	pattern: PatternConfig;
	humanGate?: HumanGateHandler;
	onEvent?: (event: OrchestratorEvent) => void;
	signal?: AbortSignal;
	sandboxImage?: string;
	/** Skip Gondolin VM — run tools directly on host filesystem. */
	noVm?: boolean;
}

export interface HumanGateHandler {
	(request: HumanGateRequest): Promise<HumanGateResponse>;
}
