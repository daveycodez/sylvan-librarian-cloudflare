// Remake scripts/eager-functions.json: the functions scripts/build-worker.ts has V8 compile when the
// Worker loads, because an isolate's first search runs them whatever it asks.
//
//   bun scripts/eager-functions.ts [--share 0.5]
//
// Needs Node (V8's coverage; bun runs on another engine). Run it when the search path changes: the
// list names functions, so one that is renamed or moved is lost from it, and
// tests/scripts/build-worker.test.ts says so.
//
// THE SHARE. A function compiled at load costs every isolate its compile, search or not, and pays
// back only when a request calls it. SHARE is the part of the searches below that must run a function
// for it to be listed.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";
import { encodeOracleTagPartitions, oracleTagsKey } from "../src/engine/oracle-tag-partitions";
import { buildRoutingFilter, nameKey, scryfallIdKey } from "../src/engine/routing-filter";
import {
	ARCHIVE_FORMAT_VERSION,
	formatManifestKey,
	gzipBytes,
	PARTITION_HASH_ALGO,
	routingFilterKey,
} from "../src/engine/store-kv";
import { tagAliasesKey } from "../src/engine/tag-aliases";
import { bundledModules, bundleWorker, EAGER_FUNCTIONS_FILE, type FunctionList, ROOT } from "./build-worker";

const SHARE = 0.5;

/**
 * `--share`, or SHARE without one. Throws on anything but a fraction above 0 and up to 1: NaN and 0
 * both leave no function out, and the list is what a deploy compiles.
 */
export function shareOf(args: string[]): number {
	const { share } = parseArgs({ args, options: { share: { type: "string" } } }).values;
	if (share === undefined) return SHARE;
	const fraction = /^\d*\.?\d+$/.test(share) ? Number(share) : Number.NaN;
	if (!(fraction > 0 && fraction <= 1)) {
		throw new Error(`--share ${JSON.stringify(share)}: expected a fraction above 0 and up to 1, like 0.5`);
	}
	return fraction;
}

/** One first search of each kind, over both routes that answer them. */
const FIRST_SEARCHES = [
	"/cards/search?q=lightning+bolt",
	"/cards/search?q=t:goblin+c:r",
	'/cards/search?q=!"Lightning Bolt"',
	"/cards/search?q=otag:ramp",
	"/cards/search?q=lang:ja+t:goblin",
	"/cards/search?q=is:fetchland",
	"/cards/search?q=o:flying+cmc<=3+f:modern&order=cmc&dir=desc",
	"/cards/search?q=set:war+r:mythic&unique=prints",
	"/cards/search?q=(t:elf+or+t:druid)+-c:u+pow>2&page=2",
	"/cards/search?q=éclair",
	"/search?q=lightning+bolt",
	"/search?q=t:elf+mv=1",
	"/search?q=art:dragon",
];

const BUILT_AT = "1700000000";
const PARTITIONS = 12;

/** The four KV values a router reads before it can place a search, from a store of a few cards, in base64. */
export async function syntheticStore(): Promise<Record<string, string>> {
	const names = ["Lightning Bolt", "Counterspell", "Goblin Guide", "Llanowar Elves"];
	const entries = names.flatMap((name, i) => [
		{ key: scryfallIdKey(`00000000-0000-4000-8000-00000000000${i}`), partition: i },
		{ key: nameKey(name.toLowerCase()) as string, partition: i },
	]);
	const routing = buildRoutingFilter(
		entries,
		{ builtAt: BUILT_AT, partitionCount: PARTITIONS, partitionHash: PARTITION_HASH_ALGO },
		7,
	);
	const otagsKey = oracleTagsKey(ARCHIVE_FORMAT_VERSION, BUILT_AT);
	const tagLines = new TextEncoder().encode("0\tramp\n3\tramp\n5\tdraw\n");
	const otags = await gzipBytes(encodeOracleTagPartitions([tagLines], PARTITIONS, PARTITION_HASH_ALGO));
	const store = `card-store-v${ARCHIVE_FORMAT_VERSION}-${BUILT_AT}`;
	const manifest = {
		store_key: `${store}.store`,
		built_at: BUILT_AT,
		card_count: 48,
		printing_count: 96,
		upstream_commit: "synthetic",
		format_version: ARCHIVE_FORMAT_VERSION,
		store_bytes: 12_000_000,
		chunk_count: PARTITIONS,
		partition_count: PARTITIONS,
		partition_hash: PARTITION_HASH_ALGO,
		partitions: Array.from({ length: PARTITIONS }, (_, p) => ({
			store_key: `${store}-p${p}.store`,
			store_bytes: 1_000_000,
			chunk_count: 1,
			card_count: 4,
			printing_count: 8,
		})),
		tag_alias_counts: { oracle: 1, art: 1 },
		otags_key: otagsKey,
		otags_bytes: otags.byteLength,
	};
	const text = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
	const values: Record<string, Uint8Array> = {
		[formatManifestKey(ARCHIVE_FORMAT_VERSION)]: text(manifest),
		[routingFilterKey(ARCHIVE_FORMAT_VERSION, BUILT_AT)]: routing,
		[tagAliasesKey(ARCHIVE_FORMAT_VERSION, BUILT_AT)]: text({
			oracle: { "mana-ramp": "ramp" },
			art: { dragons: "dragon" },
		}),
		[otagsKey]: otags,
	};
	return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Buffer.from(v).toString("base64")]));
}

/** Probe the first searches and write the list of what `share` of them ran. */
async function remake(share: number): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "eager-functions-"));
	try {
		const bundleFile = join(dir, "worker.mjs");
		const { code: bundle } = await bundleWorker();
		writeFileSync(bundleFile, bundle);
		writeFileSync(join(dir, "kv.json"), JSON.stringify(await syntheticStore()));
		const probe = spawnSync(
			"node",
			[
				join(import.meta.dir, "eager-functions-probe.mjs"),
				bundleFile,
				join(dir, "kv.json"),
				join(dir, "called.json"),
				...FIRST_SEARCHES,
			],
			{ stdio: "inherit" },
		);
		if (probe.status !== 0) throw new Error("the probe failed: every first search must answer 200");
		const called = JSON.parse(readFileSync(join(dir, "called.json"), "utf8")) as Record<string, number[]>;
		const searches = new Map<number, number>();
		for (const ends of Object.values(called)) for (const end of ends) searches.set(end, (searches.get(end) ?? 0) + 1);

		const list: FunctionList = {};
		let count = 0;
		let bytes = 0;
		for (const f of [...bundledModules(bundle).values()].flatMap((module) => module.functions)) {
			if (!f.module.startsWith("src/") || (searches.get(f.end) ?? 0) < share * FIRST_SEARCHES.length) continue;
			// esbuild numbers a name two modules share; the list keeps the name the source spells.
			const spelled = f.owner ?? f.name;
			const name = spelled.replace(/\d+$/, (n) => (sourceNames(f.module).has(spelled) ? n : ""));
			list[f.module] = [...(list[f.module] ?? []), f.owner ? `${name}.${f.name}` : name];
			count++;
			bytes += f.end - f.start;
		}
		const sorted = Object.fromEntries(
			Object.keys(list)
				.sort()
				.map((module) => [module, (list[module] as string[]).sort()]),
		);
		writeFileSync(EAGER_FUNCTIONS_FILE, JSON.stringify(sorted));
		spawnSync(join(ROOT, "node_modules/.bin/biome"), ["format", "--write", EAGER_FUNCTIONS_FILE], { stdio: "inherit" });
		console.log(`${relative(ROOT, EAGER_FUNCTIONS_FILE)}: ${count} functions, ${bytes} bytes of the bundle`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * The functions and classes a source file has at its top level, by the name the module knows them by:
 * `C2` for `const C2 = class C {}`, whose `C` only the class itself can say.
 */
export function sourceNames(module: string, text = readFileSync(join(ROOT, module), "utf8")): Set<string> {
	const names = new Set<string>();
	for (const statement of ts.createSourceFile(module, text, ts.ScriptTarget.Latest).statements) {
		if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
			if (statement.name) names.add(statement.name.text);
		} else if (ts.isVariableStatement(statement)) {
			for (const { name, initializer } of statement.declarationList.declarations)
				if (ts.isIdentifier(name) && initializer && ts.isClassExpression(initializer)) names.add(name.text);
		}
	}
	return names;
}

if (import.meta.main) await remake(shareOf(process.argv.slice(2)));
