// What LZ4 on a gather's first-page card replies (src/engine/reply-lz4.ts) saves in bytes and costs
// in compute, over a real partitioned store: the committed wasm, the production encode, decode and
// two-phase merge, one wasm instance a partition as in production. Also the check that matters more
// than either number: every page is the raw page, byte for byte.
//
// Run it under Node (V8, as workerd is), not bun:
//
//   memprobe=target/release/examples/memprobe     # scripts/with-rust.sh cargo build --release \
//                                                 #   -p sylvan-store-builder --example memprobe
//   $memprobe partition --rows store-build/rows.jsonl --parts 12 --out-prefix "$LAB/p"
//   for k in {0..11}; do mkdir "$LAB/$k"; $memprobe build --rows "$LAB/p$k.jsonl" --out "$LAB/$k"; done
//   bun build scripts/bench-reply-lz4.ts --target=node --outfile "$LAB/bench.mjs"
//   node "$LAB/bench.mjs" "$LAB"
//
// WHAT IT CANNOT SAY: anything about the network, workerd's own serialization or queueing, or about
// billing. The timers are elapsed time (performance.now) around synchronous work on this machine.
// Senders run one after another here and at once in production, so `sender` is work summed across
// objects, not time a searcher waits. The A/B in .env.example (SEARCH_REPLY_LZ4) is what answers the rest.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type GatherShaping,
	joinJsonArray,
	type PartitionClient,
	runTwoPhase,
	type SearchKeysReply,
} from "../src/engine/gather";
import { gatherPartitionOf } from "../src/engine/partition";
import { encodeReply, REPLY_LZ4 } from "../src/engine/reply-lz4";
import type { EngineSearchOptions } from "../src/engine/types";
import { canonicalStringify, parseScryfallQueryWithDirectives } from "../src/parser";
import type { FilterValue } from "../src/parser/nodes";
import { applyExtrasGate } from "../src/routes/extras-gate";
import { CARD_OBJECT_FIELDS } from "../src/routes/scryfall-compat/objects";
import { scryfallNegations } from "../src/routes/scryfall-compat/trees";

const QUERIES: string[] = [
	"t:goblin cmc<3 c:r",
	'o:"draw a card" t:creature f:modern',
	"kw:flying pow>=4 -c:w",
	"t:instant cmc=1 c:u",
	"t:dragon",
	'o:"enters tapped" t:land',
	"t:creature",
	"f:commander",
	"t:legendary t:elf f:commander",
	"c:wu t:bird",
	"r:mythic t:dragon cmc<=4",
	"t:planeswalker c:b f:pioneer",
	"t:instant o:damage cmc=1",
	"cmc=3",
	"cmc=1",
	"t:elf",
	"t:angel",
	"t:wizard",
	"t:artifact",
	"t:legendary",
	"t:planeswalker",
	"t:elf c:r",
	"t:angel r:rare",
	"t:dragon cmc=7",
	"t:land",
	"t:creature c:u",
	"t:creature c:g",
	"t:goblin c:g",
	"t:goblin c:u",
	"t:goblin c:b",
	"t:creature cmc=13",
	"t:creature cmc>12",
	"t:creature cmc=11",
	"t:creature cmc=10",
	"t:creature cmc=9",
	"t:creature cmc=8",
	"t:creature cmc=7",
	"t:creature cmc=6",
	"t:creature cmc=5",
	"t:creature cmc=4",
	"t:creature cmc=3",
	"t:creature cmc=2",
	"t:creature cmc=1",
];
/** Timed runs of each arm per query, alternating which goes first, after WARMUP untimed ones. */
const RUNS = 9;
const WARMUP = 2;
const BASE_URL = "https://sylvan.example";

const lab = resolve(process.argv[2] ?? ".");
const pkg = resolve(process.argv[3] ?? "engine/wasm/pkg", "sylvan_engine_wasm_bg");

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
const parts = readdirSync(lab)
	.filter((d) => /^\d+$/.test(d))
	.map(Number)
	.sort((a, b) => a - b);
if (parts.length < 2) throw new Error(`${lab} holds no partitions 0, 1, …: see the head of this script`);
const engines: { glue: Glue; pages(): number }[] = [];
for (const k of parts) {
	const store = readdirSync(join(lab, String(k))).find((f) => f.endsWith(".store"));
	if (!store) throw new Error(`no store in ${lab}/${k}`);
	// The glue keeps its instance in a module global, so each partition gets its own copy of it.
	const glue = (await import(`${pathToFileURL(`${pkg}.js`).href}?partition=${k}`)) as Glue;
	const instance = new WebAssembly.Instance(compiled, {
		"./sylvan_engine_wasm_bg.js": glue as unknown as WebAssembly.ModuleImports,
	});
	glue.__wbg_set_wasm(instance.exports);
	(instance.exports as { __wbindgen_start?: () => void }).__wbindgen_start?.();
	const bytes = readFileSync(join(lab, String(k), store));
	glue.begin_store_load(bytes.length);
	for (let at = 0; at < bytes.length; at += 1 << 20) glue.store_load_chunk(bytes.subarray(at, at + (1 << 20)));
	glue.finish_store_load();
	engines.push({ glue, pages: () => (instance.exports.memory as WebAssembly.Memory).buffer.byteLength / 65_536 });
}
const memory = () => engines.map((e) => e.pages());

/** One arm's gather of one query: the page, its replies, and the ms each half of the codec path took. */
async function gather(opts: EngineSearchOptions, own: number, lz4: boolean) {
	let sender = 0;
	let decode = 0;
	const replies: SearchKeysReply[] = [];
	const clients = engines.map(({ glue }, p): PartitionClient => {
		return {
			async searchKeys(o, asked, shaping) {
				const inline = p === own ? 0 : asked; // the coordinator's own partition, as partitionClients asks it
				const t = performance.now();
				const packed = glue.query_keys(o.filterTreeJson, optsJson(o), inline, shaping.shape, shaping.baseUrl);
				const sent = encodeReply(packed, inline, shaping, glue.reply_lz4_encode);
				if (p !== own) sender += performance.now() - t;
				const reply: SearchKeysReply = {
					...sent,
					storeKey: `card-store-v1-1-p${p}.store`,
					sortKeyVersion: glue.sort_key_version(),
					shape: shaping.shape,
				};
				if (p !== own) replies.push(reply);
				return reply;
			},
			async fetchRows(vpids, fields, _storeKey, shaping) {
				return {
					rowsBytes: glue.fetch_rows(Uint32Array.from(vpids), JSON.stringify(fields), shaping.shape, shaping.baseUrl),
					shape: shaping.shape,
				};
			},
		};
	});
	const coordinator = (engines[own] as (typeof engines)[number]).glue;
	const shaping: GatherShaping = {
		shape: "cards",
		baseUrl: BASE_URL,
		reshape: () => {
			throw new Error("no partition here is on an older build");
		},
		...(lz4
			? {
					decodeLz4: (frame: Uint8Array) => {
						const t = performance.now();
						const packet = coordinator.reply_lz4_decode(frame);
						decode += performance.now() - t;
						return packet;
					},
				}
			: {}),
	};
	const page = await runTwoPhase(clients, opts, shaping);
	return { total: page.total, body: joinJsonArray(page.slots), replies, sender, decode };
}

const optsJson = (o: EngineSearchOptions) =>
	JSON.stringify({
		unique: o.unique,
		prefer: o.prefer,
		orderby: o.orderby,
		direction: o.direction,
		limit: o.limit,
		offset: o.offset,
		fields: o.fields,
		include_multilingual: false,
	});
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const median = (xs: number[]) => xs.slice().sort((a, b) => a - b)[xs.length >> 1] as number;

const loaded = memory();
interface Row {
	q: string;
	total: number;
	rawBytes: number;
	sentBytes: number;
	largestRaw: number;
	replies: number;
	frames: number;
	senderRawMs: number;
	senderLz4Ms: number;
	decodeMs: number;
}
const rows: Row[] = [];
for (const q of QUERIES) {
	const parsed = parseScryfallQueryWithDirectives(q);
	const gate = await applyExtrasGate({} as never, parsed.tree, parsed);
	const filterTreeJson = canonicalStringify(scryfallNegations(gate.tree) as FilterValue);
	const opts: EngineSearchOptions = {
		filterTreeJson,
		unique: "card",
		prefer: "default",
		orderby: "name",
		direction: "asc",
		limit: 175,
		offset: 0,
		fields: [...CARD_OBJECT_FIELDS],
	};
	const own = gatherPartitionOf(filterTreeJson, engines.length);
	const raw = await gather(opts, own, false);
	const lz4 = await gather(opts, own, true);
	if (raw.total !== lz4.total || Buffer.compare(raw.body, lz4.body) !== 0) throw new Error(`the page changed: ${q}`);
	const rawBytes = raw.replies.map((r) => r.packed.byteLength);
	const frames = lz4.replies.filter((r) => r.encoding === REPLY_LZ4);
	const times: Record<"raw" | "lz4" | "decode", number[]> = { raw: [], lz4: [], decode: [] };
	for (let i = 0; i < WARMUP + RUNS; i++) {
		for (const on of i % 2 ? [true, false] : [false, true]) {
			const run = await gather(opts, own, on);
			if (i < WARMUP) continue;
			times[on ? "lz4" : "raw"].push(run.sender);
			if (on) times.decode.push(run.decode);
		}
	}
	rows.push({
		q,
		total: raw.total,
		rawBytes: sum(rawBytes),
		sentBytes: sum(lz4.replies.map((r) => r.packed.byteLength)),
		largestRaw: Math.max(...rawBytes),
		replies: lz4.replies.length,
		frames: frames.length,
		senderRawMs: median(times.raw),
		senderLz4Ms: median(times.lz4),
		decodeMs: median(times.decode),
	});
}

const table = (name: string, of: Row[]) => {
	const t = (k: "rawBytes" | "sentBytes" | "replies" | "frames" | "senderRawMs" | "senderLz4Ms" | "decodeMs") =>
		sum(of.map((r) => r[k]));
	const each = (ms: number) => `${(ms / of.length).toFixed(2)}ms`;
	console.log(
		`${name}: ${of.length} queries, ${t("frames")} of ${t("replies")} replies compressed; ` +
			`${t("rawBytes")} -> ${t("sentBytes")} bytes (-${(100 * (1 - t("sentBytes") / t("rawBytes"))).toFixed(1)}%); ` +
			`a query: senders ${each(t("senderRawMs"))} -> ${each(t("senderLz4Ms"))} (summed over siblings), ` +
			`coordinator decode +${each(t("decodeMs"))}`,
	);
};
table(
	"full pages",
	rows.filter((r) => r.total >= 175 * 2),
);
table("all", rows);
console.log(
	`every page byte-identical; wasm pages after load ${loaded.join(",")}; after both arms ${memory().join(",")}`,
);
writeFileSync(join(lab, "reply-lz4.json"), `${JSON.stringify({ loaded, after: memory(), rows }, null, "\t")}\n`);
