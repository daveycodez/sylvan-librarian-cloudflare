// The Node half of scripts/eager-functions.ts: which functions does an isolate's FIRST request call?
//
//   node eager-functions-probe.mjs <bundle.js> <kv.json> <out.json> <path>...
//
// Every path gets its own instance of the bundle, as a cold isolate would, and V8's precise coverage
// says what ran between the end of module evaluation and the end of the response. KV and the colo
// cache are the synthetic store in <kv.json>; the engine object answers an empty page. Written:
// for each path, the end offsets in the bundle of the functions called.

import { readFileSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const [bundle, kvFile, outFile, ...paths] = process.argv.slice(2);
const kv = new Map(
	Object.entries(JSON.parse(readFileSync(kvFile, "utf8"))).map(([k, v]) => [k, Buffer.from(v, "base64")]),
);

const RUNTIME = `class Base { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class DurableObject extends Base {}
export class WorkerEntrypoint extends Base {}`;
registerHooks({
	resolve(specifier, context, next) {
		if (specifier.startsWith("cloudflare:")) {
			return { url: `data:text/javascript,${encodeURIComponent(RUNTIME)}`, shortCircuit: true };
		}
		if (/\.(wasm|txt|css|html|ico|webp)$/.test(specifier)) {
			return { url: "data:text/javascript,export default {}", shortCircuit: true };
		}
		return next(specifier, context);
	},
});

const plain = (key) => {
	const v = kv.get(key);
	return v && new Uint8Array(v).buffer;
};
globalThis.caches = {
	default: {
		async match(url) {
			const v = plain(decodeURIComponent(new URL(url.url ?? url).pathname.slice(1)));
			return v && new Response(v);
		},
		async put() {},
		async delete() {},
	},
};
const PAGE = new TextEncoder().encode("[]");
const HEADERS = { "x-gathered": "12", "x-acquire-ms": "0", "content-type": "application/json" };
const engine = {
	fetch: async () => new Response(PAGE, { headers: HEADERS }),
	gatherSearchAsJson: async () => ({ totalCards: 0, rowCount: 0, cardsBytes: PAGE }),
	searchCardsAsJson: async () => ({ totalCards: 0, rowCount: 0, cardsBytes: PAGE }),
	typeAndKeywordCounts: async () => ({ types: {}, keywords: {} }),
};
const namespace = (stub) => ({
	idFromName: (name) => ({ name, toString: () => name }),
	get: () => stub,
});
const env = {
	RATE_LIMIT_ENABLED: "0",
	GATHER_SAMPLE_RATE: "0",
	STORE_KV: {
		async get(key, type) {
			const v = plain(key);
			if (!v) return null;
			const as = typeof type === "string" ? type : (type?.type ?? "text");
			if (as === "arrayBuffer") return v;
			if (as === "stream") return new Response(v).body;
			const text = new TextDecoder().decode(v);
			return as === "json" ? JSON.parse(text) : text;
		},
		async getWithMetadata(key, type) {
			return { value: await this.get(key, type), metadata: null };
		},
	},
	SEARCH_ENGINE: namespace(engine),
	RATE_LIMITER: namespace({}),
	IMPORT_COORDINATOR: namespace({}),
	PLACEMENT_PROBE: namespace({}),
};

const session = new Session();
session.connect();
await session.post("Profiler.enable");
await session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
const log = console.log;
const called = {};
for (const [i, path] of paths.entries()) {
	const url = `${pathToFileURL(bundle).href}?${i}`;
	const { default: Worker } = await import(url);
	const waits = [];
	const ctx = { waitUntil: (p) => waits.push(p), passThroughOnException() {} };
	const request = new Request(`https://example.com${path}`);
	Object.defineProperty(request, "cf", { value: { colo: "IAD", continent: "NA", country: "US" } });
	console.log = () => {};
	await session.post("Profiler.takePreciseCoverage"); // reading resets the counts
	const response = await new Worker(ctx, env).fetch(request);
	await response.arrayBuffer();
	await Promise.allSettled(waits);
	const { result } = await session.post("Profiler.takePreciseCoverage");
	console.log = log;
	const script = result.find((s) => s.url.endsWith(`worker.mjs?${i}`));
	const ends = script.functions.filter((f) => f.ranges[0].count > 0).map((f) => f.ranges[0].endOffset);
	log(`${response.status} ${path}: ${ends.length} functions`);
	if (response.status !== 200) process.exitCode = 1;
	called[path] = ends;
}
writeFileSync(outFile, JSON.stringify(called));
