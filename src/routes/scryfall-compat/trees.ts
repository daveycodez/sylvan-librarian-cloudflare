// Filter trees for the `/cards/*` lookups that are queries rather than id lookups.
//
// Built BY HAND rather than by running the parser, for two reasons:
//
//   - Cost. `POST /cards/collection` resolves up to 75 identifiers, and parsing 75 queries in the
//     request isolate would spend the free plan's 10ms CPU budget on work whose answer is fixed.
//     These shapes are not user input; they are three known trees with values substituted.
//   - Honesty. `set:lea cn:1` parses `cn` to `collector_number_int`, the NUMERIC column, which
//     silently fails to match "1a", "★" and every other collector number that is not an integer.
//     `=` is the operator that selects the TEXT column, and picking it deliberately here is
//     clearer than relying on the parser to have done so.
//
// The shapes are pinned against the real parser in tests/routes/scryfall-trees.test.ts: a tree
// this file builds must equal the tree `parseQuery` produces for the equivalent query string, or
// the engine is being handed something no query could produce.

import type { FilterValue } from "../../parser";
import { canonicalStringify } from "../../parser";

/** A parser wire node. */
type Node = Record<string, unknown>;

/**
 * Through `canonicalStringify`, the same serializer the parsed path uses.
 *
 * Not cosmetic: it is what lets tests/routes/scryfall-trees.test.ts compare a tree built here
 * against the one `parseWithDirectives` produces for the equivalent query, byte for byte. Two
 * key orders would make that comparison structural and therefore weaker.
 */
function wire(node: Node): string {
	return canonicalStringify(node as unknown as FilterValue);
}

function attribute(column: string, alias: string): Node {
	return { node_type: "CardAttributeNode", kwargs: { attribute_name: column, original_attribute: alias } };
}

/** `<column> = "<value>"` — exact match on a TEXT column. */
function textEquals(column: string, alias: string, value: string): Node {
	return {
		node_type: "CardBinaryOperatorNode",
		kwargs: {
			lhs: attribute(column, alias),
			op: "=",
			rhs: { node_type: "StringValueNode", kwargs: { value } },
		},
	};
}

function and(...operands: Node[]): Node {
	return operands.length === 1 ? (operands[0] as Node) : { node_type: "AndNode", kwargs: { operands } };
}

/** Every card, unfiltered — the `/cards` listing. */
export const TRUE_TREE = wire({ node_type: "TrueNode", kwargs: {} });

/**
 * `/cards/:code/:number(/:lang)` — one printing by set code, collector number and language.
 *
 * `=` on `collector_number`, the TEXT column, not `:` on `collector_number_int`: Scryfall's
 * collector numbers include "1a", "12★" and "A-42", none of which are integers.
 *
 * The language is part of the QUERY, like upstream's SQL filter, defaulting to "en" exactly as
 * Scryfall defaults the URL segment — and the default is EMITTED, never omitted. Foreign printings
 * share a set code and collector number with their English row, so a lang-less lookup would
 * resolve whichever row the engine happened to prefer. That implicit English is also what the
 * collection route's `{set, collector_number}` identifiers depend on: they come through here with
 * the default and must keep doing so.
 *
 * `lang: null` is the one deliberate lang-less tree — the FALLBACK a caller asks for only after
 * the English tree missed. An address no English printing carries still answers on Scryfall
 * (`/cards/hoc/95` is the Dwarvish Arcane Signet, `/cards/pmei/2010-1` the Japanese-only Darksteel
 * Juggernaut, and the collection endpoint finds `{set: hoc, collector_number: 95}` — measured
 * 2026-09-11), and both resolvers here pair the English tree with this one to say the same.
 */
export function setAndCollectorNumber(setCode: string, collectorNumber: string, lang: string | null = "en"): string {
	const clauses = [textEquals("card_set_code", "set", setCode), textEquals("collector_number", "cn", collectorNumber)];
	if (lang !== null) clauses.push(textEquals("card_lang", "lang", lang));
	return wire(and(...clauses));
}

// A collection identifier's `name` HAS NO TREE HERE, deliberately. It was `name="…"`, which is
// the CONTAINMENT operator: `{"name":"Delver of Secrets"}` answered `Literal Delver of Secrets`
// (unk/CU06), because the containment matched it too and the edhrec order this file's caller asks
// for put it first. The identifier is an exact NAME lookup with its own key rule and its own
// ranking, neither of which a filter tree can express — it goes through the engine's
// `collection_card_by_name` instead. See `resolveIdentifiers`.

/** The three stats a FACE prints, by the column the parser names them with. */
const FACE_STAT_COLUMNS: ReadonlySet<string> = new Set([
	"creature_power",
	"creature_toughness",
	"planeswalker_loyalty",
]);

/** Whether `value` holds a `CardAttributeNode` naming a face stat, anywhere under it. */
function namesFaceStat(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(namesFaceStat);
	if (value === null || typeof value !== "object") return false;
	const node = value as Node;
	const kwargs = node.kwargs as Node | undefined;
	if (node.node_type === "CardAttributeNode") return FACE_STAT_COLUMNS.has(String(kwargs?.attribute_name));
	return kwargs !== undefined && Object.values(kwargs).some(namesFaceStat);
}

/**
 * A NEGATED GROUP THAT COMPARES A FACE STAT IS ASKED AS SCRYFALL ANSWERS IT — `-(loy>=1)`.
 *
 * On api.scryfall.com `pow`, `tou` and `loy` are compared over a printing's two faces in SQL's
 * three-valued logic, so `NOT` over one is not the complement: it answers only the printings
 * BOTH of whose faces carry the stat and fail the comparison. `t:planeswalker -(loy>=1)` is a 404
 * where `t:planeswalker loy<1` is 4, and `t:creature -(pow>=3)` 39 (2026-10-04; card_engine's
 * `FaceStatCmpFalse` carries the measurements). The engine answers that for a `ScryfallNotNode`,
 * and this is where a `NotNode` becomes one: only when a face stat is compared under it, so every
 * other tree is handed over exactly as the parser built it.
 *
 * COMPAT SURFACE ONLY. `/search` keeps the upstream `NotNode`, which is the complement, as
 * upstream's SQL answers it. (A negated LEAF never gets here: `-pow>=3` is Scryfall's silent
 * tautology, and the term policy has already answered it.)
 *
 * COST: one walk of the tree, which stops at the first `NotNode`-free subtree it can — a tree
 * with no `NotNode` is returned as the same object.
 */
export function scryfallNegations<T>(tree: T): T {
	if (Array.isArray(tree)) {
		let out: unknown[] | null = null;
		for (let i = 0; i < tree.length; i++) {
			const next = scryfallNegations(tree[i]);
			if (next === tree[i]) continue;
			out ??= [...tree];
			out[i] = next;
		}
		return (out ?? tree) as T;
	}
	if (tree === null || typeof tree !== "object") return tree;
	const node = tree as unknown as Node;
	const kwargs = node.kwargs;
	if (kwargs === null || typeof kwargs !== "object") return tree;
	// Copied only once something under it changed: most queries negate no group, and this walks them all.
	let nextKwargs: Node | null = null;
	for (const key of Object.keys(kwargs)) {
		const value = (kwargs as Node)[key];
		if (typeof value !== "object") continue; // an operator or a column name
		const next = scryfallNegations(value);
		if (next === value) continue;
		nextKwargs ??= { ...(kwargs as Node) };
		nextKwargs[key] = next;
	}
	const renamed = node.node_type === "NotNode" && namesFaceStat(node);
	if (nextKwargs === null && !renamed) return tree;
	return {
		...node,
		node_type: renamed ? "ScryfallNotNode" : node.node_type,
		kwargs: nextKwargs ?? kwargs,
	} as T;
}
