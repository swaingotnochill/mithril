/**
 * Unit tests for structured handoff parsing.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseHandoff, formatHandoffMd } from "../handoff/structured-handoff.js";

const SAMPLE_HANDOFF = `
I've implemented the login feature. Here's what I did:

\`\`\`
handoff:
  completed:
    - "Implemented login endpoint"
    - "Added token generation"
  not_completed:
    - "Password reset not implemented"
  commands_executed:
    - "npm test"
    - "npm run typecheck"
  issues_found:
    - "Existing auth middleware has duplicate logic"
  procedure_compliance:
    committed_changes: true
    tests_passed_locally: true
    tests_written_first: true
    stayed_in_scope: true
  commit_hash: "abc1234"
  files_modified:
    - "src/auth.ts"
  files_created:
    - "src/token.ts"
\`\`\`
`;

describe("parseHandoff", () => {
	it("parses completed items", () => {
		const handoff = parseHandoff(SAMPLE_HANDOFF);
		assert.ok(handoff.completed.length >= 1);
		assert.ok(handoff.completed.some((c) => c.includes("login endpoint")));
	});

	it("parses not_completed items", () => {
		const handoff = parseHandoff(SAMPLE_HANDOFF);
		assert.ok(handoff.notCompleted.some((c) => c.includes("Password reset")));
	});

	it("parses commands_executed", () => {
		const handoff = parseHandoff(SAMPLE_HANDOFF);
		assert.ok(handoff.commandsExecuted.some((c) => c.includes("npm test")));
	});

	it("parses issues_found", () => {
		const handoff = parseHandoff(SAMPLE_HANDOFF);
		assert.ok(handoff.issuesFound.some((i) => i.includes("duplicate logic")));
	});

	it("parses procedure_compliance", () => {
		const handoff = parseHandoff(SAMPLE_HANDOFF);
		assert.equal(handoff.procedureCompliance.committedChanges, true);
		assert.equal(handoff.procedureCompliance.testsPassedLocally, true);
		assert.equal(handoff.procedureCompliance.testsWrittenFirst, true);
		assert.equal(handoff.procedureCompliance.stayedInScope, true);
	});

	it("parses commit_hash", () => {
		const handoff = parseHandoff(SAMPLE_HANDOFF);
		assert.equal(handoff.commitHash, "abc1234");
	});

	it("parses files_modified and files_created", () => {
		const handoff = parseHandoff(SAMPLE_HANDOFF);
		assert.ok(handoff.filesModified.some((f) => f.includes("auth.ts")));
		assert.ok(handoff.filesCreated.some((f) => f.includes("token.ts")));
	});

	it("handles missing sections gracefully", () => {
		const handoff = parseHandoff("No handoff here, just regular output.");
		assert.equal(handoff.completed.length, 0);
		assert.equal(handoff.notCompleted.length, 0);
		assert.equal(handoff.issuesFound.length, 0);
		assert.equal(handoff.procedureCompliance.committedChanges, false);
	});
});

describe("formatHandoffMd", () => {
	it("formats a handoff as readable markdown", () => {
		const handoff = parseHandoff(SAMPLE_HANDOFF);
		const md = formatHandoffMd(handoff);
		assert.ok(md.includes("Completed"));
		assert.ok(md.includes("login endpoint"));
		assert.ok(md.includes("Not Completed"));
		assert.ok(md.includes("Password reset"));
		assert.ok(md.includes("Procedure Compliance"));
		assert.ok(md.includes("abc1234"));
	});
});
