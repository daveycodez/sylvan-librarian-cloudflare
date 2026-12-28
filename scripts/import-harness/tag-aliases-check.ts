// What the harness checks about the tag alias value (src/engine/tag-aliases.ts) once the run is done.
//
//   1. PUBLISHED under the build's family key, with its real size in the metadata the byte guard sums,
//      and with an index a Worker uses (src/engine/tag-alias-index.ts).
//   2. IT HOLDS what the dumps the import read say, worked out here from their records and not from the
//      value: every alias of one tag, every spelling tags share with exactly the tags that share it, and
//      nothing else. Every spelling answers so through the index and, in the same value, through the
//      tables a Worker from before the index reads.
//   3. BOTH PUBLISHERS AGREE, byte for byte: the native builder's `tag-aliases.json`, encoded as the
//      seeders encode it, is the nightly's value.
//
// Runs before the card-names check, which deletes the native build dir when it is done.

import { formatManifestKey } from "../../src/engine/store-kv";
import { hasTagAliasIndex, parseTagAliasTables, readTagAliasValue, tagAliasesKey } from "../../src/engine/tag-aliases";
import type { StoreManifest } from "../../src/engine/types";
import { spellTags } from "../../src/parser/card-query-nodes";
import { tagAliasesFromBuildDir } from "../tag-aliases-build";
import type { Corpus } from "./corpus";
import type { FakeKV } from "./storage";

export interface TagAliasesCheck {
	ok: boolean;
	lines: string[];
}

/** What one tag dump says, spelled as a search spells a tag: lowercase, with hyphens for the rest. */
interface DumpSpellings {
	/** Every slug and alias, as written and without its hyphens -> the tags that own it, sorted. */
	owners: Map<string, string[]>;
	/** Each alias one tag has, and that is no tag's slug -> its tag. */
	aliases: Map<string, string>;
	/** The spellings without hyphens that several tags own -> those tags, sorted. */
	shared: Map<string, string[]>;
}

function spellingsOfDump(dump: Uint8Array): DumpSpellings {
	const tags = new TextDecoder()
		.decode(dump)
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as { slug: string; aliases: string[] })
		.map(({ slug, aliases }) => ({ slug, aliases: aliases.map((a) => a.toLowerCase().replace(/[^a-z0-9]+/g, "-")) }));
	const slugs = new Set(tags.map(({ slug }) => slug));
	const claims = new Map<string, Set<string>>();
	const folded = new Map<string, Set<string>>();
	const claim = (of: Map<string, Set<string>>, spelling: string, slug: string) =>
		of.set(spelling, (of.get(spelling) ?? new Set()).add(slug));
	for (const { slug, aliases } of tags) {
		for (const alias of aliases) claim(claims, alias, slug);
		for (const spelling of [slug, ...aliases]) claim(folded, spelling.replaceAll("-", ""), slug);
	}
	const ownersOf = (spelling: string) => [...(folded.get(spelling.replaceAll("-", "")) ?? [])].sort();
	return {
		owners: new Map([...slugs, ...claims.keys(), ...folded.keys()].map((spelling) => [spelling, ownersOf(spelling)])),
		aliases: new Map(
			[...claims]
				.filter(([alias, of]) => of.size === 1 && !slugs.has(alias))
				.map(([alias, of]) => [alias, [...of][0] as string]),
		),
		shared: new Map([...folded].filter(([, of]) => of.size > 1).map(([spelling]) => [spelling, ownersOf(spelling)])),
	};
}

/** The first entry two maps do not hold alike, or null. */
function difference(want: ReadonlyMap<string, unknown>, got: ReadonlyMap<string, unknown>): string | null {
	for (const key of new Set([...want.keys(), ...got.keys()])) {
		const [is, was] = [JSON.stringify(got.get(key)), JSON.stringify(want.get(key))];
		if (is !== was) return `"${key}" is ${is}, and ${was} in the dump`;
	}
	return null;
}

export async function checkTagAliases(kv: FakeKV, corpus: Corpus, nativeDir: string | null): Promise<TagAliasesCheck> {
	const lines: string[] = [];
	const fail = (why: string): TagAliasesCheck => ({ ok: false, lines: [...lines, `FAILED: ${why}`] });

	const manifest = (await kv.get(formatManifestKey(), "json")) as StoreManifest | null;
	if (!manifest) return fail("no manifest was published");
	const key = tagAliasesKey(manifest.format_version as number, String(manifest.built_at));
	const stored = (await kv.get(key, "arrayBuffer")) as ArrayBuffer | null;
	if (!stored) return fail(`${key} was not published`);
	const value = new Uint8Array(stored);
	const listed = (await kv.list({ prefix: key })).keys.find((k) => k.name === key)?.metadata as { b?: number } | null;
	if (listed?.b !== value.byteLength)
		return fail(`${key} is ${value.byteLength} bytes, its metadata says ${listed?.b}`);

	const tables = await readTagAliasValue(value);
	if (!hasTagAliasIndex(tables)) return fail(`${key} carries no index a Worker can use`);
	const legacy = parseTagAliasTables(new TextDecoder().decode(value));
	const readers = { index: tables, "older Worker": legacy };
	let asked = 0;
	for (const kind of ["oracle", "art"] as const) {
		const want = spellingsOfDump(corpus.dumps[`${kind}_tags`] as Uint8Array);
		if (want.aliases.size < 10 || want.shared.size === 0) {
			return fail(`the ${kind} dump has ${want.aliases.size} aliases, ${want.shared.size} shared: it proves nothing`);
		}
		const spelled = { oracle: [], art: [], [kind]: [...want.owners.keys()] };
		for (const [reader, of] of Object.entries(readers)) {
			const aliases = new Map([...of[kind].keys()].map((alias) => [alias, of[kind].get(alias)]));
			const wrong =
				(of[kind].size === want.aliases.size ? null : `counts ${of[kind].size} aliases, not ${want.aliases.size}`) ??
				difference(want.aliases, aliases) ??
				difference(want.shared, of.foldGroups?.[kind] ?? new Map()) ??
				difference(want.owners, spellTags(spelled, of)[kind]);
			if (wrong) return fail(`${kind} tags as the ${reader} reads them: ${wrong}`);
			asked += want.owners.size;
		}
	}
	lines.push(
		`tag aliases: ${tables.oracle.size} oracle + ${tables.art.size} art published under ${key}, ${value.byteLength} ` +
			`bytes with their index; ${asked} lookups through it and through the tables answer what the dumps say`,
	);

	if (nativeDir === null) return { ok: true, lines };
	const native = await tagAliasesFromBuildDir(nativeDir);
	if (!Buffer.from(native.bytes).equals(Buffer.from(value))) {
		return fail(
			`the native builder's value (${native.bytes.byteLength} bytes) is not the nightly's (${value.byteLength})`,
		);
	}
	lines.push("tag aliases: the native builder's sidecar encodes to the nightly's value, byte for byte");
	return { ok: true, lines };
}
