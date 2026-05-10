/**
 * Unit tests for planning-parser and validation-parser.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parsePlanningOutput } from "../orchestrator/planning-parser.js";
import {
	parseScrutinyOutput,
	parseUserTestOutput,
	combineValidationReports,
} from "../orchestrator/validation-parser.js";

// ============================================================================
// Planning parser
// ============================================================================

describe("parsePlanningOutput", () => {
	it("parses a well-formed plan YAML block", () => {
		const output = `
# Plan

Here's my analysis...

\`\`\`plan
contract:
  id: vc-auth
  description: Authentication system
  assertions:
    - id: VAL-AUTH-001
      type: behavior
      description: Login returns a token
      expected_output: 200 with non-empty token
    - id: VAL-AUTH-002
      type: static_analysis
      description: Type checking passes

features:
  - id: auth-login
    name: Login Endpoint
    description: Implement POST /api/auth/login
    claim_assertions:
      - VAL-AUTH-001
    milestone_id: m1
  - id: auth-types
    name: Auth Types
    description: Add TypeScript types for auth
    claim_assertions:
      - VAL-AUTH-002
    milestone_id: m1

milestones:
  - id: m1
    name: Auth Core
    description: Core authentication
    feature_ids:
      - auth-login
      - auth-types

worker_guidelines: |
  Write tests first
  Commit after each feature
\`\`\`
`;

		const plan = parsePlanningOutput(output);
		assert.equal(plan.contract.id, "vc-auth");
		assert.equal(plan.contract.assertions.length, 2);
		assert.equal(plan.contract.assertions[0].id, "VAL-AUTH-001");
		assert.equal(plan.contract.assertions[0].type, "behavior");
		assert.equal(plan.contract.assertions[0].expectedOutput, "200 with non-empty token");
		assert.equal(plan.contract.assertions[0].status, "pending");
		assert.equal(plan.features.length, 2);
		assert.equal(plan.features[0].id, "auth-login");
		assert.equal(plan.features[0].claimAssertions[0], "VAL-AUTH-001");
		assert.equal(plan.milestones.length, 1);
		assert.equal(plan.milestones[0].featureIds.length, 2);
		assert.ok(plan.workerGuidelines.includes("tests first"));
	});

	it("falls back gracefully when no plan block exists", () => {
		const output = "Just some free-form text with no YAML block";
		const plan = parsePlanningOutput(output);
		assert.equal(plan.features.length, 0);
		assert.equal(plan.milestones.length, 0);
		assert.equal(plan.contract.assertions.length, 0);
	});

	it("falls back gracefully when YAML is malformed", () => {
		const output = "```plan\nthis is not yaml at all\n```";
		const plan = parsePlanningOutput(output);
		assert.equal(plan.features.length, 0);
	});
});

// ============================================================================
// Validation parser
// ============================================================================

describe("parseScrutinyOutput", () => {
	it("parses a scrutiny YAML block", () => {
		const output = `
I reviewed the code...

\`\`\`scrutiny
passed: false
issues:
  - severity: blocking
    description: Missing error handling
    feature_id: auth-login
    assertion_id: VAL-AUTH-001
    suggested_fix: Add try-catch
  - severity: non_blocking
    description: Consider using const
test_coverage: |
  Good coverage on happy path, missing error cases
architecture: |
  Follows existing patterns
\`\`\`
`;

		const report = parseScrutinyOutput(output, "m1", 1);
		assert.equal(report.milestoneId, "m1");
		assert.equal(report.round, 1);
		assert.equal(report.codeQualityIssues.length, 1);
		assert.equal(report.codeQualityIssues[0].description, "Missing error handling");
		assert.equal(report.codeQualityIssues[0].severity, "blocking");
		assert.equal(report.staticAnalysisResults.length, 1);
		assert.equal(report.staticAnalysisResults[0].passed, false);
		assert.ok(report.testCoverageAssessment.includes("happy path"));
	});

	it("falls back when no YAML block", () => {
		const report = parseScrutinyOutput("Just text", "m1", 1);
		assert.equal(report.codeQualityIssues.length, 0);
		assert.ok(report.testCoverageAssessment.length > 0); // Contains the raw text
	});
});

describe("parseUserTestOutput", () => {
	it("parses a usertest YAML block", () => {
		const output = `
I tested the app...

\`\`\`usertest
passed: true
app_starts: true
assertion_results:
  - assertion_id: VAL-AUTH-001
    passed: true
    evidence: Login returned 200 with token
e2e_results:
  - Login flow works end-to-end
issues: []
\`\`\`
`;

		const report = parseUserTestOutput(output, "m1", 1);
		assert.equal(report.appStarts, true);
		assert.equal(report.assertionResults.length, 1);
		assert.equal(report.assertionResults[0].assertionId, "VAL-AUTH-001");
		assert.equal(report.assertionResults[0].passed, true);
		assert.equal(report.issuesFound.length, 0);
	});

	it("parses a failing usertest", () => {
		const output = `
\`\`\`usertest
passed: false
app_starts: true
assertion_results:
  - assertion_id: VAL-AUTH-001
    passed: false
    evidence: Login returned 500
e2e_results:
  - Login fails with 500
issues:
  - severity: blocking
    description: Login endpoint crashes
    feature_id: auth-login
\`\`\`
`;

		const report = parseUserTestOutput(output, "m1", 2);
		assert.equal(report.issuesFound.length, 1);
		assert.equal(report.issuesFound[0].severity, "blocking");
	});
});

describe("combineValidationReports", () => {
	it("combines reports and determines pass/fail", () => {
		const scrutiny = parseScrutinyOutput(
			"```scrutiny\npassed: true\nissues: []\ntest_coverage: OK\narchitecture: OK\n```",
			"m1", 1,
		);
		const userTest = parseUserTestOutput(
			"```usertest\npassed: true\napp_starts: true\nassertion_results: []\ne2e_results: []\nissues: []\n```",
			"m1", 1,
		);

		const combined = combineValidationReports(scrutiny, userTest, "m1", 1);
		assert.equal(combined.passed, true);
		assert.equal(combined.allIssues.length, 0);
	});

	it("marks as failed when blocking issues exist", () => {
		const scrutiny = parseScrutinyOutput(
			"```scrutiny\npassed: false\nissues:\n  - severity: blocking\n    description: Crash\nfeature_id: f1\ntest_coverage: Bad\narchitecture: OK\n```",
			"m1", 1,
		);
		const userTest = parseUserTestOutput(
			"```usertest\npassed: true\napp_starts: true\nassertion_results: []\ne2e_results: []\nissues: []\n```",
			"m1", 1,
		);

		const combined = combineValidationReports(scrutiny, userTest, "m1", 1);
		assert.equal(combined.passed, false);
		assert.equal(combined.allIssues.length, 1);
		assert.equal(combined.allIssues[0].severity, "blocking");
	});
});
