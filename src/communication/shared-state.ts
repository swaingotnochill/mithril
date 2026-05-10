/**
 * Externalized shared state for a mission.
 *
 * State is distributed across shared artifacts on disk:
 * - research.md          → investigation findings
 * - planning.md          → approach, milestones, verification contract
 * - validation-contract.md → acceptance criteria
 * - features.json        → decomposed features and milestones
 * - knowledge.md         → COMPRESSED: key decisions + findings + failed attempts
 * - AGENTS.md            → operational guidelines for workers
 *
 * Knowledge format uses tags for easy parsing:
 *   [DECISION] what was decided — why
 *   [FINDING] important discovery
 *   [FAILED] what was tried — why it failed → what to do instead
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	Feature,
	Milestone,
	MissionState,
	PlanningArtifact,
	ResearchArtifact,
	ValidationContract,
	ValidationAssertion,
	CombinedValidationReport,
} from "../types.js";

const DIR_NAME = ".mithril";
const RESEARCH_FILE = "research.md";
const PLANNING_FILE = "planning.md";
const CONTRACT_FILE = "validation-contract.md";
const FEATURES_FILE = "features.json";
const KNOWLEDGE_FILE = "knowledge.md";
const GUIDELINES_FILE = "AGENTS.md";
const REPORTS_DIR = "reports";

function dir(cwd: string): string {
	return join(cwd, DIR_NAME);
}

// ============================================================================
// Init
// ============================================================================

export async function initSharedState(cwd: string, goal: string): Promise<MissionState> {
	await mkdir(dir(cwd), { recursive: true });
	await mkdir(join(dir(cwd), REPORTS_DIR), { recursive: true });

	const state: MissionState = {
		goal,
		phase: "research",
		research: null,
		planning: null,
		knowledgeBase: "",
		validationReports: [],
		humanHandoffRequested: false,
	};

	await persistState(cwd, state);
	return state;
}

// ============================================================================
// Persist / Load
// ============================================================================

export async function persistState(cwd: string, state: MissionState): Promise<void> {
	const d = dir(cwd);

	if (state.research) {
		await writeFile(join(d, RESEARCH_FILE), state.research.markdown, "utf8");
	}

	if (state.planning) {
		await writeFile(join(d, PLANNING_FILE), state.planning.markdown, "utf8");
		await writeFile(join(d, CONTRACT_FILE), formatContractMd(state.planning.validationContract), "utf8");
		await writeFile(join(d, FEATURES_FILE), JSON.stringify({
			features: state.planning.features,
			milestones: state.planning.milestones,
		}, null, 2), "utf8");
		await writeFile(join(d, GUIDELINES_FILE), state.planning.workerGuidelines, "utf8");
	}

	await writeFile(join(d, KNOWLEDGE_FILE), state.knowledgeBase || "# Knowledge Base\n\n(no entries yet)\n", "utf8");
}

export async function loadState(cwd: string): Promise<MissionState> {
	const d = dir(cwd);

	let research: ResearchArtifact | null = null;
	try {
		const md = await readFile(join(d, RESEARCH_FILE), "utf8");
		research = { codebaseStructure: "", findings: "", clarifyingQuestions: [], constraints: "", dependencies: "", markdown: md };
	} catch { /* not yet */ }

	let planning: PlanningArtifact | null = null;
	try {
		const planMd = await readFile(join(d, PLANNING_FILE), "utf8");
		const contract = parseContractMd(await readFile(join(d, CONTRACT_FILE), "utf8"));
		const { features, milestones } = JSON.parse(await readFile(join(d, FEATURES_FILE), "utf8"));
		const guidelines = await readFile(join(d, GUIDELINES_FILE), "utf8");
		planning = { approach: "", validationContract: contract, features, milestones, workerGuidelines: guidelines, markdown: planMd };
	} catch { /* not yet */ }

	const knowledgeBase = await readFile(join(d, KNOWLEDGE_FILE), "utf8").catch(() => "");

	return {
		goal: research?.markdown ?? planning?.markdown ?? "",
		phase: planning ? "implementation" : research ? "planning" : "research",
		research,
		planning,
		knowledgeBase,
		validationReports: [],
		humanHandoffRequested: false,
	};
}

// ============================================================================
// Read for prompt injection
// ============================================================================

export async function readResearchForPrompt(cwd: string): Promise<string> {
	return readFile(join(dir(cwd), RESEARCH_FILE), "utf8").catch(() => "");
}

export async function readPlanningForPrompt(cwd: string): Promise<string> {
	return readFile(join(dir(cwd), PLANNING_FILE), "utf8").catch(() => "");
}

export async function readContractForPrompt(cwd: string): Promise<string> {
	return readFile(join(dir(cwd), CONTRACT_FILE), "utf8").catch(() => "");
}

export async function readKnowledgeForPrompt(cwd: string): Promise<string> {
	return readFile(join(dir(cwd), KNOWLEDGE_FILE), "utf8").catch(() => "");
}

export async function readGuidelinesForPrompt(cwd: string): Promise<string> {
	return readFile(join(dir(cwd), GUIDELINES_FILE), "utf8").catch(() => "");
}

export function getFeaturesForMilestone(milestoneId: string, state: MissionState): string {
	if (!state.planning) return "";
	const milestone = state.planning.milestones.find((m) => m.id === milestoneId);
	if (!milestone) return "";
	const features = state.planning.features.filter((f) => milestone.featureIds.includes(f.id));
	return features.map(formatFeatureSpec).join("\n\n");
}

// ============================================================================
// Append
// ============================================================================

export async function appendValidationReport(cwd: string, state: MissionState, report: CombinedValidationReport): Promise<void> {
	const d = dir(cwd);
	const reportFile = join(d, REPORTS_DIR, `round-${report.round}-milestone-${report.milestoneId}.json`);
	await writeFile(reportFile, JSON.stringify(report, null, 2), "utf8");
	state.validationReports.push(report);
}

/**
 * Append compressed knowledge entries to the shared knowledge base.
 *
 * Entries should be tagged: [DECISION], [FINDING], or [FAILED].
 * This is how agents communicate across the mission — not by sharing
 * full context, but by compressing into: decisions + findings + failures.
 */
export async function appendKnowledge(cwd: string, state: MissionState, entries: string[]): Promise<void> {
	if (entries.length === 0) return;
	const timestamp = new Date().toISOString();
	const block = `\n## ${timestamp}\n\n${entries.join("\n")}\n`;
	state.knowledgeBase += block;
	await writeFile(join(dir(cwd), KNOWLEDGE_FILE), state.knowledgeBase, "utf8");
}

// ============================================================================
// Artifact creation helpers
// ============================================================================

export function createResearchArtifact(markdown: string): ResearchArtifact {
	return { codebaseStructure: "", findings: "", clarifyingQuestions: [], constraints: "", dependencies: "", markdown };
}

export function createPlanningArtifact(
	markdown: string,
	contract: ValidationContract,
	features: Feature[],
	milestones: Milestone[],
	guidelines: string,
): PlanningArtifact {
	return { approach: "", validationContract: contract, features, milestones, workerGuidelines: guidelines, markdown };
}

// ============================================================================
// Markdown formatters / parsers
// ============================================================================

function formatContractMd(contract: ValidationContract): string {
	const lines = [
		`# Verification Contract: ${contract.id}`,
		"",
		contract.description,
		"",
		"## Assertions",
		"",
	];
	for (const a of contract.assertions) {
		lines.push(`### ${a.id} (${a.type})`);
		lines.push(`**Description**: ${a.description}`);
		if (a.expectedOutput) lines.push(`**Expected**: ${a.expectedOutput}`);
		if (a.testProcedure) lines.push(`**Procedure**: ${a.testProcedure}`);
		if (a.expectedEvidence) lines.push(`**Evidence**: ${a.expectedEvidence}`);
		lines.push(`**Status**: ${a.status}`);
		if (a.fulfilledByFeatures.length > 0) {
			lines.push(`**Fulfilled by**: ${a.fulfilledByFeatures.join(", ")}`);
		}
		lines.push("");
	}
	return lines.join("\n");
}

function parseContractMd(md: string): ValidationContract {
	const idMatch = md.match(/# Verification Contract: (vc-\d+)/);
	const id = idMatch?.[1] ?? `vc-${Date.now()}`;
	const descMatch = md.match(/# Verification Contract:.*?\n\n([\s\S]*?)\n\n## Assertions/);
	const description = descMatch?.[1]?.trim() ?? "";

	const assertions: ValidationAssertion[] = [];
	const regex = /### (VAL-[A-Z]+-\d+) \((\w+)\)\n\*\*Description\*\*: (.+)/g;
	let m;
	while ((m = regex.exec(md)) !== null) {
		assertions.push({
			id: m[1],
			type: m[2] as ValidationAssertion["type"],
			description: m[3],
			expectedOutput: "",
			status: "pending",
			fulfilledByFeatures: [],
		});
	}

	return { id, description, assertions, createdAt: Date.now() };
}

function formatFeatureSpec(feature: Feature): string {
	const lines = [
		`## Feature: ${feature.name} (${feature.id})`,
		"",
		feature.description,
		"",
	];
	if (feature.claimAssertions.length > 0) {
		lines.push(`**Claims to fulfill**: ${feature.claimAssertions.join(", ")}`);
		lines.push("");
	}
	if (feature.isFix && feature.fixFor) {
		lines.push(`**Fix for**: ${feature.fixFor}`);
		lines.push("");
	}
	lines.push(`**Status**: ${feature.status}`);
	return lines.join("\n");
}
