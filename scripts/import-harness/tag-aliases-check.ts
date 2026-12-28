// What the harness checks about the tag alias value (src/engine/tag-aliases.ts) once the run is done.
//
//   1. PUBLISHED under the build's family key, with its real size in the metadata the byte guard sums,
//      and with an index a Worker uses (src/engine/tag-alias-index.ts).
//   2. IT RESOLVES what the corpus spells (corpus.ts gives some tags aliases), and a Worker from before
//      the index reads the same tables in the same value.
//   3. BOTH PUBLISHERS AGREE, byte for byte: the native builder's `tag-aliases.json`, encoded as the
//      seeders encode it, is the nightly's value.
//
// Runs before the card-names check, which deletes the native build dir when it is done.

import { formatManifestKey } from "../../src/engine/store-kv";
import { hasTagAliasIndex, parseTagAliasTables, readTagAliasValue, tagAliasesKey } from "../../src/engine/tag-aliases";
import type { StoreManifest } from "../../src/engine/types";
import { spellTags } from "../../src/parser/card-query-nodes";
import { tagAliasesFromBuildDir } from "../tag-aliases-build";
import { aliasesOfTag } from "./corpus";
import type { FakeKV } from "./storage";

export interface TagAliasesCheck {
	ok: boolean;
	lines: string[];
}

export async function checkTagAliases(kv: FakeKV, nativeDir: string | null): Promise<TagAliasesCheck> {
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
	if (tables.oracle.size < 10 || tables.art.size < 10) {
		return fail(`${tables.oracle.size} oracle and ${tables.art.size} art aliases: the check proves nothing`);
	}
	let asked = 0;
	for (const kind of ["oracle", "art"] as const) {
		for (const slug of new Set(legacy[kind].values())) {
			for (const alias of aliasesOfTag(slug, 2)) {
				const typed = alias.toLowerCase().replaceAll(" ", "-");
				for (const spelling of [typed, typed.replaceAll("-", ""), slug, slug.replaceAll("-", "")]) {
					const slugs = { oracle: [], art: [], [kind]: [spelling] };
					for (const [reader, of] of Object.entries({ index: tables, "older Worker": legacy })) {
						const to = spellTags(slugs, of)[kind].get(spelling);
						if (to?.join() !== slug) return fail(`the ${reader} resolves ${kind} ${spelling} to ${to}, not ${slug}`);
						asked++;
					}
				}
			}
		}
		const shared = spellTags({ oracle: [], art: [], [kind]: ["shared-spelling"] }, tables)[kind].get("shared-spelling");
		if ((shared?.length ?? 0) < 2) return fail(`${kind}: the spelling two tags share answers ${shared}`);
	}
	lines.push(
		`tag aliases: ${tables.oracle.size} oracle + ${tables.art.size} art published under ${key}, ${value.byteLength} ` +
			`bytes with their index; ${asked} lookups through it and through the tables answer the corpus's tags`,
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
