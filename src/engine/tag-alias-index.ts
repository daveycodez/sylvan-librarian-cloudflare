// The index a publisher adds to a tag alias value (tag-aliases.ts), so that an isolate's first tag
// search searches a sorted text instead of building dictionaries of every alias.
//
// ONE KV VALUE, READ BY OLD AND NEW WORKERS. The value stays the JSON object it always was, with two
// members added at its end:
//
//   {"art":{…},…,"oracle_fold_guard":[],"index_v1":{…},"index_seal":"0000073693-<sha-256>"}
//
// A Worker from before the index parses the object and never looks at them. This one goes from the
// seal, whose length is fixed, straight to the index, and reads the tables before it only to list
// them or when there is no index it can use.
//
// THE SEAL is the SHA-256 of every byte before it. A publisher seals a value only after resolving
// every spelling through it and getting what the tables say (encodeTagAliases), so a value whose
// seal holds is the value that was checked: nothing cut short, edited or half-written passes for it.
// An index of another version has another name, and is no index to this reader. CHANGE THE NAME
// (INDEX_MEMBER) WITH ANY CHANGE TO WHAT THE ROWS MEAN.
//
// THE ROWS, per dump, sorted, each ended by a comma:
//
//   <folded spelling>:<slug>,                     one tag's alias or slug, its hyphens removed
//   <folded spelling>:|<alias>><slug>|…,          aliases of different tags that read the same
//
// The second kind keeps the exact spelling's precedence: `a-b` and `ab` may be aliases of two tags,
// and then only those exact spellings find them. The builder lists such spellings as fold groups,
// which are answered before the rows are asked, so real dumps have had none.

import { foldTag, type TagAliasMap } from "../parser/card-query-nodes";

const INDEX_MEMBER = ',"index_v1":';
const SEAL_MEMBER = ',"index_seal":"';
const START_DIGITS = 10;
const SEAL_BYTES = SEAL_MEMBER.length + START_DIGITS + "-".length + 64 + '"}'.length;
const SEAL = new RegExp(`^${SEAL_MEMBER}(\\d{${START_DIGITS}})-([0-9a-f]{64})"}$`);

/** What the rows are cut at. A spelling with one of these in it cannot be a row. */
const SEPARATORS = /[,:|>]/;

export interface TagAliasIndexTable {
	/** How many aliases the map has. */
	size: number;
	rows: string;
}

/** The index's JSON. The fold groups are the value's own, again. */
export interface TagAliasIndex {
	oracle: TagAliasIndexTable;
	art: TagAliasIndexTable;
	oracle_fold_groups: Record<string, readonly string[]>;
	art_fold_groups: Record<string, readonly string[]>;
}

/** The rows of one dump's aliases, or null when a spelling holds a separator. */
export function tagAliasRows(aliases: TagAliasMap): string | null {
	/** Folded spelling -> the tags it may mean, each with the aliases that say so. */
	const owners = new Map<string, Map<string, string[]>>();
	const own = (spelling: string, slug: string): string[] => {
		const folded = foldTag(spelling);
		let slugs = owners.get(folded);
		if (slugs === undefined) {
			slugs = new Map();
			owners.set(folded, slugs);
		}
		let spelled = slugs.get(slug);
		if (spelled === undefined) {
			spelled = [];
			slugs.set(slug, spelled);
		}
		return spelled;
	};
	const slugs = [...aliases.values()];
	let i = 0;
	for (const alias of aliases.keys()) {
		const slug = slugs[i++] as string;
		if (SEPARATORS.test(alias) || SEPARATORS.test(slug)) return null;
		own(alias, slug).push(alias);
		own(slug, slug);
	}
	let rows = "";
	for (const folded of [...owners.keys()].sort()) {
		const claims = [...(owners.get(folded) as Map<string, string[]>)];
		if (claims.length === 1) {
			rows += `${folded}:${(claims[0] as [string, string[]])[0]},`;
			continue;
		}
		const exact = claims.flatMap(([slug, spelled]) => spelled.map((alias) => `|${alias}>${slug}`));
		// Slugs alone that read the same are neither's, as a spelling nobody has.
		if (exact.length > 0) rows += `${folded}:${exact.join("")},`;
	}
	return rows;
}

/**
 * The tag a slugified spelling is an alias of: exactly, else with its punctuation ignored. Undefined
 * for a spelling the rows do not have, and for one that several tags share and none has exactly.
 *
 * A binary search in the text itself: about twelve probes, and nothing built beforehand.
 */
export function findTagAlias(rows: string, slug: string): string | undefined {
	const wanted = foldTag(slug);
	let from = 0;
	let to = rows.length;
	while (from < to) {
		const middle = (from + to) >>> 1;
		// `lastIndexOf` takes a place before the text for its first character. With start <= middle <= end,
		// every probe narrows the search, whatever the text.
		const start = middle === 0 ? 0 : rows.lastIndexOf(",", middle - 1) + 1;
		const end = rows.indexOf(",", middle);
		if (end === -1) return undefined;
		const colon = rows.indexOf(":", start);
		const folded = rows.slice(start, colon);
		if (folded < wanted) {
			from = end + 1;
		} else if (folded > wanted) {
			to = start;
		} else {
			const found = rows.slice(colon + 1, end);
			if (!found.startsWith("|")) return found;
			const exact = `|${slug}>`;
			const at = found.indexOf(exact);
			return at === -1 ? undefined : found.slice(at + exact.length).split("|", 1)[0];
		}
	}
	return undefined;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** `json`, an alias value without an index, with `index` added and sealed. */
export async function sealTagAliasIndex(json: string, index: TagAliasIndex): Promise<Uint8Array> {
	const encoder = new TextEncoder();
	const tables = json.trimEnd().slice(0, -"}".length);
	const start = String(encoder.encode(tables).byteLength).padStart(START_DIGITS, "0");
	const body = tables + INDEX_MEMBER + JSON.stringify(index);
	return encoder.encode(`${body}${SEAL_MEMBER}${start}-${await sha256Hex(encoder.encode(body))}"}`);
}

/**
 * The index of a published value. Null for a value that carries none this reader knows: one from
 * before the index, or an index of another version. Throws when the value has a seal and is not what
 * was sealed, or its index is not in this version's shape.
 */
export async function openTagAliasIndex(value: Uint8Array): Promise<TagAliasIndex | null> {
	const decoder = new TextDecoder();
	const body = value.subarray(0, -SEAL_BYTES);
	const seal = SEAL.exec(decoder.decode(value.subarray(-SEAL_BYTES)));
	if (seal === null) return null;
	if ((await sha256Hex(body)) !== seal[2]) throw new Error("the value is not the one that was sealed");
	const index = decoder.decode(body.subarray(Number(seal[1])));
	if (!index.startsWith(INDEX_MEMBER)) return null;
	const parsed = JSON.parse(index.slice(INDEX_MEMBER.length)) as TagAliasIndex;
	for (const table of [parsed.oracle, parsed.art]) {
		if (
			!Number.isInteger(table.size) ||
			typeof table.rows !== "string" ||
			(table.rows !== "" && !table.rows.endsWith(","))
		)
			throw new Error("the index is not in the shape this reader knows");
	}
	return parsed;
}

/** A value's JSON without its index: what sealTagAliasIndex takes. */
export function withoutTagAliasIndex(json: string): string {
	const { index_v1, index_seal, ...tables } = JSON.parse(json) as Record<string, unknown>;
	return index_v1 === undefined && index_seal === undefined ? json : JSON.stringify(tables);
}
