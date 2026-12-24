// THE COMMITTED wasm-bindgen GLUE MUST CALL THE COMMITTED WASM WITH ALL OF ITS ARGUMENTS.
//
// 2026-10-04: `include_extras` shipped end to end — route, partition client, Durable Object, store.ts,
// wasm shim, Rust — and had NO EFFECT in production. `engine/wasm/pkg` is a committed build artifact of
// FOUR files; the build commit carried the rebuilt `.wasm` and left the regenerated glue
// (`sylvan_engine_wasm_bg.js`, `sylvan_engine_wasm.d.ts`, `sylvan_engine_wasm_bg.wasm.d.ts`) behind. The
// committed wasm took `(prefix, limit, include_extras)`; the committed glue still called
// `wasm.autocomplete(ptr, len, limit)`, so the engine read `include_extras` as an argument nobody passed:
// zero, false, the default catalog, for `true`, `1`, `yes` and every other spelling.
//
// Nothing else could see it. The wasm-blob freshness test hashes the Rust sources against the committed
// `.wasm` only, and every other test that drives the real engine is opt-in (a built local store). A
// working tree where the glue had been regenerated and not yet committed — the one that wrote the commit —
// passed all of them.
//
// This runs the REAL committed glue against the REAL committed wasm, on every `bun test tests`, over a
// names blob of records the native builder wrote for the four Mechtitan cards (rows.jsonl, 2026-10-04:
// the token tneo/14 and its Secret Lair reversible printing sld/1969 have no served printing, which is
// what `include_extras` lifts).

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as bg from "../../engine/wasm/pkg/sylvan_engine_wasm_bg.js";
import { namesCodec } from "../../scripts/names-codec";
import { cardNamesV3, encodeCardNames } from "../../src/engine/card-names";
import { newEngine } from "./wasm-engine";

const GLUE = join(import.meta.dir, "../../engine/wasm/pkg/sylvan_engine_wasm_bg.js");
const WASM = join(import.meta.dir, "../../engine/wasm/pkg/sylvan_engine_wasm_bg.wasm");

/**
 * `store_name_records_tsv`'s lines for Mechtitan Core (neo/249, sld/1965), the Mechtitan token (tneo/14),
 * its reversible printing (sld/1969), and Treasure Keeper (a served card) with its art-series card
 * (aclb/26, "Treasure Keeper // Treasure Keeper"), led by partition 0 as the publishers lead them. The
 * flags are `<classes><best>`: `1f0` has a served printing (bit 4 of the classes), `1a0` and `1a3` have none.
 */
const RECORDS = [
	["0", "1f0", "treasurekeeper", "Treasure Keeper", "", "", ""],
	["0", "1a3", "treasurekeepertreasurekeeper", "Treasure Keeper // Treasure Keeper", "", "", ""],
	["0", "1a0", "mechtitan", "Mechtitan", "", "", ""],
	["0", "1a0", "mechtitanmechtitan", "Mechtitan // Mechtitan", "", "", ""],
	["0", "1f0", "mechtitancore", "Mechtitan Core", "", "", ""],
	["0", "1f0", "mechtitancoremechtitancore", "Mechtitan Core // Mechtitan Core", "", "", ""],
]
	.map((fields) => `${fields.join("\t")}\n`)
	.join("");

/** An engine holding these records as the publishers put them: format 3 (through the committed import
 * module's converter, as both publishers run it) — or format 2, which a Worker still reads. */
function engineWithNames(format: 2 | 3 = 3) {
	const engine = newEngine();
	const v2 = encodeCardNames([new TextEncoder().encode(RECORDS)]);
	const raw = format === 3 ? cardNamesV3(v2, namesCodec()) : v2;
	expect(engine.use((g) => g.load_names(gzipSync(raw)))).toBe(6);
	expect(engine.use((g) => g.names_format())).toBe(format);
	return engine;
}

const answer = (engine: ReturnType<typeof newEngine>, prefix: string, includeExtras: boolean) =>
	JSON.parse(engine.use((g) => g.names_autocomplete(prefix, 20, includeExtras))) as string[];

describe("include_extras survives the wasm boundary", () => {
	test("names_autocomplete through the committed glue: the flag offers the token and the extra printing's name", () => {
		const engine = engineWithNames();
		// api.scryfall.com 2026-10-04: the default catalog and the flag's, for `mechtitan` and `treasure k`.
		expect(answer(engine, "mechtitan", false)).toEqual(["Mechtitan Core", "Mechtitan Core // Mechtitan Core"]);
		expect(answer(engine, "mechtitan", true)).toEqual([
			"Mechtitan",
			"Mechtitan // Mechtitan",
			"Mechtitan Core",
			"Mechtitan Core // Mechtitan Core",
		]);
		expect(answer(engine, "treasure k", false)).toEqual(["Treasure Keeper"]);
		expect(answer(engine, "treasure k", true)).toEqual(["Treasure Keeper", "Treasure Keeper // Treasure Keeper"]);
	});

	test("format 3 answers what format 2 answers, through the committed converter and glue", () => {
		const [v2, v3] = [engineWithNames(2), engineWithNames(3)];
		for (const prefix of ["me", "mechtitan", "mechtitan core", "treasure k", "keeper", "zz", "m"]) {
			for (const extras of [false, true]) expect(answer(v3, prefix, extras)).toEqual(answer(v2, prefix, extras));
			const plan = (e: typeof v2) =>
				e.use((g) => g.names_fuzzy_plan(prefix, JSON.stringify(prefix.split(" ")), 0.3, 0, 0.55));
			expect(plan(v3)).toBe(plan(v2));
		}
	});

	test("a name search names the partitions holding its words, from format 2 and format 3", () => {
		const records = [
			"0\t1f0\tlightningbolt\tLightning Bolt\t\t\t",
			"1\t180\tboltbend\tBolt Bend\t\t\t",
			"2\t1f0\ttitanothrex\tTitanoth Rex\t\t\tgodzillaprimevalchampion:3f",
		];
		const v2 = encodeCardNames([new TextEncoder().encode(records.map((r) => `${r}\n`).join(""))]);
		const word = (value: string) => ({
			node_type: "CardBinaryOperatorNode",
			kwargs: {
				op: ":",
				lhs: { node_type: "CardAttributeNode", kwargs: { attribute_name: "card_name", original_attribute: "name" } },
				rhs: { node_type: "CollatedNameValueNode", kwargs: { value } },
			},
		});
		const notExtra = {
			node_type: "NotNode",
			kwargs: {
				operand: {
					node_type: "CardBinaryOperatorNode",
					kwargs: {
						op: ":",
						lhs: {
							node_type: "CardAttributeNode",
							kwargs: { attribute_name: "card_is_tags", original_attribute: "is" },
						},
						rhs: ["extra"],
					},
				},
			},
		};
		for (const raw of [v2, cardNamesV3(v2, namesCodec())]) {
			const engine = newEngine();
			engine.use((g) => g.load_names(gzipSync(raw)));
			const partitions = (words: string[], extras = false) => {
				const operands = [...words.map(word), ...(extras ? [] : [notExtra])];
				const tree = JSON.stringify({ node_type: "AndNode", kwargs: { operands } });
				return JSON.parse(engine.use((g) => g.names_search_partitions(tree, false))).partitions;
			};
			expect(partitions(["bolt"])).toEqual([0]);
			expect(partitions(["bolt"], true)).toEqual([0, 1]);
			expect(partitions(["lightning", "bolt"])).toEqual([0]);
			expect(partitions(["lightning", "rex"])).toEqual([]);
			expect(partitions(["godzilla"])).toEqual([2]);
			expect(partitions(["primeval", "rex"])).toEqual([2]);
			expect(partitions(["t"])).toEqual([0, 2]);
			expect(partitions(["counterspell"])).toEqual([]);
		}
	});

	// The class of failure, not only this instance of it: a regenerated export whose glue was not
	// regenerated with it. Every export's declared arity is the number of arguments the glue's call to
	// it passes, so a signature that grew (or shrank) without its glue is a red test the same day.
	test("every wasm export is called by the committed glue with as many arguments as it declares", () => {
		const module = new (WebAssembly as unknown as { Module: new (b: ArrayBuffer) => WebAssembly.Module }).Module(
			readFileSync(WASM).buffer.slice(0) as ArrayBuffer,
		);
		const instance = new WebAssembly.Instance(module, { "./sylvan_engine_wasm_bg.js": bg });
		const exported = instance.exports as Record<string, unknown>;
		const calls = [...readFileSync(GLUE, "utf8").matchAll(/\bwasm\.(\w+)\(([^)]*)\)/g)];
		expect(calls.length).toBeGreaterThan(50);
		const wrong: string[] = [];
		for (const [, name, args] of calls) {
			const fn = exported[name as string];
			if (typeof fn !== "function") continue; // memory, tables and the like are read, not called
			const passed = (args as string).trim() === "" ? 0 : (args as string).split(",").length;
			if (passed !== fn.length) wrong.push(`${name}: glue passes ${passed}, wasm declares ${fn.length}`);
		}
		expect(
			wrong,
			"engine/wasm/pkg's glue was not regenerated with its .wasm — commit all of engine/wasm/pkg after `bun run build`",
		).toEqual([]);
	});
});
