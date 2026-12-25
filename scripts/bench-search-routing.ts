// What the WORKER spends on a /cards/search before and after its one call to the engine: the term
// policy, the parse, the extras gate, picking the partitions, the request body, the headers. The
// real handler, PartitionedEngine and RemoteEngine; the Durable Object is a stub whose own work is
// left out of the time.
//
//   bun build scripts/bench-search-routing.ts --target=node --outfile /tmp/after.mjs
//   (cd <a checkout of the other commit, this script copied in> && bun build … --outfile /tmp/before.mjs)
//   node /tmp/after.mjs /tmp/before.mjs /tmp/after.mjs        # about 30 s
//
// Node (V8, as workerd is), not bun: 22.19, 23.9 or later, for `process.threadCpuUsage`. Each sample
// is a fresh process, because production isolates answer few requests each and the early ones run in
// the interpreter: read `2-20` as well as `warm`. The files are interleaved, so drift on the machine
// falls on all of them.
//
// WHAT IT CANNOT SAY: what Cloudflare bills. There is no network, routing filter, tag alias map,
// cache or client here, and this machine is not theirs. It compares two builds of the same code.

import { spawnSync } from "node:child_process";
import { PartitionedEngine } from "../src/engine/partitioned-engine";
import { RemoteEngine } from "../src/engine/remote-engine";
import type { StoreManifest } from "../src/engine/types";
import { securityHeaders } from "../src/routes/http";
import type { RouteContext } from "../src/routes/registry";
import { cardsSearchHandler } from "../src/routes/scryfall-compat/routes";

const NAMES = (
	"lightning bolt|sol ring|counterspell|path to exile|swords to plowshares|birds of paradise|dark ritual|" +
	"wrath of god|llanowar elves|goblin guide|brainstorm|ponder|preordain|fatal push|thoughtseize|" +
	"collected company|snapcaster mage|tarmogoyf|dark confidant|bloodbraid elf|siege rhino|lava spike|" +
	"rift bolt|searing blaze|skullcrack|boros charm|mana leak|remand|cryptic command|spell snare|" +
	"vendilion clique|celestial colonnade|scalding tarn|misty rainforest|verdant catacombs|arid mesa"
).split("|");
const names = (count: number, from: number): string[] =>
	Array.from({ length: count }, (_, i) => NAMES[(i + from) % NAMES.length] as string);

/**
 * The shapes production logs, `k` varying the values so that no request repeats the last. With no
 * routing filter to place a name, all but one are full gathers of the 12 partitions; the oracle ids
 * place themselves, and their lists ask 9 to 12.
 */
const SHAPES: Record<string, (k: number) => string> = {
	"two terms": (k) => `t:creature cmc<=${(k % 9) + 3}`,
	"8 exact names": (k) =>
		names(8, k)
			.map((n) => `!"${n}"`)
			.join(" or "),
	"25 exact names, gated": (k) =>
		`(${names(25, k)
			.map((n) => `!"${n}"`)
			.join(" or ")}) -t:land`,
	"20 oracle ids": (k) =>
		Array.from(
			{ length: 20 },
			(_, i) => `oracleid:00000000-0000-4000-8000-${String(i * 37 + k).padStart(12, "0")}`,
		).join(" or "),
	"30 groups of a word and a number": (k) => Array.from({ length: 30 }, (_, i) => `(spell ${i + k})`).join(" or "),
	"30 names as words": (k) =>
		`(${names(30, k)
			.map((n) => `(${n})`)
			.join(" or ")})`,
};
const REQUESTS = 60;
const RUNS = 15;

const cpu = (): number => {
	const { user, system } = (
		process as unknown as { threadCpuUsage(): { user: number; system: number } }
	).threadCpuUsage();
	return user + system;
};

/** One process: REQUESTS searches of one shape, the microseconds each took. */
async function sample(shape: string): Promise<number[]> {
	const query = SHAPES[shape] as (k: number) => string;
	// Node loads its fetch classes on first use, which workerd does not.
	for (let i = 0; i < 3; i++) {
		const first = new Response(new Uint8Array(100), { headers: { a: "1" } });
		await securityHeaders(new Response(first.body, first)).text();
		await new Request("https://engine/", { method: "POST", body: "{}" }).text();
	}
	console.log = () => {};
	const manifest = { partition_count: 12, built_at: "1725534567" } as unknown as StoreManifest;
	let stubbed = 0;
	let calls = 0;
	const stub = {
		fetch: async (request: Request): Promise<Response> => {
			const start = cpu();
			await request.text();
			const reply = new Response(new Uint8Array(100), { headers: { "x-gathered": "12", "x-acquire-ms": "0" } });
			stubbed += cpu() - start;
			calls++;
			return reply;
		},
	};
	const took: number[] = [];
	for (let k = 0; k < REQUESTS; k++) {
		const q = query(k);
		stubbed = 0;
		calls = 0;
		const start = cpu();
		const engine = new PartitionedEngine(
			() => new RemoteEngine(stub as never, "wnam", "LAX"),
			manifest,
			async () => manifest,
		);
		const ctx = {
			requestHost: "localhost",
			requestScheme: "https",
			getEngine: async () => engine,
			tagAliases: async () => null,
		} as unknown as RouteContext;
		const response = securityHeaders(await cardsSearchHandler(ctx, [], { q }));
		took.push(cpu() - start - stubbed);
		if (calls !== 1) throw new Error(`${calls} engine calls for ${q}`);
		if (response.status !== 200) throw new Error(`${response.status} for ${q}: ${await response.text()}`);
	}
	return took;
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[values.length >> 1] as number;
const mean = (values: number[]): number => values.reduce((s, v) => s + v, 0) / values.length;

const [first, ...rest] = process.argv.slice(2);
if (first === "--sample") {
	const print = console.log;
	print(JSON.stringify(await sample(rest[0] as string)));
} else {
	const files = first === undefined ? [process.argv[1] as string] : [first, ...rest];
	for (const shape of Object.keys(SHAPES)) {
		const samples = files.map((): number[][] => []);
		for (let run = 0; run < RUNS; run++) {
			for (let i = 0; i < files.length; i++) {
				const at = (i + run) % files.length;
				const child = spawnSync(process.execPath, [files[at] as string, "--sample", shape], { encoding: "utf8" });
				if (child.status !== 0) throw new Error(child.stderr);
				samples[at]?.push(JSON.parse(child.stdout));
			}
		}
		samples.forEach((runs, i) => {
			const us = (from: number, to: number) => Math.round(median(runs.map((r) => mean(r.slice(from, to)))));
			console.log(
				`${shape.padEnd(34)} ${String(files[i]).padEnd(24)} us: 1st ${us(0, 1)}  2nd ${us(1, 2)}  2-20 ${us(1, 20)}  warm ${us(40, REQUESTS)}`,
			);
		});
	}
}
