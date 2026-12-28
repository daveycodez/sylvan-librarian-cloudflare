// Publish the tag alias map for the build the LIVE manifest names, when none is there.
//
//   bun scripts/publish-tag-aliases.ts --remote     # production KV (deploy only — see kv-target.ts)
//   bun scripts/publish-tag-aliases.ts              # wrangler's local dev KV
//
// Both publishers write the map beside the store they build (src/engine/tag-aliases.ts): the
// deploy's seeder from the builder's sidecar, the nightly coordinator from the wasm import. This
// script covers the one build neither can reach — the store that is live RIGHT NOW, built before
// the map shipped with the store — so a deploy that skips the import (a routine code push) does
// not leave the Worker resolving no aliases until the next nightly. It runs from import-store.sh's
// skip path (the one deploy that publishes nothing else) and is a no-op once the live build
// carries its map.
//
// A MAP THAT ONLY LACKS ITS INDEX (src/engine/tag-alias-index.ts), or carries one that cannot be used,
// gets it added to the tables it already has: no dump is read, and no spelling changes its answer.
//
// A READ THAT DID NOT ANSWER IS NOT A MISSING MAP. When KV cannot be read, or indexing throws, the run
// fails: it reads no dump, writes nothing, and the map that is live stays as it is. Only a map known to
// be missing, from before the fold groups, or refused by every Worker is cut again.
//
// SUCH A MAP IS CUT FROM TODAY'S TAG DUMPS, not from the dumps the live store was built from, which
// the coordinator no longer has. Tags move slowly (one slug flip and 18 new aliases in five weeks
// of drift), so a map a day newer than its store is the right answer for a day; the next nightly
// publishes the exact one. The resolution rules are the wasm import's own — the same Rust the
// coordinator runs, fed the same JSONL — so this cannot disagree with it about what an alias is.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import { plugin } from "bun";
import { kvBytesMetadata } from "../src/engine/kv-retention";
import { ARCHIVE_FORMAT_VERSION, formatManifestKey, MANIFEST_KEY } from "../src/engine/store-kv";
import {
	type EncodedTagAliases,
	encodeTagAliases,
	hasTagAliasIndex,
	parseTagAliasTables,
	readTagAliasValue,
	tagAliasesKey,
} from "../src/engine/tag-aliases";
import type { StoreManifest } from "../src/engine/types";
import type { TagAliasTables } from "../src/parser/card-query-nodes";
import { kvTargetArgs, requireDeployEnvironment } from "./kv-target";
import { describeTagAliases, withTagAliasesFile } from "./tag-aliases-build";
import { wranglerArgv, wranglerFailure } from "./wrangler-cmd";

const REMOTE = process.argv.includes("--remote");
const BULK_DATA_URL = process.env.SCRYFALL_BULK_URL ?? "https://api.scryfall.com/bulk-data";
const USER_AGENT = "sylvan-librarian-cloudflare/publish-tag-aliases";
/** Lines per wasm call, the coordinator's own batch (LINES_PER_CALL in src/import-coordinator.ts). */
const LINES_PER_CALL = 2_000;

/** A `.wasm` import is a WebAssembly.Module under wrangler's CompiledWasm rule; under bun it is a
 * file path. Same load-time shim as scripts/import-harness/run.ts, registered before the module
 * that imports it is loaded. */
const WasmModule = WebAssembly.Module as unknown as new (bytes: ArrayBuffer) => WebAssembly.Module;
plugin({
	name: "wasm-as-module",
	setup(build) {
		build.onLoad({ filter: /\.wasm$/ }, async (args) => ({
			exports: { default: new WasmModule(await Bun.file(args.path).arrayBuffer()) },
			loader: "object",
		}));
	},
});

if (REMOTE) requireDeployEnvironment();
const target = await kvTargetArgs(REMOTE);

/**
 * The JSON at a key, or null when wrangler says the key is not there: remotely by failing with the API's
 * 404 for that very key, locally by printing "Value not found". Throws on anything else. "Not found"
 * alone proves nothing: a namespace can be not found too.
 */
async function kvGet(key: string): Promise<string | null> {
	const proc = Bun.spawn([...wranglerArgv(), "kv", "key", "get", key, ...target], { stdout: "pipe", stderr: "pipe" });
	const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	if ((await proc.exited) !== 0) {
		if (err.includes(`/values/${encodeURIComponent(key)} - 404:`)) return null;
		throw new Error(`could not read ${key}, so nothing was changed: ${wranglerFailure(`${err}\n${out}`)}`);
	}
	if (out.trim() === "Value not found") return null;
	const json = out.slice(Math.max(0, out.indexOf("{")));
	try {
		JSON.parse(json);
	} catch (cause) {
		throw new Error(`the read of ${key} did not answer whole JSON, so nothing was changed`, { cause });
	}
	return json;
}

async function kvPut(key: string, path: string): Promise<void> {
	// With its size, like every value the repo puts: the byte guard sums them (kv-retention.ts).
	const sized = ["--metadata", JSON.stringify(kvBytesMetadata(readFileSync(path).byteLength))];
	const proc = Bun.spawn([...wranglerArgv(), "kv", "key", "put", key, "--path", path, ...sized, ...target], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const out = await new Response(proc.stdout).text();
	const err = await new Response(proc.stderr).text();
	if ((await proc.exited) !== 0) {
		throw new Error(`wrangler kv key put ${key} failed: ${(err.trim() || out.trim()).split("\n").slice(-4).join(" ")}`);
	}
}

// ── which build, and does it already have a map ────────────────────────────────

// The build THIS deploy's Worker will serve: its own format's manifest, else a same-format legacy
// one (the fallback readManifest takes, x19). Another format's store is not this build's to fix.
const ownText = await kvGet(formatManifestKey(ARCHIVE_FORMAT_VERSION));
const legacyText = ownText === null ? await kvGet(MANIFEST_KEY) : null;
const manifestText = ownText ?? legacyText;
if (manifestText === null) {
	console.log("No store manifest is published; nothing to attach an alias map to.");
	process.exit(0);
}
const manifest = JSON.parse(manifestText) as StoreManifest;
if (manifest.format_version !== ARCHIVE_FORMAT_VERSION) {
	console.log(
		`The live manifest (${manifest.store_key}) is archive format ${manifest.format_version}, not this build's ` +
			`${ARCHIVE_FORMAT_VERSION}; the import publishes this build's store with its map.`,
	);
	process.exit(0);
}
if (!manifest.format_version || !manifest.built_at) {
	console.log(`The live manifest (${manifest.store_key}) carries no format_version/built_at; nothing to key a map by.`);
	process.exit(0);
}
const key = tagAliasesKey(manifest.format_version, String(manifest.built_at));

async function publish(encoded: EncodedTagAliases): Promise<void> {
	await withTagAliasesFile(encoded.bytes, (path) => kvPut(key, path));
	console.log(`Tag aliases published for build ${manifest.built_at}: ${describeTagAliases(encoded)}, at ${key}.`);
}

// The seal of an index is the value's very end, so what the CLI prints after it has to go.
const existing = (await kvGet(key))?.trimEnd() ?? null;
if (existing !== null) {
	let tables: TagAliasTables | null = null;
	try {
		tables = parseTagAliasTables(existing);
	} catch (err) {
		// Whole JSON (kvGet), and not an alias map: every Worker refuses it, so nothing is lost with it.
		console.warn(`The alias map at ${key} cannot be used (${err}); republishing it.`);
	}
	// A map published before the fold groups existed parses, but leaves the punctuation-blind
	// fallback off (`otag:board-wipe` a 404, `art:blackbeard` one tag instead of the union)
	// until something republishes it. Do that here rather than leaving the fix to the nightly.
	if (tables && !tables.foldGroups) console.warn(`The alias map at ${key} predates the fold groups; republishing it.`);
	// Nothing is caught from here: these tables answer, so a failure to index them must leave them live.
	if (tables?.foldGroups) {
		if (hasTagAliasIndex(await readTagAliasValue(new TextEncoder().encode(existing)))) {
			console.log(
				`Build ${manifest.built_at} already carries its alias map (${tables.oracle.size} oracle + ${tables.art.size} art) at ${key}.`,
			);
			process.exit(0);
		}
		const indexed = await encodeTagAliases(existing);
		if (!indexed.indexed) throw new Error(`the alias map at ${key} stays as it is: it could not be indexed (above)`);
		await publish(indexed);
		process.exit(0);
	}
}

// ── cut the map from today's tag dumps, through the same wasm the nightly runs ─

const { ImportWasm } = await import("../src/engine/import-wasm");
const wasm = new ImportWasm();
wasm.reset();

interface BulkListing {
	data?: { type?: string; jsonl_download_uri?: string; updated_at?: string }[];
}
const listing = (await (await fetch(BULK_DATA_URL, { headers: { "User-Agent": USER_AGENT } })).json()) as BulkListing;

/** Stream one gzipped JSONL dump into the wasm's tag accumulator, LINES_PER_CALL lines at a time. */
async function feed(kind: "oracle_tags" | "art_tags", code: 1 | 2): Promise<void> {
	const record = listing.data?.find((d) => d.type === kind);
	if (!record?.jsonl_download_uri) throw new Error(`/bulk-data lists no jsonl_download_uri for ${kind}`);
	console.log(`Streaming ${kind} (${record.updated_at}) from ${record.jsonl_download_uri} ...`);
	const local = process.env.SYLVAN_BULK_DIR ? join(process.env.SYLVAN_BULK_DIR, `${kind}.jsonl.gz`) : null;
	const body =
		local && existsSync(local)
			? new Blob([readFileSync(local)]).stream()
			: (await fetch(record.jsonl_download_uri, { headers: { "User-Agent": USER_AGENT } })).body;
	if (!body) throw new Error(`${kind}: empty response body`);
	const gunzip = createGunzip();
	const decoder = new TextDecoder();
	let pending = "";
	let batch: string[] = [];
	let lines = 0;
	wasm.tagsBegin();
	const flush = () => {
		if (batch.length === 0) return;
		wasm.tagsAddLines(batch.join("\n"));
		lines += batch.length;
		batch = [];
	};
	const take = (chunk: Uint8Array) => {
		pending += decoder.decode(chunk, { stream: true });
		let at = 0;
		for (;;) {
			const nl = pending.indexOf("\n", at);
			if (nl === -1) break;
			const line = pending.slice(at, nl);
			at = nl + 1;
			if (line.trim().length > 0) batch.push(line);
			if (batch.length >= LINES_PER_CALL) flush();
		}
		pending = pending.slice(at);
	};
	const done = new Promise<void>((resolve, reject) => {
		gunzip.on("data", (chunk: Buffer) => take(new Uint8Array(chunk)));
		gunzip.on("end", () => resolve());
		gunzip.on("error", reject);
	});
	const reader = body.getReader();
	for (;;) {
		const { value, done: eof } = await reader.read();
		if (eof) break;
		if (value) gunzip.write(value);
	}
	gunzip.end();
	await done;
	pending += decoder.decode();
	if (pending.trim().length > 0) batch.push(pending);
	flush();
	const mapped = wasm.tagsFinish(code);
	console.log(`  ${kind}: ${lines} tags, ${mapped} ids mapped`);
}

await feed("oracle_tags", 1);
await feed("art_tags", 2);

let json = "";
wasm.setHandlers({
	onTagAliases: (b) => {
		json = new TextDecoder().decode(b);
	},
});
wasm.tagAliasesExport();
wasm.setHandlers({});

await publish(await encodeTagAliases(json));
