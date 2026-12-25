/**
 * Canonical JSON serialization for the engine wire tree.
 *
 * Byte-compatible with Python's
 *   json.dumps(tree, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
 * including Python's int-vs-float rendering (2 vs 2.0), which PyNumber preserves.
 */

import type { FilterValue } from "./nodes";
import { PyNumber } from "./pystr";

/**
 * Each level is a concatenation of its children, which V8 keeps as a rope and writes out ONCE, when
 * something first reads the characters — so the cost stays linear in nesting depth, and an arithmetic
 * chain nests one level per operator. (Joining an array per level re-copied the subtree every time:
 * ~31ms for a 1,600-term chain of 200KB.)
 */
export function canonicalStringify(value: FilterValue): string {
	// JSON.stringify's string escaping matches Python json.dumps(ensure_ascii=False)
	// for all well-formed strings (control chars via \b\t\n\f\r/\u00XX, " and \).
	if (typeof value === "string") return JSON.stringify(value);
	if (value instanceof PyNumber) return value.toString();
	let out = "";
	if (Array.isArray(value)) {
		for (const item of value) out += out === "" ? canonicalStringify(item) : `,${canonicalStringify(item)}`;
		return `[${out}]`;
	}
	const record = value as unknown as Record<string, FilterValue>;
	for (const key of Object.keys(record).sort()) {
		const member = `${JSON.stringify(key)}:${canonicalStringify(record[key] as FilterValue)}`;
		out += out === "" ? member : `,${member}`;
	}
	return `{${out}}`;
}
