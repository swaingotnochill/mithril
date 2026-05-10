/**
 * End-to-end test: run a simple mission.
 */
import { Orchestrator } from "../orchestrator/orchestrator.js";
import { resolveModel } from "../sdk/pi-bridge.js";
import { autoApproveGate } from "../handoff/human-gate.js";

async function main() {
	const { model } = resolveModel("zai/glm-5-turbo");

	const missionConfig = {
		type: "mission" as const,
		orchestratorModel: model,
		workerModel: model,
		validatorModel: model,
		maxValidationRounds: 2,
		humanApprovalOfResearch: false,
		humanApprovalOfPlan: false,
	};

	const orchestrator = new Orchestrator({
		cwd: process.cwd(),
		pattern: missionConfig,
		humanGate: autoApproveGate,
		onEvent: (event) => {
			const t = event.type;
			if (t === "agent_start") console.log(`  → ${event.role} started (${event.agentId})`);
			else if (t === "phase_change") console.log(`▶ Phase: ${event.to}`);
			else if (t === "feature_start") console.log(`  🔧 ${event.feature.name}`);
			else if (t === "feature_end") console.log(`  ✓ ${event.feature.name}`);
			else if (t === "milestone_start") console.log(`📦 ${event.milestone.name}`);
			else if (t === "milestone_end") console.log(`  ${event.passed ? "✅" : "❌"} ${event.milestone.name}`);
			else if (t === "validation_end") console.log(`  🔍 Round ${event.report.round}: ${event.report.passed ? "PASS" : "FAIL"} (${event.report.allIssues.length} issues)`);
			else if (t === "escalation") console.log(`  💡 Escalated: ${event.reason}`);
			else if (t === "fix_cycle") console.log(`  🔧 ${event.fixFeatures.length} fix features`);
			else if (t === "research_complete") console.log("  📝 Research done");
			else if (t === "planning_complete") console.log("  📋 Planning done");
			else if (t === "contract_created") console.log(`  📜 Contract: ${event.contract.id} (${event.contract.assertions.length} assertions)`);
			else if (t === "features_planned") console.log(`  🎯 ${event.features.length} features, ${event.milestones.length} milestones`);
		},
	});

	try {
		const result = await orchestrator.run("Create a hello() function in index.ts that returns 'hello world', with a basic test");
		console.log("\n=== RESULT ===");
		console.log("Output:", result.output.slice(0, 300));
		console.log("Cycles:", result.validationCycles);
		console.log("Fixes:", result.fixFeaturesCreated);
		console.log("Issues:", result.totalIssues);
		console.log("Tokens:", result.totalTokens);
		console.log("Cost:", result.totalCost.toFixed(4));
	} catch (err) {
		console.error("ERROR:", err instanceof Error ? err.message : err);
		if (err instanceof Error && err.stack) {
			// Print just the first few lines of the stack
			const lines = err.stack.split("\n").slice(0, 5);
			console.error(lines.join("\n"));
		}
	}
}

main();
