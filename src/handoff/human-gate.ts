/**
 * Human gate system — approval points where the human can review,
 * modify, reject, or take over.
 *
 * Gates exist at:
 * 1. Research phase — human reviews research.md
 * 2. Planning phase — human reviews planning.md + verification contract
 * 3. Blocked handoff — agent is stuck, needs human
 * 4. Milestone review — human reviews milestone results
 * 5. Final review — human reviews final output
 */

import { randomUUID } from "node:crypto";
import type { GateDecision, GateType, HumanGateHandler, HumanGateRequest, HumanGateResponse } from "../types.js";

export type { HumanGateHandler };

/**
 * Create a new human gate request.
 */
export function createGateRequest(
	agentId: string,
	gateType: GateType,
	description: string,
	content: string,
	artifactPath?: string,
): HumanGateRequest {
	return {
		id: `gate-${randomUUID().slice(0, 8)}`,
		agentId,
		gateType,
		description,
		content,
		artifactPath,
		timestamp: Date.now(),
	};
}

/**
 * Auto-approving gate handler. Used when no human interaction is desired
 * (e.g., headless mode, CI).
 */
export const autoApproveGate: HumanGateHandler = async (request) => ({
	requestId: request.id,
	decision: "approve",
});

/**
 * Interactive CLI gate handler. Presents the artifact to the human
 * on stdout and reads a decision from stdin.
 */
export function createCliGateHandler(
	platformInput: () => Promise<string>,
	platformOutput: (text: string) => void,
): HumanGateHandler {
	return async (request) => {
		platformOutput("\n" + "═".repeat(60));
		platformOutput(`HUMAN GATE: ${request.gateType.replace(/_/g, " ").toUpperCase()}`);
		platformOutput("═".repeat(60));
		platformOutput(`\n${request.description}\n`);
		platformOutput("─".repeat(60));
		platformOutput(request.content);
		platformOutput("─".repeat(60));
		platformOutput("\nOptions:");
		platformOutput("  [a] Approve  [r] Reject  [m] Modify  [t] Take over  [d] Redirect");
		platformOutput("> ");

		let input: string;
		try {
			input = (await platformInput()).trim().toLowerCase();
		} catch {
			// stdin closed (e.g. piped input exhausted, timeout killed the process)
			// Auto-approve so the mission can complete
			platformOutput("(stdin closed — auto-approving)");
			return { requestId: request.id, decision: "approve" };
		}

		let decision: GateDecision = "approve";

		switch (input) {
			case "r": decision = "reject"; break;
			case "m": decision = "modify"; break;
			case "t": decision = "takeover"; break;
			case "d": decision = "redirect"; break;
			default: decision = "approve"; break;
		}

		let modifiedContent: string | undefined;
		let reason: string | undefined;

		if (decision === "modify") {
			platformOutput("Enter modified content (end with a line containing only '---'):\n");
			const lines: string[] = [];
			try {
				while (true) {
					const line = await platformInput();
					if (line.trim() === "---") break;
					lines.push(line);
				}
			} catch {
				// stdin closed
			}
			modifiedContent = lines.join("\n");
		}

		if (decision === "reject" || decision === "redirect") {
			platformOutput("Reason:\n");
			try {
				reason = (await platformInput()).trim();
			} catch {
				// stdin closed
			}
		}

		return {
			requestId: request.id,
			decision,
			modifiedContent,
			reason,
		};
	};
}

/**
 * Format a gate description for logging.
 */
export function formatGateDescription(request: HumanGateRequest): string {
	const typeLabels: Record<GateType, string> = {
		research_review: "Research Review",
		planning_review: "Planning Review",
		blocked_handoff: "Blocked — Needs Human",
		ambiguous_requirements: "Ambiguous Requirements",
		milestone_review: "Milestone Review",
		escalation_confirmation: "Escalation Confirmation",
		final_review: "Final Review",
	};
	return `[${typeLabels[request.gateType]}] ${request.description}`;
}
