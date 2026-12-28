// A gathered `?format=csv` page must be byte-identical to the CSV of the card objects the partitions
// used to write (src/engine/csv-page.ts). Both sides run the committed wasm's own card writer.

import { describe, expect, test } from "bun:test";
import { CSV_ROW_FIELDS, csvCardBytes, csvGather } from "../../src/engine/csv-page";
import {
	encodeKeyPacket,
	encodeRowPacket,
	type GatherShaping,
	joinJsonArray,
	type PartitionClient,
	type RowShaping,
	runTwoPhase,
} from "../../src/engine/gather";
import type { EngineSearchOptions } from "../../src/engine/types";
import { cardsToCsv } from "../../src/routes/scryfall-compat/csv";
import { CARD_OBJECT_FIELDS } from "../../src/routes/scryfall-compat/objects";
import { CSV_TEST_ROWS, projectRow, type Row } from "./csv-rows";
import { newEngine } from "./wasm-engine";

const BASE = "https://api.example";
const engine = newEngine();
const writeCard = (rowJson: string, baseUrl: string) => engine.use((g) => g.scryfall_card_from_row(rowJson, baseUrl));
const encoder = new TextEncoder();
const parse = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>[];

const csvOf = (row: Row, fields: readonly string[]) =>
	cardsToCsv([JSON.parse(writeCard(projectRow(row, fields), BASE)) as Record<string, unknown>]);
/** The one data row's cells, for a row none of whose cells holds a comma or a newline. */
const cells = (row: Row) => (csvOf(row, CSV_ROW_FIELDS).split("\n")[1] as string).split(",");
const named = (name: string) => CSV_TEST_ROWS.find((r) => r.name === name) as Row;

describe("CSV_ROW_FIELDS", () => {
	test("is enough: every row's CSV is the one all the card object's fields give", () => {
		for (const row of CSV_TEST_ROWS) expect(csvOf(row, CSV_ROW_FIELDS)).toBe(csvOf(row, CARD_OBJECT_FIELDS));
	});

	test("is no more than enough: dropping any one field changes some row's CSV", () => {
		const idle = CSV_ROW_FIELDS.filter((field) => {
			const rest = CSV_ROW_FIELDS.filter((f) => f !== field);
			return CSV_TEST_ROWS.every((row) => csvOf(row, rest) === csvOf(row, CSV_ROW_FIELDS));
		});
		expect(idle).toEqual([]);
	});

	test("names engine fields only, each once", () => {
		expect(new Set(CSV_ROW_FIELDS).size).toBe(CSV_ROW_FIELDS.length);
		expect(CSV_ROW_FIELDS.filter((f) => !CARD_OBJECT_FIELDS.includes(f))).toEqual([]);
	});
});

describe("the cells that decide the design", () => {
	test("an exact half cent rounds as the engine rounds it, to even — not as toFixed does", () => {
		const half = CSV_TEST_ROWS.find((r) => r.price_usd === 0.125) as Row;
		// usd, usd_foil, eur, tix. toFixed(2) says 0.13, 0.38, 0.63, 1.13.
		expect(cells(half).slice(11, 15)).toEqual(["0.12", "0.38", "0.62", "1.12"]);
	});

	// The expected cell is the stored f32 printed directly, NOT a second trip through writeCard: the
	// extra parse is what is under test, and it moves this 3.9 to 3.900000095367432.
	test("a mana value prints as the f32 the store holds, whatever the extra parse did to it", () => {
		const cmcCell = (cmc: number) => cells({ name: "x", scryfall_id: "ab", cmc })[8];
		expect(cmcCell(Math.fround(3.9))).toBe("3.9000000953674316");
		for (let i = 0; i < 2_000; i++) {
			const stored = Math.fround(i / 10);
			expect(cmcCell(stored)).toBe(Number.isInteger(stored) ? `${stored}.0` : String(stored));
		}
		expect(cmcCell(1_000_000)).toBe("1000000.0");
	});

	test("a price in whole cents survives the extra parse exactly", () => {
		for (let cents = 1; cents < 1_000_000; cents += 997) {
			const card = JSON.parse(writeCard(JSON.stringify({ name: "x", price_usd: cents / 100 }), BASE));
			expect(card.prices.usd).toBe((cents / 100).toFixed(2));
		}
	});

	test("an empty cost is a quoted empty cell and an absent one is nothing", () => {
		expect(cells(named("Forest"))[7]).toBe('""');
		expect(cells(CSV_TEST_ROWS.find((r) => r.mana_cost === null) as Row)[7]).toBe("");
	});

	test("an unscanned two-image printing links no image; a scanned one links its front face's", () => {
		expect(cells(named("Art // Art"))[15]).toBe("");
		expect(cells(named("Delver of Secrets // Insectile Aberration"))[15]).toMatch(/\/display\/front\/.*\.webp\?\d+$/);
	});

	test("an unscanned one-image printing links Scryfall's placeholder, not a derived URL", () => {
		expect(cells(named("Unscanned"))[15]).toBe("https://cards.scryfall.io/soon.webp");
	});

	test("a foreign faced printing's link spells the printed name its faces carry", () => {
		expect(cells(named("Emeritus of Conflict // Lightning Bolt"))[16]).toContain(
			"/es/em%C3%A9rita-del-conflicto-(emeritus-of-conflict-lightning-bolt)",
		);
	});
});

// ── through the gather ───────────────────────────────────────────────────────

const PARTITIONS = 3;
/** Which build a fake partition is on: this one, or one from before rows were shaped at all. */
type Build = "current" | "unshaped";

interface Asked {
	partition: number;
	method: string;
	shape: string;
	fields: readonly string[];
	storeKey?: string;
}

/** CSV_TEST_ROWS dealt round-robin over the partitions; the merged order is the list's own. */
function fleet(asked: Asked[], builds: Build[] = []): PartitionClient[] {
	return Array.from({ length: PARTITIONS }, (_, partition) => {
		const mine = CSV_TEST_ROWS.map((row, at) => ({ row, at })).filter(({ at }) => at % PARTITIONS === partition);
		const storeKey = `card-store-v1-100-p${partition}.store`;
		const unshaped = builds[partition] === "unshaped";
		const frame = (vpid: number, fields: readonly string[], shaping: RowShaping): Uint8Array => {
			const json = projectRow((mine[vpid] as { row: Row }).row, fields);
			return encoder.encode(!unshaped && shaping.shape === "cards" ? writeCard(json, shaping.baseUrl) : json);
		};
		return {
			async searchKeys(opts, inlineRows, shaping) {
				asked.push({ partition, method: "searchKeys", shape: shaping.shape, fields: opts.fields });
				const entries = mine
					.map(({ at }, vpid) => ({ key: new Uint8Array([at]), vpid }))
					.slice(opts.offset, opts.offset + opts.limit);
				return {
					packed: encodeKeyPacket({
						total: mine.length,
						entries,
						inlineRows: entries.slice(0, inlineRows).map((e) => frame(e.vpid, opts.fields, shaping)),
					}),
					storeKey,
					sortKeyVersion: 1,
					...(unshaped ? {} : { shape: shaping.shape }),
				};
			},
			async fetchRows(vpids, fields, key, shaping) {
				asked.push({ partition, method: "fetchRows", shape: shaping.shape, fields, storeKey: key });
				const frames = vpids.map((v) => frame(v, fields, shaping));
				return unshaped
					? { rowsBytes: joinJsonArray(frames) }
					: { rowsBytes: encodeRowPacket(frames), shape: shaping.shape };
			},
		};
	});
}

const OPTS: EngineSearchOptions = {
	filterTreeJson: "{}",
	unique: "printing",
	prefer: "default",
	orderby: "name",
	direction: "asc",
	limit: 10,
	offset: 0,
	fields: [],
};
const CARDS: GatherShaping = {
	shape: "cards",
	baseUrl: BASE,
	reshape: () => {
		throw new Error("no partition of the reference gather is on another build");
	},
};

/** The page as it was gathered before: whole card objects from every partition. */
async function reference(opts: EngineSearchOptions) {
	const page = await runTwoPhase(fleet([]), { ...opts, fields: [...CARD_OBJECT_FIELDS] }, CARDS);
	return { total: page.total, csv: cardsToCsv(parse(joinJsonArray(page.slots))) };
}

/** The page as it is gathered now. */
async function narrow(opts: EngineSearchOptions, builds: Build[] = []) {
	const asked: Asked[] = [];
	let written = 0;
	const page = await runTwoPhase(fleet(asked, builds), { ...opts, fields: [...CSV_ROW_FIELDS] }, csvGather(BASE));
	const bytes = csvCardBytes(page.slots, BASE, (row, base) => {
		written++;
		return writeCard(row, base);
	});
	return { total: page.total, csv: cardsToCsv(parse(bytes)), written, asked };
}

describe("a gathered CSV page", () => {
	for (const [label, opts] of [
		["page 1, off the inline rows", OPTS],
		["a page through phase 2", { ...OPTS, offset: 7 }],
		["the last, short page", { ...OPTS, offset: 20 }],
		["every row", { ...OPTS, limit: 175 }],
	] as const) {
		for (const [fleetLabel, builds] of [
			["every partition on this build", []],
			["one partition on a build that ignores the shape", ["current", "unshaped", "current"]],
		] as [string, Build[]][]) {
			test(`${label}; ${fleetLabel}`, async () => {
				const want = await reference(opts);
				const got = await narrow(opts, builds);
				expect(got.csv).toBe(want.csv);
				expect(got.total).toBe(want.total);
				const kept = Math.min(opts.limit, CSV_TEST_ROWS.length - opts.offset);
				// Only the rows the page kept become card objects.
				expect(got.written).toBe(kept);
				// And nothing but rows of these fields was ever asked for, from the pinned archive.
				expect(got.asked.every((a) => a.shape === "rows")).toBe(true);
				expect(got.asked.every((a) => a.fields.join() === CSV_ROW_FIELDS.join())).toBe(true);
				const fetched = got.asked.filter((a) => a.method === "fetchRows");
				expect(fetched.length > 0).toBe(opts.offset > 0);
				for (const a of fetched) expect(a.storeKey).toBe(`card-store-v1-100-p${a.partition}.store`);
			});
		}
	}

	test("a page past the end keeps the total and writes nothing", async () => {
		const got = await narrow({ ...OPTS, offset: 175 });
		expect(got.total).toBe(CSV_TEST_ROWS.length);
		expect(got.written).toBe(0);
	});
});
