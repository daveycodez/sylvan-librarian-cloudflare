// What a walk through a query's pages costs with and without rows sent ahead (src/engine/next-page.ts),
// over a real partitioned store: the committed wasm, the production gather, cuts, encode and decode,
// one wasm instance a partition. And the check that matters more: every page is the page the two
// rounds give, byte for byte, also when every cut is wrong.
//
// Run it under Node (V8, as workerd is), not bun. The store is a directory of card-store-…-p<k>.store:
//
//   bun build scripts/bench-next-page.ts --target=node --outfile "$LAB/bench.mjs"
//   node "$LAB/bench.mjs" "$LAB/stores" [walk,walk,…] [pages]
//
// A walk is its place in WALKS: `0,1` is the first two, and without one all are walked. `pages` is how
// many of each, the first included. Every page is compared, but only the later ones count in the figures,
// and a run has to reach at least one.
//
// Sibling calls leave out the Worker's own call to the coordinator; requests, which are what is billed,
// count it. CPU is this thread's, over synchronous work: `siblings` is summed over the eleven, which work
// at once in production. It says nothing of the network, of workerd, or of memory.

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type GatherShaping, joinJsonArray, type PartitionClient, runTwoPhase } from "../src/engine/gather";
import { type CarriedPage, carryRows, type PageCut, PageCuts } from "../src/engine/next-page";
import { gatherPartitionOf } from "../src/engine/partition";
import type { EngineSearchOptions } from "../src/engine/types";
import { canonicalStringify, parseScryfallQueryWithDirectives } from "../src/parser";
import type { FilterValue } from "../src/parser/nodes";
import { applyExtrasGate } from "../src/routes/extras-gate";
import { CARD_OBJECT_FIELDS } from "../src/routes/scryfall-compat/objects";
import { scryfallNegations } from "../src/routes/scryfall-compat/trees";

/** [query, unique, include_multilingual, orderby] */
const WALKS: [string, string, boolean, string][] = [
	["t:creature", "card", false, "name"],
	["t:land", "card", false, "name"],
	["t:artifact", "card", false, "released"],
	["t:creature", "printing", false, "name"],
	["t:creature", "printing", true, "name"],
	["t:creature", "printing", false, "set"],
	["t:dragon", "card", false, "name"],
	["t:instant", "card", false, "cmc"],
	["o:draw c:u", "card", false, "edhrec"],
	["t:goblin", "printing", false, "usd"],
	["lang:ja t:creature", "printing", false, "name"],
	["t:elf", "artwork", false, "name"],
];
const PAGE = 175;
const BASE_URL = "https://sylvan.example";
const BUILD = "1";

const lab = resolve(process.argv[2] ?? ".");
const only = process.argv[3] ? process.argv[3].split(",").map(Number) : WALKS.map((_, i) => i);
if (only.some((i) => WALKS[i] === undefined)) {
	throw new Error(`walks are numbers from 0 to ${WALKS.length - 1}, not ${process.argv[3]}`);
}
const maxPages = Number(process.argv[4] ?? 57);
if (!Number.isInteger(maxPages) || maxPages < 2)
	throw new Error(`pages is a whole number from 2, not ${process.argv[4]}`);
const pkg = resolve("engine/wasm/pkg/sylvan_engine_wasm_bg");

interface Glue {
	__wbg_set_wasm(exports: unknown): void;
	begin_store_load(total: number): void;
	store_load_chunk(chunk: Uint8Array): void;
	finish_store_load(): void;
	query_keys(tree: string, opts: string, inline: number, shape: string, baseUrl: string): Uint8Array;
	fetch_rows(vpids: Uint32Array, fields: string, shape: string, baseUrl: string): Uint8Array;
	sort_key_version(): number;
	reply_lz4_encode(packet: Uint8Array): Uint8Array;
	reply_lz4_decode(frame: Uint8Array): Uint8Array;
}
// bun-types declares the constructor abstract; the runtime's is the ordinary one.
const WasmModule = (WebAssembly as unknown as { Module: new (b: Uint8Array) => WebAssembly.Module }).Module;
const compiled = new WasmModule(readFileSync(`${pkg}.wasm`));
const files = readdirSync(lab).filter((f) => /-p\d+\.store$/.test(f));
const engines: Glue[] = [];
for (let k = 0; k < files.length; k++) {
	const glue = (await import(`${pathToFileURL(`${pkg}.js`).href}?partition=${k}`)) as Glue;
	const instance = new WebAssembly.Instance(compiled, {
		"./sylvan_engine_wasm_bg.js": glue as unknown as WebAssembly.ModuleImports,
	});
	glue.__wbg_set_wasm(instance.exports);
	(instance.exports as { __wbindgen_start?: () => void }).__wbindgen_start?.();
	const bytes = readFileSync(join(lab, files.find((f) => f.endsWith(`-p${k}.store`)) as string));
	glue.begin_store_load(bytes.length);
	for (let at = 0; at < bytes.length; at += 1 << 20) glue.store_load_chunk(bytes.subarray(at, at + (1 << 20)));
	glue.finish_store_load();
	engines.push(glue);
}
if (engines.length < 2) throw new Error(`${lab} holds no partitions: see the head of this script`);

const optsJson = (o: EngineSearchOptions) =>
	JSON.stringify({
		unique: o.unique,
		prefer: o.prefer,
		orderby: o.orderby,
		direction: o.direction,
		limit: o.limit,
		offset: o.offset,
		fields: o.fields,
		include_multilingual: o.includeMultilingual === true,
	});
const threadCpu = (process as unknown as { threadCpuUsage(): { user: number; system: number } }).threadCpuUsage;
/** Microseconds of this thread. */
const cpu = () => {
	const { user, system } = threadCpu.call(process);
	return user + system;
};

/** What an arm's pages came to. */
const none = () => ({
	pages: 0,
	/** Calls to siblings. The Worker's to the coordinator is one more request a page. */
	calls: 0,
	/** CPU: the siblings' partitions, the coordinator's own, and the rest of what the coordinator does. */
	siblings: 0,
	own: 0,
	gathering: 0,
	keyBytes: 0,
	rowBytes: 0,
	largest: 0,
	sent: 0,
	used: 0,
	hints: 0,
});
type Tally = ReturnType<typeof none>;

/** Cuts that all point somewhere else. */
class WrongCuts extends PageCuts {
	override find(opts: EngineSearchOptions, partitions: readonly number[]): PageCut | undefined {
		const cut = super.find(opts, partitions);
		return cut && { ...cut, taken: cut.taken.map((n) => Math.max(0, n - 60)) };
	}
}

async function gather(opts: EngineSearchOptions, own: number, cuts: PageCuts | undefined, tally: Tally) {
	let siblings = 0;
	let local = 0;
	let calls = 0;
	const clients = engines.map((glue, p): PartitionClient => {
		const timed = <R>(run: () => R): R => {
			const at = cpu();
			const value = run();
			if (p === own) local += cpu() - at;
			else siblings += cpu() - at;
			return value;
		};
		const fetch = (vpids: number[], fields: string[], shape: string, baseUrl: string) =>
			glue.fetch_rows(Uint32Array.from(vpids), JSON.stringify(fields), shape, baseUrl);
		return {
			who: { partition: p, local: p === own },
			async searchKeys(o, _inline, shaping) {
				if (p !== own) calls++;
				return timed(() => {
					const storeKey = `card-store-v1-${BUILD}-p${p}.store`;
					const packed = glue.query_keys(o.filterTreeJson, optsJson(o), 0, shaping.shape, shaping.baseUrl);
					const carried =
						shaping.carry &&
						carryRows(
							shaping.carry,
							p,
							storeKey,
							packed,
							(vpids) => fetch(vpids, o.fields, shaping.shape, shaping.baseUrl),
							glue.reply_lz4_encode,
						);
					tally.keyBytes += p === own ? 0 : packed.byteLength;
					tally.rowBytes += carried?.packed.byteLength ?? 0;
					tally.largest = Math.max(tally.largest, carried?.packed.byteLength ?? 0);
					return {
						packed,
						storeKey,
						sortKeyVersion: glue.sort_key_version(),
						shape: shaping.shape,
						...(carried && { carried }),
					};
				});
			},
			async fetchRows(vpids, fields, _storeKey, shaping) {
				if (p !== own) calls++;
				return timed(() => {
					const rowsBytes = fetch(vpids, fields, shaping.shape, shaping.baseUrl);
					if (p !== own) tally.rowBytes += rowsBytes.byteLength;
					return { rowsBytes, shape: shaping.shape };
				});
			},
		};
	});
	const shaping: GatherShaping = {
		shape: "cards",
		baseUrl: BASE_URL,
		reshape: () => {
			throw new Error("no partition here is on an older build");
		},
		decodeLz4: (engines[own] as Glue).reply_lz4_decode,
		...(cuts && { cuts }),
	};
	const observer = {
		observe: (c: PartitionClient[]) => c,
		phase() {},
		page() {},
		followed(_known: boolean, carried: CarriedPage | null) {
			if (carried === null) return;
			tally.hints++;
			tally.sent += carried.sent;
			for (const rows of carried.rows) tally.used += Object.keys(rows).length;
		},
	};
	const at = cpu();
	const page = await runTwoPhase(clients, opts, shaping, undefined, observer);
	const body = joinJsonArray(page.slots);
	tally.gathering += cpu() - at - siblings - local;
	tally.own += local;
	tally.siblings += siblings;
	tally.calls += calls;
	tally.pages++;
	return { total: page.total, body, rows: page.slots.length };
}

const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;
const arms = ["two rounds", "sent ahead", "wrong cuts"] as const;
const totals = Object.fromEntries(arms.map((a) => [a, none()])) as Record<(typeof arms)[number], Tally>;
const show = (name: string, t: Tally) => {
	const per = (n: number) => n / t.pages;
	console.log(
		`  ${name.padEnd(11)} sibling calls ${per(t.calls).toFixed(2).padStart(5)}, requests ${(per(t.calls) + 1).toFixed(2).padStart(5)}  rows sent ahead ${per(t.sent).toFixed(0).padStart(3)}, ` +
			`used ${per(t.used).toFixed(0).padStart(3)}  row KB ${(per(t.rowBytes) / 1000).toFixed(0).padStart(4)}  ` +
			`largest ${(t.largest / 1000).toFixed(0).padStart(2)} KB  CPU ms: siblings ${(per(t.siblings) / 1000).toFixed(2)}, ` +
			`coordinator ${(per(t.own + t.gathering) / 1000).toFixed(2)} (its own partition ${(per(t.own) / 1000).toFixed(2)}, ` +
			`gathering ${(per(t.gathering) / 1000).toFixed(2)})`,
	);
};

let different = 0;
for (const w of only) {
	const [q, unique, multilingual, orderby] = WALKS[w] as (typeof WALKS)[number];
	const parsed = parseScryfallQueryWithDirectives(q);
	const { tree } = await applyExtrasGate({} as never, parsed.tree, parsed);
	const filterTreeJson = canonicalStringify(scryfallNegations(tree) as FilterValue);
	const own = gatherPartitionOf(filterTreeJson, engines.length);
	const cuts = { "two rounds": undefined, "sent ahead": new PageCuts(), "wrong cuts": new WrongCuts() };
	const walk = Object.fromEntries(arms.map((a) => [a, none()])) as Record<(typeof arms)[number], Tally>;
	for (let page = 0; page < maxPages; page++) {
		const opts: EngineSearchOptions = {
			filterTreeJson,
			unique,
			prefer: "default",
			orderby,
			direction: "asc",
			limit: PAGE,
			offset: page * PAGE,
			fields: [...CARD_OBJECT_FIELDS],
			includeMultilingual: multilingual,
		};
		// The first page leaves the first cut and is not counted. Which arm runs first turns with the page.
		const order = arms.map((_, i) => arms[(i + page) % arms.length] as (typeof arms)[number]);
		const got = new Map<string, Awaited<ReturnType<typeof gather>>>();
		for (const arm of order) got.set(arm, await gather(opts, own, cuts[arm], page === 0 ? none() : walk[arm]));
		const want = got.get("two rounds") as Awaited<ReturnType<typeof gather>>;
		for (const arm of arms) {
			const is = got.get(arm) as typeof want;
			if (is.total !== want.total || !same(is.body, want.body)) different++;
		}
		if ((page + 1) * PAGE >= want.total) break;
	}
	console.log(
		`${q} unique=${unique}${multilingual ? " multilingual" : ""} order=${orderby}: ${walk["two rounds"].pages} later pages`,
	);
	for (const arm of arms) {
		if (walk[arm].pages > 0) show(arm, walk[arm]);
		for (const key of Object.keys(walk[arm]) as (keyof Tally)[]) {
			totals[arm][key] =
				key === "largest" ? Math.max(totals[arm][key], walk[arm][key]) : totals[arm][key] + walk[arm][key];
		}
	}
}
console.log(`all ${totals["two rounds"].pages} later pages; ${different} differ from the two rounds`);
for (const arm of arms) show(arm, totals[arm]);
console.log(`JSON ${JSON.stringify(totals)}`);
if (different > 0 || totals["two rounds"].pages === 0) process.exit(1);
