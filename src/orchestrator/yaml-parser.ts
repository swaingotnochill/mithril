/**
 * YAML parser for structured LLM output blocks.
 *
 * Delegates to the `yaml` package for correct parsing of all YAML
 * features (multiline |, nested objects, arrays, etc.).
 *
 * Used by planning-parser, validation-parser, and any code that
 * extracts ```plan / ```scrutiny / ```usertest blocks from LLM output.
 */

import { parse as yamlParse } from "yaml";

/**
 * Parse a YAML string into a JS object.
 * Returns null on parse failure instead of throwing.
 */
export function parseSimpleYaml(yamlString: string): any | null {
	try {
		const result = yamlParse(yamlString);
		return result ?? null;
	} catch {
		return null;
	}
}
