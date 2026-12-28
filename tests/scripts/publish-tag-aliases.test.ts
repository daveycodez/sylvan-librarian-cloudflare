// scripts/publish-tag-aliases.ts runs on every deploy that skips the import, against the map production
// serves. It may cut a map from today's tag dumps only when the live build has none, or one from before
// the fold groups, or one no Worker can use. Reading any other failure as "there is none" made it
// download the dumps and write over a map that was there.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARCHIVE_FORMAT_VERSION, formatManifestKey, MANIFEST_KEY } from "../../src/engine/store-kv";
import { encodeTagAliases, hasTagAliasIndex, readTagAliasValue, tagAliasesKey } from "../../src/engine/tag-aliases";
import { type Answer, missing, type Outcome, type Scenario } from "./publish-tag-aliases.preload";

const BUILT_AT = "1700000000";
const KEY = tagAliasesKey(ARCHIVE_FORMAT_VERSION, BUILT_AT);
const OWN = formatManifestKey(ARCHIVE_FORMAT_VERSION);
const has = (out: string): Answer => ({ exit: 0, out });
const manifest = has(
	JSON.stringify({ store_key: "card-store.store", format_version: ARCHIVE_FORMAT_VERSION, built_at: BUILT_AT }),
);
const timeout: Answer = { exit: 1, err: "timeout" };

const TABLES = JSON.stringify({ oracle: { one: "first" }, art: {}, oracle_fold_groups: {}, art_fold_groups: {} });
const LEGACY = JSON.stringify({ oracle: { one: "first" }, art: {} });
const INDEXED = new TextDecoder().decode((await encodeTagAliases(TABLES)).bytes);
/** An index that is not what was sealed, over tables that are whole. */
const DAMAGED = INDEXED.replace("one:first,", "one:other,");

const DUMPS = {
	oracle_tags: [{ id: "u1", slug: "ramp", parent_ids: [], aliases: ["Mana Ramp"], taggings: [{ oracle_id: "o-1" }] }],
	art_tags: [{ id: "a1", slug: "dragon", parent_ids: [], aliases: ["Wyrm"], taggings: [{ illustration_id: "i-1" }] }],
};

const dir = mkdtempSync(join(tmpdir(), "publish-tag-aliases-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let runs = 0;

/** The script itself, in a process whose wrangler and network are the scenario. */
async function publish(scenario: Omit<Scenario, "report">): Promise<Outcome & { exit: number; said: string }> {
	const report = join(dir, `${runs++}.json`);
	const { SYLVAN_BULK_DIR, SCRYFALL_BULK_URL, ...env } = process.env;
	const child = Bun.spawn(
		[
			process.execPath,
			"--preload",
			join(import.meta.dir, "publish-tag-aliases.preload.ts"),
			join(import.meta.dir, "../../scripts/publish-tag-aliases.ts"),
		],
		{
			env: { ...env, PUBLISH_SCENARIO: JSON.stringify({ ...scenario, report }) },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [out, err, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const outcome = JSON.parse(readFileSync(report, "utf8")) as Outcome;
	expect(outcome.other, err).toEqual([]);
	return { ...outcome, exit, said: `${out}\n${err}` };
}

describe("a run that cannot tell what is live, or cannot index it, reads no dump and writes nothing", () => {
	const failures: [string, Omit<Scenario, "report">, string][] = [
		["the map's read times out", { gets: { [OWN]: manifest, [KEY]: timeout } }, "timeout"],
		[
			"the map's read is refused in words a miss could use",
			{ gets: { [OWN]: manifest, [KEY]: { exit: 1, err: "✘ [ERROR] namespace not found [code: 10013]" } } },
			"namespace not found",
		],
		[
			"the 404 is for another address",
			{ gets: { [OWN]: manifest, [KEY]: missing("store:other") } },
			"values/store%3Aother - 404",
		],
		["the map's read answers nothing", { gets: { [OWN]: manifest, [KEY]: has("") } }, KEY],
		["the map's read is cut short", { gets: { [OWN]: manifest, [KEY]: has(TABLES.slice(0, -9)) } }, KEY],
		["the manifest's read times out", { gets: { [OWN]: timeout, [KEY]: has(TABLES) } }, OWN],
		["the older manifest's read times out", { gets: { [MANIFEST_KEY]: timeout, [KEY]: has(TABLES) } }, MANIFEST_KEY],
		["indexing the map throws", { gets: { [OWN]: manifest, [KEY]: has(TABLES) }, digestFails: true }, "digest failed"],
		[
			"indexing a map with a damaged index throws",
			{ gets: { [OWN]: manifest, [KEY]: has(DAMAGED) }, digestFails: true },
			"digest failed",
		],
		[
			"the map holds a spelling the index cannot",
			{ gets: { [OWN]: manifest, [KEY]: has(TABLES.replace("one", "o:ne")) } },
			"stays as it is",
		],
	];
	for (const [what, scenario, reason] of failures) {
		test.concurrent(what, async () => {
			const { exit, fetches, puts, said } = await publish(scenario);
			expect({ fetches, puts }, said).toEqual({ fetches: [], puts: [] });
			expect(exit, said).not.toBe(0);
			expect(said).toContain(reason);
		});
	}

	test.concurrent("the write of an indexed map fails: reported, and no dump is read", async () => {
		const { exit, fetches, puts, said } = await publish({
			gets: { [OWN]: manifest, [KEY]: has(TABLES) },
			putFails: true,
		});
		expect(fetches).toEqual([]);
		expect(puts.length).toBe(1);
		expect(exit).not.toBe(0);
		expect(said).toContain("the write failed");
	});
});

describe("a map with tables is indexed from them, without a dump", () => {
	for (const [what, value] of [
		["one without an index", TABLES],
		["one whose index is damaged", DAMAGED],
	] as const) {
		test.concurrent(what, async () => {
			const { exit, fetches, puts, said } = await publish({ gets: { [OWN]: manifest, [KEY]: has(value) } });
			expect(exit, said).toBe(0);
			expect(fetches).toEqual([]);
			expect(puts).toEqual([{ key: KEY, value: INDEXED, metadata: { b: Buffer.byteLength(INDEXED) } }]);
		});
	}

	test.concurrent("one that has its index is left alone, whatever the CLI prints after it", async () => {
		for (const end of ["", "\n"]) {
			const { exit, fetches, puts, said } = await publish({
				gets: { [OWN]: manifest, [KEY]: has(INDEXED + end) },
			});
			expect({ exit, fetches, puts }, said).toEqual({ exit: 0, fetches: [], puts: [] });
			expect(said).toContain("already carries its alias map");
		}
	});
});

describe("a map is cut from the dumps when the live build", () => {
	for (const [what, gets] of [
		["has none, as remote KV says it", { [OWN]: manifest }],
		["has none, as local KV says it", { [OWN]: manifest, [KEY]: has("Value not found\n") }],
		["has one from before the fold groups", { [OWN]: manifest, [KEY]: has(LEGACY) }],
		["has one no Worker can use", { [OWN]: manifest, [KEY]: has('{"oracle":{"one":1},"art":{}}') }],
		["is named by the older manifest key alone", { [MANIFEST_KEY]: manifest }],
	] as const) {
		test.concurrent(what, async () => {
			const { exit, fetches, puts, said } = await publish({ gets, dumps: DUMPS });
			expect(exit, said).toBe(0);
			expect(fetches.length).toBe(3);
			expect(puts.map(({ key }) => key)).toEqual([KEY]);
			const [{ value, metadata }] = puts as [Outcome["puts"][number]];
			expect(metadata).toEqual({ b: Buffer.byteLength(value) });
			const tables = await readTagAliasValue(new TextEncoder().encode(value));
			expect(hasTagAliasIndex(tables)).toBe(true);
			expect([tables.oracle.get("mana-ramp"), tables.art.get("wyrm")]).toEqual(["ramp", "dragon"]);
		});
	}
});

test("with no manifest at either key there is nothing to do", async () => {
	const { exit, fetches, puts, said } = await publish({ gets: {} });
	expect({ exit, fetches, puts }, said).toEqual({ exit: 0, fetches: [], puts: [] });
	expect(said).toContain("No store manifest is published");
});
