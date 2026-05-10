/**
 * Mithril — Multi-agent coding harness.
 *
 * Public API:
 * - runMission()    — Full mission: research → plan → implement → validate → fix → loop
 * - runVerify()     — Generator-verifier loop for single tasks
 * - runSmartFriend() — Primary + advisor escalation
 */

export { Orchestrator } from "./orchestrator/orchestrator.js";
export { AgentSlot } from "./agents/agent-slot.js";
export { Sandbox } from "./sandbox/sandbox.js";
export { MessageBus } from "./communication/message-bus.js";
export {
	assembleContextForRole,
	extractCompressedContext,
	DISTILL_HANDOFF_PROMPT,
	DISTILL_VALIDATION_PROMPT,
	COMPRESS_FOR_ROLE_PROMPT,
	buildCompressForRolePrompt,
	WORKER_SYSTEM_PROMPT,
	SCRUTINY_VALIDATOR_SYSTEM_PROMPT,
	USER_TESTING_VALIDATOR_SYSTEM_PROMPT,
	ADVISOR_SYSTEM_PROMPT,
	ORCHESTRATOR_SYSTEM_PROMPT,
} from "./communication/context-transfer.js";
export {
	initSharedState,
	persistState,
	loadState,
	appendKnowledge,
	appendValidationReport,
} from "./communication/shared-state.js";
export {
	parseHandoff,
	formatHandoffMd,
	HANDOFF_PROMPT,
} from "./handoff/structured-handoff.js";
export {
	createGateRequest,
	autoApproveGate,
	createCliGateHandler,
} from "./handoff/human-gate.js";

export type * from "./types.js";

import { Orchestrator } from "./orchestrator/orchestrator.js";
import type {
	GeneratorVerifierConfig,
	MissionConfig,
	OrchestrationResult,
	OrchestratorConfig,
	PatternConfig,
	SmartFriendConfig,
} from "./types.js";

/**
 * Run a full mission: research → plan → implement → validate → fix → loop.
 *
 * This is the primary entry point for multi-day autonomous work.
 */
export async function runMission(
	goal: string,
	config: Omit<OrchestratorConfig, "pattern"> & { mission?: Partial<MissionConfig> },
): Promise<OrchestrationResult> {
	const defaultModel = await getDefaultModel();
	const missionConfig: MissionConfig = {
		type: "mission",
		orchestratorModel: config.mission?.orchestratorModel ?? defaultModel,
		workerModel: config.mission?.workerModel ?? defaultModel,
		validatorModel: config.mission?.validatorModel ?? defaultModel,
		...config.mission,
	};

	const orchestrator = new Orchestrator({
		...config,
		pattern: missionConfig,
	});

	return orchestrator.run(goal);
}

/**
 * Run a generator-verifier loop for a single task.
 *
 * Coder produces work → reviewer checks with clean context → coder applies feedback.
 * Simpler than a full mission — no milestones, no decomposition.
 */
export async function runVerify(
	prompt: string,
	config: Omit<OrchestratorConfig, "pattern"> & { verify?: Partial<GeneratorVerifierConfig> },
): Promise<OrchestrationResult> {
	const defaultModel = await getDefaultModel();
	const verifyConfig: GeneratorVerifierConfig = {
		type: "generator-verifier",
		coderModel: config.verify?.coderModel ?? defaultModel,
		reviewerModel: config.verify?.reviewerModel ?? defaultModel,
		maxCycles: config.verify?.maxCycles ?? 3,
		...config.verify,
	};

	const orchestrator = new Orchestrator({
		...config,
		pattern: verifyConfig,
	});

	return orchestrator.run(prompt);
}

/**
 * Run with smart-friend pattern.
 *
 * A cheaper/faster primary works the task, escalating to a smarter
 * advisor when it hits its limits.
 */
export async function runSmartFriend(
	prompt: string,
	config: Omit<OrchestratorConfig, "pattern"> & { smartFriend?: Partial<SmartFriendConfig> },
): Promise<OrchestrationResult> {
	const defaultModel = await getDefaultModel();
	const sfConfig: SmartFriendConfig = {
		type: "smart-friend",
		primaryModel: config.smartFriend?.primaryModel ?? defaultModel,
		advisorModel: config.smartFriend?.advisorModel ?? defaultModel,
		overscopedAdvice: config.smartFriend?.overscopedAdvice ?? true,
		...config.smartFriend,
	};

	const orchestrator = new Orchestrator({
		...config,
		pattern: sfConfig,
	});

	return orchestrator.run(prompt);
}

/**
 * Default model placeholder.
 * In a real installation, this would be resolved from pi's model registry.
 */
/**
 * Default model — uses Z.AI GLM-5-Turbo (free, available with ZAI_API_KEY).
 */
async function getDefaultModel(): Promise<any> {
	const { getModel } = await import("@earendil-works/pi-ai");
	const model = getModel("zai", "glm-5-turbo");
	if (model) return model;
	throw new Error(
		"No model configured. Provide orchestratorModel, workerModel, and validatorModel " +
		"in the mission config, or ensure pi's model registry is available.",
	);
}
