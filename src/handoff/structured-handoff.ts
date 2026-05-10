/**
 * Structured handoff between agents.
 *
 * After a worker completes a task, it produces a structured handoff containing:
 * - completed work
 * - unfinished work
 * - commands executed
 * - issues found
 * - procedure compliance
 *
 * This is how the system avoids context loss across long runs.
 * The handoff is both a machine-parseable artifact and a human-readable
 * document that gets injected into the orchestrator's context.
 */

import type { StructuredHandoff, ProcedureCompliance } from "../types.js";

/**
 * Parse a structured handoff from the worker's text output.
 *
 * Workers are prompted to produce YAML-like structured output at the end
 * of their turn. This parser extracts it.
 */
export function parseHandoff(text: string): StructuredHandoff {
	const handoff: StructuredHandoff = {
		completed: extractList(text, "completed") ?? [],
		notCompleted: extractList(text, "not_completed") ?? extractList(text, "not completed") ?? [],
		commandsExecuted: extractList(text, "commands_executed") ?? extractList(text, "commands executed") ?? [],
		issuesFound: extractList(text, "issues_found") ?? extractList(text, "issues found") ?? [],
		procedureCompliance: parseCompliance(text),
		commitHash: extractField(text, "commit_hash") ?? extractField(text, "commit hash"),
		filesModified: extractList(text, "files_modified") ?? extractList(text, "files modified") ?? [],
		filesCreated: extractList(text, "files_created") ?? extractList(text, "files created") ?? [],
	};
	return handoff;
}

/**
 * Format a structured handoff as a markdown document for injection
 * into the orchestrator's context.
 */
export function formatHandoffMd(handoff: StructuredHandoff): string {
	const lines: string[] = [
		"# Structured Handoff",
		"",
		"## Completed",
		"",
	];
	for (const item of handoff.completed) {
		lines.push(`- ${item}`);
	}

	lines.push("", "## Not Completed", "");
	for (const item of handoff.notCompleted) {
		lines.push(`- ${item}`);
	}

	if (handoff.commandsExecuted.length > 0) {
		lines.push("", "## Commands Executed", "");
		for (const cmd of handoff.commandsExecuted) {
			lines.push(`- \`${cmd}\``);
		}
	}

	if (handoff.issuesFound.length > 0) {
		lines.push("", "## Issues Found", "");
		for (const issue of handoff.issuesFound) {
			lines.push(`- ${issue}`);
		}
	}

	lines.push("", "## Procedure Compliance", "");
	lines.push(`- Committed changes: ${handoff.procedureCompliance.committedChanges ? "yes" : "no"}`);
	lines.push(`- Tests passed locally: ${handoff.procedureCompliance.testsPassedLocally ? "yes" : "no"}`);
	lines.push(`- Tests written first: ${handoff.procedureCompliance.testsWrittenFirst ? "yes" : "no"}`);
	lines.push(`- Stayed in scope: ${handoff.procedureCompliance.stayedInScope ? "yes" : "no"}`);

	if (handoff.commitHash) {
		lines.push("", `**Commit**: ${handoff.commitHash}`);
	}

	if (handoff.filesModified.length > 0 || handoff.filesCreated.length > 0) {
		lines.push("", "## File Changes", "");
		if (handoff.filesCreated.length > 0) {
			lines.push("**Created**:");
			for (const f of handoff.filesCreated) lines.push(`  - ${f}`);
		}
		if (handoff.filesModified.length > 0) {
			lines.push("**Modified**:");
			for (const f of handoff.filesModified) lines.push(`  - ${f}`);
		}
	}

	return lines.join("\n");
}

/**
 * Prompt snippet to inject into worker system prompts, instructing them
 * to produce a structured handoff at the end of their turn.
 */
export const HANDOFF_PROMPT = `
When you have completed your assigned feature, produce a structured handoff at the end of your response using this format:

\`\`\`
handoff:
  completed:
    - "Description of completed work"
  not_completed:
    - "Description of unfinished work (if any)"
  commands_executed:
    - "command that was run"
  issues_found:
    - "any issues discovered during implementation"
  procedure_compliance:
    committed_changes: true/false
    tests_passed_locally: true/false
    tests_written_first: true/false
    stayed_in_scope: true/false
  commit_hash: "abc1234" (if you committed)
  files_modified:
    - "path/to/modified/file"
  files_created:
    - "path/to/created/file"
\`\`\`

You MUST:
1. Write tests BEFORE implementing the feature (tests_written_first)
2. Run the tests to verify they pass (tests_passed_locally)
3. Commit your changes to git (committed_changes)
4. Only implement what the feature spec describes (stayed_in_scope)
`;

// ============================================================================
// Parsing helpers
// ============================================================================

function extractField(text: string, field: string): string | undefined {
	const regex = new RegExp(`${field.replace(/_/g, "[_ ]")}:\\s*(.+)`, "i");
	const match = text.match(regex);
	return match?.[1]?.trim().replace(/^["']|["']$/g, "");
}

function extractList(text: string, field: string): string[] | undefined {
	const regex = new RegExp(`${field.replace(/_/g, "[_ ]")}:\\s*\\n((?:\\s*- .+\\n?)+)`, "i");
	const match = text.match(regex);
	if (!match) return undefined;
	return match[1]
		.split("\n")
		.map((line) => line.replace(/^\s*-\s*/, "").trim().replace(/^["']|["']$/g, ""))
		.filter(Boolean);
}

function parseCompliance(text: string): ProcedureCompliance {
	return {
		committedChanges: extractBool(text, "committed_changes") ?? extractBool(text, "committed changes") ?? false,
		testsPassedLocally: extractBool(text, "tests_passed_locally") ?? extractBool(text, "tests passed locally") ?? false,
		testsWrittenFirst: extractBool(text, "tests_written_first") ?? extractBool(text, "tests written first") ?? false,
		stayedInScope: extractBool(text, "stayed_in_scope") ?? extractBool(text, "stayed in scope") ?? true,
	};
}

function extractBool(text: string, field: string): boolean | undefined {
	const value = extractField(text, field);
	if (value === undefined) return undefined;
	return value.toLowerCase() === "true" || value === "yes";
}
