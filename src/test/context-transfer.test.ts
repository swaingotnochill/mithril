/**
 * Unit tests for context-transfer module.
 *
 * Agent-driven distillation means:
 * - The LLM decides what's important (tested via integration tests)
 * - Code parses the [DECISION]/[FINDING]/[FAILED] format (tested here)
 * - Prompts are well-formed (tested here)
 * - Context assembly includes the right sections (tested here)
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	extractCompressedContext,
	assembleContextForRole,
	DISTILL_HANDOFF_PROMPT,
	DISTILL_VALIDATION_PROMPT,
	COMPRESS_FOR_ROLE_PROMPT,
	buildCompressForRolePrompt,
	WORKER_SYSTEM_PROMPT,
	SCRUTINY_VALIDATOR_SYSTEM_PROMPT,
	USER_TESTING_VALIDATOR_SYSTEM_PROMPT,
	ADVISOR_SYSTEM_PROMPT,
	ORCHESTRATOR_SYSTEM_PROMPT,
} from "../communication/context-transfer.js";
import type { Feature, MissionState, StructuredHandoff } from "../types.js";

// ============================================================================
// extractCompressedContext — parsing the tagged format
// ============================================================================

describe("extractCompressedContext", () => {
	it("returns empty context for empty knowledge base", () => {
		const ctx = extractCompressedContext("");
		assert.equal(ctx.keyDecisions.length, 0);
		assert.equal(ctx.importantFindings.length, 0);
		assert.equal(ctx.failedAttempts.length, 0);
	});

	it("parses [DECISION] entries with rationale", () => {
		const kb = "[DECISION] Use SQLite — simpler than Postgres for this scope";
		const ctx = extractCompressedContext(kb);
		assert.equal(ctx.keyDecisions.length, 1);
		assert.equal(ctx.keyDecisions[0].decision, "Use SQLite");
		assert.equal(ctx.keyDecisions[0].rationale, "simpler than Postgres for this scope");
	});

	it("parses [FINDING] entries", () => {
		const kb = "[FINDING] The auth middleware has a race condition under load";
		const ctx = extractCompressedContext(kb);
		assert.equal(ctx.importantFindings.length, 1);
		assert.equal(ctx.importantFindings[0], "The auth middleware has a race condition under load");
	});

	it("parses [FAILED] entries without alternative", () => {
		const kb = "[FAILED] Using bcrypt for hashing — too slow for this hot path";
		const ctx = extractCompressedContext(kb);
		assert.equal(ctx.failedAttempts.length, 1);
		assert.equal(ctx.failedAttempts[0].attempt, "Using bcrypt for hashing");
		assert.equal(ctx.failedAttempts[0].reason, "too slow for this hot path");
		assert.equal(ctx.failedAttempts[0].alternative, undefined);
	});

	it("parses [FAILED] entries with alternative (→)", () => {
		const kb = "[FAILED] Using bcrypt — too slow → use argon2 instead";
		const ctx = extractCompressedContext(kb);
		assert.equal(ctx.failedAttempts.length, 1);
		assert.equal(ctx.failedAttempts[0].alternative, "use argon2 instead");
	});

	it("parses [FAILED] entries with no reason (just the attempt)", () => {
		const kb = "[FAILED] SSH tunnel approach";
		const ctx = extractCompressedContext(kb);
		assert.equal(ctx.failedAttempts.length, 1);
		assert.equal(ctx.failedAttempts[0].attempt, "SSH tunnel approach");
		assert.equal(ctx.failedAttempts[0].reason, "");
	});

	it("parses mixed entries from a real knowledge base", () => {
		const kb = `## 2026-01-01

[DECISION] Use REST not GraphQL — team familiarity, simpler tooling
[FINDING] The payment service has no retry logic
[FAILED] Connecting to DB via SSH tunnel — connection drops after 5 min → use direct TLS

## 2026-01-02

[DECISION] JWT not sessions — stateless, works across services
[FAILED] Storing tokens in localStorage — XSS risk → use httpOnly cookies`;

		const ctx = extractCompressedContext(kb);
		assert.equal(ctx.keyDecisions.length, 2);
		assert.equal(ctx.importantFindings.length, 1);
		assert.equal(ctx.failedAttempts.length, 2);

		assert.equal(ctx.keyDecisions[1].decision, "JWT not sessions");
		assert.equal(ctx.failedAttempts[1].alternative, "use httpOnly cookies");
	});

	it("ignores lines that don't match any tag", () => {
		const kb = "Some random text\nAnother line\n[DECISION] Use SQLite — simple";
		const ctx = extractCompressedContext(kb);
		assert.equal(ctx.keyDecisions.length, 1);
		assert.equal(ctx.importantFindings.length, 0);
	});
});

// ============================================================================
// Prompts — verify they contain key instructions
// ============================================================================

describe("Distillation prompts", () => {
	it("DISTILL_HANDOFF_PROMPT mentions all three tags", () => {
		assert.ok(DISTILL_HANDOFF_PROMPT.includes("[DECISION]"));
		assert.ok(DISTILL_HANDOFF_PROMPT.includes("[FINDING]"));
		assert.ok(DISTILL_HANDOFF_PROMPT.includes("[FAILED]"));
	});

	it("DISTILL_HANDOFF_PROMPT emphasizes FAILED entries are most valuable", () => {
		assert.ok(DISTILL_HANDOFF_PROMPT.toLowerCase().includes("failed") && DISTILL_HANDOFF_PROMPT.toLowerCase().includes("most valuable"));
	});

	it("DISTILL_VALIDATION_PROMPT mentions all three tags", () => {
		assert.ok(DISTILL_VALIDATION_PROMPT.includes("[DECISION]"));
		assert.ok(DISTILL_VALIDATION_PROMPT.includes("[FINDING]"));
		assert.ok(DISTILL_VALIDATION_PROMPT.includes("[FAILED]"));
	});

	it("COMPRESS_FOR_ROLE_PROMPT is parameterizable", () => {
		const result = buildCompressForRolePrompt("worker", "Add login", "some knowledge");
		assert.ok(result.includes("worker"));
		assert.ok(result.includes("Add login"));
		assert.ok(result.includes("some knowledge"));
	});
});

// ============================================================================
// System prompts — verify they reference the knowledge format
// ============================================================================

describe("System prompts reference knowledge format", () => {
	it("ORCHESTRATOR_SYSTEM_PROMPT mentions the tag format", () => {
		assert.ok(ORCHESTRATOR_SYSTEM_PROMPT.includes("[DECISION]"));
		assert.ok(ORCHESTRATOR_SYSTEM_PROMPT.includes("[FINDING]"));
		assert.ok(ORCHESTRATOR_SYSTEM_PROMPT.includes("[FAILED]"));
	});

	it("WORKER_SYSTEM_PROMPT mentions Knowledge Base and dead ends", () => {
		assert.ok(WORKER_SYSTEM_PROMPT.includes("Knowledge Base"));
		assert.ok(WORKER_SYSTEM_PROMPT.includes("[FAILED]"));
	});

	it("SCRUTINY_VALIDATOR_SYSTEM_PROMPT mentions Knowledge Base", () => {
		assert.ok(SCRUTINY_VALIDATOR_SYSTEM_PROMPT.includes("Knowledge Base"));
	});

	it("ADVISOR_SYSTEM_PROMPT mentions dead ends", () => {
		assert.ok(ADVISOR_SYSTEM_PROMPT.includes("dead end"));
	});
});

// ============================================================================
// Context assembly — verify structure
// ============================================================================

describe("assembleContextForRole", () => {
	const mockState: MissionState = {
		goal: "Build auth system",
		phase: "implementation",
		research: null,
		planning: null,
		knowledgeBase: "[DECISION] Use JWT — stateless\n[FAILED] bcrypt — too slow → argon2",
		validationReports: [],
		humanHandoffRequested: false,
	};

	const mockFeature: Feature = {
		id: "f1",
		name: "Login endpoint",
		description: "Implement POST /api/auth/login",
		claimAssertions: ["VAL-AUTH-001"],
		status: "pending",
		milestoneId: "m1",
	};

	it("includes knowledge base in worker context", () => {
		const context = assembleContextForRole("worker", mockState, { feature: mockFeature });
		assert.ok(context.includes("Use JWT"));
		assert.ok(context.includes("bcrypt"));
		assert.ok(context.includes("Login endpoint"));
	});

	it("includes knowledge base in scrutiny validator context", () => {
		const context = assembleContextForRole("scrutiny_validator", mockState, { feature: mockFeature });
		assert.ok(context.includes("Use JWT"));
		assert.ok(context.includes("bcrypt"));
	});

	it("includes knowledge base in advisor context", () => {
		const context = assembleContextForRole("advisor", mockState, { escalationQuestion: "How do I handle token refresh?" });
		assert.ok(context.includes("Use JWT"));
		assert.ok(context.includes("token refresh"));
	});

	it("does not include worker reasoning in validator context", () => {
		const context = assembleContextForRole("scrutiny_validator", mockState, { feature: mockFeature });
		// Should NOT contain handoff-specific worker instructions
		assert.ok(!context.includes("ESCALATE"));
	});

	it("includes knowledge base in user-testing validator context", () => {
		const context = assembleContextForRole("user_testing_validator", mockState, { milestoneId: "m1" });
		// Knowledge base is included — validators need to know dead ends
		assert.ok(context.includes("Use JWT"));
	});
});
