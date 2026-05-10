/**
 * Mithril — Multi-agent coding harness as a pi extension.
 *
 * Gives you the full pi TUI experience: chat interface, steering,
 * model switching, session management — while running multi-agent
 * missions in the background.
 *
 * Commands:
 *   /mission <goal>   — Run a full mission: research → plan → implement → validate
 *   /mithril-status   — Show current mission progress
 *   /mithril-abort    — Abort the running mission
 *
 * Human gates use ctx.ui.confirm() — you review research.md
 * and planning.md right in the pi chat.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import { Orchestrator } from "../orchestrator/orchestrator.js";
import type { OrchestratorEvent, OrchestratorConfig, MissionConfig, HumanGateRequest } from "../types.js";
import { resolveModel } from "../sdk/pi-bridge.js";

export default function mithrilExtension(pi: ExtensionAPI): void {
	let runningOrchestrator: Orchestrator | null = null;
	let currentMissionGoal = "";

	// ── Status bar ──────────────────────────────────────────────────────

	function updateStatus(ctx: ExtensionContext): void {
		const theme = ctx.ui.theme;
		const label = theme.fg("accent", "mithril");

		if (!runningOrchestrator) {
			ctx.ui.setStatus("mithril", undefined);
			ctx.ui.setWidget("mithril", undefined);
			return;
		}

		ctx.ui.setStatus("mithril", `${label} ${theme.fg("warning", `running: ${currentMissionGoal.slice(0, 40)}`)}`);
	}

	// ── Progress widget ─────────────────────────────────────────────────

	// Cache the last event so the widget factory can re-render on resize
	let lastWidgetEvent: OrchestratorEvent | null = null;

	function updateWidget(ctx: ExtensionContext, event: OrchestratorEvent): void {
		if (!runningOrchestrator) return;
		lastWidgetEvent = event;

		const theme = ctx.ui.theme;

		ctx.ui.setWidget("mithril", (_tui, _theme) => ({
			render(width: number) {
				const t = ctx.ui.theme;
				const lines: string[] = [];
				lines.push(truncateToWidth(
					t.fg("accent", t.bold("mithril")) + " " + t.fg("muted", currentMissionGoal.slice(0, 60)),
					width,
				"",
				));

				if (lastWidgetEvent?.type === "phase_change") {
					lines.push(truncateToWidth(t.fg("dim", `Phase: ${lastWidgetEvent.to}`), width, ""));
				}
				if (lastWidgetEvent?.type === "milestone_start") {
					lines.push(truncateToWidth(t.fg("dim", `📦 ${lastWidgetEvent.milestone.name}`), width, ""));
				}
				if (lastWidgetEvent?.type === "feature_start") {
					lines.push(truncateToWidth(t.fg("dim", `  🔧 ${lastWidgetEvent.feature.name}`), width, ""));
				}
				if (lastWidgetEvent?.type === "validation_end") {
					const icon = lastWidgetEvent.report.passed ? t.fg("success", "✅") : t.fg("error", "❌");
					lines.push(truncateToWidth(`${icon} Round ${lastWidgetEvent.report.round}: ${lastWidgetEvent.report.passed ? "PASS" : "FAIL"}`, width, ""));
				}

				return lines;
			},
			invalidate() {},
		}));
	}

	// ── Human gate via pi TUI ───────────────────────────────────────────

	async function piHumanGate(
		ctx: ExtensionContext,
		title: string,
		description: string,
		content: string,
	): Promise<{ decision: "approve" | "modify" | "reject"; modifiedContent?: string; reason?: string }> {
		// Show the artifact content as a message in the chat
		pi.sendMessage({
			customType: "mithril-gate",
			content: `⏸ **${title}**\n\n${description}\n\n---\n${content.slice(0, 3000)}${content.length > 3000 ? "\n...(truncated)" : ""}`,
			display: true,
			details: { gateType: title, fullContent: content },
		});

		const options = [
			"✅ Approve",
			"✏️ Modify (edit in $EDITOR)",
			"❌ Reject",
		];

		const choice = await ctx.ui.select(`${title} — ${description}`, options);

		if (choice === "✅ Approve") {
			return { decision: "approve" };
		}

		if (choice === "✏️ Modify (edit in $EDITOR)") {
			const modified = await ctx.ui.editor(`Edit ${title}:`, content);
			if (modified?.trim()) {
				return { decision: "modify", modifiedContent: modified };
			}
			return { decision: "approve" };
		}

		const reason = await ctx.ui.input("Reason for rejection:", "Not what I wanted");
		return { decision: "reject", reason: reason ?? undefined };
	}

	// ── Event handler ───────────────────────────────────────────────────

	function makeEventHandler(ctx: ExtensionContext): (event: OrchestratorEvent) => void {
		return (event: OrchestratorEvent) => {
			const theme = ctx.ui.theme;

			// Update widget for most events
			updateWidget(ctx, event);

			switch (event.type) {
				case "phase_change":
					ctx.ui.notify(`▶ Phase: ${event.to}`, "info");
					break;

				case "milestone_start":
					ctx.ui.notify(`📦 Milestone: ${event.milestone.name}`, "info");
					break;

				case "milestone_end":
					ctx.ui.notify(
						`${event.passed ? "✅" : "❌"} Milestone ${event.passed ? "passed" : "failed"}: ${event.milestone.name}`,
						event.passed ? "info" : "warning",
					);
					break;

				case "feature_start":
					// Quiet — just widget update
					break;

				case "feature_end":
					ctx.ui.notify(`✓ ${event.feature.name}`, "info");
					break;

				case "validation_end": {
					const icon = event.report.passed ? "✅" : "❌";
					const issues = event.report.allIssues.length;
					ctx.ui.notify(
						`${icon} Validation round ${event.report.round}: ${event.report.passed ? "PASS" : `FAIL (${issues} issues)`}`,
						event.report.passed ? "info" : "warning",
					);
					break;
				}

				case "escalation":
					ctx.ui.notify(`💡 Escalated: ${event.reason}`, "warning");
					break;

				case "fix_cycle":
					ctx.ui.notify(`🔧 ${event.fixFeatures.length} fix feature(s) for round ${event.round}`, "info");
					break;

				case "planning_fallback":
					ctx.ui.notify(`⚠️ Plan fallback: ${event.reason} — using single-feature fallback`, "warning");
					break;

				case "contract_created":
					ctx.ui.notify(`📜 Contract: ${event.contract.id} (${event.contract.assertions.length} assertions)`, "info");
					break;

				case "features_planned":
					ctx.ui.notify(`🎯 ${event.features.length} features, ${event.milestones.length} milestones`, "info");
					break;

				case "human_gate_requested":
					// Handled by the human gate function directly
					break;

				case "orchestrator_start":
				case "orchestrator_end":
				case "research_complete":
				case "planning_complete":
				case "human_gate_resolved":
				case "validation_start":
				case "agent_start":
					break;
			}
		};
	}

	// ── Run mission ─────────────────────────────────────────────────────

	async function runMission(goal: string, ctx: ExtensionContext): Promise<void> {
		if (runningOrchestrator) {
			ctx.ui.notify("A mission is already running. Use /mithril-abort first.", "warning");
			return;
		}

		// Resolve models
		const orchestratorModel = resolveModel(
			pi.getFlag("mithril-orchestrator-model") as string | undefined ?? "zai/glm-5-turbo",
		).model;
		const workerModel = resolveModel(
			pi.getFlag("mithril-worker-model") as string | undefined ?? "zai/glm-5-turbo",
		).model;
		const validatorModel = resolveModel(
			pi.getFlag("mithril-validator-model") as string | undefined ?? "zai/glm-5-turbo",
		).model;

		currentMissionGoal = goal;

		const missionConfig: MissionConfig = {
			type: "mission",
			orchestratorModel,
			workerModel,
			validatorModel,
			maxValidationRounds: Number(pi.getFlag("mithril-max-rounds") ?? 5),
			humanApprovalOfResearch: true,
			humanApprovalOfPlan: true,
		};

		// Create human gate handler that uses pi TUI
		const humanGate = async (request: HumanGateRequest) => {
			const result = await piHumanGate(
				ctx,
				request.gateType,
				request.description,
				request.content,
			);
			return { requestId: request.id, ...result };
		};

		const config: OrchestratorConfig = {
			cwd: ctx.cwd,
			pattern: missionConfig,
			humanGate,
			noVm: pi.getFlag("mithril-no-vm") === true,
			onEvent: makeEventHandler(ctx),
		};

		runningOrchestrator = new Orchestrator(config);
		updateStatus(ctx);

		try {
			const result = await runningOrchestrator.run(goal);

			// Show final result
			const theme = ctx.ui.theme;
			pi.sendMessage({
				customType: "mithril-result",
				content: [
					`${theme.fg("accent", theme.bold("═══ Mission Complete ═══"))}`,
					``,
					`${theme.fg("dim", "Goal:")} ${currentMissionGoal}`,
					`${theme.fg("dim", "Cycles:")} ${result.validationCycles}`,
					`${theme.fg("dim", "Fixes:")} ${result.fixFeaturesCreated}`,
					`${theme.fg("dim", "Issues:")} ${result.totalIssues}`,
					`${theme.fg("dim", "Tokens:")} ${result.totalTokens}`,
					`${theme.fg("dim", "Cost:")} $${result.totalCost.toFixed(4)}`,
					``,
					`${result.output}`,
				].join("\n"),
				display: true,
				details: { goal: currentMissionGoal, result },
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Mission failed: ${message}`, "error");
		} finally {
			runningOrchestrator = null;
			currentMissionGoal = "";
			updateStatus(ctx);
		}
	}

	// ── Register commands ───────────────────────────────────────────────

	pi.registerCommand("mission", {
		description: "Run a multi-agent mission: research → plan → implement → validate → fix",
		handler: async (args, ctx) => {
			const goal = args.trim();
			if (!goal) {
				ctx.ui.notify("Usage: /mission <goal>", "warning");
				return;
			}
			await runMission(goal, ctx);
		},
	});

	pi.registerCommand("mithril-status", {
		description: "Show current Mithril mission status",
		handler: async (_args, ctx) => {
			if (!runningOrchestrator) {
				ctx.ui.notify("No mission running.", "info");
				return;
			}
			ctx.ui.notify(`Running: ${currentMissionGoal}`, "info");
		},
	});

	pi.registerCommand("mithril-abort", {
		description: "Abort the running Mithril mission",
		handler: async (_args, ctx) => {
			if (!runningOrchestrator) {
				ctx.ui.notify("No mission running.", "info");
				return;
			}
			runningOrchestrator.abort();
			ctx.ui.notify("Mission aborted.", "warning");
		},
	});

	// ── Register flags ──────────────────────────────────────────────────

	pi.registerFlag("mithril-orchestrator-model", {
		description: "Model for the orchestrator (planning/judgment)",
		type: "string",
	});

	pi.registerFlag("mithril-worker-model", {
		description: "Model for workers (code generation)",
		type: "string",
	});

	pi.registerFlag("mithril-validator-model", {
		description: "Model for validators (review/testing)",
		type: "string",
	});

	pi.registerFlag("mithril-max-rounds", {
		description: "Max validation rounds per milestone (as string, e.g. '5')",
		type: "string",
	});

	pi.registerFlag("mithril-no-vm", {
		description: "Skip Gondolin VM sandbox, use host filesystem directly",
		type: "boolean",
		default: false,
	});

	// ── Register message renderers ──────────────────────────────────────

	pi.registerMessageRenderer("mithril-gate", (message, options, theme) => {
		const { expanded } = options;
		const computeLines = () => {
			const lines: string[] = [];
			lines.push(theme.fg("accent", theme.bold("⏸ HUMAN GATE")));
			if (typeof message.content === "string") {
				const contentLines = message.content.split("\n");
				const show = expanded ? contentLines : contentLines.slice(0, 15);
				lines.push(...show);
				if (!expanded && contentLines.length > 15) {
					lines.push(theme.fg("dim", `… ${contentLines.length - 15} more line(s)`));
				}
			}
			return lines;
		};
		let cachedWidth: number | undefined;
		let cachedLines: string[] | undefined;
		return {
			render(w: number) {
				if (cachedWidth === w && cachedLines) return cachedLines;
				cachedWidth = w;
				cachedLines = computeLines().map((l) => truncateToWidth(l, w, ""));
				return cachedLines;
			},
			invalidate() { cachedWidth = undefined; cachedLines = undefined; },
		};
	});

	pi.registerMessageRenderer("mithril-result", (message, _options, theme) => {
		const rawLines = typeof message.content === "string" ? message.content.split("\n") : ["Mission result"];
		let cachedWidth: number | undefined;
		let cachedLines: string[] | undefined;
		return {
			render(w: number) {
				if (cachedWidth === w && cachedLines) return cachedLines;
				cachedWidth = w;
				cachedLines = rawLines.map((l) => truncateToWidth(l, w, ""));
				return cachedLines;
			},
			invalidate() { cachedWidth = undefined; cachedLines = undefined; },
		};
	});

	// ── Session lifecycle ───────────────────────────────────────────────

	pi.on("session_start", (_event, ctx) => {
		updateStatus(ctx);
	});

	pi.on("session_shutdown", () => {
		if (runningOrchestrator) {
			runningOrchestrator.abort();
			runningOrchestrator = null;
		}
	});

	// ── Register the /mission tool so the LLM can start missions ────────

	pi.registerTool({
		name: "mithril_mission",
		label: "Mithril Mission",
		description: "Start a multi-agent coding mission with research, planning, implementation, and validation phases. Use this for complex, multi-step coding tasks that benefit from structured decomposition and verification.",
		promptSnippet: "Start a multi-agent coding mission for complex tasks",
		promptGuidelines: [
			"Use mithril_mission when the user wants a complex, multi-step coding task with structured verification.",
			"For simple single-step tasks, use normal pi tools instead.",
		],
		parameters: Type.Object({
			goal: Type.String({ description: "What to build or accomplish" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			// Run mission asynchronously — the user can watch progress
			// and steer via the pi chat
			runMission(params.goal, ctx).catch((err) => {
				ctx.ui.notify(`Mission error: ${err instanceof Error ? err.message : String(err)}`, "error");
			});

			return {
				content: [{
					type: "text",
					text: `Mission started: "${params.goal}"\n\nWatch progress in the status bar. Use /mithril-status or /mithril-abort to control.`,
				}],
				details: { goal: params.goal },
			};
		},
	});
}
