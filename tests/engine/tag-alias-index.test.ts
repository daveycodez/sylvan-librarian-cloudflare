// The index in a published alias value (src/engine/tag-alias-index.ts) answers what the value's tables
// answer, and nothing else passes for one. The only symptom of a wrong index is a tag spelling that
// quietly finds other cards, or none, so every spelling is compared and every broken value is tried.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tagAliasesFromBuildDir } from "../../scripts/tag-aliases-build";
import { edgeCacheUrl } from "../../src/engine/edge-cache";
import {
	findTagAlias,
	openTagAliasIndex,
	sealTagAliasIndex,
	type TagAliasIndex,
	tagAliasRows,
} from "../../src/engine/tag-alias-index";
import {
	encodeTagAliases,
	forgetLiveTagAliases,
	hasTagAliasIndex,
	liveTagAliases,
	parseTagAliasTables,
	readTagAliasValue,
	tagAliasesEdgeUrl,
	tagAliasesKey,
	writeTagAliases,
} from "../../src/engine/tag-aliases";
import { checkTagSpellings } from "../../src/engine/tag-check";
import type { Env } from "../../src/engine/types";
import { parseScryfallQuery } from "../../src/parser";
import { slugifyTag, spellTags, type TagAliasTables } from "../../src/parser/card-query-nodes";
import { FakeKV } from "../routes/harness";

const FIXTURE = readFileSync(`${import.meta.dir}/../fixtures/tag-aliases.json`, "utf8");
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytesOf = (value: string) => new TextEncoder().encode(value);
const KINDS = ["oracle", "art"] as const;

type Slugs = Record<string, string>;
type Groups = Record<string, string[]>;
/** The builder's JSON for these tables. */
const aliasJson = (oracle: Slugs, art: Slugs = {}, oracle_fold_groups: Groups = {}, art_fold_groups: Groups = {}) =>
	JSON.stringify({
		oracle,
		art,
		oracle_fold_guard: [],
		art_fold_guard: [],
		oracle_fold_groups,
		art_fold_groups,
	});

/** Every spelling of either dump the tables name, asked of both: as listed, run together, cut anywhere, and misspelled. */
function spellingsOf(tables: TagAliasTables): string[] {
	const named = KINDS.flatMap((kind) => [
		...tables[kind].keys(),
		...tables[kind].values(),
		...[...(tables.foldGroups?.[kind] ?? [])].flat(2),
	]);
	const out = new Set(["", "-", "a", "zzzz", "constructor", "__proto__", "toString", "no-such-tag", "0", "~"]);
	for (const s of named) {
		const folded = s.replaceAll("-", "");
		const half = folded.length >> 1;
		for (const v of [
			s,
			folded,
			s.replaceAll("-", "--"),
			`${folded.slice(0, half)}-${folded.slice(half)}`,
			folded.split("").join("-"),
			`${s}s`,
			s.slice(0, -1),
			s.slice(1),
		])
			out.add(v);
	}
	return [...out];
}

function expectSameAnswers(got: TagAliasTables, want: TagAliasTables): number {
	const spellings = spellingsOf(want);
	const slugs = { oracle: spellings, art: spellings };
	const [a, b] = [spellTags(slugs, got), spellTags(slugs, want)];
	for (const kind of KINDS) {
		expect([...a[kind]]).toEqual([...b[kind]].map(([slug, to]) => [slug, [...to]]));
		expect(got[kind].size).toBe(want[kind].size);
		expect([...got[kind].keys()]).toEqual([...want[kind].keys()]);
		expect([...got[kind].values()]).toEqual([...want[kind].values()]);
	}
	return spellings.length * 2;
}

/** A value whose index was used, against the tables it was made from. */
async function indexed(json: string): Promise<TagAliasTables> {
	const encoded = await encodeTagAliases(json);
	expect(encoded.indexed).toBe(true);
	const tables = await readTagAliasValue(encoded.bytes);
	expect(hasTagAliasIndex(tables)).toBe(true);
	return tables;
}

let warned: ReturnType<typeof spyOn>;
beforeEach(() => {
	forgetLiveTagAliases();
	warned = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
	forgetLiveTagAliases();
	warned.mockRestore();
});

describe("the index answers as the tables do", () => {
	test("for every spelling of a real map", async () => {
		const asked = expectSameAnswers(await indexed(FIXTURE), parseTagAliasTables(FIXTURE));
		expect(asked).toBeGreaterThan(30_000);
	});

	test("through the parser, as a searcher types it", async () => {
		const tables = parseTagAliasTables(FIXTURE);
		const index = await indexed(FIXTURE);
		for (const q of [
			"otag:board-wipe",
			'otag:"Wrath of God"',
			"otag:wrath_of_god or -otag:mana-rock",
			"art:blackbeard",
			"-art:black-beard t:elf",
			'art:"Open Mouth"',
			"art:éclair",
			"otag:ramp",
			"is:fetchland",
			'otag:"!!!"',
		])
			expect({ q, tree: parseScryfallQuery(q, index) }).toEqual({ q, tree: parseScryfallQuery(q, tables) });
	});

	test("an exact alias goes before one that only reads the same", async () => {
		const json = aliasJson({ "a-b": "x-y", ab: "z", "c-d": "xy", "e-f": "gh", "g-h": "gh", same: "sa-me" });
		const tables = await indexed(json);
		const answers = ["a-b", "ab", "a--b", "x-y", "xy", "x-y-", "g-h", "g--h", "gh", "s-ame"].map((slug) => [
			slug,
			tables.oracle.resolve?.(slug),
		]);
		expect(Object.fromEntries(answers)).toEqual({
			"a-b": "x-y",
			ab: "z",
			// Two tags' spelling, exactly neither's.
			"a--b": undefined,
			"x-y": undefined,
			xy: undefined,
			"x-y-": undefined,
			"g-h": "gh",
			"g--h": "gh",
			gh: "gh",
			"s-ame": "sa-me",
		});
		expectSameAnswers(tables, parseTagAliasTables(json));
	});

	test("a spelling several tags share is all of them, before any row is asked", async () => {
		const json = aliasJson({}, { "b-b": "teach" }, {}, { bb: ["b-b-c", "teach"] });
		const tables = await indexed(json);
		expect(spellTags({ oracle: ["bb"], art: ["bb", "b-b"] }, tables)).toEqual({
			oracle: new Map([["bb", ["bb"]]]),
			art: new Map([
				["bb", ["b-b-c", "teach"]],
				["b-b", ["b-b-c", "teach"]],
			]),
		});
	});

	test("in any script, for numbers, and for names every object has", async () => {
		const awkward: Slugs = {
			"8472": "species-8472",
			"10": "ten",
			"9": "nine",
			été: "sum-mer",
			"稲-妻": "light-ning",
			"\u{1F409}": "dra-gon",
			"\uFF5E": "wave",
			constructor: "build-er",
			'quo"te': "back\\slash",
			"line\nbreak": "after-it",
			"tab\tbed": "ta-bs",
			"-": "lone-hyphen",
		};
		for (const json of [aliasJson(awkward), aliasJson({}, awkward), aliasJson(awkward).replace('"9"', '"__proto__"')])
			expectSameAnswers(await indexed(json), parseTagAliasTables(json));
	});

	test("for maps of nothing and of one", async () => {
		for (const json of [aliasJson({}), aliasJson({ a: "b" }), aliasJson({}, { "a-a": "a-a-a" })])
			expectSameAnswers(await indexed(json), parseTagAliasTables(json));
	});

	test("for made-up maps of short spellings, where most of them collide", async () => {
		let seed = 7;
		const random = (n: number) => {
			seed = (seed * 48271) % 2147483647;
			return seed % n;
		};
		const word = () => Array.from({ length: 1 + random(4) }, () => "ab-0é"[random(5)]).join("");
		for (let round = 0; round < 150; round++) {
			const table = () => Object.fromEntries(Array.from({ length: random(14) }, () => [word(), word()]));
			const groups = () => (random(3) ? {} : { [word().replaceAll("-", "")]: [word(), word()] });
			const json = aliasJson(table(), table(), groups(), groups());
			expectSameAnswers(await indexed(json), parseTagAliasTables(json));
		}
	});
});

describe("a value every Worker can read", () => {
	test("one from before the index finds its tables where they were, byte for byte", async () => {
		const { bytes } = await encodeTagAliases(FIXTURE);
		expect(text(bytes).startsWith(FIXTURE.trimEnd().slice(0, -1))).toBe(true);
		expectSameAnswers(parseTagAliasTables(text(bytes)), parseTagAliasTables(FIXTURE));
	});

	test("a value without an index is read from its tables, without a word", async () => {
		const tables = await readTagAliasValue(bytesOf(FIXTURE));
		expect(hasTagAliasIndex(tables)).toBe(false);
		expectSameAnswers(tables, parseTagAliasTables(FIXTURE));
		expect(warned).not.toHaveBeenCalled();
	});

	test("so is one from before the fold groups, whose fallback stays off", async () => {
		const old = '{"oracle":{"boardwipe":"sweeper"},"art":{}}';
		const { bytes, indexed } = await encodeTagAliases(old);
		expect({ value: text(bytes), indexed }).toEqual({ value: old, indexed: false });
		const spelled = spellTags({ oracle: ["board-wipe", "boardwipe"], art: [] }, await readTagAliasValue(bytes));
		expect(spelled.oracle).toEqual(
			new Map([
				["board-wipe", ["board-wipe"]],
				["boardwipe", ["sweeper"]],
			]),
		);
	});

	test("encoding a value again replaces its index", async () => {
		const once = await encodeTagAliases(FIXTURE);
		const twice = await encodeTagAliases(text(once.bytes));
		expect(twice.indexed).toBe(true);
		expect(text(twice.bytes).split('"index_v1"')).toHaveLength(2);
		expectSameAnswers(await readTagAliasValue(twice.bytes), parseTagAliasTables(FIXTURE));
	});
});

describe("nothing else passes for an index", () => {
	const SMALL = aliasJson({ "a-b": "x-y", cd: "z" }, { flames: "fire" }, {}, { bb: ["b-b", "teach"] });
	const index = (rows: string): TagAliasIndex => ({
		oracle: { size: 2, rows },
		art: { size: 1, rows: "fire:fire,flames:fire," },
		oracle_fold_groups: {},
		art_fold_groups: { bb: ["b-b", "teach"] },
	});

	test("a value cut short anywhere is refused", async () => {
		const { bytes } = await encodeTagAliases(SMALL);
		for (let length = 0; length < bytes.length; length++)
			await expect(readTagAliasValue(bytes.slice(0, length))).rejects.toThrow();
	});

	test("a value with any byte changed is not read through its index", async () => {
		const { bytes } = await encodeTagAliases(SMALL);
		for (let at = 0; at < bytes.length; at++) {
			const changed = bytes.slice();
			changed[at] = (bytes[at] as number) ^ 1;
			const tables = await readTagAliasValue(changed).catch(() => null);
			expect({ at, indexed: tables !== null && hasTagAliasIndex(tables) }).toEqual({ at, indexed: false });
		}
	});

	test("a changed index is reported, and the tables answer", async () => {
		const { bytes } = await encodeTagAliases(SMALL);
		const changed = bytesOf(text(bytes).replace("ab:x-y,", "ab:x-z,"));
		await expect(openTagAliasIndex(changed)).rejects.toThrow("sealed");
		expectSameAnswers(await readTagAliasValue(changed), parseTagAliasTables(SMALL));
		expect(warned).toHaveBeenCalledTimes(1);
	});

	test("an index of another version is not read, sealed or not", async () => {
		const wrong = await sealTagAliasIndex(SMALL, index("cd:wrong,"));
		const { createHash } = await import("node:crypto");
		const body = text(wrong).slice(0, -92).replace('"index_v1"', '"index_v2"');
		const start = body.indexOf(',"index_v2"').toString().padStart(10, "0");
		const seal = createHash("sha256").update(body).digest("hex");
		const next = bytesOf(`${body},"index_seal":"${start}-${seal}"}`);
		expect(await openTagAliasIndex(next)).toBeNull();
		expectSameAnswers(await readTagAliasValue(next), parseTagAliasTables(SMALL));
	});

	test("an index without its seal is not read", async () => {
		const unsealed = `${SMALL.slice(0, -1)},"index_v1":${JSON.stringify(index("cd:wrong,"))}}`;
		expectSameAnswers(await readTagAliasValue(bytesOf(unsealed)), parseTagAliasTables(SMALL));
	});

	test("a sealed index of another shape is not used", async () => {
		const { oracle_fold_groups, ...half } = index("cd:z,");
		for (const bad of [half, { ...index(""), oracle: { size: 2 } }, { ...index("cd:z"), art: null }, null, {}]) {
			const value = await sealTagAliasIndex(SMALL, bad as unknown as TagAliasIndex);
			expectSameAnswers(await readTagAliasValue(value), parseTagAliasTables(SMALL));
		}
	});

	test("a map whose spellings the rows cannot hold is published without one", async () => {
		for (const bad of ["a,b", "a:b", "a|b", "a>b"])
			for (const table of [{ [bad]: "c" }, { c: bad }]) {
				const json = aliasJson({ "o-k": "fine" }, table);
				const encoded = await encodeTagAliases(json);
				expect({ value: text(encoded.bytes), indexed: encoded.indexed }).toEqual({ value: json, indexed: false });
				expect(tagAliasRows(new Map(Object.entries(table)))).toBeNull();
			}
	});

	test("a lookup ends whatever the rows are", () => {
		for (const rows of ["", ",", ",,,", "a,", "b:c,a:d,", ":,", "a", "a:b", "::::,"])
			for (const slug of ["", "a", "b", "c", "a:b", ",", "|"]) expect(() => findTagAlias(rows, slug)).not.toThrow();
	});
});

describe("published and served", () => {
	/** A KV that keeps each value's metadata and counts its reads. */
	function kvEnv() {
		const kv = new FakeKV();
		const sizes = new Map<string, unknown>();
		const STORE_KV = {
			get: (key: string, options: { type: string }) => kv.get(key, options),
			put: async (key: string, value: Uint8Array, options: { metadata: unknown }) => {
				kv.put(key, value);
				sizes.set(key, options.metadata);
			},
		};
		return { kv, sizes, env: { STORE_KV } as unknown as Env };
	}
	const build = (built_at: string) => ({ format_version: 5, built_at });

	test("one put, sized as the bytes it is", async () => {
		const { kv, sizes, env } = kvEnv();
		await writeTagAliases(env, 5, "1000", aliasJson({ "é-é": "slug" }));
		const key = tagAliasesKey(5, "1000");
		expect([...kv.values.keys()]).toEqual([key]);
		expect(sizes.get(key)).toEqual({ b: kv.values.get(key)?.byteLength });
	});

	test("the seeders publish the nightly's bytes", async () => {
		const { kv, env } = kvEnv();
		const dir = mkdtempSync(join(tmpdir(), "tag-aliases-"));
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			writeFileSync(join(dir, "tag-aliases.json"), FIXTURE);
			await writeTagAliases(env, 5, "1000", FIXTURE);
			const seeded = await tagAliasesFromBuildDir(dir);
			expect(seeded.indexed).toBe(true);
			expect(Buffer.from(seeded.bytes).equals(kv.values.get(tagAliasesKey(5, "1000")) as Uint8Array)).toBe(true);
		} finally {
			log.mockRestore();
			rmSync(dir, { recursive: true });
		}
	});

	test("each build answers through its own index, for one read each", async () => {
		const { kv, env } = kvEnv();
		await writeTagAliases(env, 5, "1000", aliasJson({ "old-name": "one" }));
		await writeTagAliases(env, 5, "2000", aliasJson({ "old-name": "two", one: "two" }));
		// The build after is not republished yet: tables alone.
		kv.put(tagAliasesKey(5, "3000"), aliasJson({ "old-name": "three" }));
		for (const [at, slug] of [
			["1000", "one"],
			["2000", "two"],
			["3000", "three"],
		] as const) {
			kv.reads.length = 0;
			for (let i = 0; i < 3; i++) {
				const tables = await liveTagAliases(env, build(at));
				expect(spellTags({ oracle: ["oldname"], art: [] }, tables).oracle.get("oldname")).toEqual([slug]);
			}
			expect(kv.reads).toEqual([tagAliasesKey(5, at)]);
		}
	});

	test("an engine object on another build corrects a spelling through that build's index", async () => {
		const { ARCHIVE_FORMAT_VERSION } = await import("../../src/engine/store-kv");
		const { env } = kvEnv();
		await writeTagAliases(env, ARCHIVE_FORMAT_VERSION, "2000", aliasJson({ one: "two" }));
		const asked = { build: "1000", oracle: [{ slug: "o-ne", to: ["one"] }], art: [] };
		expect(await checkTagSpellings(env, asked, "2000")).toEqual({
			build: "2000",
			oracle: [{ slug: "o-ne", to: ["two"] }],
			art: [],
		});
	});

	test("a map indexed late is seen past the colo copies made before it, and kept as it was read", async () => {
		const { kv, env } = kvEnv();
		const key = tagAliasesKey(5, "1000");
		const copies = new Map<string, Uint8Array>();
		// The URL a Worker from before the index keeps its copy under.
		copies.set(`${edgeCacheUrl(key)}?shape=3`, bytesOf(aliasJson({ a: "stale" })));
		(globalThis as { caches?: unknown }).caches = {
			default: {
				match: async (url: string) => (copies.has(url) ? new Response(copies.get(url)?.slice()) : undefined),
				put: async (url: string, response: Response) => {
					copies.set(url, new Uint8Array(await response.arrayBuffer()));
				},
			},
		};
		try {
			await writeTagAliases(env, 5, "1000", aliasJson({ a: "b" }));
			for (const reads of [[key], [key]]) {
				const tables = await liveTagAliases(env, build("1000"));
				expect([tables.oracle.resolve?.("a"), kv.reads]).toEqual(["b", reads]);
				// The next isolate: the colo's copy, whole, and no KV read.
				forgetLiveTagAliases();
			}
			expect(
				Buffer.from(copies.get(tagAliasesEdgeUrl(key)) as Uint8Array).equals(kv.values.get(key) as Uint8Array),
			).toBe(true);
		} finally {
			delete (globalThis as { caches?: unknown }).caches;
		}
	});
});

test("slugify leaves nothing the rows are cut at", () => {
	expect(slugifyTag('a,b:c|d>e"f\\g')).toBe("a-b-c-d-e-f-g");
});
