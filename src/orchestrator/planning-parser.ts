/**
 * Planning parser — extracts ValidationContract, Features, and Milestones
 * from the orchestrator's planning output.
 *
 * The orchestrator agent is prompted to produce a YAML block at the end
 * of its planning output. This module parses that YAML into structured
 * objects that the implementation phase can use.
 *
 * Why YAML, not free-form?
 * - The LLM is more reliable with structured output when given a schema
 * - YAML is easier for LLMs to produce than JSON (no quoting issues)
 * - We validate the parsed output and fall back gracefully
 */

import { parseSimpleYaml } from "./yaml-parser.js";
import type {
	ValidationContract,
	ValidationAssertion,
	Feature,
	Milestone,
} from "../types.js";

// ============================================================================
// Planning prompt — tells the LLM what structured output to produce
// ============================================================================

export const PLANNING_PROMPT_SUFFIX = `

After your analysis, produce a YAML plan block wrapped in \`\`\`plan markers.
This is the machine-readable contract that drives implementation.

\`\`\`plan
contract:
  id: vc-<name>
  description: <what correct looks like for this mission>
  assertions:
    - id: <ASSERTION-ID>
      type: behavior | static_analysis | integration
      description: <what to verify>
      expected_output: <what success looks like>

features:
  - id: <feature-id>
    name: <short name>
    description: <what to implement>
    claim_assertions:
      - <ASSERTION-ID>
    milestone_id: <milestone-id>

milestones:
  - id: <milestone-id>
    name: <short name>
    description: <what this milestone delivers>
    feature_ids:
      - <feature-id>

worker_guidelines: |
  <test-first rules, commit conventions, scope rules>
\`\`\`

Rules:
- Every assertion must be claimed by at least one feature
- Every feature must claim at least one assertion
- Features should be small and focused — one concern each
- Milestones group features that should be validated together
- Write assertions BEFORE features (prevents testing bias)
- Use kebab-case for all IDs (e.g., "auth-login", "VAL-AUTH-001")
`;

// ============================================================================
// Parser
// ============================================================================

interface ParsedPlan {
	contract: {
		id: string;
		description: string;
		assertions: Array<{
			id: string;
			type: string;
			description: string;
			expected_output?: string;
		}>;
	};
	features: Array<{
		id: string;
		name: string;
		description: string;
		claim_assertions: string[];
		milestone_id: string;
	}>;
	milestones: Array<{
		id: string;
		name: string;
		description: string;
		feature_ids: string[];
	}>;
	worker_guidelines?: string;
}

/**
 * Parse the planning output from the orchestrator.
 *
 * Extracts the YAML plan block and converts it into structured objects.
 * Falls back to empty structures if parsing fails — the markdown still
 * contains the plan for humans to read.
 */
export function parsePlanningOutput(planningMarkdown: string): {
	contract: ValidationContract;
	features: Feature[];
	milestones: Milestone[];
	workerGuidelines: string;
} {
	// Extract the plan block
	const planMatch = planningMarkdown.match(/```plan\s*\n([\s\S]*?)```/);
	if (!planMatch) {
		return fallbackPlan(planningMarkdown);
	}

	const planYaml = planMatch[1];
	const parsed = parseSimpleYaml(planYaml);

	if (!parsed) {
		return fallbackPlan(planningMarkdown);
	}

	// Build ValidationContract
	const assertions: ValidationAssertion[] = (parsed.contract?.assertions ?? []).map((a: any) => ({
		id: String(a.id ?? `VAL-${Date.now()}`),
		type: (["behavior", "static_analysis", "integration", "test", "architectural"].includes(a.type)
			? a.type
			: "behavior") as ValidationAssertion["type"],
		description: String(a.description ?? ""),
		expectedOutput: a.expected_output ? String(a.expected_output) : undefined,
		status: "pending" as const,
		fulfilledByFeatures: [],
	}));

	const contract: ValidationContract = {
		id: String(parsed.contract?.id ?? `vc-${Date.now()}`),
		description: String(parsed.contract?.description ?? ""),
		assertions,
		createdAt: Date.now(),
	};

	// Build Features
	const features: Feature[] = (parsed.features ?? []).map((f: any) => ({
		id: String(f.id ?? `f-${Date.now()}`),
		name: String(f.name ?? "Unnamed feature"),
		description: String(f.description ?? ""),
		claimAssertions: Array.isArray(f.claim_assertions) ? f.claim_assertions.map(String) : [],
		status: "pending" as const,
		milestoneId: String(f.milestone_id ?? ""),
	}));

	// Build Milestones
	const milestones: Milestone[] = (parsed.milestones ?? []).map((m: any) => ({
		id: String(m.id ?? `m-${Date.now()}`),
		name: String(m.name ?? "Unnamed milestone"),
		description: String(m.description ?? ""),
		featureIds: Array.isArray(m.feature_ids) ? m.feature_ids.map(String) : [],
		status: "pending" as const,
		validationRounds: 0,
	}));

	const workerGuidelines = String(parsed.worker_guidelines ?? "");

	return { contract, features, milestones, workerGuidelines };
}

/**
 * Fallback when YAML parsing fails — empty structures with the markdown preserved.
 */
function fallbackPlan(markdown: string): {
	contract: ValidationContract;
	features: Feature[];
	milestones: Milestone[];
	workerGuidelines: string;
} {
	return {
		contract: {
			id: `vc-${Date.now()}`,
			description: "Plan could not be parsed from LLM output — see markdown",
			assertions: [],
			createdAt: Date.now(),
		},
		features: [],
		milestones: [],
		workerGuidelines: "",
	};
}

// ============================================================================
// Simple YAML parser (no dependency needed)
// ============================================================================

// YAML parsing is done by the shared yaml-parser module
