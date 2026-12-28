// What a tag search costs the WORKER in local workerd, for two builds and both forms of the tag alias
// value: with its index (src/engine/tag-alias-index.ts) and without.
//
//   bunx wrangler deploy --dry-run --outdir /tmp/after         # and the same in a checkout of the
//   bun scripts/bench-tag-aliases.ts /tmp/before /tmp/after    # other commit, into /tmp/before
//
//   --runs 11          samples of each case; the medians are printed
//   --parallel 3       samples at a time: more is quicker, and noisier in CPU time
//   --cache hit        hit: the colo holds the values. miss: every value is a KV read
//   --shapes "^first"  a pattern for the shapes to run
//   --kv <dir>         KV values to serve, a file each, named by its key through encodeURIComponent: a
//                      real store's manifest, routing filter, oracle tags and alias map. Without it
//                      they are the few cards of scripts/eager-functions.ts and the alias map of
//                      tests/fixtures, and the searches cost less than production's
//   --v8-flags=--min-semi-space-size=16   garbage collection kept out of the numbers
//
// The arms are both builds on both values, because a deploy and a rollback run each pair. Every sample
// is a process of its own, measured from idle to idle around the last request of the shape, so an
// isolate's start is not in it. The engine objects are stubs that answer 850 KB, as a page does; KV and
// the colo's cache are another process.
//
// macOS only: it reads a process's instructions and CPU time from proc_pid_rusage. Read the
// instructions first: they repeat to about 2%, and CPU time follows the machine's load.
//
// WHAT IT CANNOT SAY: what Cloudflare bills. Production's cold searches have cost about twice this
// machine's CPU time, and nothing here enforces a limit.

import { dlopen, FFIType, ptr } from "bun:ffi";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { formatManifestKey } from "../src/engine/store-kv";
import { withoutTagAliasIndex } from "../src/engine/tag-alias-index";
import {
	type AliasBuild,
	encodeTagAliases,
	hasTagAliasIndex,
	readTagAliasValue,
	tagAliasesKeyFor,
} from "../src/engine/tag-aliases";
import { syntheticStore } from "./eager-functions";

const { values: args, positionals: bundles } = parseArgs({
	allowPositionals: true,
	options: {
		runs: { type: "string", default: "11" },
		parallel: { type: "string", default: "3" },
		cache: { type: "string", default: "hit" },
		shapes: { type: "string", default: "" },
		kv: { type: "string" },
		"v8-flags": { type: "string", default: "" },
	},
});
if (process.platform !== "darwin") throw new Error("macOS only: see the header");
if (bundles.length !== 2) throw new Error("name two dry-run directories: before, then after");

const system = dlopen("/usr/lib/libSystem.B.dylib", {
	proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
	mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
});
const timebase = new Uint32Array(2);
system.symbols.mach_timebase_info(ptr(timebase));
const NS_PER_TICK = (timebase[0] as number) / (timebase[1] as number);

interface Usage {
	cpuMs: number;
	instructions: number;
	memoryMb: number;
}
/** `rusage_info_v4`: a uuid, then 64-bit fields. */
function usage(pid: number): Usage {
	const info = new BigUint64Array(60);
	if (system.symbols.proc_pid_rusage(pid, 4, ptr(info)) !== 0) throw new Error("proc_pid_rusage failed");
	const field = (i: number) => Number(info[2 + i]);
	return {
		cpuMs: ((field(0) + field(1)) * NS_PER_TICK) / 1e6,
		instructions: field(29) / 1e6,
		memoryMb: field(7) / 1e6,
	};
}
async function idle(pid: number): Promise<Usage> {
	let last = usage(pid);
	for (let i = 0; i < 40; i++) {
		await Bun.sleep(25);
		const now = usage(pid);
		if (now.instructions - last.instructions < 0.15) return now;
		last = now;
	}
	return last;
}

// ── the values ────────────────────────────────────────────────────────────────

const store = new Map<string, Uint8Array>();
if (args.kv) {
	for (const name of readdirSync(args.kv)) {
		if (name.includes("card-store")) continue;
		store.set(decodeURIComponent(name), new Uint8Array(readFileSync(join(args.kv, name))));
	}
} else {
	for (const [key, value] of Object.entries(await syntheticStore())) store.set(key, Buffer.from(value, "base64"));
}
// The map the Worker will ask for: a store's snapshot may hold its rollback build's beside it.
const manifest = store.get(formatManifestKey());
if (!manifest) throw new Error(`the KV values hold no ${formatManifestKey()}`);
const aliasKey = tagAliasesKeyFor(JSON.parse(new TextDecoder().decode(manifest)) as AliasBuild);
if (!aliasKey || !store.has(aliasKey))
	throw new Error(`the KV values hold no alias map for their manifest: ${aliasKey}`);
const fixture = join(import.meta.dir, "../tests/fixtures/tag-aliases.json");
// Without the index a snapshot's map may carry already, which would put one in every arm.
const map = withoutTagAliasIndex(
	args.kv ? new TextDecoder().decode(store.get(aliasKey)) : readFileSync(fixture, "utf8"),
);
const encoded = await encodeTagAliases(map);
if (!encoded.indexed) throw new Error("the alias map cannot be indexed");
const VALUES = { tables: new TextEncoder().encode(map), indexed: encoded.bytes };
for (const [form, value] of Object.entries(VALUES)) {
	const opens = hasTagAliasIndex(await readTagAliasValue(value));
	if (opens !== (form === "indexed"))
		throw new Error(`the "${form}" value opens ${opens ? "with" : "without"} an index`);
}

const ARMS = [
	{ name: "before, tables", bundle: bundles[0] as string, value: VALUES.tables },
	{ name: "before, indexed", bundle: bundles[0] as string, value: VALUES.indexed },
	{ name: "after, tables", bundle: bundles[1] as string, value: VALUES.tables },
	{ name: "after, indexed", bundle: bundles[1] as string, value: VALUES.indexed },
];

// ── the shapes: the last request of each is the one measured ──────────────────

const search = (q: string) => `/cards/search?q=${encodeURIComponent(q)}`;
const slugs = [...new Set(encoded.tables.oracle.values())];
/** `count` tags that exist, spelled as their slugs; `from` varies them. */
const tags = (count: number, from = 0) =>
	Array.from({ length: count }, (_, i) => `otag:${slugs[(i * 37 + from * 11) % slugs.length]}`).join(" or ");
const unknown = (count: number, from = 0) =>
	Array.from({ length: count }, (_, i) => `otag:zz${(i + from * 300 + 1300).toString(36)}`).join(" or ");
const SHAPES: Record<string, string[]> = {
	"first: lightning bolt": [search("lightning bolt")],
	"first: otag:ramp": [search("otag:ramp")],
	"first: atag:dragon": [search("atag:dragon")],
	"first: otag:board-wipe": [search("otag:board-wipe")],
	"first: is:fetchland": [search("is:fetchland")],
	"first tag, 2nd search": [search("t:goblin c:r"), search("otag:ramp")],
	"2nd tag search": [search("atag:dragon"), search("otag:ramp")],
	"20th tag search": Array.from({ length: 20 }, (_, i) => search(tags(1, i))),
	"first: 100 tags": [`/search?q=${encodeURIComponent(tags(100))}`],
	"4th: 100 tags": [0, 1, 2, 3].map((i) => `/search?q=${encodeURIComponent(tags(100, i))}`),
	"first: 250 unknown tags": [`/search?q=${encodeURIComponent(unknown(250))}`],
	"4th: 250 unknown tags": [0, 1, 2, 3].map((i) => `/search?q=${encodeURIComponent(unknown(250, i))}`),
	"4th: no tags": ["t:goblin c:r", "lightning bolt", "t:elf", "t:wizard c:u"].map(search),
};
const shapes = Object.keys(SHAPES).filter((shape) => new RegExp(args.shapes).test(shape));

// ── workerd ───────────────────────────────────────────────────────────────────

const ENTRY = `
import { DurableObject } from "cloudflare:workers";
import W, { ImportCoordinator, PlacementProbe, RateLimiter } from "./index.js";
export default W;
export { ImportCoordinator, PlacementProbe, RateLimiter };
const PAGE = new Uint8Array(850_000).fill(32); PAGE[0] = 91; PAGE[849_999] = 93;
export class SearchEngine extends DurableObject {
	async gatherSearchAsJson() { return { totalCards: 175, rowCount: 175, cardsBytes: PAGE }; }
	async searchCardsAsJson() { return { totalCards: 175, rowCount: 175, cardsBytes: PAGE }; }
	async fetch(request) {
		await request.text();
		return new Response(PAGE, { headers: { "x-gathered": "12", "x-acquire-ms": "0", "content-type": "application/json" } });
	}
}
console.log = () => {};
`;
const OBJECTS = {
	IMPORT_COORDINATOR: "ImportCoordinator",
	SEARCH_ENGINE: "SearchEngine",
	RATE_LIMITER: "RateLimiter",
	PLACEMENT_PROBE: "PlacementProbe",
};
const WORKERD = join(import.meta.dir, "../node_modules/.bin/workerd");
const work = mkdtempSync(join(tmpdir(), "bench-tag-aliases-"));
const calls = new Map<string, number>();

/** KV and the colo's cache for one arm. */
function outside(arm: (typeof ARMS)[number]) {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 60,
		fetch(request) {
			if (request.method !== "GET") return new Response(null, { status: 204 });
			const key = decodeURIComponent(new URL(request.url).pathname.slice(1));
			const cache = (request.headers.get("host") ?? "").includes("edge-cache");
			const value = (key === aliasKey ? arm.value : store.get(key)) as Uint8Array<ArrayBuffer> | undefined;
			const call = `${arm.name} | ${cache ? "cache" : "KV"} | ${key.replace(/-v\d+-\d+.*/, "")}`;
			calls.set(call, (calls.get(call) ?? 0) + 1);
			if (!cache) return new Response(value ?? null, { status: value ? 200 : 404 });
			return value && args.cache === "hit"
				? new Response(value, { headers: { "cf-cache-status": "HIT", "cache-control": "public, max-age=86400" } })
				: new Response(null, { status: 504, headers: { "cf-cache-status": "MISS" } });
		},
	});
}
const servers = new Map(ARMS.map((arm) => [arm, outside(arm)]));

function config(arm: (typeof ARMS)[number], port: number): string {
	// Paths beside the config: capnp takes an absolute one for a path of its own.
	const dir = `bundle-${bundles.indexOf(arm.bundle)}`;
	const embed = (name: string, kind: string, path: string) =>
		`(name=${JSON.stringify(name)}, ${kind} = embed ${JSON.stringify(path)})`;
	const files = readdirSync(arm.bundle).filter((file) => /\.(wasm|txt)$/.test(file));
	const modules = [
		embed("entry.js", "esModule", "entry.js"),
		embed("index.js", "esModule", `${dir}/index.js`),
		...files.map((file) => embed(`./${file}`, file.endsWith(".wasm") ? "wasm" : "text", `${dir}/${file}`)),
	];
	const flags = args["v8-flags"].split(" ").filter(Boolean);
	const objects = Object.entries(OBJECTS);
	return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
	services=[(name="main", worker = .w), (name="ext", external=(address="127.0.0.1:${servers.get(arm)?.port}", http=()))],
	v8Flags=${JSON.stringify(flags)},
	sockets=[(name="http", address="127.0.0.1:${port}", http=(), service="main")]);
const w :Workerd.Worker = (modules=[${modules.join(",")}], compatibilityDate="2026-08-01",
	cacheApiOutbound="ext", globalOutbound="ext",
	bindings=[(name="STORE_KV", kvNamespace="ext"), (name="RATE_LIMIT_ENABLED", text="1"), (name="GATHER_SAMPLE_RATE", text="0"),
		${objects.map(([name, cls]) => `(name="${name}", durableObjectNamespace="${cls}")`).join(",")}],
	durableObjectNamespaces=[${objects.map(([, cls]) => `(className="${cls}", uniqueKey="${cls}", enableSql=true)`).join(",")}],
	durableObjectStorage=(inMemory=void));`;
}

let nextPort = 21_000 + Math.floor(Math.random() * 20_000);
interface Sample extends Usage {
	start: number;
}
async function sample(arm: (typeof ARMS)[number], shape: string): Promise<Sample> {
	const port = nextPort++;
	const file = join(work, `${port}.capnp`);
	writeFileSync(file, config(arm, port));
	const worker = Bun.spawn([WORKERD, "serve", file], { stdout: "ignore", stderr: "pipe" });
	const get = async (path: string): Promise<number> => {
		const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { "cf-connecting-ip": "10.0.0.1" } });
		await response.arrayBuffer();
		return response.status;
	};
	try {
		for (let tries = 0; ; tries++) {
			try {
				await get("/no-such-page");
				break;
			} catch {
				if (tries > 200 || worker.exitCode !== null) {
					worker.kill("SIGKILL");
					throw new Error(`workerd did not start: ${await new Response(worker.stderr).text()}`);
				}
				await Bun.sleep(20);
			}
		}
		const start = (await idle(worker.pid)).instructions;
		let before: Usage | undefined;
		for (const path of SHAPES[shape] as string[]) {
			before = await idle(worker.pid);
			const status = await get(path);
			if (status !== 200) throw new Error(`${shape}: ${path.slice(0, 80)} answered ${status}`);
		}
		const after = await idle(worker.pid);
		return {
			cpuMs: after.cpuMs - (before as Usage).cpuMs,
			instructions: after.instructions - (before as Usage).instructions,
			memoryMb: after.memoryMb,
			start,
		};
	} finally {
		// SIGKILL: on SIGTERM workerd first waits for whatever the last request left open.
		worker.kill("SIGKILL");
		await worker.exited;
		rmSync(file, { force: true });
	}
}

const middle = (samples: Sample[], of: keyof Sample) =>
	samples.map((s) => s[of]).sort((a, b) => a - b)[samples.length >> 1] as number;

try {
	writeFileSync(join(work, "entry.js"), ENTRY);
	for (const [i, bundle] of bundles.entries()) cpSync(bundle, join(work, `bundle-${i}`), { recursive: true });
	const jobs = Array.from({ length: Number(args.runs) }, () =>
		shapes.flatMap((shape) => ARMS.map((arm) => ({ arm, shape }))),
	).flat();
	const samples = new Map<string, Sample[]>();
	await Promise.all(
		Array.from({ length: Number(args.parallel) }, async () => {
			for (let job = jobs.shift(); job; job = jobs.shift()) {
				const id = `${job.shape}|${job.arm.name}`;
				const taken = await sample(job.arm, job.shape);
				samples.set(id, [...(samples.get(id) ?? []), taken]);
			}
		}),
	);
	console.log(
		`${args.runs} runs, cache ${args.cache}, alias value ${VALUES.tables.byteLength} -> ${VALUES.indexed.byteLength} bytes`,
	);
	for (const shape of shapes) {
		console.log(`\n${shape}`);
		for (const arm of ARMS) {
			const got = samples.get(`${shape}|${arm.name}`) as Sample[];
			const spread = got.map((s) => s.instructions);
			console.log(
				`  ${arm.name.padEnd(16)} ${middle(got, "instructions").toFixed(1).padStart(6)} M instructions ` +
					`[${Math.min(...spread).toFixed(1)}..${Math.max(...spread).toFixed(1)}]  ` +
					`${middle(got, "cpuMs").toFixed(2).padStart(6)} ms CPU  ${middle(got, "memoryMb").toFixed(1)} MB  ` +
					`start ${middle(got, "start").toFixed(0)} M`,
			);
		}
	}
	console.log("\nreads outside the Worker, all samples");
	for (const [call, count] of [...calls].sort()) console.log(`  ${call}: ${count}`);
} finally {
	for (const server of servers.values()) server.stop(true);
	rmSync(work, { recursive: true, force: true });
}
process.exit(0);
