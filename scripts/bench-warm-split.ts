// The warm split (src/engine/warm-split.ts) in local workerd: the real SearchEngine class, its real
// limiter, hedges, tickets and call to itself, over a stand-in store.
//
//   bun scripts/bench-warm-split.ts [--partitions 12] [--reps 40]
//
// WHAT THE NUMBERS ARE. Loopback RPC in one process, and SYNTHETIC delays: `delay` is a timer in every
// sibling, `stalled` holds chosen siblings for the 3.2s seen in production. Each reply is 30 made-up
// rows of 3.3KB, the size of a real card reply. They show the scheduling and that the pages are the
// same bytes. They are not a production latency, and workerd here does not enforce the six-connection
// limit, count Durable Object requests, or put objects on different hosts. The trial's own log lines
// in production are the measurement (CARD-PARTITIONING.md, "The warm split").

import { build } from "esbuild";
import { Miniflare } from "miniflare";

const flag = (name: string, fallback: number) => {
	const at = process.argv.indexOf(`--${name}`);
	return at < 0 ? fallback : Number(process.argv[at + 1]);
};
const WIDTH = flag("partitions", 12);
const REPS = flag("reps", 40);
const root = new URL("..", import.meta.url).pathname;

/** Every name search-engine-do.ts imports from the store; the ones a gather uses do something. */
const STORE = `
import { encodeKeyPacket, encodeRowPacket } from "./gather";
import { ARCHIVE_FORMAT_VERSION } from "./store-kv";
export const bench = { delay: 0, stuck: [], stallMs: 3200 };
const WIDTH = ${WIDTH};
const text = new TextEncoder();
const part = (label) => Number(label.slice(label.lastIndexOf("-p") + 2));
const key = (p) => "card-store-v1-7-p" + p + ".store";
const row = (p, i) => text.encode(JSON.stringify({ name: p + "/" + i, text: String.fromCharCode(97 + ((p + i) % 26)).repeat(3300) }));
const rows = Array.from({ length: WIDTH }, (_, p) => Array.from({ length: 40 }, (_, i) => row(p, i)));
const entries = rows.map((mine, p) => mine.map((_, i) => ({ vpid: i, key: new Uint8Array([i, p]) })));
const manifest = { store_key: "card-store-v1-7.store", store_bytes: WIDTH, built_at: "7", card_count: 40 * WIDTH,
	partition_count: WIDTH, format_version: ARCHIVE_FORMAT_VERSION,
	partitions: rows.map((_, p) => ({ store_key: key(p), store_bytes: 1, chunk_count: 1, card_count: 40 })) };
export const currentManifest = () => manifest;
export const tryGetLoadedEngine = () => bench;
export const residentEngineLabels = () => [];
export async function getEngine(_env, { label }) {
	const p = part(label);
	if (p === 0) return bench;
	const wait = label.startsWith("engine-oc-") && bench.stuck.includes(p) ? bench.stallMs : bench.delay;
	if (wait > 0) await new Promise((done) => setTimeout(done, wait));
	return bench;
}
export function gatherOps(label) {
	const p = part(label);
	return { storeKey: key(p), sortKeyVersion: () => 1,
		queryKeys: (_opts, inline) => encodeKeyPacket({ total: 40, entries: entries[p], inlineRows: rows[p].slice(0, inline) }),
		fetchRows: (vpids) => encodeRowPacket(vpids.map((v) => rows[p][v])) };
}
const unused = () => { throw new Error("not part of a gather"); };
export { unused as autocompleteFromNames, unused as collectionPacketOf, unused as namesExactHolders,
	unused as namesFuzzyPlan, unused as namesSearchPartitions, unused as prefetchStore, unused as pruneToManifest,
	unused as refreshNow, unused as reserveStoreBuffer, unused as settleInFlightLoad, unused as swapToStore };
`;

const WORKER = `
import { SearchEngine as Real } from "./search-engine-do";
import { bench } from "./store";
import { resetGatherHealthForTests } from "./gather-health";
import { HedgeEvidence, PhaseBuild, resetSiblingMemoryForTests } from "./sibling-hedge";
let naive = false, lostSelf = false, lines = [];
console.log = console.warn = (line) => lines.push(String(line));
// "naive": each half judges its late calls by itself alone, as the cold split's do.
for (const { prototype } of [HedgeEvidence, PhaseBuild]) {
	const link = prototype.link;
	prototype.link = function (peer) { if (!naive) link.call(this, peer); };
}
const issued = Object.getOwnPropertyDescriptor(HedgeEvidence.prototype, "issued").get;
Object.defineProperty(HedgeEvidence.prototype, "issued", { get() { return naive ? this.sent : issued.call(this); } });
export class SearchEngine extends Real {
	async fetch(request) {
		if (lostSelf) await new Promise((done) => setTimeout(done, bench.stallMs));
		return super.fetch(request);
	}
}
const OPTS = { filterTreeJson: "{}", unique: "card", prefer: "default", orderby: "name", direction: "asc", limit: 175, offset: 0, fields: [] };
export default { async fetch(request, env) {
	const { mode, delay, stuck, reset, at, lost } = await request.json();
	const engine = env.SEARCH_ENGINE.get(env.SEARCH_ENGINE.idFromName("engine-oc-p0"));
	Math.random = () => (mode === "control" ? 0.75 : 0);
	naive = mode === "naive"; lostSelf = false;
	if (reset) {
		// Every sibling heard from a moment ago, and no stall remembered.
		resetGatherHealthForTests(); resetSiblingMemoryForTests();
		Object.assign(bench, { delay: 0, stuck: [] });
		await engine.gatherScryfallSearch(OPTS, "https://x");
	}
	Object.assign(bench, { delay, stuck });
	lines = [];
	lostSelf = lost;
	const pages = await Promise.all(Array.from({ length: at }, () => engine.gatherScryfallSearch(OPTS, "https://x")));
	const hashes = await Promise.all(pages.map(async (p) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", p.cardsBytes))].join()));
	return Response.json({ hashes, rows: pages.map((p) => p.rowCount), lines, bytes: pages[0].cardsBytes.length });
} };
`;

const bundled = await build({
	stdin: { contents: WORKER, resolveDir: `${root}src/engine`, loader: "js" },
	bundle: true,
	write: false,
	format: "esm",
	target: "es2022",
	external: ["cloudflare:workers"],
	plugins: [
		{
			name: "stand-in store",
			setup(b) {
				b.onResolve({ filter: /^\.\/store$/ }, () => ({ path: "store", namespace: "bench" }));
				b.onLoad({ filter: /.*/, namespace: "bench" }, () => ({ contents: STORE, resolveDir: `${root}src/engine` }));
			},
		},
	],
});
const workerd = () =>
	new Miniflare({
		modules: true,
		script: bundled.outputFiles[0]?.text ?? "",
		compatibilityDate: "2026-08-01",
		bindings: { WARM_SPLIT_EXPERIMENT: "100" },
		durableObjects: { SEARCH_ENGINE: { className: "SearchEngine", useSQLite: true } },
	});
const mf = workerd();

type Mode = "control" | "split" | "naive";
let page: string | null = null;
async function run(mode: Mode, delay: number, stuck: number[] = [], at = 1, reset = false, on = mf, lost = false) {
	const body = JSON.stringify({ mode, delay, stuck, reset, at, lost });
	const started = performance.now();
	const response = await on.dispatchFetch("https://bench/", { method: "POST", body });
	const text = await response.text();
	const outside = performance.now() - started;
	if (!response.ok) throw new Error(text);
	const reply = JSON.parse(text) as { hashes: string[]; rows: number[]; lines: string[] };
	page ??= reply.hashes[0] as string;
	if (reply.hashes.some((h) => h !== page) || reply.rows.some((n) => n !== 175)) throw new Error("the page changed");
	const trials = reply.lines.filter((l) => l.includes("warm split trial"));
	const group = mode === "control" ? "none" : lost ? "abandoned" : "answered";
	if (trials.length !== at || trials.some((l) => !l.includes(`group=${group} `))) throw new Error(trials.join("\n"));
	// A stalled run also warms the region first, so its gather is timed by its own line.
	return reset ? Number(/ ms=(\d+)/.exec(trials[0] as string)?.[1]) : outside;
}
const at = (sorted: number[], q: number) => (sorted[Math.ceil(sorted.length * q) - 1] as number).toFixed(1);

try {
	for (const mode of ["control", "split"] as const) for (let i = 0; i < 20; i++) await run(mode, 0);
	console.log(`${WIDTH} partitions, ${REPS} runs each, every page the same bytes\n`);
	console.log("sibling delay | gathers at once | control ms p50 / p95 | split ms p50 / p95");
	for (const [delay, together] of [
		[0, 1],
		[15, 1],
		[40, 1],
		[0, 8],
		[15, 8],
	] as const) {
		const took = { control: [] as number[], split: [] as number[] };
		for (let i = 0; i < REPS; i++) {
			for (const mode of i % 2 ? (["control", "split"] as const) : (["split", "control"] as const)) {
				took[mode].push(await run(mode, delay, [], together));
			}
		}
		const show = (list: number[]) => {
			const sorted = list.sort((a, b) => a - b);
			return `${at(sorted, 0.5)} / ${at(sorted, 0.95)}`;
		};
		console.log(`${delay}ms | ${together} | ${show(took.control)} | ${show(took.split)}`);
	}
	console.log("\nstalled siblings (3.2s) | control ms | naive split ms | split ms, 2 runs each");
	const last = (n: number) => Array.from({ length: n }, (_, i) => WIDTH - n + i);
	// Nearly all waiting, so the cases run side by side, each in a workerd of its own.
	const lines = await Promise.all(
		[
			{ stuck: last(4) },
			{ stuck: [1, 2, 3, 4] },
			{ stuck: [3, 4, 7, 8] },
			{ stuck: last(6) },
			{ stuck: [1, 2, 3, 4, 5], lost: true },
		].map(async ({ stuck, lost = false }) => {
			const own = workerd();
			try {
				const cells: string[] = [];
				for (const mode of ["control", "naive", "split"] as const) {
					const ms: number[] = [];
					for (let i = 0; i < 2; i++) ms.push(await run(mode, 5, stuck, 1, true, own, lost));
					cells.push(ms.join(", "));
				}
				return `p${stuck.join(",p")}${lost ? " and the group call" : ""} | ${cells.join(" | ")}`;
			} finally {
				await own.dispose();
			}
		}),
	);
	console.log(lines.join("\n"));
} finally {
	await mf.dispose();
}
