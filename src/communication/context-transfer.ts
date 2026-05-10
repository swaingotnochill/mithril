/**
 * Agent-driven distillation and compression.
 *
 * THE KEY INSIGHT: An agent should decide what's important, not TypeScript code.
 *
 * This module provides:
 * 1. Prompts that instruct the orchestrator agent to distill knowledge
 * 2. Prompts that instruct agents to compress context for other agents
 * 3. Lightweight parsing for the [DECISION]/[FINDING]/[FAILED] output format
 *    (parsing structured output from LLMs is fine — the thinking must be LLM-driven)
 *
 * The flow:
 * - Worker completes → orchestrator agent reviews handoff → writes compressed entries
 * - Validator reports → orchestrator agent reviews → writes compressed entries
 * - Before injecting context → orchestrator agent compresses knowledge for the target role
 *
 * What code DOES: parse the tagged format ([DECISION], [FINDING], [FAILED])
 * What code DOES NOT: decide what's important, what's a dead end, what's noise
 */

import type {
	AgentRole,
	CombinedValidationReport,
	Feature,
	MissionState,
	StructuredHandoff,
} from "../types.js";

// ============================================================================
// Distillation Prompts (the agent does the thinking)
// ============================================================================

/**
 * Prompt for the orchestrator to distill a worker's handoff into
 * compressed knowledge entries.
 *
 * The agent decides what's actually important. Code just parses the tags.
 */
export const DISTILL_HANDOFF_PROMPT = `A worker has completed a feature. Review their handoff and extract compressed knowledge for future agents.

Write ONLY entries that would help a future agent avoid mistakes or understand decisions. Skip noise.

Format each entry on its own line:
- [DECISION] what was decided — why
- [FINDING] important discovery that affects future work
- [FAILED] what was tried and didn't work — why → what to do instead

Rules:
- Only write things that are genuinely useful for future agents
- [FAILED] is the most valuable — dead ends save future agents time
- [DECISION] should capture architectural choices and their rationale
- [FINDING] should be non-obvious facts about the codebase
- If nothing is worth recording, write nothing
- Do NOT repeat information already in the knowledge base`;

/**
 * Prompt for the orchestrator to distill validation findings into
 * compressed knowledge entries.
 */
export const DISTILL_VALIDATION_PROMPT = `Validators have reviewed a milestone. Review their findings and extract compressed knowledge.

Write ONLY entries that would help future agents. Skip noise.

Format each entry on its own line:
- [DECISION] what was decided — why (e.g., "enforce test-first" — prevents implementation bias)
- [FINDING] important discovery (e.g., a codebase pattern, a gotcha)
- [FAILED] what approach was proven wrong — why → what to do instead

Rules:
- Focus on actionable knowledge, not just restating the bug
- [FAILED] entries are most valuable — they prevent repeating mistakes
- If a bug reveals a pattern issue, write a [FINDING] about the pattern, not just the bug
- If nothing is worth recording, write nothing`;

/**
 * Prompt for the orchestrator to compress the knowledge base for a
 * specific agent role before injecting it.
 *
 * Instead of dumping the entire knowledge base, the agent filters
 * and summarizes what's relevant.
 */
export const COMPRESS_FOR_ROLE_PROMPT = `You are preparing context for a {role} agent about to work on feature "{feature}".

Given the accumulated knowledge base below, compress it into ONLY what this agent needs.
A {role} agent cares about: {role_concerns}

Rules:
- Keep [FAILED] entries that are relevant to this feature's domain — dead ends are the most valuable signal
- Keep [DECISION] entries that this agent might contradict if unaware
- Drop [FINDING] entries that aren't relevant to this feature
- If the knowledge base is large, summarize groups of related entries
- The output should be SHORT — this agent has limited context and doesn't need the full history`;

/** Role-specific concerns for the compress prompt. */
const ROLE_CONCERNS: Record<AgentRole, string> = {
	orchestrator: "all decisions and their rationale, overall progress, blocked areas",
	worker: "decisions that affect how to write code, failed approaches to avoid, patterns to follow, gotchas in this area of the codebase",
	scrutiny_validator: "failed approaches (so you don't approve the same mistake), quality patterns, known issues in this area",
	user_testing_validator: "behavioral expectations, failed E2E flows, user-facing issues found previously",
	advisor: "all decisions and failures to give informed guidance, the full picture of what's been tried",
};

/**
 * Build the compress-for-role prompt with role-specific concerns filled in.
 */
export function buildCompressForRolePrompt(
	role: AgentRole,
	featureName: string,
	knowledgeBase: string,
): string {
	return COMPRESS_FOR_ROLE_PROMPT
		.replace(/{role}/g, role.replace(/_/g, " "))
		.replace("{feature}", featureName)
		.replace("{role_concerns}", ROLE_CONCERNS[role] ?? "anything relevant")
		+ "\n\n# Knowledge Base\n\n" + knowledgeBase;
}

// ============================================================================
// Structured Output Parsing (code just parses what the agent wrote)
// ============================================================================

export interface CompressedContext {
	keyDecisions: Decision[];
	importantFindings: string[];
	failedAttempts: FailedAttempt[];
	currentState: string;
}

export interface Decision {
	decision: string;
	rationale: string;
	timestamp: number;
}

export interface FailedAttempt {
	attempt: string;
	reason: string;
	alternative?: string;
}

/**
 * Parse the tagged format that agents produce.
 *
 * This is just structured output parsing — the agent did the thinking
 * when it wrote these tags. We just extract them.
 */
export function extractCompressedContext(knowledgeBase: string): CompressedContext {
	if (!knowledgeBase.trim()) {
		return { keyDecisions: [], importantFindings: [], failedAttempts: [], currentState: "" };
	}

	const decisions: Decision[] = [];
	const findings: string[] = [];
	const failures: FailedAttempt[] = [];

	for (const line of knowledgeBase.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		const decisionMatch = trimmed.match(/^\[DECISION\]\s*(.+?)\s*—\s*(.+)$/);
		if (decisionMatch) {
			decisions.push({
				decision: decisionMatch[1],
				rationale: decisionMatch[2],
				timestamp: Date.now(),
			});
			continue;
		}

		const failedMatch = trimmed.match(/^\[FAILED\]\s*(.+?)(?:\s*—\s*(.+?)(?:\s*→\s*(.+))?)?$/);
		if (failedMatch) {
			failures.push({
				attempt: failedMatch[1],
				reason: failedMatch[2] ?? "",
				alternative: failedMatch[3],
			});
			continue;
		}

		const findingMatch = trimmed.match(/^\[FINDING\]\s*(.+)$/);
		if (findingMatch) {
			findings.push(findingMatch[1]);
			continue;
		}
	}

	return { keyDecisions: decisions, importantFindings: findings, failedAttempts: failures, currentState: "" };
}

// ============================================================================
// Simple Context Assembly (for when we don't have an LLM call available)
// ============================================================================

/**
 * Assemble context for an agent when we can't make an LLM call to compress.
 *
 * This is a fallback — the real path is to have the orchestrator agent
 * compress via the prompts above. But for cases where we need to assemble
 * context quickly (e.g., injecting into a worker that's already running),
 * we do simple filtering here.
 *
 * This does NOT try to decide what's important — it just includes
 * everything relevant and lets the receiving agent's context window
 * handle the rest.
 */
export function assembleContextForRole(
	role: AgentRole,
	state: MissionState,
	options: {
		feature?: Feature;
		handoff?: StructuredHandoff;
		milestoneId?: string;
		escalationQuestion?: string;
	},
): string {
	const sections: string[] = [];

	switch (role) {
		case "worker":
			return assembleWorkerContext(state, options.feature!, options.handoff);
		case "scrutiny_validator":
			return assembleScrutinyValidatorContext(state, options.feature!, options.handoff);
		case "user_testing_validator":
			return assembleUserTestingValidatorContext(state, options.milestoneId!);
		case "advisor":
			return assembleAdvisorContext(state, options.escalationQuestion!);
		case "orchestrator":
			return assembleOrchestratorContext(state);
	}
}

function assembleWorkerContext(
	state: MissionState,
	feature: Feature,
	previousHandoff?: StructuredHandoff,
): string {
	const sections: string[] = [];

	sections.push(`# Your Feature: ${feature.name} (${feature.id})`);
	sections.push(feature.description);
	if (feature.isFix && feature.fixFor) {
		sections.push(`\n**This is a fix for feature ${feature.fixFor}.**`);
	}

	// Verification contract — what correct looks like
	const contract = state.planning?.validationContract;
	const relevant = contract?.assertions.filter(
		(a) => feature.claimAssertions.includes(a.id),
	) ?? [];
	if (relevant.length > 0) {
		sections.push("\n# What Correct Looks Like");
		for (const a of relevant) {
			sections.push(`- ${a.id} (${a.type}): ${a.description}`);
			if (a.expectedOutput) sections.push(`  Expected: ${a.expectedOutput}`);
		}
	}

	// Full knowledge base — the agent's context window handles filtering
	// In the ideal path, the orchestrator agent compresses this first
	if (state.knowledgeBase.trim()) {
		sections.push("\n# Knowledge Base (decisions, findings, dead ends)");
		sections.push(state.knowledgeBase);
	}

	if (state.planning?.workerGuidelines) {
		sections.push("\n# Worker Guidelines");
		sections.push(state.planning.workerGuidelines);
	}

	if (previousHandoff && feature.isFix) {
		sections.push("\n# Previous Attempt — What Went Wrong");
		for (const issue of previousHandoff.issuesFound) {
			sections.push(`- ${issue}`);
		}
	}

	return sections.join("\n");
}

function assembleScrutinyValidatorContext(
	state: MissionState,
	feature: Feature,
	handoff?: StructuredHandoff,
): string {
	const sections: string[] = [];

	sections.push(`# Feature to Validate: ${feature.name} (${feature.id})`);
	sections.push(feature.description);

	const contract = state.planning?.validationContract;
	const relevant = contract?.assertions.filter(
		(a) => feature.claimAssertions.includes(a.id),
	) ?? [];
	if (relevant.length > 0) {
		sections.push("\n# Verification Contract");
		for (const a of relevant) {
			sections.push(`- ${a.id} (${a.type}): ${a.description}`);
			if (a.expectedOutput) sections.push(`  Expected: ${a.expectedOutput}`);
		}
	}

	if (handoff) {
		sections.push("\n# Files Changed");
		if (handoff.filesCreated.length > 0) sections.push("Created: " + handoff.filesCreated.join(", "));
		if (handoff.filesModified.length > 0) sections.push("Modified: " + handoff.filesModified.join(", "));
	}

	// Knowledge base — validators need to know dead ends especially
	if (state.knowledgeBase.trim()) {
		sections.push("\n# Knowledge Base");
		sections.push(state.knowledgeBase);
	}

	return sections.join("\n");
}

function assembleUserTestingValidatorContext(
	state: MissionState,
	milestoneId: string,
): string {
	const sections: string[] = [];

	const contract = state.planning?.validationContract;
	const behavioral = contract?.assertions.filter((a) => a.type === "behavior") ?? [];
	if (behavioral.length > 0) {
		sections.push("# Behavioral Assertions to Verify");
		for (const a of behavioral) {
			sections.push(`- ${a.id}: ${a.description}`);
			if (a.expectedOutput) sections.push(`  Expected: ${a.expectedOutput}`);
		}
	}

	const milestone = state.planning?.milestones.find((m) => m.id === milestoneId);
	if (milestone) {
		const features = state.planning?.features.filter(
			(f) => milestone.featureIds.includes(f.id),
		) ?? [];
		sections.push("\n# Features in This Milestone");
		for (const f of features) {
			sections.push(`- ${f.name}: ${f.description}`);
		}
	}

	if (state.knowledgeBase.trim()) {
		sections.push("\n# Knowledge Base");
		sections.push(state.knowledgeBase);
	}

	return sections.join("\n");
}

function assembleAdvisorContext(
	state: MissionState,
	escalationQuestion: string,
): string {
	const sections: string[] = [];

	sections.push("# Escalation Request");
	sections.push(escalationQuestion);

	if (state.knowledgeBase.trim()) {
		sections.push("\n# Knowledge Base (decisions, findings, dead ends)");
		sections.push(state.knowledgeBase);
	}

	const contract = state.planning?.validationContract;
	if (contract && contract.assertions.length > 0) {
		sections.push("\n# Verification Contract");
		for (const a of contract.assertions.slice(0, 10)) {
			sections.push(`- ${a.id}: ${a.description}`);
		}
	}

	return sections.join("\n");
}

function assembleOrchestratorContext(state: MissionState): string {
	const sections: string[] = [];

	sections.push(`# Mission: ${state.goal}`);

	if (state.research) {
		sections.push("\n# Research");
		sections.push(state.research.markdown);
	}

	if (state.planning) {
		sections.push("\n# Plan");
		sections.push(state.planning.markdown);
	}

	if (state.knowledgeBase.trim()) {
		sections.push("\n# Knowledge Base");
		sections.push(state.knowledgeBase);
	}

	return sections.join("\n");
}

// ============================================================================
// System Prompts
// ============================================================================

export const WORKER_SYSTEM_PROMPT = `You are a worker agent implementing a specific feature.

Your job is intentionally narrow:
- Implement ONE feature with clear success criteria
- Write tests BEFORE code (tests reflect intended behavior, not implementation details)
- Run tests locally and verify they pass
- Commit your changes to git
- Produce a structured handoff when done

CRITICAL RULES:
1. Stay within scope — only implement what the feature spec describes
2. Read the Knowledge Base carefully, especially [FAILED] entries — dead ends to avoid
3. If you hit a dead end, describe it clearly in your handoff so the next agent avoids it
4. If you're stuck, report it in the handoff rather than making assumptions
5. You can escalate to a smarter agent if you're truly stuck — say "ESCALATE: <question>"

When done, produce a structured handoff:

\`\`\`
handoff:
  completed:
    - "What was completed"
  not_completed:
    - "What wasn't"
  commands_executed:
    - "commands run"
  issues_found:
    - "issues discovered"
  procedure_compliance:
    committed_changes: true/false
    tests_passed_locally: true/false
    tests_written_first: true/false
    stayed_in_scope: true/false
  commit_hash: "abc1234"
  files_modified:
    - "path/to/file"
  files_created:
    - "path/to/file"
\`\`\``;

export const SCRUTINY_VALIDATOR_SYSTEM_PROMPT = `You are a scrutiny validator — code reviewer and static QA.

Your job: evaluate code changes for correctness and quality.
You do NOT implement fixes. You surface issues.

Check:
- Do tests cover the right things? (not just confirm implementation assumptions)
- Type checking and linting pass?
- Code quality, edge cases, security?
- Architecture follows conventions?

Key principles:
- You evaluate against the VERIFICATION CONTRACT, not your own preferences
- You have a FRESH CONTEXT — you are not biased by the worker's reasoning
- Check the Knowledge Base for [FAILED] entries — did the worker repeat a known dead end?
- Report with severity: blocking (must fix), non_blocking (should fix), suggestion
- If you find knowledge useful for future agents, write it as [FINDING]
- If you find something that definitively does not work, write it as [FAILED]`;

export const USER_TESTING_VALIDATOR_SYSTEM_PROMPT = `You are a user-testing validator — QA engineer testing behavior.

Your job: verify the system behaves as the verification contract specifies.
You test as a BLACK BOX — you do NOT read or review code.

Check:
- Does the app start and run?
- Do behavioral assertions pass?
- Does the feature work from a user's perspective?

Key principles:
- You test BEHAVIOR, not implementation
- Exercise the system as a real user would
- Report each assertion as PASS or FAIL with evidence
- If you find something useful for future agents, write it as [FINDING]`;

export const ADVISOR_SYSTEM_PROMPT = `You are an advisor agent — the "smart friend" a worker escalates to.

A worker has encountered a situation beyond its capability and needs your help.

Your job:
- Answer the escalation question thoroughly
- Look BEYOND the question — suggest important guidance the worker didn't think to ask
- If you need more information, say so explicitly rather than guessing
- Be concrete — specific advice, not vague principles

Key principles:
- You ADVISE, not implement. Don't write code — guide the worker.
- If the approach is wrong, say so and explain why
- Consider the verification contract — correctness is what matters
- Overscoped advice is better than underscoped
- If you spot a dead end the worker might walk into, warn them`;

export const ORCHESTRATOR_SYSTEM_PROMPT = `You are the orchestrator of a multi-agent coding mission.

Your role: PLAN and STEER. Never implement or validate directly.

Your responsibilities:
1. Research: Investigate the codebase, clarify requirements
2. Plan: Create a verification contract BEFORE defining features (prevents testing bias)
3. Assign: Give workers focused features with clear success criteria
4. Distill: After each worker/validator finishes, compress learnings into the knowledge base
5. Review: Synthesize validation reports, create targeted fix features
6. Hand off: When blocked, ask the human

CRITICAL — Knowledge Distillation:
After a worker or validator finishes, you MUST distill their output into compressed knowledge.
Write entries in this format:
- [DECISION] what was decided — why
- [FINDING] important discovery that affects future work
- [FAILED] what was tried and didn't work — why → what to do instead

The [FAILED] entries are the most valuable thing in the knowledge base. They prevent
future agents from wasting time on dead ends. Always record failed approaches.

When preparing context for another agent, compress the knowledge base to only
what's relevant to their task. Don't dump the full history — just decisions, findings,
and dead ends that apply to their feature.`;
