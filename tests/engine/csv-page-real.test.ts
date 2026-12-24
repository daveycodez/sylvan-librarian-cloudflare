// Gathered CSV pages off a REAL store: the page gathered as narrow rows (csv-page.ts) against the CSV
// of the whole card objects the partitions used to write, over real queries and then over every
// printing the build holds.
//
// Opt-in, like the other real-corpus suites: SYLVAN_REAL_DIFFERENTIAL=1, with STORE_BUILD_DIR
// pointing at a store build (default: this checkout's store-build/).

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CSV_ROW_FIELDS, csvCardBytes, csvGather } from "../../src/engine/csv-page";
import {
	decodeRowPacket,
	type GatherShaping,
	joinJsonArray,
	type PartitionClient,
	runTwoPhase,
} from "../../src/engine/gather";
import type { EngineSearchOptions } from "../../src/engine/types";
import { canonicalStringify, type FilterValue, parseScryfallQuery } from "../../src/parser";
import { cardsToCsv } from "../../src/routes/scryfall-compat/csv";
import { CARD_OBJECT_FIELDS } from "../../src/routes/scryfall-compat/objects";
import { newEngine, type TestEngine } from "./wasm-engine";

const STORE_DIR = process.env.STORE_BUILD_DIR ?? join(import.meta.dir, "../../store-build");
const MANIFEST = join(STORE_DIR, "manifest.json");
const manifest =
	process.env.SYLVAN_REAL_DIFFERENTIAL === "1" && existsSync(MANIFEST)
		? (JSON.parse(readFileSync(MANIFEST, "utf8")) as { format_version: number; partitions: { store_key: string }[] })
		: null;
const readable = manifest !== null && manifest.format_version === newEngine().use((g) => g.store_version());

const BASE = "https://api.example";
const CARDS: GatherShaping = {
	shape: "cards",
	baseUrl: BASE,
	reshape: () => {
		throw new Error("no partition here is on a previous build");
	},
};

/** The options object WasmEngine.optsJson writes (store.ts). */
function optsJson(opts: EngineSearchOptions): string {
	return JSON.stringify({
		unique: opts.unique,
		prefer: opts.prefer,
		orderby: opts.orderby,
		direction: opts.direction,
		limit: opts.limit,
		offset: opts.offset,
		fields: opts.fields,
		include_multilingual: opts.includeMultilingual === true,
	});
}

type Page = [q: string, over?: Partial<EngineSearchOptions>];
const PAGES: Page[] = [
	["t:goblin cmc<3 c:r"],
	["t:dragon"],
	["t:creature"],
	["t:creature", { offset: 175 }],
	["t:creature", { offset: 10_500, unique: "printing" }],
	["t:creature", { offset: 99_999_825 }],
	["t:zzzqqq"],
	["layout:transform"],
	["layout:modal_dfc"],
	["layout:reversible_card", { unique: "printing" }],
	["layout:split"],
	["layout:flip", { unique: "printing" }],
	["layout:adventure"],
	["layout:art_series", { unique: "printing" }],
	["t:goblin", { unique: "artwork" }],
	["t:goblin", { unique: "printing", orderby: "usd", direction: "desc" }],
	["t:goblin", { unique: "printing", includeMultilingual: true, orderby: "released" }],
	["lang:ja t:dragon", { unique: "printing" }],
	["lang:es t:instant", { unique: "printing", offset: 175 }],
	["t:basic", { unique: "printing", orderby: "set" }],
	["t:token", { unique: "printing", orderby: "released", direction: "desc" }],
];

describe.skipIf(!readable)(`CSV pages off the local store (${STORE_DIR})`, () => {
	const decoder = new TextDecoder();
	const parse = (bytes: Uint8Array) => JSON.parse(decoder.decode(bytes)) as Record<string, unknown>[];
	const parts = readable ? (manifest as { partitions: { store_key: string }[] }).partitions : [];
	const engines: TestEngine[] = parts.map((p) => {
		const engine = newEngine();
		engine.use((g) => g.init_store(new Uint8Array(readFileSync(join(STORE_DIR, p.store_key)))));
		return engine;
	});
	const writeCard = (rowJson: string, baseUrl: string) =>
		(engines[0] as TestEngine).use((g) => g.scryfall_card_from_row(rowJson, baseUrl));
	const clients: PartitionClient[] = engines.map((engine, p) => ({
		async searchKeys(opts, inlineRows, shaping) {
			return {
				packed: engine.use((g) =>
					g.query_keys(opts.filterTreeJson, optsJson(opts), inlineRows, shaping.shape, shaping.baseUrl),
				),
				storeKey: `card-store-v1-1-p${p}.store`,
				sortKeyVersion: engine.use((g) => g.sort_key_version()),
				shape: shaping.shape,
			};
		},
		async fetchRows(vpids, fields, _storeKey, shaping) {
			return {
				rowsBytes: engine.use((g) =>
					g.fetch_rows(Uint32Array.from(vpids), JSON.stringify(fields), shaping.shape, shaping.baseUrl),
				),
				shape: shaping.shape,
			};
		},
	}));

	for (const [q, over] of PAGES) {
		test(`${q} ${JSON.stringify(over ?? {})}`, async () => {
			const opts: EngineSearchOptions = {
				filterTreeJson: canonicalStringify(parseScryfallQuery(q) as FilterValue),
				unique: "card",
				prefer: "default",
				orderby: "name",
				direction: "asc",
				limit: 175,
				offset: 0,
				fields: [],
				...over,
			};
			const want = await runTwoPhase(clients, { ...opts, fields: [...CARD_OBJECT_FIELDS] }, CARDS);
			const got = await runTwoPhase(clients, { ...opts, fields: [...CSV_ROW_FIELDS] }, csvGather(BASE));
			expect([got.total, got.slots.length, got.widened]).toEqual([want.total, want.slots.length, want.widened]);
			expect(cardsToCsv(parse(csvCardBytes(got.slots, BASE, writeCard)))).toBe(
				cardsToCsv(parse(joinJsonArray(want.slots))),
			);
			// A page that came back empty where cards were expected would prove nothing.
			const empty = q === "t:zzzqqq" || (over?.offset ?? 0) > 1_000_000;
			expect(want.slots.length > 0).toBe(!empty);
		});
	}

	test("every printing in the build, by vpid", () => {
		let checked = 0;
		for (const engine of engines) {
			const fetch = (ids: Uint32Array, fields: readonly string[], shape: string) =>
				decodeRowPacket(engine.use((g) => g.fetch_rows(ids, JSON.stringify(fields), shape, BASE)));
			// vpids are dense from 0, and the refusal of one past the end names how many there are.
			let count = 0;
			try {
				fetch(Uint32Array.of(0xffff_ffff), ["name"], "rows");
			} catch (err) {
				count = Number(/out of range \((\d+) printings/.exec(String(err))?.[1] ?? 0);
			}
			expect(count).toBeGreaterThan(0);
			// The count is the engine's word; its last printing and the first one past it are the check.
			expect(fetch(Uint32Array.of(count - 1), ["name"], "rows").length).toBe(1);
			expect(() => fetch(Uint32Array.of(count), ["name"], "rows")).toThrow("out of range");
			for (let from = 0; from < count; from += 500) {
				const ids = Uint32Array.from({ length: Math.min(500, count - from) }, (_, i) => from + i);
				const want = cardsToCsv(parse(joinJsonArray(fetch(ids, CARD_OBJECT_FIELDS, "cards"))));
				const got = cardsToCsv(parse(csvCardBytes(fetch(ids, CSV_ROW_FIELDS, "rows"), BASE, writeCard)));
				if (got !== want) expect(got).toBe(want);
				checked += ids.length;
			}
		}
		console.log(`CSV parity over ${checked} printings`);
		expect(checked).toBeGreaterThan(100_000);
	}, 300_000);
});
