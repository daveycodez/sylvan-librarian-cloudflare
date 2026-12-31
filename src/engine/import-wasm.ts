// Workers-side instantiation of the wasm import module (engine/wasm-import).
//
// The module speaks a C ABI (no wasm-bindgen): the host provides env.emit /
// env.pull_row, and every payload crosses as bytes. This shim owns the
// instance and routes emits to per-phase handler objects the coordinator
// swaps in. Deps compiled for wasm32 can leak wasm-bindgen placeholder
// imports (getrandom's wasm_js backend, unused on the import path) — those
// are auto-stubbed, throwing loudly if ever actually called.

import wasmModule from "../../engine/wasm-import/pkg/sylvan_wasm_import.wasm";
import { splitDraftEmit } from "../import-spill";

export interface ImportEmitHandlers {
	/**
	 * One RowDraft, already split off its 8-byte framing: `partHash` is the
	 * full 64-bit fnv1a64(oracle_id) the wasm stamped on it — N-generic, so the
	 * build phase mods it by whatever partition_count it later chooses.
	 */
	onDraft?(bytes: Uint8Array, partHash: bigint): void;
	onSpill?(bytes: Uint8Array): void;
	onChunk?(bytes: Uint8Array): void;
	/** One chunk of the TagData snapshot (tags_export streams it), at most one staged row's bytes. */
	onTagData?(bytes: Uint8Array): void;
	/** One chunk of the corpus-tables snapshot (corpus_export), likewise. */
	onCorpus?(bytes: Uint8Array): void;
	/** The alias -> slug maps as JSON (`TagData::aliases_json`), one emit per tagAliasesExport. */
	onTagAliases?(bytes: Uint8Array): void;
	/** One scores batch's routing-filter input: `<partition>\t<key>\n` lines,
	 * the same text the native builder writes to `routing-keys.tsv`. */
	onRoutingKeys?(bytes: Uint8Array): void;
	/** One scores batch's oracle-index input: 32-byte (scryfall id, oracle id) records, the same
	 * bytes the native builder writes to `oracle-pairs.bin` (src/engine/oracle-index.ts). Emitted
	 * right after that batch's onRoutingKeys, and likewise even when empty. */
	onOraclePairs?(bytes: Uint8Array): void;
	onStats?(stats: Record<string, number>): void;
	/** One partition build's autocomplete names (backlog n8): `<collated>\t<printed>\n` lines, the
	 * same text the native builder appends to `card-names.tsv` (src/engine/card-names.ts). Emitted by
	 * buildStoreStream once, after the archive's last chunk and before its stats. */
	onNames?(bytes: Uint8Array): void;
	/** One partition build's printed records (backlog x24): `<oracle>\t<printed form>…\n` lines, the
	 * same text the native builder appends to `printed-names.tsv` (src/engine/printed-names.ts).
	 * Emitted by buildStoreStream once, right after onNames. */
	onPrinted?(bytes: Uint8Array): void;
	/** One partition build's oracle tags: one slug per line, the slugs the native builder appends to
	 * `oracle-tags.tsv` (src/engine/oracle-tag-partitions.ts). Emitted by buildStoreStream once,
	 * right after onPrinted. */
	onOracleTags?(bytes: Uint8Array): void;
	/** The resumable inflater's raw output: one emit per inflateFeed call. */
	onInflate?(bytes: Uint8Array): void;
	/** The compiled `is:` lists table, whole (isListsCompiled). */
	onIsLists?(bytes: Uint8Array): void;
	/** Serve row #index of whatever the running export pulls: the spilled rows (add order) during
	 * the store build, a snapshot's staged rows during a pull restore. null = no such row. */
	pullRow?(index: number): Uint8Array | null;
}

const EMIT = {
	LOG: 1,
	DRAFT: 2,
	STATS: 3,
	SPILL: 4,
	CHUNK: 5,
	ROW: 6,
	TAGDATA: 7,
	ROUTING: 8,
	INFLATE: 9,
	TAG_ALIASES: 10,
	ORACLE_PAIRS: 11,
	CORPUS: 12,
	NAMES: 13,
	PRINTED: 14,
	IS_LISTS: 15,
	ORACLE_TAGS: 16,
	NAMES_BLOB: 17,
} as const;

interface ImportExports {
	memory: WebAssembly.Memory;
	alloc(len: number): number;
	dealloc(ptr: number, len: number): void;
	reset(): void;
	canonical_add_lines(ptr: number, len: number): bigint;
	transform_lines(ptr: number, len: number): bigint;
	tags_begin(): void;
	tags_add_lines(ptr: number, len: number): bigint;
	tags_finish(kind: number): bigint;
	tags_export(): bigint;
	tag_aliases_export(): bigint;
	tags_restore_pull(): bigint;
	tags_restore_pull_partition(partition: number, partitions: number): bigint;
	partition_tables_restore_pull(which: number): bigint;
	corpus_export(): bigint;
	corpus_restore_pull(source: number): bigint;
	scores_add_drafts(ptr: number, len: number, partitionCount: number): bigint;
	scores_finish(): bigint;
	agg_drafts(ptr: number, len: number): bigint;
	agg_finish(): bigint;
	labels_add_lines(ptr: number, len: number): bigint;
	finalize_begin(): bigint;
	finalize_drafts(ptr: number, len: number): bigint;
	finalize_end(): bigint;
	staged_order(dest: number, cap: number): bigint;
	build_store_stream(): bigint;
	format_version(): number;
	current_alloc(): number;
	peak_alloc(): number;
	inflate_begin(): void;
	inflate_restore(ptr: number, len: number): bigint;
	inflate_feed(ptr: number, len: number, maxOut: bigint): bigint;
	inflate_status(): number;
	inflate_save(dest: number, cap: number): bigint;
	inflate_total_out(): bigint;
	names_blob_v3(ptr: number, len: number): bigint;
	/** Absent on a blob built before the `is:` lists could be overridden (isListsRefreshable). */
	is_lists_compiled?(): bigint;
	is_lists_override?(ptr: number, len: number): bigint;
	/** Absent on a blob built before the override carried artwork representatives (artRepsWritten). */
	art_reps_written?(): bigint;
}

/** A staged snapshot, served to a pull restore row by row: row `index` unpacked, null past the end. */
export type SnapshotRows = (index: number) => Uint8Array | null;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export class ImportWasm {
	private ex: ImportExports;
	private handlers: ImportEmitHandlers = {};
	/**
	 * Identifies this wasm instance's lifetime. The coordinator persists it
	 * with phase progress; a mismatch after a Durable Object eviction means
	 * in-wasm state (tag maps, aggregates, staged interners) was lost and the
	 * dependent phase group must restart from its externally-stored inputs.
	 */
	readonly nonce: string = crypto.randomUUID();
	/** The one blob `names_blob_v3` emits, held for namesBlobV3 to hand back. */
	private namesBlob: Uint8Array | null = null;

	constructor() {
		const module_ = wasmModule as unknown as WebAssembly.Module;
		const view = (ptr: number, len: number) => new Uint8Array(this.ex.memory.buffer, ptr, len);
		const env = {
			emit: (kind: number, ptr: number, len: number): void => {
				const h = this.handlers;
				switch (kind) {
					case EMIT.LOG:
						console.log(`[wasm-import] ${decoder.decode(view(ptr, len))}`);
						return;
					case EMIT.DRAFT: {
						if (h.onDraft) {
							const { partHash, draft } = splitDraftEmit(view(ptr, len).slice());
							h.onDraft(draft, partHash);
						}
						return;
					}
					case EMIT.STATS:
						h.onStats?.(JSON.parse(decoder.decode(view(ptr, len))) as Record<string, number>);
						return;
					case EMIT.SPILL:
						h.onSpill?.(view(ptr, len).slice());
						return;
					case EMIT.CHUNK:
						h.onChunk?.(view(ptr, len).slice());
						return;
					case EMIT.ROW:
						// Per-row JSON, upstream's D1 cards-table feed. The wasm module
						// (engine/, shared with the native driver) still emits it, but no
						// Workers-side consumer exists — the row_batches table it once fed
						// was write-only and is deleted. Dropped without copying: the
						// bytes never leave wasm memory.
						return;
					case EMIT.TAGDATA:
						h.onTagData?.(view(ptr, len).slice());
						return;
					case EMIT.ROUTING:
						h.onRoutingKeys?.(view(ptr, len).slice());
						return;
					case EMIT.ORACLE_PAIRS:
						h.onOraclePairs?.(view(ptr, len).slice());
						return;
					case EMIT.CORPUS:
						h.onCorpus?.(view(ptr, len).slice());
						return;
					case EMIT.NAMES:
						h.onNames?.(view(ptr, len).slice());
						return;
					case EMIT.PRINTED:
						h.onPrinted?.(view(ptr, len).slice());
						return;
					case EMIT.ORACLE_TAGS:
						h.onOracleTags?.(view(ptr, len).slice());
						return;
					case EMIT.TAG_ALIASES:
						h.onTagAliases?.(view(ptr, len).slice());
						return;
					case EMIT.INFLATE:
						h.onInflate?.(view(ptr, len).slice());
						return;
					case EMIT.IS_LISTS:
						h.onIsLists?.(view(ptr, len).slice());
						return;
					case EMIT.NAMES_BLOB:
						this.namesBlob = view(ptr, len).slice();
						return;
					default:
						throw new Error(`wasm-import emitted unknown kind ${kind}`);
				}
			},
			pull_row: (index: number, dest: number, cap: number): number => {
				const blob = this.handlers.pullRow?.(index) ?? null;
				if (blob === null || blob.length > cap) return -1;
				view(dest, blob.length).set(blob);
				return blob.length;
			},
		};
		const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {
			env: env as unknown as Record<string, WebAssembly.ImportValue>,
		};
		for (const imp of WebAssembly.Module.imports(module_)) {
			const mod = imports[imp.module] ?? {};
			imports[imp.module] = mod;
			if (mod[imp.name] !== undefined) continue;
			if (imp.kind === "function") {
				mod[imp.name] = (...args: unknown[]) => {
					throw new Error(`wasm-import stubbed import called: ${imp.module}.${imp.name}(${args})`);
				};
			} else if (imp.kind === "memory") {
				mod[imp.name] = new WebAssembly.Memory({ initial: 32 });
			} else if (imp.kind === "table") {
				mod[imp.name] = new WebAssembly.Table({ element: "anyfunc", initial: 128 });
			} else {
				mod[imp.name] = 0 as unknown as WebAssembly.ImportValue;
			}
		}
		const instance = new WebAssembly.Instance(module_, imports);
		this.ex = instance.exports as unknown as ImportExports;
	}

	/**
	 * The order `buildStoreStream` will pull rows in, as add-order indices.
	 *
	 * The build needs rows sorted; the spill is written in add order. Knowing
	 * the permutation BEFORE the build lets the host lay the spill out to match
	 * it, so the build reads sequentially. Without it the only way to answer an
	 * arbitrary pullRow is a random seek — 97,802 of them for a real corpus,
	 * which is what pushed the build past the Durable Object CPU ceiling.
	 *
	 * Called once per reorder slice and once at the build, against a wasm
	 * instance that survives every alarm in the group — so the buffer is freed
	 * rather than left to `alloc`'s usual leak.
	 */
	stagedOrder(rows: number): Uint32Array {
		const cap = rows * 4;
		const ptr = this.ex.alloc(cap);
		try {
			const n = Number(this.ex.staged_order(ptr, cap));
			if (n < 0) throw new Error("wasm-import staged_order failed (buffer too small)");
			// Copied out immediately: the view is invalidated by any later
			// allocation that grows linear memory.
			return new Uint32Array(new Uint8Array(this.ex.memory.buffer, ptr, n).slice().buffer);
		} finally {
			// `cap`, not the returned length — the allocation's own size.
			this.ex.dealloc(ptr, cap);
		}
	}

	/**
	 * Format 3 of a format-2 card-names blob (raw in, raw out — src/engine/card-names.ts
	 * `cardNamesV3`): the engine's own tables built once, here, instead of on every names load.
	 * Stateless in wasm, so any instance runs it; the coordinator uses a transient one.
	 */
	namesBlobV3(raw: Uint8Array): Uint8Array {
		const ptr = this.ex.alloc(raw.byteLength);
		new Uint8Array(this.ex.memory.buffer, ptr, raw.byteLength).set(raw);
		this.namesBlob = null;
		// Consumes the input buffer, which is why there is no dealloc.
		const n = Number(this.ex.names_blob_v3(ptr, raw.byteLength));
		const out = this.namesBlob as Uint8Array | null;
		this.namesBlob = null;
		if (n < 0 || out === null || out.byteLength !== n) {
			throw new Error("wasm-import names_blob_v3 failed (see [wasm-import] log)");
		}
		return out;
	}

	setHandlers(handlers: ImportEmitHandlers): void {
		this.handlers = handlers;
	}

	reset(): void {
		this.ex.reset();
	}

	formatVersion(): number {
		return this.ex.format_version();
	}

	heap(): { current: number; peak: number; linear: number } {
		// `linear` is wasm LINEAR MEMORY, which is what --max-memory caps and what the 128MB
		// isolate limit actually governs. The allocator's own peak undercounts it: linear memory
		// never shrinks, and the allocator cannot see the pages it already grew into.
		return { current: this.ex.current_alloc(), peak: this.ex.peak_alloc(), linear: this.ex.memory.buffer.byteLength };
	}

	private sendBytes(bytes: Uint8Array, call: (ptr: number, len: number) => bigint, label: string): bigint {
		const ptr = this.ex.alloc(bytes.length);
		new Uint8Array(this.ex.memory.buffer, ptr, bytes.length).set(bytes);
		const rc = call(ptr, bytes.length);
		if (rc < 0n) throw new Error(`wasm-import ${label} failed (see [wasm-import] log)`);
		return rc;
	}

	transformLines(lines: string): bigint {
		return this.sendBytes(encoder.encode(lines), (p, l) => this.ex.transform_lines(p, l), "transform_lines");
	}

	/** Byte-level variant: newline-separated JSONL already encoded. */
	transformLinesRaw(bytes: Uint8Array): bigint {
		return this.sendBytes(bytes, (p, l) => this.ex.transform_lines(p, l), "transform_lines");
	}

	tagsBegin(): void {
		this.ex.tags_begin();
	}

	tagsAddLines(lines: string): bigint {
		return this.sendBytes(encoder.encode(lines), (p, l) => this.ex.tags_add_lines(p, l), "tags_add_lines");
	}

	/** Byte-level variant: newline-separated JSONL already encoded. */
	tagsAddLinesRaw(bytes: Uint8Array): bigint {
		return this.sendBytes(bytes, (p, l) => this.ex.tags_add_lines(p, l), "tags_add_lines");
	}

	tagsFinish(kind: 1 | 2): bigint {
		const rc = this.ex.tags_finish(kind);
		if (rc < 0n) throw new Error("wasm-import tags_finish failed");
		return rc;
	}

	/**
	 * Feed `oracle_cards` JSONL; wasm keeps each line's `id` as a representative label.
	 *
	 * Lands in the same `TagData` the tags phase builds, so it rides the existing
	 * export/restore across DO evictions instead of needing its own continuity.
	 */
	labelsAddLines(lines: string): bigint {
		return this.sendBytes(encoder.encode(lines), (p, l) => this.ex.labels_add_lines(p, l), "labels_add_lines");
	}

	/** Byte-level variant: newline-separated JSONL already encoded. */
	labelsAddLinesRaw(bytes: Uint8Array): bigint {
		return this.sendBytes(bytes, (p, l) => this.ex.labels_add_lines(p, l), "labels_add_lines");
	}

	/**
	 * Feed `default_cards` JSONL; wasm keeps each line's `id` in the canonical
	 * id set — the membership `transform_lines` marks every row's is_canonical
	 * by. Rides `TagData` like the labels, for the same one-persistence-path
	 * reason; returns ids newly added (the coordinator sums this for its
	 * coverage check — unlike labels, an empty set is a broken import).
	 */
	canonicalAddLinesRaw(bytes: Uint8Array): bigint {
		return this.sendBytes(bytes, (p, l) => this.ex.canonical_add_lines(p, l), "canonical_add_lines");
	}

	tagsExport(): void {
		if (this.ex.tags_export() < 0n) throw new Error("wasm-import tags_export failed");
	}

	/** Emit the loaded TagData's alias -> slug maps (onTagAliases), for publishing beside the store. */
	tagAliasesExport(): void {
		if (this.ex.tag_aliases_export() < 0n) throw new Error("wasm-import tag_aliases_export failed");
	}

	/**
	 * Restore TagData by PULLING its staged rows through `row(i)` (null past the last), one at a
	 * time: neither side ever holds the serialized snapshot whole. Returns mapped ids.
	 */
	tagsRestorePull(row: SnapshotRows): bigint {
		return this.pull(row, () => this.ex.tags_restore_pull(), "tags_restore_pull");
	}

	/**
	 * A partition's fresh instance: the labels, the slug table and the oracle tags of `partition`
	 * of `partitions` — its share of the TagData snapshot, and nothing else. The art tags and the
	 * corpus tables follow at the seal (partitionTablesRestorePull). Returns oracle ids kept.
	 */
	tagsRestorePullPartition(row: SnapshotRows, partition: number, partitions: number): bigint {
		return this.pull(
			row,
			() => this.ex.tags_restore_pull_partition(partition, partitions),
			"tags_restore_pull_partition",
		);
	}

	/**
	 * After aggFinish, the partition's share of a snapshot, kept to the keys its drafts named:
	 * `art` from the TagData snapshot, `corpus` from the corpus-tables snapshot, or `legacy-corpus`
	 * from a TagData snapshot's own corpus field (a run whose scores phase predates the split).
	 * Returns entries kept.
	 */
	partitionTablesRestorePull(table: "art" | "corpus" | "legacy-corpus", row: SnapshotRows): bigint {
		const which = table === "art" ? 1 : table === "corpus" ? 2 : 3;
		return this.pull(row, () => this.ex.partition_tables_restore_pull(which), "partition_tables_restore_pull");
	}

	/** Emit the corpus tables alone, chunked, through onCorpus. */
	corpusExport(): void {
		if (this.ex.corpus_export() < 0n) throw new Error("wasm-import corpus_export failed");
	}

	/**
	 * Restore the corpus tables by pulling staged rows: from a corpus snapshot, or (`legacy`) from a
	 * TagData snapshot's corpus field. Returns distinct names.
	 */
	corpusRestorePull(row: SnapshotRows, legacy = false): bigint {
		return this.pull(row, () => this.ex.corpus_restore_pull(legacy ? 1 : 0), "corpus_restore_pull");
	}

	/** Run one pull export with `row` serving pull_row, then put the previous handlers back. */
	private pull(row: SnapshotRows, call: () => bigint, label: string): bigint {
		const prev = this.handlers;
		this.handlers = { ...prev, pullRow: row };
		try {
			const rc = call();
			if (rc < 0n) throw new Error(`wasm-import ${label} failed (see [wasm-import] log)`);
			return rc;
		} finally {
			this.handlers = prev;
		}
	}

	/**
	 * Feed one staged draft batch into the CORPUS-WIDE finalize tables — every partition's drafts,
	 * in emission order.
	 *
	 * The cubecobra score is a percent-rank over the whole corpus's distinct card names, and the
	 * illustration count groups by (illustration_id, card_name), a key with no oracle_id to
	 * co-locate it; the per-partition loop can compute neither and is handed both. The tables ride
	 * the TagData snapshot, like the canonical id set. The batch bytes are passed through exactly
	 * as staged (they are already the length-prefixed framing the wasm expects).
	 */
	scoresAddDrafts(batch: Uint8Array, partitionCount: number): bigint {
		return this.sendBytes(batch, (p, l) => this.ex.scores_add_drafts(p, l, partitionCount), "scores_add_drafts");
	}

	/** Seal the corpus-wide tables; the per-partition loop reads them and cannot rebuild them. */
	scoresFinish(): bigint {
		const rc = this.ex.scores_finish();
		if (rc < 0n) throw new Error("wasm-import scores_finish failed (see [wasm-import] log)");
		return rc;
	}

	aggDrafts(batch: Uint8Array): bigint {
		return this.sendBytes(batch, (p, l) => this.ex.agg_drafts(p, l), "agg_drafts");
	}

	aggFinish(): bigint {
		const rc = this.ex.agg_finish();
		if (rc < 0n) throw new Error("wasm-import agg_finish failed");
		return rc;
	}

	finalizeBegin(): void {
		if (this.ex.finalize_begin() < 0n) throw new Error("wasm-import finalize_begin failed");
	}

	finalizeDrafts(batch: Uint8Array): bigint {
		return this.sendBytes(batch, (p, l) => this.ex.finalize_drafts(p, l), "finalize_drafts");
	}

	finalizeEnd(): bigint {
		const rc = this.ex.finalize_end();
		if (rc < 0n) throw new Error("wasm-import finalize_end failed");
		return rc;
	}

	buildStoreStream(): bigint {
		const rc = this.ex.build_store_stream();
		if (rc < 0n) throw new Error("wasm-import build_store_stream failed");
		return rc;
	}

	// ── the `is:` lists that are Scryfall's own record (src/import-is-lists.ts) ──

	/**
	 * Whether this blob can take an override of its compiled lists. False on a blob committed
	 * before the two exports existed: the nightly then builds from the compiled table, as it did.
	 */
	isListsRefreshable(): boolean {
		return typeof this.ex.is_lists_compiled === "function" && typeof this.ex.is_lists_override === "function";
	}

	/** The compiled table's text (engine/builder/src/is_lists.tsv as this blob holds it), or null. */
	isListsCompiled(): string | null {
		if (!this.ex.is_lists_compiled) return null;
		const prev = this.handlers;
		let text: string | null = null;
		this.handlers = { ...prev, onIsLists: (bytes) => (text = decoder.decode(bytes)) };
		try {
			this.ex.is_lists_compiled();
		} finally {
			this.handlers = prev;
		}
		return text;
	}

	/**
	 * Install `tsv` over the compiled table for every row this instance transforms or finalizes.
	 * Returns the lines installed, or null when the blob refuses it (the reason is in the
	 * `[wasm-import]` log) or cannot take one — the compiled table then stands, so a null is a
	 * fallback and never an error.
	 */
	isListsOverride(tsv: string): number | null {
		const call = this.ex.is_lists_override;
		if (!call) return null;
		const bytes = encoder.encode(tsv);
		const ptr = this.ex.alloc(bytes.length);
		new Uint8Array(this.ex.memory.buffer, ptr, bytes.length).set(bytes);
		const rc = call(ptr, bytes.length);
		return rc < 0n ? null : Number(rc);
	}

	/**
	 * The day this blob's compiled table of artwork representatives was read (`YYYY-MM-DD`), or
	 * null on a blob that predates the export — which is also a blob whose `isListsOverride`
	 * refuses a table carrying `art_rep` lines, so null means "hand it none".
	 */
	artRepsWritten(): string | null {
		const day = this.ex.art_reps_written?.();
		if (day === undefined || day < 19930101n || day > 99991231n) return null;
		const text = String(day);
		return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
	}

	// ── resumable inflate (the recode phase's cross-alarm decompressor) ──────

	/** Fresh gzip decoder positioned at compressed byte 0. */
	inflateBegin(): void {
		this.ex.inflate_begin();
	}

	/**
	 * Restore a serialized decoder state. Returns the compressed-byte offset
	 * to resume feeding from, or null when the blob is refused (wrong layout
	 * version, wrong shape, implausible fields) — refusal is NOT an error to
	 * throw on: the caller falls back to its from-byte-0 path.
	 */
	inflateRestore(state: Uint8Array): number | null {
		const ptr = this.ex.alloc(state.length);
		new Uint8Array(this.ex.memory.buffer, ptr, state.length).set(state);
		const rc = this.ex.inflate_restore(ptr, state.length);
		return rc < 0n ? null : Number(rc);
	}

	/**
	 * Feed compressed bytes, producing AT MOST `maxOut` raw bytes through
	 * `onInflate` (a single emit). Returns input bytes consumed; a caller
	 * whose bytes were not all consumed re-feeds the remainder after
	 * draining the output. Throws on a corrupt stream.
	 */
	inflateFeed(bytes: Uint8Array, maxOut: number): number {
		const ptr = this.ex.alloc(bytes.length);
		new Uint8Array(this.ex.memory.buffer, ptr, bytes.length).set(bytes);
		const rc = this.ex.inflate_feed(ptr, bytes.length, BigInt(maxOut));
		if (rc < 0n) throw new Error("wasm-import inflate_feed failed (see [wasm-import] log)");
		return Number(rc);
	}

	/** True at a verified gzip member end — the only clean EOF position. */
	inflateAtBoundary(): boolean {
		return this.ex.inflate_status() === 1;
	}

	/** Raw bytes the decoder has produced so far. */
	inflateTotalOut(): number {
		return Number(this.ex.inflate_total_out());
	}

	/** Serialize the decoder state (~33KB; buffer freed here, staged_order style). */
	inflateSave(): Uint8Array {
		const cap = 64 * 1024;
		const ptr = this.ex.alloc(cap);
		try {
			const n = Number(this.ex.inflate_save(ptr, cap));
			if (n < 0) throw new Error("wasm-import inflate_save failed (see [wasm-import] log)");
			// Copied out immediately: the view dies with the next allocation.
			return new Uint8Array(this.ex.memory.buffer, ptr, n).slice();
		} finally {
			this.ex.dealloc(ptr, cap);
		}
	}
}

// Wasm linear memory never shrinks, so phase groups get their own instances:
// a heap that carried transform's high-water into tags/agg/finalize would
// breach the module's 112MB cap that each group individually fits under.

let groupInstance: ImportWasm | null = null;

/** The stateful tags→agg→finalize→build group's instance (created by newGroupWasm). */
export function groupWasm(): ImportWasm {
	groupInstance ??= new ImportWasm();
	return groupInstance;
}

/** Replace the group instance with a fresh zero-height heap (start of tags). */
export function newGroupWasm(): ImportWasm {
	groupInstance = new ImportWasm();
	return groupInstance;
}

/** Release the group instance (import finished) so its ~100MB can be GC'd. */
export function dropGroupWasm(): void {
	groupInstance = null;
}

/** A disposable instance for stateless work (transform slices). */
export function transientWasm(): ImportWasm {
	return new ImportWasm();
}
