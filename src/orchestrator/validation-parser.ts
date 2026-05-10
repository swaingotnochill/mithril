/**
 * Validation parser — extracts structured reports from validator outputs.
 *
 * Both scrutiny and user-testing validators are prompted to produce
 * structured output. This module parses their text into the typed
 * report objects that the orchestrator uses.
 *
 * Design: validators produce YAML blocks (like the planning phase).
 * If parsing fails, we create a minimal report from the raw text.
 */

import type {
	CombinedValidationReport,
	ScrutinyReport,
	UserTestingReport,
	ValidationIssue,
	AssertionResult,
	StaticAnalysisResult,
} from "../types.js";

// ============================================================================
// Validator output prompts — tell validators to produce structured output
// ============================================================================

export const SCRUTINY_VALIDATION_PROMPT_SUFFIX = `

After your review, produce a YAML report block wrapped in \`\`\`scrutiny markers:

\`\`\`scrutiny
passed: true | false
issues:
  - severity: blocking | non_blocking | suggestion
    description: <what's wrong>
    feature_id: <which feature>
    assertion_id: <which assertion> (optional)
    suggested_fix: <how to fix> (optional)
test_coverage: |
  <brief assessment of test coverage>
architecture: |
  <brief architectural assessment>
\`\`\`
`;

export const USER_TESTING_VALIDATION_PROMPT_SUFFIX = `

After testing, produce a YAML report block wrapped in \`\`\`usertest markers:

\`\`\`usertest
passed: true | false
app_starts: true | false
assertion_results:
  - assertion_id: <id>
    passed: true | false
    evidence: <what you observed>
e2e_results:
  - <test description and result>
issues:
  - severity: blocking | non_blocking | suggestion
    description: <what's wrong>
    feature_id: <which feature>
    assertion_id: <which assertion> (optional)
\`\`\`
`;

// ============================================================================
// Parsers
// ============================================================================

/**
 * Parse the scrutiny validator's output into a structured report.
 */
export function parseScrutinyOutput(
	output: string,
	milestoneId: string,
	round: number,
): ScrutinyReport {
	const reportId = `scrutiny-${milestoneId}-r${round}`;

	// Try to extract the YAML block
	const yamlMatch = output.match(/```scrutiny\s*\n([\s\S]*?)```/);
	if (!yamlMatch) {
		return fallbackScrutinyReport(output, reportId, milestoneId, round);
	}

	const parsed = parseSimpleYaml(yamlMatch[1]);
	if (!parsed) {
		return fallbackScrutinyReport(output, reportId, milestoneId, round);
	}

	const issues: ValidationIssue[] = (Array.isArray(parsed.issues) ? parsed.issues : []).map((i: any) => ({
		severity: (["blocking", "non_blocking", "suggestion"].includes(i.severity)
			? i.severity
			: "non_blocking") as ValidationIssue["severity"],
		description: String(i.description ?? "Unknown issue"),
		featureId: i.feature_id ? String(i.feature_id) : undefined,
		assertionId: i.assertion_id ? String(i.assertion_id) : undefined,
		suggestedFix: i.suggested_fix ? String(i.suggested_fix) : undefined,
	}));

	// Separate blocking issues from static analysis results
	const blockingIssues = issues.filter((i) => i.severity === "blocking");
	const staticResults: StaticAnalysisResult[] = issues
		.filter((i) => i.severity !== "blocking")
		.map((i) => ({
			tool: "scrutiny",
			passed: false,
			output: i.description,
		}));

	return {
		id: reportId,
		milestoneId,
		round,
		timestamp: Date.now(),
		codeQualityIssues: blockingIssues,
		staticAnalysisResults: staticResults,
		testCoverageAssessment: String(parsed.test_coverage ?? ""),
		architecturalAssessment: String(parsed.architecture ?? ""),
		knowledgeUpdates: [],
	};
}

/**
 * Parse the user-testing validator's output into a structured report.
 */
export function parseUserTestOutput(
	output: string,
	milestoneId: string,
	round: number,
): UserTestingReport {
	const reportId = `usertest-${milestoneId}-r${round}`;

	// Try to extract the YAML block
	const yamlMatch = output.match(/```usertest\s*\n([\s\S]*?)```/);
	if (!yamlMatch) {
		return fallbackUserTestReport(output, reportId, milestoneId, round);
	}

	const parsed = parseSimpleYaml(yamlMatch[1]);
	if (!parsed) {
		return fallbackUserTestReport(output, reportId, milestoneId, round);
	}

	const assertionResults: AssertionResult[] = (Array.isArray(parsed.assertion_results) ? parsed.assertion_results : []).map((a: any) => ({
		assertionId: String(a.assertion_id ?? ""),
		passed: Boolean(a.passed),
		evidence: String(a.evidence ?? ""),
	}));

	const issues: ValidationIssue[] = (Array.isArray(parsed.issues) ? parsed.issues : []).map((i: any) => ({
		severity: (["blocking", "non_blocking", "suggestion"].includes(i.severity)
			? i.severity
			: "non_blocking") as ValidationIssue["severity"],
		description: String(i.description ?? "Unknown issue"),
		featureId: i.feature_id ? String(i.feature_id) : undefined,
		assertionId: i.assertion_id ? String(i.assertion_id) : undefined,
	}));

	return {
		id: reportId,
		milestoneId,
		round,
		timestamp: Date.now(),
		assertionResults,
		appStarts: Boolean(parsed.app_starts ?? true),
		e2eResults: Array.isArray(parsed.e2e_results)
			? parsed.e2e_results.map(String)
			: [],
		issuesFound: issues,
		knowledgeUpdates: [],
	};
}

/**
 * Combine scrutiny + user-testing reports into a combined report.
 */
export function combineValidationReports(
	scrutinyReport: ScrutinyReport,
	userTestReport: UserTestingReport,
	milestoneId: string,
	round: number,
): CombinedValidationReport {
	const allIssues: ValidationIssue[] = [
		...scrutinyReport.codeQualityIssues,
		// Convert static analysis failures to issues
		...scrutinyReport.staticAnalysisResults
			.filter((r) => !r.passed)
			.map((r) => ({
				severity: "non_blocking" as const,
				description: r.output ?? "Static analysis failure",
			})),
		...userTestReport.issuesFound,
	];

	const blockingIssues = allIssues.filter((i) => i.severity === "blocking");

	return {
		milestoneId,
		round,
		scrutinyReport,
		userTestingReport: userTestReport,
		passed: blockingIssues.length === 0 && userTestReport.appStarts,
		allIssues,
	};
}

// ============================================================================
// Fallback reports (when YAML parsing fails)
// ============================================================================

function fallbackScrutinyReport(
	output: string,
	reportId: string,
	milestoneId: string,
	round: number,
): ScrutinyReport {
	return {
		id: reportId,
		milestoneId,
		round,
		timestamp: Date.now(),
		codeQualityIssues: [],
		staticAnalysisResults: [],
		testCoverageAssessment: output.slice(0, 2000),
		architecturalAssessment: "",
		knowledgeUpdates: [],
	};
}

function fallbackUserTestReport(
	output: string,
	reportId: string,
	milestoneId: string,
	round: number,
): UserTestingReport {
	return {
		id: reportId,
		milestoneId,
		round,
		timestamp: Date.now(),
		assertionResults: [],
		appStarts: true,
		e2eResults: [output.slice(0, 2000)],
		issuesFound: [],
		knowledgeUpdates: [],
	};
}

// ============================================================================
// YAML parsing is done by the shared yaml-parser module
// ============================================================================

import { parseSimpleYaml } from "./yaml-parser.js";
