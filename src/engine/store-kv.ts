// Where the card store lives: Workers KV, as one chunk family PER PARTITION plus
// a manifest pointing at them all.
//
// This replaces a content-addressed 40,000-byte grid in D1. That grid existed
// for one reason — D1's 100,000-byte SQL statement limit, with hex doubling
// every blob — and it dragged a whole dedup scheme behind it (~1,800 rows per
// store, reuse accounting, prune-by-reference) purely to keep row writes under
// the free plan's daily quota.
//
// KV removes the constraint that created all of it. What is published is one
// complete rkyv archive per partition — no second card-object archive since
// generation 19, which folded the residue into the printing record — sized so
// that a partition is a SINGLE chunk (src/import-sizing.ts holds the LARGEST
// partition 5% under KV_CHUNK_BYTES for exactly that reason).
// So:
//
//   - a full publish writes every partition's chunks, one routing filter and
//     the manifest, against a 1,000/day free allowance — with no incremental
//     publish, no dedup, no resume bookkeeping
//   - a cold engine object reads the chunks of ITS OWN partition and nothing
//     else, against 100,000/day, and it is the SAME load for /search and
//     /cards/* — no second archive, no second round trip
//   - one copy serves every colo, instead of one whole-store SQLite copy per
//     Durable Object against a 5GB pool
//
// Both totals scale with the manifest's `partition_count`, which is derived per
// build and is not a constant anywhere; do not restate it here. Dated for scale
// only, and attributed because it rots: read 2026-08-16 off the all_cards corpus
// at content generation 32 / format 2026081616, the manifest was 10 partitions
// with one chunk each — so a publish was 12 store-side writes and a cold
// partition object one chunk read.
//
// Chunk count is not cosmetic. The loader below pulls chunks STRICTLY IN
// SEQUENCE, one awaited get each (and must — see kvSourceStream), so a chunk is
// a serialized network round trip on the cold path, not just a meter tick.
// Crossing a boundary is a latency change: generation 3 added 6.25MB of tag
// alias keys, went 3 chunks to 4, and the production median store load went
// 337ms to 691ms. Generation 4 took them back out.
//
// Chunks are keyed by the store key, which is unique per build, so a publish
// never overwrites bytes a reader might still be streaming. Retention is
// handled by deleting the previous store's chunks once a newer manifest has
// been live long enough (see the publisher).
//
// CHUNKS ARE GZIPPED. The cut is still on RAW bytes at KV_CHUNK_BYTES, and each
// cut is then compressed as its own gzip member, so the chunk COUNT is what it
// always was and the value KV holds is ~43% of it. Two things bought that, and
// neither is the meter — both measured on the SINGLE-ARCHIVE, English-only store
// of generation 19 (2026-08-12, 76.6MB), which is the shape the argument was made
// on and not the shape running today:
//
//   - the cold path is I/O-bound, not read-count-bound. Measured on production
//     over 3 days (n=121 cold loads): wall p50 915ms against DO CPU p50 164ms,
//     so ~750ms of a cold load was waiting for 76.6MB to arrive.
//   - a chunk is materialised whole while it is copied into wasm, and that sum
//     against 128MB is the real ceiling. Holding the ~13MB compressed chunk
//     instead of the 26MB raw one takes peak from ~102.6MB to ~89.6MB.
//
// Partitioning did not weaken either half; it made them cheaper per object, since
// a partition is a fraction of that archive. The REASONING is what carries over —
// re-measure before quoting a number.
//
// It is not free, and the ~190ms this comment used to budget for decompression
// was WRONG BY ROUGHLY 5x. Measured across the deploy that introduced it
// (2026-08-12), cold DO CPU went 322ms -> 1252ms at the median and 1050ms ->
// 2504ms at the max, and cold wall time went 1606ms -> 2263ms — so compression
// did not buy back the I/O it cost in CPU, which is exactly the number this
// comment named as the one that would undo the trade.
//
// It stands anyway, for a reason that has nothing to do with the original
// argument: the fix was to stop paying it so often rather than to stop paying
// it. Engine DOs are named per REGION rather than per colo, so the ~45 cold loads
// a day that made this expensive collapse to a handful, and store-cache.ts keeps
// a local copy so most of the remaining wakes skip the network entirely.
// Reverting to uncompressed chunks would cost the isolate the difference between
// a resident compressed chunk and a raw one, to save a cost that is now rare.
//
// WHAT THAT LOCAL COPY HOLDS DEPENDS ON THE ARCHIVE'S SHAPE, and store-cache.ts
// is the module that decides it — a PARTITIONED archive caches COMPRESSED, chunk
// for chunk, because decompressed copies of every partition in every region do
// not fit the 5GB DO pool. So a cached wake still pays a gunzip; what it skips is
// the fetch. The uncompressed-caching path survives only for an uncompressed
// archive, which no publisher emits.
//
// Note also what is NOT the cause, so it is not retried: the piece count. Gzip
// took production from 3 pieces to 18,713 (DecompressionStream emits 4KB), and
// 58cfbe7 gathered those back into 19 blocks with no change in cold CPU at all.
//
// Both halves were measured on the same account and window, against the
// generation-19 single archive with store-cache.ts still holding it DECOMPRESSED
// (2026-08-12): a cold load out of the cache cost 445ms of DO CPU and waited
// 124ms, against 3466-4204ms of CPU and 2596-3543ms of wait from KV. Those KV
// figures are the COLD-KV-cache case (they followed a republish); against a warm
// colo cache the gap narrows to roughly the decompression alone. Today's cached
// wake pays that decompression too, so the gap is the fetch — smaller than these
// numbers, and not re-measured. See store-cache.ts.

import wasmProvenance from "../../engine/wasm-provenance.json";
import { edgeCacheUrl, matchEdgeCache, readThroughEdgeCache } from "./edge-cache";
import { kvBytesMetadata } from "./kv-retention";
import type { Env, StoreManifest, StoreManifestPartition } from "./types";
import { EngineUnavailableError } from "./types";

/**
 * Bytes per KV chunk — the RAW cut, whose gzip member is what KV actually stores.
 *
 * Applied PER PARTITION: a partition's chunk count is `ceil(store_bytes / this)`
 * over ITS OWN archive, and a chunk is a SERIALIZED NETWORK ROUND TRIP on the
 * cold path (the loader pulls them strictly in sequence, one awaited get each —
 * see kvSourceStream), so the count is a latency number, not just a meter tick.
 * Measured in the other direction, on the pre-partition single archive:
 * generation 3 added 6.25MB, went 3 chunks to 4, and the production median store
 * load went 337ms to 691ms.
 *
 * WHAT THIS CONSTANT NOW GOVERNS IS THE OTHER END. Partition sizing is what keeps
 * a partition to one chunk, and `PARTITION_CEILING_BYTES` (src/import-sizing.ts)
 * holds the LARGEST partition 5% below this value for that reason — a target above the cut
 * puts a nearly-empty second chunk on some partitions and buys an extra
 * sequential round trip on their every cold load. Raise this and that headroom
 * grows; lower it below the target and every partition splits.
 *
 * RAISED from 38,400,000 for generation 19, when the store was still one archive
 * and this cut had to keep 83,902,632 bytes at two chunks. Measured on that
 * archive (2026-08-13), which is where the compression margin comes from:
 *
 *   chunk 0: raw 46.0MB -> 15.3MB stored   (58% of the value cap)
 *   chunk 1: raw 37.9MB -> 17.8MB stored   (71.2% of the cap — the binding one)
 *
 * so a full-size cut carried ~29% headroom against KV's per-value cap, and the
 * archive would have to compress worse than its worst part currently does before
 * it breached. Partitions are cut well under a full-size chunk (2026-08-16, at
 * content generation 32: 10 partitions averaging ~41MB raw, one chunk each), so
 * the margin is wider still — and it stays wider, because
 * the partition sizing (src/import-sizing.ts) decides a partition's size, not this cut.
 *
 * THE FAILURE MODE IS LOUD AND NON-CORRUPTING, which is what makes the trade
 * acceptable. Every publisher compresses and then checks against
 * KV_VALUE_CAP_BYTES before writing, so a build that compressed badly cannot
 * truncate a store — and both publishers fall back to KV_CHUNK_BYTES_SAFE and
 * republish rather than failing the run. The cost of being wrong is a slower
 * publish, not a broken one.
 *
 * The 128MB isolate does not constrain this: the loader feeds wasm in fixed 4MB
 * blocks (load-blocks.ts) regardless of chunk size, so the only size that scales
 * with this constant is the compressed chunk resident in the JS heap, against the
 * one partition's worth of linear memory beside it.
 *
 * CORPUS GROWTH IS NOT WHAT THIS CONSTANT ABSORBS ANY MORE — the builder answers
 * growth by choosing a larger `partition_count`, and each partition stays near
 * the sizing ceiling whatever the corpus does. What to watch is still a
 * FORMAT CHANGE that adds poorly-compressing data in bulk, which is exactly what
 * generation 3 did: that raises bytes per partition without raising N, and it is
 * the one direction that can push a partition over the cut.
 */
export const KV_CHUNK_BYTES = 46_000_000;

/**
 * The cut that needs no assumption about the data: safe even if incompressible.
 *
 * Publishers fall back to this when a chunk cut at KV_CHUNK_BYTES compresses past
 * the cap, so the ambitious value above can never cost more than one wasted
 * compression pass.
 */
export const KV_CHUNK_BYTES_SAFE = 26_000_000;

/**
 * KV's own per-value cap, 25 MiB. `KV_CHUNK_BYTES` sits below it with margin;
 * this is the hard number a STORED value is checked against, which matters now
 * that a stored value is a gzip member rather than the raw cut itself.
 *
 * A 26,000,000-byte raw chunk cannot exceed this even if it were incompressible:
 * gzip's worst case is ~0.02% expansion plus a small header, so ~26,005,000
 * bytes against 26,214,400. The publisher asserts it anyway — the day that stops
 * being true is the day a publish must fail loudly rather than truncate.
 */
export const KV_VALUE_CAP_BYTES = 26_214_400;

/**
 * Prefix under which a live engine object records its own name.
 *
 * The publisher needs to know WHICH objects exist, and there is no API to ask. Without this it
 * would have to guess — notifying every possible region name, which CREATES the ones that do not
 * exist yet. That is the part worth avoiding: `locationHint` places an object at creation, so an
 * object created by the coordinator is placed relative to a hint the coordinator supplied rather
 * than by a real request at the edge. If the hint were ever not honoured, the object would be
 * permanently misplaced and every request from that region would cross the planet to reach it.
 *
 * So objects announce themselves instead. An engine writes this key when it loads a store — a rare
 * event, off the request path — and the publisher notifies exactly the set that answers. Creation
 * stays where it belongs: with the isolate serving a real user, in that user's region.
 */
export const REGION_LIVE_PREFIX = "engine:live:";

/**
 * Put an engine object into the publisher's live set, and make sure the write actually lands.
 *
 * Visibility is the entire basis of the notify contract. `stepNotify` fans out to exactly the
 * objects under this prefix, an object missing from it is never notified, and `refreshNow` has ONE
 * caller — `notifyPublish`. With the manifest poll deleted there is no other path by which a warm
 * object learns a publish happened, so an object that fails to announce keeps serving the old store
 * while `stepPurge` empties the edge cache in front of it. The next request refills that cache with
 * a stale answer and `/cards/*` holds it for 16 hours. Nothing raises.
 *
 * The repair for a dropped announcement is the next cold load, so the exposure window is "failed
 * announce -> next deploy or eviction". The nightly cron publish lands inside that window and
 * involves no deploy, so deploy frequency does not close it.
 *
 * Hence the shape at the call site: `loadStore` starts this BEFORE the archive fetch and awaits it
 * after, so the write overlaps seconds of I/O and costs nothing measurable, but the engine is never
 * committed on the strength of an announcement still in flight. One retry covers a transient KV
 * failure. Exhausting it is an ERROR rather than a warning, because the object is then in the one
 * state this design cannot see — and it deliberately does not throw, since refusing to serve would
 * turn a stale-answer risk into an outage.
 */
export async function announceSelf(env: Env, label?: string): Promise<boolean> {
	if (!label) return false;
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			await env.STORE_KV.put(`${REGION_LIVE_PREFIX}${label}`, "1");
			return true;
		} catch (err) {
			if (attempt === 2) {
				console.error(
					`[${label}] COULD NOT ANNOUNCE ITSELF to the publisher after ${attempt} attempts: ${err}. ` +
						`This object is invisible to the publish fan-out and will serve its current store ` +
						`until it reloads, even across a publish.`,
				);
			}
		}
	}
	return false;
}

/**
 * The archive format THIS build's engine reads (card_engine's ARCHIVE_FORMAT_VERSION), which is
 * also the manifest key this build reads (formatManifestKey). Taken from the committed provenance
 * record rather than restated: `bun run build` writes it beside the wasm blobs it describes, and
 * tests/engine/wasm-blob-freshness.test.ts fails CI when it disagrees with the Rust source or the
 * blobs — so a Worker cannot be built whose key and engine name different formats.
 */
export const ARCHIVE_FORMAT_VERSION: number = wasmProvenance.archive_format_version;

/**
 * THE LEGACY MANIFEST KEY — what every build before x19 reads, and still a mirror now.
 *
 * ── ONE MANIFEST PER ARCHIVE FORMAT (backlog x19) ───────────────────────────
 *
 * A reader reads `store:manifest:v<its own format>` (formatManifestKey), so a deploy that bumps the
 * format publishes the new store under a key the RUNNING Worker never reads. Before x19 there was
 * only this key: the deploy's publish overwrote it minutes before `wrangler deploy` switched the
 * code, the running Worker was handed a store its engine refuses, and /cards/* was dark on each
 * account for those minutes (generations 45, 48 and 53). Now both builds read their own manifest
 * and answer throughout the overlap; the old format's family retires once no deployed reader needs
 * it (kv-retention.ts, planFormatRetirement).
 *
 * This key stays, as a MIRROR with one rule (legacyManifestFollows): a publish copies its manifest
 * here only when the key is absent or holds the SAME format. A build that never heard of per-format
 * keys therefore keeps reading the format it understands while a new-format deploy lands — which is
 * what makes the first deploy of x19 safe even if it bumps the format too — and a rollback to such a
 * build finds a same-format store. When the old format retires, the mirror moves forward with it.
 *
 * Every manifest is still PARTITIONED — writeManifest refuses anything else and readManifest refuses
 * to hand one back. (A `store:manifest2` once let a partitioned and an unpartitioned store be live at
 * once behind an env flag. That was a SHAPE switch and is gone; these keys are selected by the
 * engine's format and nothing else.)
 */
export const MANIFEST_KEY = "store:manifest";

/** Every per-format manifest key starts with this; the legacy key does not. */
export const FORMAT_MANIFEST_PREFIX = "store:manifest:v";

/** The manifest key a reader of archive `format` reads, and a publisher of it writes. */
export function formatManifestKey(format: number = ARCHIVE_FORMAT_VERSION): string {
	return `${FORMAT_MANIFEST_PREFIX}${format}`;
}

/** The archive format a per-format manifest key names, or null for any other key (the legacy one included). */
export function formatOfManifestKey(name: string): number | null {
	if (!name.startsWith(FORMAT_MANIFEST_PREFIX)) return null;
	const rest = name.slice(FORMAT_MANIFEST_PREFIX.length);
	return /^\d+$/.test(rest) ? Number(rest) : null;
}

/**
 * Whether a publish of `format` also writes the legacy key, given what it holds now: when it is
 * absent or unreadable, or already holds `format`. A DIFFERENT format there is being read by a build
 * that may not know per-format keys — overwriting it is the pre-x19 dark window — so it is left for
 * the retirement of that format to move forward. Pure.
 */
export function legacyManifestFollows(legacy: { format_version?: unknown } | null, format: number): boolean {
	const held = legacy?.format_version;
	return typeof held !== "number" || !Number.isFinite(held) || held === format;
}

/** The keys a publish of `format` writes its manifest to, in order: its own, then the mirror if it follows. */
export function manifestKeysToWrite(format: number, legacy: { format_version?: unknown } | null): string[] {
	return [formatManifestKey(format), ...(legacyManifestFollows(legacy, format) ? [MANIFEST_KEY] : [])];
}

/**
 * THE UPLOAD LEASE: the one generation allowed to be uploading, as `{built_at, owner, epoch}`
 * (UploadLease in src/engine/kv-retention.ts), or absent.
 *
 * A store family exists in KV before any manifest names it: the coordinator publishes one
 * partition per alarm, and a run interrupted by deploys can spend days between its first chunk and
 * its manifest write. During that window the family carries a built_at stamped when the build
 * STARTED — older than every deploy-built generation that lands meanwhile — so an age-ordered sweep
 * saw it as the third-newest build and retired it. That is the 2026-09-15 outage: the 22:14
 * deploy's sweep dropped p0-p7 of the coordinator's generation, the 03:33 deploy's sweep dropped
 * p8, the coordinator uploaded p9 and wrote a manifest naming nine partitions that no longer
 * existed, and sylvan.mtgseeker.com served 503 for fifteen hours.
 *
 * Retention is by ROLE now (kv-retention.ts), and this key names the in-flight role: every sweep
 * keeps the family it names, however old. It holds ONE family. It used to hold a bare built_at that
 * any run overwrote, so two overlapping runs each believed they were protected and four
 * generations sat in KV. Now a claimant takes it only by decideUploadLease — the same family, the
 * deploy, a later run of the same owner, or a higher watchdog epoch — and a holder re-checks it
 * (with the watchdog pointer and the deploy fence) right before every chunk put and before
 * writeManifest, retiring when it has been outranked.
 *
 * A coordinator's lease lives a week (a run that dies without releasing over-protects one family
 * for a week, the cheap direction to be wrong in); a deploy's lives two hours
 * (DEPLOY_LEASE_TTL_SECONDS). Released compare-and-delete: only by the run it names.
 */
export const PUBLISHING_KEY = "store:publishing";
export const PUBLISHING_TTL_SECONDS = 7 * 24 * 3600;

/**
 * Whether an object serving `partition` can serve `manifest` at all — the guard
 * on every PUSHED manifest (the publish fan-out, which does not go through
 * readManifest and so has no other shape check in front of it).
 *
 * Both halves are assertions about a single-path deployment rather than a choice
 * between paths: every engine object is `engine-<region>[-<n>]-p<k>`, so a label
 * that parsed to no partition is a naming bug, and every published manifest is
 * partitioned, so an unpartitioned one is a builder bug. An object that recorded
 * either would wedge its next cold load on archiveOfManifest's refusal, so
 * notifyPublish/preparePublish check THIS before recordLiveManifest and refuse
 * loudly (ack, log, cache nothing) on a mismatch.
 *
 * AND THE FORMAT (x19): a pushed manifest of another archive format is a store this object's engine
 * refuses at `finish_store_load`, after fetching every byte of it. Recording one would wedge the next
 * cold load the same way, so it is refused here — the publisher only ever pushes its own format's
 * manifest, but a coordinator reset by a deploy mid-notify can reach an object already running the
 * next build.
 */
export function manifestServableBy(
	partition: number | undefined,
	manifest: StoreManifest,
	format: number = ARCHIVE_FORMAT_VERSION,
): boolean {
	return partition !== undefined && isPartitionedManifest(manifest) && manifest.format_version === format;
}

/** A one-shot stream over bytes already in memory, without a Blob's extra copy. */
function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}

/**
 * gzip one chunk for storage.
 *
 * `CompressionStream` takes NO level parameter, so this is whatever Workers'
 * zlib is configured for — measured at 33,342,732 bytes over the 76,636,456-byte
 * store, which is fractionally worse than native `gzip -1` (33,163,964) and far
 * off `-6` (31,088,463). That is not a knob this code can turn, and it does not
 * want to: `-6` costs 2.67s against `-1`'s 0.65s natively for ~7% fewer bytes,
 * and the chunk count is the same either way.
 *
 * The Node/Bun publishers (scripts/seed-*.ts) are free to use any zlib level —
 * gzip is gzip, and a deploy-published store and a nightly-published one load
 * through the identical path.
 */
export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
	const out = new Response(bytesStream(bytes).pipeThrough(new CompressionStream("gzip")));
	return new Uint8Array(await out.arrayBuffer());
}

/**
 * What the BUILDER puts in the archive, versioned separately from
 * `format_version` (which describes the archive's struct LAYOUT and comes from
 * the Rust engine).
 *
 * A change here is a change in the VALUES a structurally-identical store holds,
 * so no header check can catch it: the store loads fine and answers wrongly.
 * The deploy compares this against the published manifest and rebuilds on a
 * mismatch — this repo's equivalent of the data migrations upstream ships next
 * to such changes (e.g. api/db/2026-08-06-01-lowercase-keywords.sql).
 *
 * BUMP THIS whenever transform.rs/tags.rs change what a card's stored fields
 * contain, even though the schema is untouched. History:
 *   1 — initial
 *   2 — keywords stored lowercase (upstream #869); card_is_tags carries the
 *       boolean-backed reserved/gamechanger (upstream #888)
 *   3 — card_oracle_tags / card_art_tags carry alias keys, and aliases ride
 *       along on ancestors (upstream #914). Bumped together with #913's
 *       ARCHIVE_FORMAT_VERSION 2026080601 -> 2026080901 (Printing gains
 *       set_rank/artist_rank), because they rebuild together: the format bump
 *       makes the old store unloadable, and this makes store-age.ts FORCE the
 *       rebuild at deploy rather than leaving the port dark until the nightly.
 *   4 — the alias keys from 3 are GONE again, resolved at query time instead
 *       (src/parser/tag-aliases.gen.ts). They cost 6,252,880 bytes and bought
 *       the store a 4th chunk; see KV_CHUNK_BYTES. No format change — the
 *       layout is identical and generation 3 stores still load, they just
 *       carry duplicate keys nothing asks for any more. That is what makes
 *       this rollout safe in either order: the new parser resolves `flames`
 *       to `fire`, and `fire` is present in both generations.
 *   5 — the card-face merge (upstream #400/#873). A multi-face card is now ONE
 *       row carrying every face's searchable data (type/subtype/colour/keyword
 *       unions, joined oracle text) instead of silently being its BACK face,
 *       and each face is stored structurally besides. Paired with
 *       ARCHIVE_FORMAT_VERSION 2026080901 -> 2026081001, so the old store is
 *       unloadable and the rebuild is forced rather than deferred to the
 *       nightly. Two visible consequences: `t:battle` matches for the first
 *       time (every battle is a transform front), and a multi-face card's
 *       illustration_id is now its FRONT face's, which shifts prefer_score's
 *       artwork-set component and so which printing represents such a card.
 *   6 — memorabilia printings are no longer imported, and `is:oversized` joins
 *       the boolean-backed is: tags (upstream #918). Scryfall hides
 *       `set_type: memorabilia` — World Championship decks, Collectors'
 *       Edition, 30th Anniversary, the oversized promos, 99 sets — from any
 *       search that does not name their set, and importing them made ordinary
 *       queries disagree: they supplied the CHEAPEST printing for 184 cards,
 *       which is exactly the printing a price ordering returns. 2,672 of
 *       97,803 printings go away and the store SHRINKS; no card is lost (0 of
 *       31,724 are printed only in memorabilia sets), so this changes which
 *       printing represents a card, never whether the card is findable.
 *
 *       NO format change — the layout is untouched and a generation-5 store
 *       still loads. That is what makes the rollout safe in either order, and
 *       it is also why this bump is load-bearing on its own: nothing in the
 *       header can see that the VALUES changed, so without it store-age.ts
 *       would keep serving a store that still carries the memorabilia rows.
 *
 *       The deviation it buys: `set:cei` and its 98 siblings return nothing
 *       here, where Scryfall returns them. See README's deviations list.
 *   7 — a missing sort value sorts LOWEST rather than last (upstream #919), so
 *       `order=power dir=asc` leads with the null-power cards instead of
 *       trailing with them, matching Scryfall. Paired with
 *       ARCHIVE_FORMAT_VERSION 2026081001 -> 2026081101, because the stored
 *       ASCENDING sort permutations for the five nullable permuted columns
 *       encode the old polarity: the format bump makes the old store
 *       unloadable and this makes store-age.ts FORCE the rebuild at deploy
 *       rather than leaving the port dark until the nightly. Also carries
 *       upstream #913's `order=artist` fix, where an artistless printing sat at
 *       the wrong end descending.
 *   8 — prefer_score's `extended_art` component goes +12 -> -6 (upstream #920),
 *       so an extended-art printing scores BELOW the base printing of its set
 *       instead of above it. That changes which printing represents a card
 *       wherever the two differ, which was 2,800 cards.
 *
 *       Measured against Scryfall's own representative choice — its
 *       `oracle_cards` bulk file is one card object per oracle_id, so it is
 *       31,724 free external labels — agreement goes 66.2% -> 73.9%, and
 *       66.4% -> 74.0% on a 30% holdout that was never fitted against.
 *
 *       NO format change: prefer_score is a stored VALUE, the layout is
 *       untouched, and a generation-7 store still loads. Which is exactly why
 *       this bump is load-bearing — nothing in the header can see that every
 *       card's score moved, so without it store-age.ts would keep serving a
 *       store whose representatives were chosen by the old weight.
 *   9 — the printing Scryfall's `oracle_cards` dump names as a card's
 *       representative is now PINNED as ours (+1000 to prefer_score; see
 *       transform.rs PIN_BONUS). That dump is one card object per oracle_id and
 *       that object IS Scryfall's chosen printing, so it is ~38k free external
 *       labels rather than a heuristic.
 *
 *       Representative agreement with Scryfall goes 73.9% -> 96.6% (measured on
 *       the rebuild, 30,658 of 31,724). The ceiling is the ~3.4% of labels
 *       naming a printing this corpus does not import (format-legal only, no
 *       memorabilia). prefer_score still ranks everything beneath the pin,
 *       which is what those cards, the per-artwork-group representatives
 *       `unique=artwork` needs, and every filtered query fall back on.
 *
 *       DELIBERATELY UNCONDITIONAL, unlike the version proposed upstream: on
 *       213 cards Scryfall's pick is licensed-crossover art that upstream's
 *       `art_style` component demotes on purpose. Upstream optimises "the
 *       version that looks like Magic"; this port optimises "what Scryfall
 *       would have said", so here the label wins outright.
 *
 *       Both import paths carry it: the native builder fetches the dump
 *       directly, and the Durable Object import stages it as a fourth
 *       DUMP_KIND and feeds it into the same TagData the tag dumps fill — which
 *       is what gives it export/restore continuity across DO evictions without
 *       a second persistence path that could drift.
 *
 *       NO format change: prefer_score is a stored VALUE. Which is exactly why
 *       this bump is load-bearing — nothing in the header can see the scores
 *       moved, so without it the nightly would keep serving unpinned rows.
 *  10 — the Scryfall card-object surface (upstream #912). Every printing now
 *       carries the `card_compat_blob` residue packed into 128 bytes
 *       (marketplace ids, the three extra prices, lang/image_status/set_type/
 *       security_stamp/set_id interned, games/finishes/twelve booleans as
 *       bitsets, multiverse_ids/promo_types/frame_effects), every card carries
 *       Scryfall's `all_parts`, and a sparse (namespace, id) -> printing index
 *       answers the five external-id routes. Together they are what lets
 *       `/cards/*` answer with a Scryfall card object instead of a row.
 *
 *       Paired with ARCHIVE_FORMAT_VERSION 2026081101 -> 2026081102: both
 *       archived struct sizes move (Printing 176 -> 256, OracleCard 288 ->
 *       304), so the header rejects a generation-9 store outright and the
 *       rebuild is forced at deploy rather than deferred to the nightly.
 *
 *       THE SEARCH STORE STAYS AT THREE CHUNKS, because the residue does not
 *       live in it. Inlined it measured 76,571,408 -> 87,989,816 bytes, past
 *       the 78,000,000-byte three-chunk ceiling AND 15.3 MiB past the import's
 *       112 MiB wasm cap, where the build phase died outright. So the residue
 *       became a second archive instead (0d19d29): search store 76,636,456
 *       bytes in 3 chunks, residue 11,839,272 bytes in 1. The 4th KV value is
 *       real, but it is the residue's own chunk and only `/cards/*` reads it —
 *       a search-only colo still pays three sequential round trips, not four.
 *       Two lossless compactions ran before the split was reached for, worth
 *       10,128,264 bytes together, and without them the inlined store is
 *       98,118,080:
 *         - the eleven sparse marketplace/price ids are niched with
 *           `NicheInto<Zero>` (CompatFields 128 -> 84 bytes). rkyv 0.8 does
 *           NOT niche an `Option<NonZeroU32>` on its own — measured at 8 bytes
 *           without the attribute — so upstream #912's own "8 becomes 4"
 *           reasoning does not hold on this rkyv version.
 *         - the external-id index drops from `(u8, u64, u32)` triples, which
 *           rkyv pads to 24 bytes each, to `(u32, u32)` pairs plus a
 *           five-entry namespace offset table: 8 bytes an entry over 347,625
 *           entries.
 *  11 — `loyalty` and `defense` reach the card object. Upstream excludes
 *       `loyalty` from the residue because it holds a loyalty TEXT column; this
 *       port kept only the integer `planeswalker_loyalty` that `loy:` filters
 *       on, so the key was excluded from the blob AND held by no column, and
 *       every planeswalker's card object came back without it. It is now an
 *       interned `CompatFields.loyalty_id`. `defense` is the face-side twin:
 *       Scryfall prints it on a battle's front face, upstream's
 *       `_FACE_OBJECT_FIELDS` omits it, so `OracleFace` gains `defense_text_id`
 *       and the builder's face list gains the key.
 *
 *       Paired with ARCHIVE_FORMAT_VERSION 2026081102 -> 2026081103. Note the
 *       header alone would NOT catch the face half: `OracleFace` sits behind a
 *       Vec, so its size is not one of the two the header records. The version
 *       constant is what forces the rebuild, and this generation is what makes
 *       the deploy notice the stored VALUES changed.
 *  12 — a mana value is a DECIMAL, and half of one rounded to zero (upstream
 *       #923). `TransformedRow.cmc` goes `Option<i64>` -> `Option<f64>` and the
 *       cast that fills it goes `maybe_int` -> `maybe_float`, mirroring
 *       upstream's `integer` -> `real` column change; the engine stores it as an
 *       `Option<f32>` instead of an `Option<u8>`.
 *
 *       CAPABILITY, NOT CORPUS. transform.rs still drops `set_type: "funny"`,
 *       so the one card in all of Scryfall with a fractional mana value (Little
 *       Girl, `{HW}`, cmc 0.5) is still not imported, and every value a
 *       generation-12 store actually holds is numerically identical to what
 *       generation 11 held. What changes is that the TYPE is no longer the thing
 *       that would lose the fraction if the corpus filter ever moved.
 *
 *       Paired with ARCHIVE_FORMAT_VERSION 2026081103 -> 2026081104, and that
 *       pairing is the load-bearing part rather than a formality: store-age.ts
 *       forces a rebuild on a GENERATION mismatch, not on a format mismatch, so
 *       bumping the format alone would deploy a Worker whose only store in KV is
 *       one it cannot load — dark until the nightly cron. Same reasoning as
 *       generations 7 and 11.
 *  13 — NO CONTENT CHANGE AT ALL, and that is the point worth writing down. Every
 *       value a generation-13 store holds is byte-identical to what 12 held; what
 *       changed is how the archive is CUT across KV values (KV_CHUNK_BYTES
 *       26,000,000 -> 38,400,000, three chunks to two).
 *
 *       The bump is therefore a deliberate use of this constant as a re-publish
 *       trigger rather than as a description of contents. Chunking is applied at
 *       PUBLISH time, so a store already in KV keeps its old cut until something
 *       republishes it, and store-age.ts forces a rebuild on a generation
 *       mismatch — which is the only lever that makes the new cut take effect at
 *       deploy instead of waiting for the nightly cron.
 *
 *       Safe in either direction: chunk_count rides in the manifest and the
 *       reader has always looped over it, so a two-chunk store and a three-chunk
 *       store load through the identical path. Nothing would have broken by
 *       waiting; this only makes it immediate.
 *  14 — again NO CONTENT CHANGE, and again the bump is being used as a re-publish
 *       trigger rather than as a description of contents (see 13).
 *
 *       This one exists to force a fresh store key so the next cold load in every
 *       region MISSES the archive cache, which is the only way to exercise — and
 *       measure — the tee that now fills it during the load instead of re-fetching
 *       the archive a second time under waitUntil. A cache HIT measures the path
 *       that did not change.
 *
 *       It also fires the publish `notify` phase in production for the first time.
 *       That phase has never run outside tests, and it WILL run at the next
 *       nightly regardless, so running it now — while someone is watching the
 *       logs — is strictly safer than discovering a fault at 17:11 unattended.
 *  15 — NO CONTENT CHANGE either. Same use as 13 and 14: a re-publish trigger.
 *
 *       Generation 14 never actually rebuilt. store-age only forces a build when
 *       the PUBLISHED manifest's generation differs from this constant, and by
 *       the time 14 shipped a store already carried it, so the last two builds
 *       skipped the import and reused the live store. Everything 14 was meant to
 *       exercise on a fresh key went unexercised with it.
 *
 *       What this one is for, specifically: `archive_section_stats` (75f62d5)
 *       prints the per-section breakdown of the archive from the NATIVE builder,
 *       and so only emits from a build that genuinely runs the import. It has
 *       never executed. The breakdown is what makes "shrink the store" — the one
 *       lever with real headroom left — actionable rather than guesswork, and an
 *       independent per-field measurement now exists to reconcile it against.
 *
 *       Also worth watching on this publish: `chunk_count` must still come back
 *       2. The archive is 76,656,360 bytes against a 76,800,000 two-chunk
 *       ceiling — 0.19% — and crossing it silently yields 3 chunks with no
 *       warning, quietly restoring the KV round trip that was taken off the cold
 *       path. Nothing in the publisher compares the count.
 *  16 — NO CONTENT CHANGE. A repair, not a description.
 *
 *       Generation 15's publish exposed a race between the residue pre-cache and
 *       the attach on the same cold request: two writers on one cache key, rows
 *       deleted and re-inserted under each other, and both counting a full
 *       archive so `commit()` wrote a meta row over the mixture. The result was a
 *       copy that was READABLE and wrong, which `isCached` then answered yes to
 *       forever — every `/cards/*` on that object 500'd, permanently, because the
 *       retry read the same rows.
 *
 *       The race is fixed (residueFills) and the trap is fixed (dropCached, and
 *       an attach that invalidates a copy that fails to load). But a cache
 *       already poisoned on a live object is only repaired by a reader noticing —
 *       and a new store key repairs it outright, since the bad rows are keyed by
 *       the OLD archive name and get pruned. That is what this bump is for.
 *
 *       It also re-exercises the path that broke, on a genuine KV cold load,
 *       which is the only way to prove the fix rather than assert it.
 *  17 — the five collection indexes store dense values as bitmaps instead of
 *       posting lists (ARCHIVE_FORMAT_VERSION 2026081104 -> 2026081301). Paired,
 *       as always: the format bump alone makes the old store unloadable, and
 *       this is what makes store-age.ts force the rebuild at deploy rather than
 *       leaving the port dark until the nightly.
 *
 *       This is a SIZE change, not a behaviour one. Every read goes through
 *       len_of/ids_of/bits, which answer identically for both representations,
 *       so no value changes which narrowing path it takes or which selectivity
 *       gate applies to it — deliberately unlike frame_data, whose dense values
 *       take a bitmap path with its own gate.
 *  18 — three layout changes batched into one generation (ARCHIVE_FORMAT_VERSION
 *       2026081301 -> 2026081401), paired as always so store-age.ts forces the
 *       rebuild at deploy rather than leaving the port dark until the nightly.
 *
 *       `card_name_folded` becomes an interned id (OracleCard 304 -> 240 bytes),
 *       the residue's three list fields become CSR on CompatData (CompatFields
 *       84 -> 60), and a `printing_by_illustration_id` permutation replaces the
 *       last by-id linear scan. Batched because the rebuild is ~3 minutes and the
 *       version-pair dance is the part worth not repeating three times.
 *  19 — ONE ARCHIVE, upstream's shape exactly (ARCHIVE_FORMAT_VERSION
 *       2026081401 -> 2026081402). The residue archive is gone: `compat` rides on
 *       `Printing` (with its three Vec list fields, upstream's CompatFields
 *       field-for-field), `all_parts` and the new card-level
 *       `planeswalker_loyalty_text_id` ride on `OracleCard`, and
 *       `external_id_index` moves into `CardIndexes`. The manifest loses its
 *       compat_* fields and a publish is one chunk family plus the manifest.
 *  20 — TWO CHANGES THAT SHIP AS ONE, because each makes the other necessary
 *       (the combined multilingual + partitioning program):
 *
 *       MULTILINGUAL FOREIGN ROWS. The corpus is `all_cards`, not
 *       `default_cards`: every printing in every language (~540k rows against
 *       ~95k), foreign printings as native engine rows in the annex
 *       (printed_name/printed_type_line/printed_text interned per face,
 *       lang promoted to an indexed plane, PrintedNameIndex for the name
 *       routes), canonical printings marked by id-membership in default_cards.
 *
 *       PARTITIONED ARCHIVES. That corpus does not fit one archive inside a
 *       128MB isolate — the single-archive build peak was already 120.9MiB
 *       against the 124MiB cap English-only — so the store is now N archives
 *       cut by fnv1a64(oracle_id) % N, N auto-scaled per build (Decision 3b)
 *       and recorded in the manifest, never a constant. The manifest gains
 *       partition_count + partition_hash + partitions[], with totals at top
 *       level; chunk families carry a `-p<k>` suffix.
 *
 *       NO DUAL WINDOW, DELIBERATELY (and this is the recorded cost): the
 *       partitioned store is THE store, so there is no second manifest key and
 *       no unpartitioned serving path. The deploy that ships this overwrites
 *       `store:manifest` while the previous Worker is still live, and that
 *       Worker cannot parse the new shape — a few minutes of errors, once,
 *       accepted in exchange for deleting the rollout machinery. See
 *       scripts/import-store.sh's header.
 *
 *       Paired with ARCHIVE_FORMAT_VERSION 2026081402 -> 2026081603. ONE
 *       generation covers the whole unshipped format stack — 2026081501 (annex
 *       schema + printed interning + lang planes), 2026081601 (collector_rank,
 *       `order=set`'s collector-number key), 2026081602 (all_parts per printing,
 *       printed keywords, printed color_indicator, games order) and 2026081603
 *       (Scryfall's name collation, the name tiebreak, the corrected rarity
 *       ladder) — because generation 19 is what is live: none of those four was
 *       ever published, so they land as one step rather than as four generations
 *       KV never held.
 *
 *       The 601/602 pairing is upstream #927's, which vendor was renumbered to
 *       match: the two landed concurrently in the two trees and took the numbers
 *       in opposite orders. Upstream is the copy other people read, so it won.
 *
 *       The pairing is the load-bearing part: store-age.ts forces a rebuild
 *       on a GENERATION mismatch, not a format mismatch, so bumping the format
 *       alone would deploy a Worker whose only store in KV is one it cannot
 *       load — dark until the nightly. Same reasoning as generations 7/11/12.
 *  21 — THE ROUTING FILTER JOINS THE PUBLISH (no ARCHIVE_FORMAT_VERSION change —
 *       the archives are byte-identical; what changed is what a publish WRITES).
 *
 *       A build now also puts `store:card-routing-v<fmt>-<built_at>.store:0`, a
 *       ~740KB XOR retrieval filter mapping every non-oracle id in the corpus
 *       (scryfall_id, illustration_id, the five external namespaces — 1.23M keys)
 *       to the partition that owns it. `/cards/<uuid>`, `/cards/multiverse/<n>`,
 *       the illustration lookup and collection `{id}` stop fanning out N ways and
 *       ask ONE partition; a filter miss falls back to the fan-out, so it can be
 *       unhelpful and never wrong.
 *
 *       IT IS A GENERATION BUMP PRECISELY BECAUSE IT IS OPTIONAL. The serving
 *       path treats a missing filter as "fan out", so nothing would ever force
 *       the store that predates it to be republished — store-age.ts would report
 *       the live generation as current and skip the rebuild, and the deployment
 *       would keep paying nine Durable Object requests per point lookup with the
 *       code to avoid it already deployed. The bump is what makes the next deploy
 *       actually publish one.
 *
 *       ...and the `is:` tag VOCABULARY rides in the same generation, for the same reason and with
 *       no format change: BOOLEAN_IS_TAGS grew and ARRAY_IS_TAGS is new (upstream #926), taking the
 *       stored vocabulary from 3 entries to 30, so a build now WRITES values an older archive does
 *       not carry. No bump of its own — 19 is what is live, so the 19 -> 21 mismatch already forces
 *       the republish that materializes them.
 *
 *       THE RULE THAT LEAVES BEHIND, for whoever adds the thirty-first: **the tag vocabulary is
 *       part of what this constant covers, and adding a tag is a generation bump.** A tag is stored
 *       data, so an older archive simply does not have it, and nothing about the archive FORMAT
 *       changes to say so. That is worse than an ordinary stale store: the parser reads the same
 *       table to decide which `is:` values it reports as SUPPORTED, so a Worker deployed against a
 *       store predating the tag answers zero WITH NO WARNING — precisely the failure
 *       `SUPPORTED_IS_VALUES` exists to remove. The generation is the only thing that makes the
 *       store catch up with the parser.
 *
 *       ...and so do the last two parity gaps, ARCHIVE_FORMAT_VERSION 2026081603 -> 2026081604.
 *       Folded into 21 rather than given a 22 for the same reason 20 batched four format
 *       versions: 19 is what is live, so the whole unshipped stack lands as ONE step.
 *
 *       `flavor_name` IS STORED. Scryfall's alternate SOLD-AS name — the Godzilla series,
 *       Stranger Things, the Secret Lair crossovers — had no column here, so the key was missing
 *       from every card object and `/cards/named?exact=Godzilla, Primeval Champion` answered 404
 *       where Scryfall answers prm/80925. `Printing` gains `flavor_name_id` +
 *       `flavor_name_folded_id` and `CardIndexes` a second `PrintedNameIndex` (`flavor_names`,
 *       ~546 records). 669 of 540,484 all_cards rows participate; the distinct strings are
 *       10.4 KB, so the archive cost is noise.
 *
 *       THE IMPORT FILTER STOPPED DROPPING NON-PAPER PRINTINGS. 9,119 Arena and MTGO exclusives
 *       that Scryfall serves from a bare `/cards/search` with default parameters are now
 *       imported (517,746 -> 526,865 staged rows, +1.76%) — the one clause of `passes_filters`
 *       that made an ordinary query disagree with Scryfall rather than mirroring its own
 *       query-time `include_extras` exclusion. The projected store grows 1.62% and
 *       the partition count (then `partitionCountFor`) still returns 9; N=10 needs +8.9%.
 *
 *       ...and so do the two SEARCH-SEMANTICS gaps, ARCHIVE_FORMAT_VERSION 2026081604 ->
 *       2026081605. Same reasoning again: 19 is live, the stack ships as one step.
 *
 *       `t:` IS A SUBSTRING OF THE TYPE LINE. A single token resolved to type/subtype MEMBERSHIP,
 *       so `t:creat cmc<=2 e:khm` answered 0 where Scryfall answers 39; the quoted phrase had
 *       already been rerouted to a type-line regex, correctly but with no narrowing arm at all.
 *       Both now compile to one predicate resolved against `CardIndexes.type_lines`, a new index
 *       over the corpus's 3,965 distinct type lines (~33 KB/partition of index) whose CSR expands the
 *       winners to the exact card set. Stored data, not format: an archive without the index
 *       answers every `t:` query with zero rows, and no struct size moves to say so.
 *
 *       `o:` SEARCHES ORACLE TEXT WITH REMINDER TEXT STRIPPED. `oracle_text_lower_id` is now the
 *       reminder-stripped form rather than a plain `to_lowercase()`, which is what Scryfall's `o:`
 *       reads (`o:"damage dealt by this creature also causes"` is 0 there and was 68 here). The
 *       EMITTED `oracle_text` is unchanged — this is a second representation, not a rewrite of the
 *       card object — but the interned strings, the oracle trigram index and its word dictionary
 *       are all different bytes for the same card, so an archive built before it searches reminder
 *       text again with nothing to signal it.
 *
 *       THE ARCHIVE GETS SMALLER, measured over the 526,865-row corpus: the searchable oracle
 *       column goes 30,259 distinct texts / 5,196,005 bytes -> 30,063 / 4,199,590, so the
 *       stripped form is 973 KB CHEAPER than the plain lowercase one it replaces (cards with no
 *       reminder text intern to the id they already had, and the oracle trigram index built over
 *       it shrinks with it). Against that, `type_lines` costs ~33 KB per partition
 *       (4 bytes per distinct line, per line boundary and per card) — ~330 KB across the ten.
 *       Net: the pair of fixes REMOVES roughly 650 KB from the store.
 *
 *       ...and so do the last two ORDERING gaps, ARCHIVE_FORMAT_VERSION
 *       2026081605 -> 2026081606. Same reasoning once more: 19 is live, so the
 *       whole stack still ships as one generation step.
 *
 *       `order=artist` COLLATED ON RAW BYTES. It follows `order=name`'s rule --
 *       accents aside, every non-alphanumeric dropped -- measured at 0 violations
 *       over 348 adjacent pairs against 4 for byte order, each of the four a pair
 *       a space decides (`Alexander Mokhov` before `Alex Konstad`). Those four
 *       were the last `ordering-primary` findings left in the sweep.
 *
 *       THE ANNEX IS STORED IN LANGUAGE ORDER. `e:khm cn:1
 *       include_multilingual=true` answers en, de, es, fr, it, ja, ko, pt, ru,
 *       zhs, zht; English rows are canonical and sort ahead by vpid, so the
 *       stored annex only has to carry the alphabetical tail. A stored ORDER
 *       rather than a fifth sort-key lane: `page_cmp` reaches vpid as its last
 *       tiebreak, so arranging the rows is enough and the key stays four lanes.
 *
 *       ...and so does the LAST ordering gap, ARCHIVE_FORMAT_VERSION 2026081606
 *       -> 2026081607. Still one generation step: 19 is live.
 *
 *       `order=artist` NOW FOLDS ACCENTS. Stripping the punctuation closed three
 *       of the four `ordering-primary` findings; the fourth was `Néstor Ossandón
 *       Leal` sorting after `Nils Hamm` because the artist vocab is lowercased
 *       but not folded, and the engine has no NFKD. The builder now supplies the
 *       fold with the row and `CardData.artist_vocab_folded` holds it parallel
 *       by vid (~40KB). 116 of the corpus's 2,540 artists carry an accent. `a:`
 *       predicates still bind against the unfolded vocab, so only the sort moves.
 *
 *       ...and so does the LAST of the silent-zero `is:` values, ARCHIVE_FORMAT_VERSION
 *       2026081608 -> 2026081609. Still one generation step: 19 is live.
 *
 *       `is:unique` IS A SET COUNT AND IT SPANS LANGUAGES. `OracleCard` gains `single_set`, set at
 *       build over the card's canonical printings AND its annex rows. Scryfall's syntax page
 *       defines the predicate as "cards that have only been in a single set", which is not
 *       `prints=1` (2,847 of its own 16,318 matches have more than one printing), and the count
 *       spans every language: 130 cards have one English set plus a second set that exists only in
 *       another language — the Salvat inserts, ps11, pmei — and api.scryfall.com calls none of the
 *       130 unique. A canonical-only walk would have answered "unique" for all 130. Stored rather
 *       than derived because the verifier holds one card and one printing and can see neither the
 *       card's other rows nor the annex. The bool is free — it lands in padding
 *       `legality_divergent` already left, so no row grows and no struct size moves, which is also
 *       why only ARCHIVE_FORMAT_VERSION can catch an archive built before it.
 *
 *       `is:localizedname` rides the same generation with NO archive change of its own: it is
 *       `Printing.printed_name_folded_id != NONE_STR`, a field the annex already carries. It is
 *       listed here because it is the third thing in this generation that a store predating the
 *       ANNEX cannot answer, and because — like `lang:` — its presence widens a query to the annex,
 *       which is how api.scryfall.com answers 31,294 cards for it with no `lang:` term written.
 *
 * 22    `name:` IS TWO SEARCHES, ARCHIVE_FORMAT_VERSION 2026081610 -> 2026081611. A GENERATION of
 *       its own rather than a fold into 21, because 21 has not shipped either but this one changes
 *       what THE most-used surface answers — a bare word in the search box — and the two want
 *       separate history if either has to be rolled back.
 *
 *       A BARE `name:` word is matched against the card name with diacritics folded AND every
 *       non-alphanumeric character removed; a QUOTED value is matched literally, case-insensitively
 *       and nothing else. Measured on api.scryfall.com 2026-08-16:
 *
 *         name:ft     1,628   name:"ft"      362    name:'ft'       362   name:*ft*   1,628
 *         name:ofthe  1,109   name:"ofthe"     0    name:"of the" 1,109
 *         name:eowyn      3   name:"eowyn"     0    name:"éowyn"      3
 *         name:limdul     8   name:"limdul"    0    name:"lim-dûl"    8
 *
 *       This port answered 359 for `ft` — a single accent-folded substring search for both
 *       spellings, so the bare word could not cross a space and "Sword **of the** Ages" was
 *       unreachable, while the quoted spelling reached accents it should not have. `OracleCard`
 *       gains `card_name_collated_id` and `name_trigram`/`name_bigrams`/`name_unigrams` are all
 *       rebuilt over that string, which is what keeps the common form indexed rather than scanned.
 *
 *       `!"…"` IS COLLATED TOO, on the same evidence: `!"Lim-Dûl's Vault"`, `!"lim-dul's vault"`,
 *       `!"limduls vault"` and `!"Lim-Dul's Vault"` all answer the same one card on Scryfall, and
 *       this port answered only the first. `name:/…/` keeps the literal reading — `name:/lim-dul/`
 *       answers 0 there and `name:/Lim-D.l/` answers 8 — which it gets by lowering to the quoted
 *       form rather than to the bare one.
 *
 *  23 — THE EXTRAS CLASS IS CORRECTED, FOLDED PER SET, AND THE TEXT FOLDS WIDEN. Three changes to
 *       stored VALUES, all archive-visible, all shipped together because they land in one rebuild.
 *
 *       `is:extra` gains `content_warning` printings (91 rows, 25 English — Crusade and its
 *       fifteen-set family) and LOSES `host`/`augment` (46 rows across ust/und/ulst). Both were
 *       measured against api.scryfall.com on 2026-08-16: `is:extra e:lea` answers 1 there and 0
 *       here, `is:extra e:ust` answers 0 there and 32 here. The class is what `include_extras`
 *       hides, so both errors were visible as results, not just as a tag.
 *
 *       `CardIndexes.sets_with_extras` is the per-set fold of that corrected class — the table
 *       `cardsSearchHandler` reads to decide Scryfall's `include_extras` AUTO-ENABLE. It could
 *       not have been added first: a fold of the wrong class is a wrong table.
 *
 *       `fold_accents` expands the Latin letters NFKD leaves whole (æ œ ß ø ł đ þ ð ħ ŋ ŧ ı ĸ), so
 *       `name:æther` answers Scryfall's 90 instead of nothing, and 86 artist names spelled with
 *       `ł`/`Ø` become reachable without them. Every folded and collated name changes, which moves
 *       `name_rank` and `artist_rank` — the default ordering. `fold_ae` expands `æ` in the
 *       interned `*_lower` text columns, for `o:æther` (9) and `ft:æther` (80).
 *
 *  24 — TWO SCRYFALL VALUES THAT ARRIVE AS STRINGS ARE FINALLY READ. No layout change, so
 *       ARCHIVE_FORMAT_VERSION does NOT move; the same fields simply stop being empty.
 *
 *       `prices.usd_foil`, `prices.usd_etched` and `prices.eur_foil` were null on EVERY card ever
 *       served. They come out of `card_compat_blob["prices"]`, whose members Scryfall sends as
 *       decimal STRINGS ("60.00"), and the reader (`jv_opt_price_cents` / `opt_price_cents`) took
 *       only the f64 and i64 arms. `price_usd`/`price_eur`/`price_tix` were never affected: they
 *       are their own columns, filled by the importer's `maybe_float`, which has had a string arm
 *       all along. Measured 2026-08-16: `q=t:goblin` served `prices.usd` on 163 of 175 rows and
 *       the three foil variants on ZERO, against `"60.00"` on api.scryfall.com's apc Fire // Ice.
 *
 *       `image_updated_at` was null on every card for the same reason — Scryfall sends it as an
 *       ISO-8601 timestamp ("2026-07-13T00:36:48Z") and it was read by `opt_nonzero_u32`. It is
 *       the cache-buster on every image URL, so every `image_uris` value this API served came out
 *       bare where Scryfall's carry `?1783903008`. 0 of 175 `t:goblin` rows had a `?` in
 *       `image_uris.large`.
 *
 *       Both are pre-existing English-corpus defects, unrelated to the multilingual work they ship
 *       beside, and both are invisible to the parity harnesses by construction: prices and the
 *       image query string are stripped as VOLATILE. scripts/volatile-shape.ts is the structural
 *       guard added with the fix.
 *
 *  25 — A FUNNY SET DECIDES ITS OWN EXTRAS. No layout change, so ARCHIVE_FORMAT_VERSION does NOT
 *       move (same rule as 24) — the `card_is_tags` VALUES change, and with them the per-set
 *       `sets_with_extras` fold that generation 23 added, which is why this needs a generation of
 *       its own: an archive built before it answers `is:extra` and the `include_extras` auto-enable
 *       from the old class, and only the generation compare forces the rebuild that fixes it.
 *
 *       `is:extra e:ulst` answered 62 on api.scryfall.com and 0 here. Nothing on the printing says
 *       so: The List's Unstable reprints were diffed field by field against their own ust twins
 *       across the whole 2026-08-16 bulk and the only ulst-exclusive values are `highres_image`
 *       and `image_status` — scan quality. The split is a property of the SET, and it is total:
 *       all 22 funny sets answer `is:extra e:<code>` with either their full card count or zero.
 *       `FUNNY_EXTRA_SETS` (engine/builder/src/transform.rs) is that list, and making the funny
 *       answer TOTAL also retires the false positive und/unh carried — "Look at Me, I'm R&D", a
 *       real Un-card the `playtest` clause was calling an extra while `is:extra e:und` answers 0.
 *
 *       Three more classes came out of the same sweep, each with no false positive anywhere in the
 *       English corpus: digital and legal in NO format (117 — hbg 104, past 12, prm 1), a silver
 *       border in a promo set (10 — pal04, j17, p30m, punh, pust), and a "Stickers" type line
 *       (5 — sld/335-339). Against Scryfall's own 10,818 English `is:extra` printings the class
 *       goes from 10,482 with 308 misses and 2 false positives to 10,732 with 45 misses and none.
 *       The 45 are Arena-only duplicate printings (hbg 18, j21 16, ydmu 9, ybro 1) plus one Secret
 *       Lair poster, with nothing separating them from their own set-mates either.
 *  26 — THE PRINTING A FILTER PICKS WHEN IT EXCLUDES THE PINNED ONE IS NOW MEASURED, NOT GUESSED.
 *       No layout change, so ARCHIVE_FORMAT_VERSION does NOT move — `prefer_score` is a stored
 *       VALUE and a generation-25 store still loads. Which is exactly why this bump carries the
 *       change on its own: nothing in the header can see that every card's printing ORDER moved.
 *
 *       Generation 9 pinned the printing Scryfall's `oracle_cards` dump names, and that answer is
 *       exact (.9999 measured). It says nothing about a query whose filter EXCLUDES that printing
 *       — `e:khm` for a card whose global representative lives in another set — where the port
 *       fell back on the raw component score and agreed with Scryfall on .6594 of the class.
 *
 *       The fallback rule was harvested rather than guessed: `unique=cards` hands Scryfall's own
 *       answer over in bulk, so 156 scopes (`e:<set>`, `a:"<artist>"`, filter-shaped) yielded
 *       16,045 labelled observations, each candidate set validated against that scope's own
 *       `total_cards`. The rule is `pin, then released_at DESC, then collector number ASC`, and
 *       it is encoded as a per-card RANK because `(released_at, collector number)` needs ~37 bits
 *       and an f32 has 24 — see engine/builder/src/ranks.rs for the accuracy table, the
 *       overfitting the holdout rejected, and the residual classes.
 *
 *         pin-excluded class  .6594 -> .9624      all observations  .8493 -> .9833
 *         pin in scope        .9999 -> .9999 (unchanged, and that is the point)
 *
 *  27 — A CARD DRAWN BY TWO PEOPLE FINALLY SAYS SO. No layout change, so ARCHIVE_FORMAT_VERSION
 *       does NOT move (same rule as 24, 25 and 26) — `card_artist` is a stored VALUE, and a
 *       generation-26 store still loads while answering with the wrong one.
 *
 *       The multi-face branch of `transform_row` merges each face over the parent dict with the
 *       FACE winning, so face 0's `artist` overwrote the card's before the column was read. Fire
 *       // Ice (dmr/215) is credited "David Martin & Franz Vohwinkel" by Scryfall and was served
 *       as "David Martin"; Delver of Secrets (sld/2367) is "Florey & Scott Okumura" and was
 *       served as "Florey". 1,158 printings carry a two-artist credit.
 *
 *       THREE surfaces read this one column, and all three were wrong together — which is why an
 *       emit-time patch in the card-object writers was rejected in favour of fixing the store:
 *
 *         card object   `artist` is the joined credit (the reported symptom, found by putting it
 *                       in a `format=csv` column).
 *         order=artist  ranks on `collate_name(card_artist_folded)`. Measured on api.scryfall.com
 *                       2026-08-16: `set:dmr order:artist` puts Fire // Ice AFTER all six plain
 *                       "David Martin" cards, and Illusion // Reality ("John Avon & David
 *                       Martin") after all three "John Avon" ones — Scryfall sorts on the JOINED
 *                       string, so a card-object-only fix would have left the ordering diverged.
 *         a:            artist search covers NON-FRONT faces there — `a:"franz vohwinkel"`
 *                       returns Fire // Ice, and `-a:"franz vohwinkel"` excludes it. This falls
 *                       out of the same value for free: `a:` compares the COLLATED artist, which
 *                       drops the " & ", so each artist's collated name is a substring of the
 *                       joined one.
 *
 *       The stored value is Scryfall's own string, never a join computed over the faces, and that
 *       is what makes the two degenerate shapes correct without a special case: 4,951 multi-faced
 *       cards whose faces share one artist keep the single name (never "X & X"), and 1,158
 *       SINGLE-faced cards already arrive pre-joined ("Greg Hildebrandt & Tim Hildebrandt") on a
 *       branch this change does not touch. Measured over the whole 2026-08-16 default_cards bulk:
 *       the separator is " & ", no card anywhere has a third artist (max `artist_ids` 2), and
 *       every comma in an artist string belongs to a name ("Ken Meyer, Jr.") rather than
 *       separating two. The string is also not re-splittable after the fact — "Hari & Deepti" is
 *       ONE artist, credited on ten printings — which is the second reason the value is taken
 *       from Scryfall rather than reconstructed.
 *
 *       Upstream's `card_processing.py` has the identical defect; per Decision 8d the engine
 *       follows Scryfall and the fix ships to #927 with this evidence attached.
 *
 *  28 — A BACK FACE'S NUMBERS BECOME SEARCHABLE. Paired with ARCHIVE_FORMAT_VERSION
 *       2026081612 -> 2026081613, and the pairing is load-bearing for the usual reason:
 *       store-age.ts rebuilds on a GENERATION mismatch, so a format bump alone deploys a Worker
 *       whose only store in KV is one it cannot load.
 *
 *       `_merge_processed_faces` copies a whole `_FACE_STAT_GROUPS` group from ONE face and the
 *       mana cost from the front alone, so a `//` card's other face was printable and
 *       unsearchable. `OracleFace` now carries the parsed `creature_power` /
 *       `creature_toughness` / `planeswalker_loyalty` and its own `mana_cost` (with its OWN cmc:
 *       Fire's 2, not Fire // Ice's 4), and the `power` / `toughness` numeric indexes and the
 *       joint `arith_tuple` postings are built over every face's value.
 *
 *       The RULE is measured against api.scryfall.com, 2026-08-16, not inferred from the merge:
 *
 *         pow>=3          Delver of Secrets (1/1 // 3/2)        1     back only
 *         pow=1 tou=2     Delver                                1     no face is 1/2
 *         pow>=3 pow<=1   Delver                                1     one column, two faces
 *         pow>tou         Huntmaster of the Fells (2/2 // 4/4)  1     no face has p>t
 *         pow=tou         Thing in the Ice (0/4 // 7/8)         404   no pair is equal
 *         m:{R}           Valki // Tibalt                       1     the BACK's {5}{B}{R}
 *         m={1}{R}        Fire // Ice                           1     one half's own cost
 *         m=0             Delver                                404   a costless back is not 0
 *         mv=0 / mv=2     Delver / Fire // Ice                  404   mana value stays CARD-level
 *
 *       The last row is why `cmc` is deliberately not face-scoped, and the two before it are why
 *       the model is a card holding a SET of values per column rather than a row per face: a
 *       per-face row answers 404 to `pow>tou` on Huntmaster, and a max-vs-max model answers 1 to
 *       `pow=tou` on Thing in the Ice.
 *
 *       Measured effect on this corpus: `f:pauper t:creature pow>=3 cmc<=2 r:common` 104 -> 115
 *       against Scryfall's 115 (223 in `unique=prints`), and `is:dfc c:u f:modern` 116 -> 124.
 *
 *  29 — A FACE'S COLOURS BECOME SEARCHABLE, AND THE UNION STOPS BEING. Paired with
 *       ARCHIVE_FORMAT_VERSION 2026081613 -> 2026081614, same pairing rule as 28.
 *
 *       The sibling of 28 and NOT the same shape, which is the whole finding. A stat column's
 *       merged value is COPIED from one face, so the merge only ever LOST values. A colour
 *       column's merged value is a UNION — `_FACE_FLAG_UNIONS` — so the merge also INVENTED one,
 *       and the port was over-matching as often as it was under-matching. Measured against
 *       api.scryfall.com, 2026-08-16, scoped with `!"Full // Name"` so each answer is 1 or 404:
 *
 *         c=b     Valki, God of Lies // Tibalt (B // BR)      1     the FRONT's mask alone
 *         c:c     Kabira Takedown // Kabira Plateau (W // []) 1     the land back is colourless
 *         c=wb    Extus // Awaken the Blood Avatar (WB // BR) 1     one face exactly
 *         c=br    Extus                                       1     the other face exactly
 *         c:brw   Extus                                       404   NO face is {W,B,R}
 *         c=3     Extus                                       404   only the union has three
 *         c<=b    Valki // Tibalt                             1     B is a subset of B
 *         c:c     Fire // Ice (split: faces declare NO colours) 404 the faces are the card's
 *         id=wbr / id=wb / id=2   Extus              1 / 404 / 404  IDENTITY stays card-level
 *
 *       The last two rows are the shape, not the semantics. A split or flip face carries no
 *       `colors` key at all, so `OracleFace.card_colors` is now `Option<u8>`: absent inherits the
 *       card's mask, `[]` means colourless. Reading both as the mask 0 would answer
 *       `!"Fire // Ice" c:c` with 1 — a card that works correctly today.
 *
 *       Colour identity and produced mana were measured too and are card-level, like mana value.
 *
 *       Measured effect on this corpus: `is:mdfc c:c` 12 -> 61 (Scryfall 61), `is:mdfc c=1`
 *       50 -> 77 (77), `is:transform c=1` 268 -> 314 (314), `e:znr c:c` 29 -> 59 (59).
 *
 *       Riding along, because it changes a stored value and so needs the same pair: every
 *       `reversible_card` printing carried the wrong `card_layout`. Scryfall puts `layout` on the
 *       FACES of those 81 cards and on nothing else, and the face overlay in `transform_row` was
 *       letting it overwrite the printing's — 77 stored as `normal`, 3 as `adventure`, 1 as
 *       `token`, and the corpus reporting zero reversible cards.
 *
 *  30 — LAYOUT IS A PROPERTY OF A PRINTING, AND IS NOW STORED AS ONE.
 *       ARCHIVE_FORMAT_VERSION 2026081614 -> 2026081615, same pairing rule as 28 and 29.
 *
 *       The other half of 29, and the half that made 29 unable to finish its own job.
 *       `card_layout_id` lived on `OracleCard`, so a card had ONE layout no matter how many
 *       printings it had. 29 fixed the value the 81 `reversible_card` rows carried; it could not
 *       make `is:reversible` answer, because all 71 oracle ids behind those 81 printings ALSO
 *       carry ordinary printings of the same card — Temple Garden by 63 of them — so whichever
 *       printing the group committed decided the card, and it was never the reversible one.
 *
 *       The field now lives on `Printing`. Measured against api.scryfall.com, 2026-08-16, and
 *       Scryfall answers per printing in the one place the two storages differ observably:
 *
 *         is:reversible          71 cards / 81 prints    not the ~4,000 prints those 71 cards have
 *         layout:reversible_card 71 cards / 81 prints    the same, via the un-rewritten spelling
 *         is:dfc                 2,895 cards             ours read 2,824 — exactly those 71 short
 *         is:dfc c:u f:modern    124 cards               ours read 114
 *
 *       Three stored things had to move together, and the third is the one a struct change does
 *       not force: the two archived rows, and `ValueTotals::layout`, which is rebuilt off the
 *       printing. That table SHORT-CIRCUITS the result total, so a card-keyed table read under a
 *       printing-keyed filter would have reported a count no result page could produce. Layout has
 *       no posting index and no bit plane, so nothing else in the store moves.
 *
 *  31 — A CARD'S ART TAGS ARE THE UNION OVER EVERY FACE IT SHOWS, NOT ITS FRONT'S.
 *
 *       NO ARCHIVE_FORMAT_VERSION change, and that is exactly what makes this bump load-bearing:
 *       `card_art_tags` is a stored VALUE, the layout is untouched, and a generation-30 store
 *       still loads — so nothing in the header can see that the values moved, and without this
 *       bump store-age.ts would keep serving a store whose double-faced cards answer only for
 *       their front art. Same reason as generations 6, 8 and 9.
 *
 *       Upstream's `_sync_card_tags` matches `card_art_tags` on the row's one `illustration_id`
 *       column. Since generation 5's face merge that column is the FRONT face's, so a tag on the
 *       BACK face's art was unreachable by any query. Scryfall answers otherwise — measured
 *       against api.scryfall.com, 2026-08-16:
 *
 *         arttag:snow e:khm              75    ours 73    missing Birgi // Harnfel and
 *                                                         Esika // The Prismatic Bridge,
 *                                                         whose snow is on the BACK art
 *         -art:human e:khm t:creature   135    ours 136   the extra is Valki // Tibalt:
 *                                                         Tibalt is the human, Tibalt is the back
 *
 *       `transform::art_tags_of` is now the one definition, called by all three import paths
 *       (native `finalize`, the spill aggregation, the wasm import), so no path can attach a
 *       different tag set than another. Scope on the 2026-08-16 bulk: 9,368 printings carry more
 *       than one illustration and 5,491 of them gain at least one tag from a non-front face.
 *
 *       `prefer_score` reads the union too, deliberately: `is_off_style` is a question about the
 *       art a printing shows, and a printing shows all of it. Measured cost of not splitting the
 *       two readings: THREE printings corpus-wide flip `is_off_style` (Tribute to Horobi // Echo
 *       of Death's Wail neo/356 en and de, `anime` on the back; Thaumatic Compass // Spires of
 *       Orazca pxtc/249, `line-art` on the back). One rule for both readings is worth three rows.
 *
 *       WHAT THIS DOES NOT FIX, measured at the same time so the next attempt starts from data
 *       rather than from the same guess: `unique=art` does NOT group by card, and it does not key
 *       on the front illustration either. Scryfall dedupes the RESULT SET on the ordered tuple of
 *       every face's illustration_id, across cards. Two proofs, both 2026-08-16:
 *
 *         - `e:khm t:god unique=art` is 25 there and 26 here. The extra row is `A-Alrund` (khm
 *           A-40), whose two faces carry the SAME illustration ids as khm 40 — a different
 *           oracle_id, a different name, and still one artwork. `unique=cards` (13) and
 *           `unique=prints` (26) agree exactly, so the dedupe is not card-scoped.
 *         - `name:"Growing Rites of Itlimoc" include:extras unique=art` keeps BOTH alci/26 and
 *           lci/188, which share a front illustration and differ on the back — so the key is the
 *           whole tuple, not the front. Same shape for `name:"Clearwater Pathway"`.
 *
 *       `assign_artwork_groups` keys on the printing's single `illustration_id` and groups WITHIN
 *       a card, which is wrong in both directions. On the 2026-08-16 bulk the front-only key
 *       merges 12 within-card rows Scryfall keeps, and the per-card scope keeps 333 rows Scryfall
 *       merges (296 shared tuples, 215 of them an Alchemy `A-` card against its original). Closing
 *       it needs a corpus-wide dense artwork id in place of `artwork_base[card] + gid` AND a
 *       cross-partition dedupe in the gather, because cards are partitioned by oracle_id and two
 *       cards sharing an artwork have different ones. That is a store-shape change and a gather
 *       change, so it is not this generation.
 *
 *  32 — A REVERSIBLE PRINTING PRINTS ITS OWN FACES, ITS OWN NAME AND ITS FACES' LAYOUT.
 *
 *       Generation 31's move gave the printing its `layout` and stopped there. The 81
 *       `reversible_card` printings still carried NO `card_faces` at all and answered to
 *       "Temple Garden" rather than Scryfall's "Temple Garden // Temple Garden", because both
 *       come off the OracleCard — whose values the group's FIRST row supplies, and that row is
 *       one of the ordinary printings.
 *
 *       "Face text is oracle-level" holds for 38,555 of the 38,626 oracle groups and fails for
 *       exactly the 71 with a reversible printing, measured field for field over every printing
 *       in the 2026-08-16 all_cards bulk. `OracleCard` gains a `divergent` record (the group's
 *       OTHER (name, faces, face-layout) triple, keyed by the layout that marks the printings
 *       that print it) and `Printing` gains nothing — it has no padding left, so one byte there
 *       would cost 8.6 MB against ~0.6 MB for the card-side record.
 *
 *       Two answers change and both are measured against api.scryfall.com: the 81 card objects
 *       gain `card_faces` and the joined name, and `layout:` becomes a multi-VALUE column —
 *       `layout:normal` 106,558 -> 106,635 and `is:reversible layout:normal` 0 -> 77, because a
 *       reversible printing answers both its own layout and its faces'.
 *
 *       ARCHIVE_FORMAT_VERSION moves with it (2026081615 -> 2026081616) and both row sizes move,
 *       so a stale archive is caught by the header — but `ValueTotals::layout` posts the second
 *       value now too, and that table short-circuits the result total, which no header check
 *       would have caught.
 *
 *  33 — AN ARTWORK IS A FACE TUPLE, NOT A FRONT ILLUSTRATION.
 *
 *       Generation 31's note above recorded `unique=art` as wrong in two directions, and this
 *       closes ONE of them: the key. `assign_artwork_groups` keyed on the printing's single
 *       `illustration_id`, which the importer's face merge fills from face 0, so two printings of
 *       one card sharing a front and differing on the back counted as one artwork. The key is now
 *       the ordered tuple of every face's illustration id.
 *
 *       Worth 12 rows on the 2026-08-16 bulk, and they are one shape: the `pxtc` XLN Treasure
 *       Chest promos reprint ten XLN transform cards with the SAME front art and a DIFFERENT back
 *       (Growing Rites of Itlimoc, Treasure Map, Legion's Landing, Search for Azcanta, Thaumatic
 *       Compass, Dowsing Dagger, Primal Amulet, Vance's Blasting Cannons, Arguel's Blood Fast,
 *       Conqueror's Galleon) — one row each — and the MOM Incubator tokens contribute the other
 *       two. `!"Growing Rites of Itlimoc" include:extras unique=art` is 5 on api.scryfall.com;
 *       `name:/Growing Rites/&unique=art` (the same set, spelled in the operators this port has —
 *       `include:extras` is an in-query directive it does not parse) was 4 here and is now the
 *       same 5 rows: alci/26, lci/188, p22/10, pxtc/191, xln/191.
 *
 *       TWO CASES THE TUPLE ALONE WOULD HAVE BROKEN, both measured before the key moved rather
 *       than after it regressed:
 *
 *         - An ABSENT face id unifies against a present one. 161 art-series signature variants
 *           carry a NULL back (`astx/66s` = `(b7de5431, NULL)` against `astx/66` =
 *           `(b7de5431, c9d340c9)`) and Scryfall returns only the base. A tuple key that read NULL
 *           as a value would have split all 161 to buy the 12. No card in the bulk has a
 *           partially-null tuple matching two different groups, and none has a null FRONT, so the
 *           unification is unambiguous.
 *         - An ALL-absent tuple matches only its own kind. 798 rows carry no illustration id at
 *           all; as a wildcard each would have folded into whatever artwork its card listed first.
 *
 *       ARCHIVE_FORMAT_VERSION moves with it (2026081616 -> 2026081617) and NO ROW SIZE DOES —
 *       `artwork_group_id` is the same u16 in the same slot. Every derived VALUE moves instead:
 *       `artwork_groups`, `artwork_base`, `artwork_group_col`, `max_artwork_groups`,
 *       `SpaceTotals::artworks` inside `ValueTotals` and `PairTotals`, and the artwork columns of
 *       the six `RangeCardCounts`. The last three short-circuit the result total, so a stale
 *       archive here is readable and wrong in exactly the way a header check is the only defence
 *       against — which is why the constant moves for a change that adds not one byte.
 *
 *       STILL PER-CARD, which is the OTHER half of generation 31's note and is not closed.
 *       `e:khm t:god unique=art` is 25 on api.scryfall.com and 26 here; the extra row is khm/A-40
 *       against khm/40, a different oracle_id carrying the same tuple. Scryfall dedupes across
 *       cards — including a token against its card (`t30a/7` Skeleton against `lea/122` Raise
 *       Dead), an emblem against its planeswalker (`tmoc/43` against `ddo/1`), and `hbg`'s renamed
 *       reprints against their `clb` originals.
 *
 *       THE GROUPING HALF OF THAT IS NOW SETTLED, OFFLINE, AND IT NEEDED NO API TRAFFIC. Replaying
 *       the guarded tuple key over the 2026-08-16 `default_cards` bulk (116,712 rows, exactly the
 *       corpus) reproduces this engine's per-card grouping at 55,076 artworks; dropping oracle_id
 *       from the scope and changing nothing else yields 54,710, and the two open differentials fall
 *       out EXACTLY: `e:khm t:god` 26 -> 25 and `e:znr t:creature` 187 -> 174, the two numbers
 *       api.scryfall.com returns. So the cross-card scope needs no new key and no new guard — it is
 *       the SAME tuple key with the oracle_id dropped. 339 groups spanning more than one oracle_id,
 *       1,205 rows, fanout at most 10.
 *
 *       WITH ONE GUARD THAT MUST NOT BE DROPPED WITH IT: an ALL-ABSENT tuple stays scoped to its
 *       own card in BOTH scopes. Absent means unknown, not same-artwork, and letting it widen with
 *       the rest collapses 726 art-less printings across 689 unrelated cards (`unk/MZ05a` The
 *       Convincing General with `jtla/44` Learning) into a single artwork, plus 67 more across 35
 *       cards at arity two. The corpus-wide figure above is the guarded one; without the guard it
 *       reads 53,987 and is nonsense.
 *
 *       WHAT REMAINS IS THE REPRESENTATIVE, AND THE BULK CANNOT SETTLE IT — this is a measured
 *       negative, not an untried avenue. `unique_artwork.jsonl` looks like the oracle and agrees
 *       with every API-measured point we have (znr/361 over znr/198, pvan/102 over mb2/251, khm/40
 *       over khm/A-40), but it is internally inconsistent as a RULE: `pvan/102` (1997, oversized,
 *       vanguard) WINS over `mb2/251` (2024) while `pvan/206` (1997, oversized, vanguard) LOSES to
 *       `mbc/50` (2026) — the same set, the same year, the same old-vanguard-against-modern-reprint
 *       shape, opposite outcomes. No deterministic comparator over printing fields yields both.
 *       That matches what the file is documented to be (an attempt at the most up-to-date
 *       RECOGNIZABLE printing, curated) rather than the search API's `DISTINCT ON` inner ordering.
 *       Fitted against its 25,470 labelled multi-member groups the best single key, earliest
 *       `released_at`, leaves 603 outright inversions and 9,783 unbroken ties, and greedy extension
 *       over twenty-odd printing attributes never passes 69%. Do not encode a rule from it.
 *
 *       SO THE THREE BLOCKERS ARE NOW: (1) a corpus-wide dense artwork id in place of
 *       `artwork_base[card] + gid` — cheap in bytes but it retires the per-card artwork COUNT the
 *       streamed plan answers from as a build-time constant, and `build_pair_totals`' stamp array
 *       is sized `n * n * (max_artwork_groups + 1)`, which does not survive re-keying on 54k
 *       canonical ids; (2) the gather, which is worse than "sums totals and may not interpret a
 *       key" — `encode_sort_key`'s tail carries `illustration_id`, the FRONT only, so the
 *       coordinator could not identify two partitions' rows as one artwork even if it were allowed
 *       to. And the ordering underneath is the real obstacle: Scryfall picks the survivor by a
 *       FIXED inner ordering (`order=` provably does not move it, 24 combinations) and re-sorts
 *       afterwards, whereas the merge here runs in the CALLER'S order, so the first row of an
 *       artwork in merge order is not the survivor. Dedupe-at-merge is therefore not a matter of
 *       requesting slack past `offset+limit`; the survivor is not a prefix property; (3) the
 *       representative rule, which after the above is an API measurement and nothing else — and
 *       api.scryfall.com was rate-limiting on 2026-08-17, so it is deferred rather than guessed.
 *
 *       BLOCKER (3) WAS MEASURED ON 2026-08-17 AND THE ANSWER IS THAT THERE IS NO RULE. Not "no
 *       rule was found" — the survivor is provably not a function of the printing data, and the
 *       proof does not depend on the bulk file the note above already rejected.
 *
 *       THE PROOF IS `e:znr t:creature` ITSELF, asked twice (`unique=prints` 230 rows,
 *       `unique=art` 174) so that every merge is labelled. 39 of those merges are the same shape:
 *       a base printing against its extended-art twin, sharing oracle_id, illustration_id, set,
 *       `released_at`, artist, rarity, and differing only in `extendedart`/`boosterfun` and the
 *       collector number. 35 resolve to the base printing and 4 to the extended-art one — znr/4
 *       loses to znr/315, znr/23 to znr/318, znr/220 to znr/365 and znr/225 to znr/367 (znr/198
 *       loses to znr/361 too, in a three-row group that is not one of the 39, which is why the
 *       result differs on 5 rows and not 4). znr/5 against znr/316 is byte-for-byte the same
 *       comparison as znr/4 against znr/315 and goes the other way. An exhaustive sweep over
 *       EVERY key api.scryfall.com returns on the card object finds no field whose ordering picks
 *       the winner, and — the stronger statement — no field whose base-vs-extended delta even
 *       SEPARATES the 4 from the 35. There is nothing left to fit.
 *
 *       IT IS A REAL ORDINAL, NOT QUERY NOISE. Narrowed to the pair alone the answer is
 *       unchanged: `e:znr (cn:4 or cn:315) unique=art` is znr/315, `(cn:2 or cn:314)` is znr/2,
 *       `(cn:198 or cn:361)` is znr/361. So Scryfall really is doing `DISTINCT ON` over the
 *       filtered set against a fixed global rank, exactly as the note above reasoned — the rank
 *       is simply an internal ordinal (row identity in their table, most likely) that no field it
 *       publishes exposes. This port cannot reconstruct it from any store it can build.
 *
 *       THE BULK'S "CONTRADICTION" IS THE API'S TOO, so the negative above is not curation.
 *       Measured live: `(e:pvan or e:mb2)` and `(e:pvan or e:mbc)` under both uniques give 12
 *       labelled CROSS-card merges. pvan wins 11 — every mb2 vanguard reprint, and mbc/43 —
 *       and loses exactly one, pvan/206 to mbc/50. pvan/302 beats mbc/43 while pvan/206 loses to
 *       mbc/50: same two sets, same date, same shape, opposite outcomes, on api.scryfall.com.
 *
 *       WHICH MOVES THE BAR OUT OF THIS WORK'S REACH, and the reason is worth being exact about.
 *       All 5 rows `e:znr t:creature unique=art` gets wrong here are PER-CARD representative
 *       choices — this engine answers znr/4, znr/23, znr/198, znr/220, znr/225 where Scryfall
 *       answers znr/315, znr/318, znr/361, znr/365, znr/367 — and the cross-card scope does not
 *       touch a single one of them. Closing the scope cannot make the rows match; nothing can.
 *       `prefer_score` DESC, what this engine already uses, agrees with 58 of the 65 live-labelled
 *       decisions, and no available alternative does better.
 *
 *       AND THE OPEN DIFFERENTIALS ARE NO LONGER OPEN, for a reason that has nothing to do with
 *       artwork. The served store answers `e:khm t:god unique=art` 25 and `e:znr t:creature
 *       unique=art` 174 — Scryfall's numbers — because the 1 khm and 13 znr Alchemy `A-*` rows are
 *       absent from the served search space, and those are exactly the rows Scryfall removes by
 *       cross-card art dedupe. Two different mechanisms, one total. `e:znr` serves 391 where the
 *       build input holds 407 canonical znr rows (16 digital), `is:digital` matches nothing, and
 *       `/cards/znr/A-198` 404s. The premise the three commits above carry — 26 here against 25,
 *       187 against 174 — no longer describes the deployment, so do not re-derive from it. It also
 *       puts the `search-include-multilingual-khm-page-1` parity case, which records
 *       `total_cards` 4035 on both sides for `e:khm`, against a served 407; that is a corpus
 *       question, not an artwork one, and it is not this note's to answer.
 *
 *       ONE CORRECTION TO THE NOTE ABOVE, because "no new key and no new guard" is not quite
 *       right. Cross-card the wildcard becomes AMBIGUOUS, which per-card it provably is not. The
 *       replay reproduces the per-card 55,076 exactly and reports 0 rows whose key matches more
 *       than one group; widen the scope and 5 rows match two — the Alchemy STX signature variants
 *       `astx/34s`, `astx/44s`, `astx/51s`, `astx/53s`, `astx/55s`, each `(front, NULL)` against a
 *       paper group and an Alchemy group that share that front and differ on the back. First
 *       match wins, so which artwork those rows belong to depends on scan order: in corpus order
 *       `astx/44s` joins `stx/331`'s group, in set/collector order it joins `astx/44`'s, and all
 *       5 move. What does NOT move is the total — absorbing a wildcard into either candidate
 *       neither creates nor merges a group, so the count is 54,700 under all four orders tried
 *       (corpus, reversed, by set/collector, by scryfall_id) while the ambiguous-row count swings
 *       5/2/0/4. So a cross-card scope needs a deterministic TIE-BREAK that the per-card one never
 *       needed, and it needs it for ROW IDENTITY, which is what `unique=art` returns — a stable
 *       total would hide the instability rather than rule it out. (The 54,700 here against the
 *       54,710 recorded above is corpus drift between the local build input and the 2026-08-16
 *       bulk, not this ambiguity.)
 *
 *       SO THE SCOPE IS DEFERRED ON PURPOSE, not left half-done. What it would buy, sized on the
 *       rows the store actually serves: 102 cross-oracle groups over 417 rows, 315 rows removed
 *       from `unique=art` corpus-wide — and NONE of them in either differential above. What it
 *       costs is blockers (1) and (2) in full, plus co-locating every cross-card group inside one
 *       partition (today `fnv1a64/oracle_id/v1`, and cards sharing an artwork hash apart), which
 *       is the only shape that keeps `unique=art` a pure per-partition row predicate and so keeps
 *       prefix-sufficiency, pagination and the byte-comparable keys intact. That is a large,
 *       store-shape-changing, re-import-requiring change whose representative choices would be
 *       guesses on the one axis just proved unguessable. It should be built when something other
 *       than these two differentials asks for it.
 *
 *       THE ALL-ABSENT GUARD IS REVERSED FOR THE ANSWER (2026-10-09) — NO GENERATION, NOTHING
 *       STORED. "Absent means unknown, not same-artwork" above was this port's reading; Scryfall's
 *       is that absent is ONE artwork across cards: `-is:illustration unique=art` is 1 row of 764
 *       printings on api.scryfall.com, `e:unk` 1 of 527, the 55 two-faced minigames 1. The 726
 *       printings across 689 cards this note called nonsense to collapse are exactly what it
 *       collapses. Both measurements stand — that one of what the grouping does to the corpus,
 *       this one of what Scryfall answers — and the owner's decision is to match: a 193-artwork
 *       query with extras answered 195 here and `g:snc unique=art` 856 against 853.
 *
 *       It closes NONE of the three blockers and needs none of them closed, because the art-less
 *       group is the one cross-card artwork whose members are known without a corpus-wide id: they
 *       are the zero-id prefix of `printing_by_illustration_id`. A `unique=art` query tests its
 *       filter against those ~75 rows of a partition; matching none, it runs as it always did;
 *       matching some, it runs over `filter AND is:illustration` and each partition sends its best
 *       art-less printing as a CANDIDATE beside its keys (card_engine `ArtlessKey`, the flagged
 *       trailer of the key packet). The gather keeps the candidate with the smallest rank, merges
 *       its key like any other and counts it once (gather.ts `mergeWithArtless`). `assign_artwork_groups`
 *       and every artwork count derived from it are untouched, which is why no archive moves.
 *
 *       The survivor of THIS group is measurable where the others' was not — a fixed order, see
 *       card_engine's `artless_rank_key`: the first printing in `order=name unique=prints`
 *       ('______' unk/RL01c of all 764; Blank Card's newest wc04/00, not its oldest), the cheapest
 *       under a price order with ties to the newest date and smallest id, and a written prefer
 *       ahead of both. Artworks WITH an id that span cards (khm/40 against khm/A-40) stay deferred
 *       exactly as above.
 */
/**
 * 34 — Vanguard's `life_modifier`/`hand_modifier` reach the card object, and one printing joins
 *      the extras class. Both halves change what a built store CONTAINS, so this moves with
 *      `ARCHIVE_FORMAT_VERSION` 2026081618 (see its changelog entry for the measurements): the
 *      importer emits two new columns, and `extras_class` now reads a reversible card's FACE type
 *      lines when the card prints none of its own, which puts `is:extra` on sld/1969
 *      `Mechtitan // Mechtitan` and takes it out of every default search.
 */
/**
 * 35 — `CardIndexes` gains `name_divergent`, so `!"Temple Garden // Temple Garden"` can answer;
 *      `ARCHIVE_FORMAT_VERSION` 2026081701.
 *
 * 36 — TWO SEARCH DIMENSIONS THE STORE DID NOT HOLD, with `ARCHIVE_FORMAT_VERSION` 2026081702.
 *      Both change what a built store CONTAINS, so this moves with it; see that constant's
 *      changelog entry for the full measurements.
 *
 *      (1) `a:` IS AN ARTIST-ENTITY MATCH. Scryfall's `artist_ids` was being dropped at ingest,
 *      so two spellings of one artist answered as two artists — `a:"don't mess"` answers
 *      `a:"rebecca guay"`'s 399 on api.scryfall.com (2026-08-17, `&unique=prints`) because
 *      `Persecute Artist` is credited `Rebecca "Don't Mess with Me" Guay`, and `Kev Walker` /
 *      `Evkay Alkerway` is one artist whose two names share no substring at all. `CardData` now
 *      carries the 28 entities the credit-string scan provably cannot reach, ~2KB.
 *
 *      (2) `wm:` IS PER FACE, and the card object was wrong in the opposite direction.
 *      `FACE_OBJECT_FIELDS` did not carry `watermark`, so a non-front face's value was discarded:
 *      `Research // Development` is simic AND izzet and this port answered simic, with 19
 *      printings short and every guild missing 1-2. Meanwhile the builder's face overlay put face
 *      0's value at TOP level, where Scryfall sends none on any of its 12,098 faced printings —
 *      so all 156 faced printings with a watermark emitted a key Scryfall does not.
 *
 * 37 — A MISSING EDHREC RANK SORTS LAST, NOT FIRST, which moves a STORED ARRAY. The sort
 *      permutations are archived (`SortPermutations` inside `CardIndexes`), so the null placement
 *      is baked in at build: `perm_primary_key` put absent at the bottom of the key space for
 *      every column, and `order=edhrec` — the DEFAULT `orderby`, so this was the front page and
 *      every unordered `/search` — led with every card that has no EDHREC rank.
 *
 *      MEASURED, one page-1 request per (column, direction) over `e:khm unique=prints` on
 *      2026-08-17: `order=edhrec` ascending runs 199, 378, 378 … 8068 with no null in its 175
 *      rows and DESCENDING leads with 33 nulls; `order=penny` is the same shape (103 nulls).
 *      Against that, `power`, `toughness`, `usd`, `eur` and `tix` all LEAD ascending with their
 *      nulls. So the rule is per-column and the two families disagree — a rank that is absent
 *      sorts after every rank, a magnitude that is absent sorts below every value — and
 *      `absent_sorts_highest` is that table.
 *
 *      NO FORMAT CHANGE: the archive's shape is untouched (`Vec<u32>` permutations of the same
 *      length), only the order inside two of them. `ARCHIVE_FORMAT_VERSION` therefore stays at
 *      2026081702 — a store built by the old code is still READABLE by this one, it just answers
 *      `order=edhrec` the old way, which is exactly what a content generation is for.
 *
 * 38 — ONE BUMP COVERING FOUR STORED-VALUE CHANGES that landed separately, plus the format bump to
 *      `ARCHIVE_FORMAT_VERSION` 2026081703. Batched deliberately: a generation is a REBUILD
 *      TRIGGER, not a changelog entry per commit, and `store-age.ts` compares one number.
 *
 *      THE RULE THIS ENTRY EXISTS TO KEEP. `store-age.ts` rebuilds on `content_generation` and not
 *      on `format_version`, so a format bump shipped WITHOUT a generation bump takes the site dark:
 *      the header rejects the published store and nothing schedules its replacement. Bump both, or
 *      bump the generation alone; never the format alone.
 *
 *      (1) A PRINTED `*` IS ZERO, and the arithmetic around it still runs. `power`/`toughness`
 *      substitute the star rather than dropping the row, in the builder's column and the engine's
 *      per-face parse together (the numeric planes are built from FACE values, so a one-sided
 *      change is a store whose planes disagree with its columns). `tou=0` goes 272 -> 432 against
 *      Scryfall's 432, `toughness<1` 273 -> 433 against 434.
 *
 *      (2) `usd`/`eur` ARE `COALESCE(nonfoil, foil, etched)` in the SEARCH key, and this port read
 *      the nonfoil column alone. The coalesce is written into the stored search key and the range
 *      index, so it is content and not a query-time rewrite: `usd>=500` goes 84 -> 205 and
 *      `eur>=400` 198 -> 375, both exact against api.scryfall.com. The DISPLAYED `prices.usd` is a
 *      different question with a different answer and does not move.
 *
 *      (3) THE PRINTING RANK GAINS TWO KEYS, so `prefer_score` moves on every printing and with it
 *      which printing represents a card under `unique=cards`. A slot with no English printing now
 *      sorts after one with (four narrowed pairs measured live; a foreign-only set had been winning
 *      on date alone because `RANK_STEP` 2048 is unreachable by `prefer_score`'s `+40` language
 *      term), and a collector number with an alphabetic prefix sorts after one without (`plst/USG-4`
 *      loses to `usg/4`; .9156 -> .9346 on ten scopes chosen after the rule was fitted). See
 *      `engine/builder/src/ranks.rs`.
 *
 *      (4) `order=name` IS A PRINTING-SPACE ORDER, which is one of the two halves that also need
 *      the format bump — see `ARCHIVE_FORMAT_VERSION`'s own entry. The 81 reversible printings
 *      that print a name their card does not sorted under their CARD's name.
 *      `SORT_KEY_VERSION` moves 1 -> 2 with it.
 *
 *      (5) POWER AND TOUGHNESS BECOME FRACTIONAL, the second half of the format bump. Eleven
 *      Unhinged cards print a HALF and the integer columns truncated each onto the value it would
 *      then wrongly ANSWER — `tou=0` was 433 here against 432, `pow=2` 5733 against 5730. A
 *      separate rule in the same commit range makes a printed `?` zero, which is what
 *      `toughness<1` was actually missing (`Shellephant`, 433 -> 434 exact) and which needs no
 *      format change at all.
 *
 *      WHY THESE FIVE SHARE ONE GENERATION AND TWO FORMAT VERSIONS. `ARCHIVE_FORMAT_VERSION` moved
 *      twice inside this generation, 2026081702 -> 2026081703 -> 2026081704, because the two
 *      layout changes were measured and landed separately. The generation did NOT move with the
 *      second, and that is deliberate rather than an oversight: it is a REBUILD TRIGGER compared
 *      against the PUBLISHED manifest, which is still generation 37, so 38 already forces the
 *      rebuild that both format versions need. Moving it again would name one rebuild twice.
 *
 * 39 — EXPLICITLY PRINTED POWER/TOUGHNESS SURVIVES A NONCANONICAL TYPE LINE. The builder used the
 *      parsed `Creature`/Vehicle/Spacecraft type as a gate before reading the raw stat keys. That
 *      drops two default-search cards Scryfall does search numerically: `Atinlay Igpay` prints
 *      `Eaturecray — Igpay` and is the sole missing id from both `pow=3` and `tou=3`; `Old Fogey`
 *      prints `Summon — Dinosaur` and is the sole missing id from `tou>=3.5`. The keys themselves
 *      are now sufficient to preserve the value while type parsing remains literal, so neither
 *      card is invented into `t:creature`.
 *
 *      GENERATION-ONLY: archive shapes and sort keys do not move; stored column values do. Every
 *      affected row therefore needs a re-import, while `ARCHIVE_FORMAT_VERSION` and
 *      `SORT_KEY_VERSION` stay unchanged.
 *
 * 40 — THE `is:` TAG VOCABULARY GROWS AGAIN, AND ONE DENSE VALUE'S POPCOUNT WAS OVER-COUNTED.
 *      Exactly the case generation 21's note said to bump for. The upstream sync to a76f0cb brings
 *      #1000's eight further stored tags (`arena_league`, `intro_pack`, `judge_gift`,
 *      `media_insert`, `partner`, `planeswalker_deck`, `player_rewards`, `set_promo`) plus
 *      `scryfallpreview`, taking the stored vocabulary from 30 entries to 39, and RENAMES `judge`
 *      to `judge_gift` (Scryfall's own syntax-page spelling; `is:judge` aliases onto it in the
 *      parser). A rename is a delete and an add as far as an archive is concerned, so a Worker on
 *      an older store would answer `is:judge_gift` zero with no warning.
 *
 *      Riding along: #1003's popcount fix. `DenseBits.count` came from `postings.len()`, which
 *      over-counts when a row id appears twice in one value's postings; it is now popcounted from
 *      the scattered bitmap, so the stored count can differ from what the last build wrote.
 *
 *      GENERATION-ONLY: `DenseBits` does not change shape and no index type moves, so
 *      `ARCHIVE_FORMAT_VERSION` and `SORT_KEY_VERSION` stay unchanged — the stored VALUES move,
 *      which is exactly what this constant covers.
 *
 *   41 `is:hybrid` becomes a STORED tag (`HYBRID_IS_TAG`), taking the vocabulary from 39 to 40.
 *
 *      It was a 30-term `m:` union in the parser, and no such union can be right: Scryfall's `m:`
 *      matches a symbol on ANY face while its `is:hybrid` asks only about the FRONT, so the union
 *      answered 605 against Scryfall's 603 — the two extras being the `prepare` printings whose
 *      only hybrid pip is on the back (Abigale, Poet Laureate // Heroic Stanza and Lluwen,
 *      Exchange Student // Pest Friend). The importer is the only place holding the faces, so it
 *      is the only place that can answer it; the rule (front face on a two-sided layout, the whole
 *      cost otherwise) was verified over all 603 of Scryfall's cards for 603 matches and 0 extras.
 *
 *      A Worker on a generation-40 store answers `is:hybrid` ZERO — the tag is simply not in it —
 *      which is exactly the silent-wrong-answer this constant exists to prevent.
 *
 *   42 THE `layout` INDEX AND THE COLOUR VALUE-TOTALS ARRIVE, SO THE ARCHIVE'S SHAPE MOVES.
 *
 *      The upstream sync to 4983094 brings #1015's `CardIndexes.layout` — a `HybridTagIndex` that
 *      finally gives `layout:`, and the `is:split`/`is:dfc`/`is:meld`/… family that rewrites to it,
 *      real candidate narrowing — and #1007's exact per-combination `ValueTotals` for
 *      `colors`/`color_identity`/`produced_mana`. Both live entirely inside `CardIndexes`, whose
 *      size the archive header does not record, which is why `ARCHIVE_FORMAT_VERSION` moves to
 *      2026082601 as well: the header cannot catch either on its own.
 *
 *      BUMPED IN PAIR, and this is the case store-age.ts makes it necessary for. That module
 *      decides whether to rebuild by comparing `content_generation`, not `format_version` — so a
 *      format bump alone leaves the published store in place, every `/cards/*` read rejects it as
 *      the wrong format, and the site goes dark rather than stale. Bump both or bump neither.
 *
 *   43 THE SORT PERMUTATIONS GAIN A THIRD PARALLEL FAMILY, SO THE ARCHIVE'S SHAPE MOVES AGAIN.
 *
 *      The upstream sync to 66a09c30 brings #1030/#1061's sigma decision rule, and with it
 *      `SortPermutations::*_printings_prefix`: per-order prefix sums of each permutation's per-card
 *      printing spans, so a bound on cards visited converts to a sound bound on printings examined
 *      with one lookup instead of an O(bound) walk. Five families here rather than upstream's six —
 *      `order=name` is a printing-space order in this tree and has no card-keyed permutation to
 *      take spans along.
 *
 *      IT SITS INSIDE `SortPermutations`, INSIDE `CardIndexes`, so it moves the offset of every
 *      field after it and the header records none of it — the same blind spot generation 42 was
 *      bumped for. `ARCHIVE_FORMAT_VERSION` moves 2026082601 -> 2026082801 in the same commit, and
 *      this constant moves with it for the reason spelled out directly above: store-age.ts reads
 *      THIS number, not the format version, so a lone format bump is a dark site.
 *
 *   44 A FACED CARD'S PRINTED COST BECOMES EVERY FACE'S, JOINED — the last measured `mana:/…/`
 *      divergence.
 *
 *      `mana_cost_text` held the FRONT face's cost, because the importer's face overlay writes
 *      face 0's `mana_cost` onto the merged dict and `merge_face_drafts` keeps it. Scryfall's
 *      `mana:` haystack is the faces' NON-EMPTY costs joined with `" // "`, and the builder now
 *      writes that (`transform::joined_face_cost`). Measured against api.scryfall.com 2026-08-28,
 *      Scryfall against what a generation-43 store answers:
 *
 *        mana:/ /      435    43 answers 0        no stored cost had ever held a space
 *        mana:/{r}/  6,853    43 answers 6,811    the back halves
 *        mana:/}{/  26,815    43 answers 26,775
 *        mana:/2/    8,315    43 answers 8,248
 *        mana:/^$/   1,350    43 answers 1,355    the other direction — a faced card whose FRONT
 *                                                 is costless but whose BACK is not read as empty
 *
 *      THE RULE IS NOT SCRYFALL'S TOP-LEVEL `mana_cost` FIELD, which is what an audit of the card
 *      objects suggests and what the old note in TextField::ManaCostText said. That field is
 *      present on exactly the one-image layouts (split/adventure/prepare/flip, 949 of 949 in the
 *      2026-08-28 default_cards bulk) and ABSENT on the two-image ones — and Scryfall answers
 *      `mana:/\/\//` for the two-image layouts anyway: 40 of 100 for `is:mdfc`, 1 for
 *      `!"Extus, Oriq Overlord // Awaken the Blood Avatar"`, whose card object carries no
 *      `mana_cost` at all. The card OBJECT and the SEARCH column are two different questions;
 *      storing the field verbatim would have left every two-image card with no cost string.
 *      Where the field does exist the join reproduces it byte for byte, which is the check that
 *      makes deriving safe.
 *
 *      GENERATION-ONLY, and deliberately so: no struct changes shape, no index moves, no row size
 *      moves — a stored VALUE changes, which is exactly what this constant covers and what
 *      `ARCHIVE_FORMAT_VERSION` does not. Same call as generations 24, 31, 40 and 41. It also
 *      costs less on the deploy: a format bump makes every reader reject the live store the
 *      instant the Worker ships, so `/cards/*` is DARK until the republish lands, where a
 *      generation bump leaves a readable store serving front-face costs for the few minutes the
 *      rebuild takes.
 *
 *      CARD OBJECTS DO NOT MOVE. `/cards/*` derives the one-image layouts' top-level `mana_cost`
 *      in `joinedManaCost` (objects.ts) and omits it on the two-image ones, and that derivation is
 *      deliberately kept rather than switched to the column — the column now has a value on the
 *      two-image layouts, and reading it there would emit a key Scryfall does not send. What DOES
 *      move is `/search`'s `mana_cost` result field, which is the column: a split card reads
 *      `"{1}{R} // {1}{U}"` where it read `"{1}{R}"`, and an MDFC reads both halves. That is the
 *      string Scryfall prints on the card object for the layouts that have one.
 *
 *      RESIDUAL, MEASURED AND NOT CLOSED: a REVERSIBLE printing prints faces its card does not,
 *      and `mana_cost_text` is an OracleCard column. `!"Jinnie Fay, Jetmir's Second"` has 7
 *      printings on api.scryfall.com and `mana:/\/\//` matches 2 of them — the reversible pair —
 *      so Scryfall answers this per PRINTING. Corpus-wide `mana:/\/\// is:reversible` is 58 cards
 *      / 68 printings of `mana:/ /`'s 435, so a generation-44 store answers roughly 377 there and
 *      is exact on the other four rows above. Closing it means a joined cost interned on
 *      `DivergentPrinting` beside its `face_layout_id` (an archive LAYOUT change, so a real
 *      `ARCHIVE_FORMAT_VERSION` bump) and `TextField::ManaCostText` reclassified as
 *      printing-dependent — a `num_pdep` change with its own cost measurement to do, which is why
 *      it is not folded in here.
 *
 *   45 — THE 61-BYTE NAME CUT, and the one entry in this list that is NOT generation-only.
 *
 *      `OracleCard.card_name_lower` was an `InlineStr<61>`, whose `from_str` truncates in silence,
 *      and 36 names in `all_cards` are longer than that — the doubled `X // X` art-series and
 *      reversible names, `Curse of the Fire Penguin // Curse of the Fire Penguin Creature`, and
 *      the 141-character Unhinged elemental. The folded and collated ids were DERIVED from the cut
 *      string, so one truncation reached every name surface at once. Measured on production
 *      2026-08-31:
 *
 *        !"Curse of the Fire Penguin Creature"    0 here    1 on api.scryfall.com
 *        name:"fire penguin creature"             0 here    1 there
 *        named?exact= of the same string          404 here  the card there
 *        !"Curse of the Fire Penguin Creatu"      1 HERE    0 there — the cut spelling, which is
 *                                                           how the truncation was found
 *
 *      The row carries `card_name_lower_id` now, holding the whole string whenever the inline does
 *      not, and the inline narrows to 57 bytes so that id lands in padding the row already had:
 *      `the_archived_row_sizes_stay_pinned` still reads 288, where a 62nd byte would have rounded
 *      it to 304 and cost ~618 KB of archive for a field 36 cards read.
 *
 *      A FORMAT BUMP AS WELL, unlike 24/31/40/41/44: the struct changes shape, so
 *      ARCHIVE_FORMAT_VERSION moves to 2026083101 with it. That carries a deploy cost the
 *      generation-only entries do not — the RUNNING Worker rejects the new-format store from the
 *      moment the import publishes it until the new code is live, so `/cards/*` is dark for the
 *      minute or two between the two steps of `scripts/deploy.sh`. Bumping BOTH is what keeps that
 *      window to those two steps: `store-age.ts` rebuilds on this constant and not on the format,
 *      so a format bump alone would leave the old store in place and every reader refusing it.
 *
 *  46 — `game:` GETS ITS DATA. The `games` array each bulk card carries is stored as the
 *      `game_paper` / `game_arena` / `game_mtgo` / `game_astral` / `game_sega` members of
 *      `card_is_tags` (transform.rs `GAME_IS_TAGS`), and the parser rewrites `game:paper` onto
 *      them (rewrite.ts `prefixGameValues`).
 *
 *      The keyword parsed nowhere before this: `game:paper` was `400 Failed to parse query` here
 *      against 32,729 cards on api.scryfall.com, and it was ledgered as an operator this port did
 *      not implement (scripts/parity-sweep.ts, `adj-game-paper`). `games` WAS already imported —
 *      generation 10 packs it into the `card_compat_blob` residue as a 3-bit membership set — but
 *      that archive is the one only `/cards/*` reads, so no search could see it.
 *
 *      THE TAGS ARE PREFIXED, and that is the load-bearing detail: `game:` shares `card_is_tags`
 *      with `is:`, so a bare `paper` tag would make `game:promo` answer `is:promo`'s promos where
 *      Scryfall answers ``Unknown game `promo` `` and ignores the term. Prefixing makes the value
 *      mapping total, so an unknown game names a tag no row carries.
 *
 *      GENERATION-ONLY. No struct changes shape and no index moves — five values join a vocabulary
 *      `card_is_tags` already holds — so a generation-45 store still LOADS, which is exactly why
 *      this bump has to exist: nothing in the header can see that the tag vocabulary grew, and
 *      without it store-age.ts would keep serving a store where every `game:` query is a no-match.
 *      Same call as generations 6, 8, 9, 24, 31, 40, 41 and 44, and the same cheap deploy: the old
 *      store stays readable for the minutes the rebuild takes.
 *
 *      Density is not a reason to hesitate here; the builder's own four-archive measurement is
 *      that a dense tag is a bitmap plane and the three densest in the vocabulary cost 1.89 MiB
 *      between them. paper/mtgo/arena are 32,729 / 30,707 / 16,070 cards on api.scryfall.com
 *      (2026-09-03); astral and sega are a dozen printings and cost a posting list each.
 *
 *  47 — THE `is:` VOCABULARY STOPS BEING HAND-KEPT FROM A DOCS PAGE. `card_is_tags` goes from 25
 *      ARRAY_IS_TAGS rows to 106, and gains the two meld roles.
 *
 *      The table had been built from Scryfall's SYNTAX PAGE, which documents about half of what
 *      its search accepts, so 81 `promo_types` members were silent zeros here against real counts
 *      there: `is:surgefoil` 1,584, `is:setpromo` 1,381, `is:serialized` 292, `is:galaxyfoil` 283,
 *      `is:beginnerbox` 124, `is:textured` 92, `is:stepandcompleat` 68, the whole Final Fantasy
 *      family (`is:ffx` 120, `is:ffvii` 132, `is:ffxiv` 130, fourteen more).
 *
 *      ENUMERATED, NOT SAMPLED, and the difference is the reason this entry exists rather than a
 *      smaller one: a first pass sampled 5,600 printings, found 88 `promo_types` members and
 *      MISSED five real ones — `beginnerbox` sits on the builder's own llanowar_elves fixture,
 *      whose test asserted the absence as if it were correct. Paging all 73,480 printings that can
 *      carry the field (`-is:booster` and `is:boosterfun`, extras and variations included) gives
 *      115 members, and the vocabulary stopped growing.
 *
 *      `meldpart`/`meldresult` join COMPUTED_IS_TAGS, read from the printing's own entry in
 *      `all_parts` — 14 and 7 cards, both 0 here before, because `all_parts` lives in the compat
 *      residue that only `/cards/*` reads. Same shape as the `games` gap.
 *
 *      NOT ROWS, and so not this constant's business: seven spelling aliases Scryfall also accepts
 *      (`is:setpromo` for `set_promo`, `is:rainbow` for `rainbowfoil`, five more) and three values
 *      that are other COLUMNS under an `is:` spelling (`is:tombstone` = `frame:tombstone`,
 *      `is:borderless` = `border:borderless`, both exact in each direction). Those are rewrites in
 *      the parser and need no rebuild.
 *
 *      GENERATION-ONLY. 83 values join a vocabulary `card_is_tags` already holds; nothing changes
 *      shape, so a generation-46 store still LOADS — which is why the bump is load-bearing rather
 *      than ceremonial. Nothing in the header can see that the tag vocabulary grew, so without it
 *      store-age.ts keeps serving a store where every one of these is a no-match with nothing to
 *      say why.
 *
 *  48 — `in:` GETS ITS COLUMN. `OracleCard.card_in_tags` is the per-card union of everything the
 *      card has ever been printed in — set codes, set types, games, languages, rarities, frame
 *      years, `foil`/`nonfoil`, `booster` — decided at build over canonical AND annex rows by the
 *      engine's `assign_in_tags`, beside `single_set`, and indexed in card space like
 *      `card_subtypes`. `in:paper` was `400 Failed to parse query` here against 32,729 on
 *      api.scryfall.com, and it is not `game:paper` under another name: `in:khm` is 5,318
 *      printings under `unique=prints` where `e:khm` is 425, and `in:ja` (30,545) is answered
 *      almost entirely from the annex.
 *
 *      A FORMAT BUMP AS WELL: the card row widens by an `ArchivedVec` and `CardIndexes` gains a
 *      field, so ARCHIVE_FORMAT_VERSION moves to 2026090301 with it — the same pairing as 45, for
 *      the same reason: store-age.ts rebuilds on this constant, so a format bump alone would leave
 *      the old store in place and every reader refusing it. The rules each namespace counts under
 *      are measured and written on `assign_in_tags`.
 *
 *  49 — `is:funny` BECOMES A STORED TAG (`FUNNY_IS_TAG`), and stops being `st:funny`. Scryfall's
 *      `is:funny` is a class of the PRINTING, not of its set: never legal in any format, and
 *      (funny-set OR playtest OR silver-bordered OR acorn-stamped), and not a token set — measured
 *      2026-09-08 against api.scryfall.com's own 1,461 with an 11-card residual, against 341 for
 *      the set-type rewrite. The rewrite had been kept on the premise that the difference was
 *      "unobservable in this corpus" because funny sets were not imported; under `all_cards` unk
 *      is served and the Mystery Booster 2 playtest cards are stored as extras, so
 *      `t:conspiracy -is:funny` answered 27 here against 25 there (mb2/503, mb2/505 — playtest
 *      printings in a `masters` set, which no `st:` term can reach), and `set:mb2 is:funny` was
 *      121 there against 0. The rule reads five fields of the printing at once, which is why it is
 *      the builder's and not the parser's — the same reason `extra` is.
 *
 *      GENERATION-ONLY. One value joins a vocabulary `card_is_tags` already holds; nothing changes
 *      shape, so a generation-48 store still LOADS and would keep answering `is:funny` from no
 *      row at all. Same call as 46 and 47: this constant is the only thing that makes
 *      store-age.ts rebuild.
 *
 *   50 (2026-09-08): `playtest` joins ARRAY_IS_TAGS (`promo_types` member). The 2026-09-03
 *      enumeration that took the table to 106 rows had no row for it, so `is:playtest` matched
 *      nothing here against api.scryfall.com's 796; and once the extras gate learned the term is a
 *      trigger (both polarities echo true), `-is:playtest t:conspiracy` answered 29 here against
 *      25 there — the gate opened and the absent tag excluded nothing. GENERATION-ONLY again: one
 *      more word in a vocabulary the store already holds.
 *
 *   51 (2026-09-25): the ROUTING FILTER learns printing addresses — `sn:<set>/<collector_number>`,
 *      one per address, emitted from its canonical row (ce23f58) — so `/cards/:set/:number` and a
 *      collection `{set, collector_number}` ask the one partition that holds the address instead of
 *      all of them. No archive byte changes and every reader keeps loading a generation-50 store;
 *      what it lacks is the filter's new keys, which leave every address lookup at the old N-way
 *      cost until a publish writes them. The deploy of ce23f58 reused the generation-50 store
 *      ("A store built 2h 35m ago is already live — skipping the import"), so this bump is what
 *      makes the next deploy publish the filter instead of waiting for the nightly.
 *
 *   52 (2026-09-25): the ROUTING FILTER learns NAMES (backlog n6) — `nm:<collated name>`, from
 *      canonical rows' whole and face names and every row's flavor name, valued "the one partition
 *      holding it" or "the one holding it served" — and its header's features word says so. That
 *      turns `/cards/named?exact=`, a collection `{name}` and a `!"Name"` search from an N-way ask
 *      into one partition for 94% of names. No archive byte changes: a generation-51 store loads
 *      and answers exactly as before, but its filter has no name keys (features 0), so every name
 *      keeps fanning out until a publish writes one. Same call as 51: this bump is what makes the
 *      next deploy publish it rather than the nightly.
 *
 *   53 (2026-09-25): PRINT ORDER TIES BREAK LIKE SCRYFALL'S (backlog x17). Three stored things
 *      move, all of them tie-breaks:
 *
 *      (1) Inside one release date, `order=released` orders the SETS by a measured (batch, code)
 *      key instead of the code alone. Scryfall's in-date set order is not derivable from anything
 *      it publishes, but it is the code order cut into alphabetical batches, and the batches are
 *      measured per date into card_engine's `release_batches.tsv` (scripts/generate-release-batches.ts,
 *      one request per date). mtgseeker's Prints strip (`oracleid:<id>&unique=prints
 *      &order=released`) goes from 683 to 720 of 720 re-measured ids matching api.scryfall.com's
 *      ORDER, and from 51 to 71 of 71 reversible ones, in both directions.
 *      (2) The collector-number half of `order=set` and `order=released` collates the way
 *      Scryfall's does — symbols before digits before letters, so `123★` precedes `123p` — where
 *      it compared bytes.
 *      (3) `prefer_score`'s per-card rank (engine/builder/src/ranks.rs) reads a digit-led List
 *      number (`plst/10E-321`) as the set-code prefix it is, and breaks a same-date,
 *      same-number tie between two sets by that date's release order instead of by HashMap
 *      order — which made two builds of one bulk disagree on 8 of 720 cards' `order=name`
 *      print order. Doubling Cube's name order is 10e, 5dn, plst, sld, as on Scryfall.
 *
 *      A FORMAT BUMP AS WELL (ARCHIVE_FORMAT_VERSION 2026092501): `Printing::set_rank` becomes two
 *      u16s in the same four bytes, so the row size does not move and only the constant can tell a
 *      reader the halves mean something new. Same pairing as 45 and 48, for the same reason —
 *      store-age.ts rebuilds on THIS constant, so a format bump alone would leave the old store in
 *      place and every reader refusing it. The running Worker refuses the new store between the
 *      two steps of scripts/deploy.sh, as it did for 45 and 48 — the last time: backlog x19 keys the
 *      manifest by format (see MANIFEST_KEY), so the next format bump publishes beside the running
 *      build rather than over it. SORT_KEY_VERSION moves 2 -> 3 with
 *      it, because the cross-partition key gains the batch byte and the collated number.
 *
 *   54 (2026-09-26): THE CARD OBJECT'S MISSING RESIDUE (backlog x27). A 63-printing differential
 *      against api.scryfall.com found keys Scryfall sends that no store had ever held: the
 *      top-level `artist_ids` and each face's `artist_id` (63 and 15 of 63), `preview` (17),
 *      `resource_id` (4), a non-shared `card_back_id` (6 — planes, schemes, vanguards, oversized,
 *      memorabilia, attractions), `variation_of`, `attraction_lights` and `content_warning` (1 each).
 *      All of them were already IN the builder's residue (or, for `resource_id` and `card_back_id`,
 *      one line from it — COMPAT_BLOB_EXCLUDED listed both as "re-emitted on read", and neither
 *      was) and dropped at the archive. They now ride `Printing::artist_ids_vid`,
 *      `Printing::extras_id` and `PrintingFace::artist_id_vid`, all three in padding, so no row
 *      grows. The render-only half of the same fix (Scryfall's key order everywhere, `game_changer`,
 *      `foil`/`nonfoil`, `image_updated_at`, `all_parts[].uri`, the encoded collector number, the
 *      glyph-language gatherer link, the content-warning link rule) needs no store and ships with
 *      the Worker.
 *
 *      A FORMAT BUMP AS WELL (ARCHIVE_FORMAT_VERSION 2026092601): `artwork_group_id` moved to free
 *      the `extras_id` slot, so a generation-53 store read by this code would misread both. The
 *      pairing is 45/48/53's; and since x19 keys the manifest by format (MANIFEST_KEY), the new
 *      store publishes beside the running build's rather than over it, so the deploy is not dark
 *      between its two steps.
 *
 *   55 (2026-09-26): WHO CAN LEAD A DECK, AND WHAT IS CAST, ARE ASKED OF ONE FACE (backlog x29).
 *      `commander`, `brawler`, `duelcommander`, `oathbreaker` and `spell` join COMPUTED_IS_TAGS,
 *      decided by the builder's `commander_role_tags` from the FRONT face and the printing's own
 *      legalities; the five parser rewrites they replace read the merged row, every face at once,
 *      and answered for meld results, flip and transform backs, planeswalker back faces,
 *      Attractions and artifact lands (`is:commander` 3,766 here against api.scryfall.com's 3,731,
 *      `is:spell` 32,446 against 32,327). The same pass: the meld role falls back to the card's own
 *      NAME when `all_parts` lists a sibling printing's ids (`is:meldresult&unique=prints` 20
 *      against 24). And Arena's conjured duplicates (ydmu's Power Nine, hbg 902-928, j21 777-792,
 *      the y-sets' paper reprints after 30) join the extras class on the one field that separates
 *      them, a low-res render (`!"Black Lotus" is:digital&unique=prints` was vma, ydmu/35, prm).
 *      And the `partner` row, shadowed by rewrite.ts's `is:partner` since 2026-09-22, leaves
 *      ARRAY_IS_TAGS.
 *
 *      GENERATION-ONLY. Every change is a value in a column the archive already has — tag words in
 *      `card_is_tags`, a different `extra` verdict — so a generation-54 store still LOADS, and would
 *      answer `is:commander` from no row at all once the parser stops rewriting it. This constant
 *      is what makes store-age.ts rebuild; the format, and so the per-format manifest key, stays
 *      2026092601 and the rebuild replaces the store in place.
 *
 *   56 (2026-10-01): `is:funny` ASKS THE CARD'S OTHER PRINTINGS (backlog x42). The tag was the
 *      printing's own verdict — never legal, and funny-set OR playtest OR silver-bordered OR
 *      acorn-stamped, outside a token set — and Scryfall's class is wider: a printing with none of
 *      those signals is funny when a sibling printing has one. `is:funny` (`unique=prints`,
 *      `include_extras`) answered 1,957 here against api.scryfall.com's 1,973, plus one printing
 *      Scryfall does not have; it answers 1,966 and nothing Scryfall lacks. In: sld/869 and
 *      olep/47 Blacker Lotus, olep/48 Mirror Mirror, olep/49 and olep/50 Squirrel Farm, olep/51
 *      Infernal Spawn of Evil, o90p/10 Incoming!, past/2 Call from the Grave, and the Dragon
 *      tokens tund/4 and tust/16. Out: hho/21★ Treasure — a TOKEN is funny only when its first
 *      printing was, so a Treasure reprinted into a funny set leaves all 99 Treasures alone. The
 *      seven left have no funny printing on their card (Gleemox, tclb/0, five sticker sheets).
 *      The rule and its evidence are on the builder's `FunnyCards`.
 *
 *      GENERATION-ONLY, and nothing on the query path moves: the same word in the same
 *      `card_is_tags` column, read as before, on ten more rows and one fewer. The importers
 *      resolve it in the per-card pass they already make for the pins and the print ranks — one
 *      oracle id held per funny card, no new field on a staged draft.
 *
 *   57 (2026-10-04): A CLEAVE CARD'S SEARCHABLE TEXT HOLDS ITS THREE READINGS (x65). Fierce
 *      Retribution prints "Destroy target [attacking] creature." and api.scryfall.com answers
 *      `o:` for it as printed, without the bracket characters ("destroy target attacking
 *      creature.") and without the bracketed words ("destroy target creature.") — its `o:` text
 *      is the three joined by a line break, the keyword line repeated each time. This store held
 *      the printed reading alone, so `o:"destroy target creature"` missed the card and
 *      `-o:/permanents? you (own|control)/` kept Alchemist's Retrieval where Scryfall drops it.
 *      Thirteen cards (the twelve Crimson Vow cleave spells and the playtest Cleaver Blow);
 *      `fo:` is unchanged, the printed text. The rule and its probes are on the engine's
 *      `searchable_oracle_text`.
 *
 *      In the same generation, never published apart: A CARD WITH MORE THAN TWO FACES HAS NO
 *      SEARCHABLE RULES TEXT. Who // What // When // Where // Why is 404 on api.scryfall.com for
 *      `o:target`, `o:/./` and `fo:target` and 1 for `o:/^$/`; this store searched all five faces.
 *      Three cards (it, Smelt // Herd // Saw, There // They're // Their) hold the empty string in
 *      both oracle search columns; the faces the card object prints are untouched. The rule is
 *      on the engine's `searched_oracle_text`.
 *
 *      GENERATION-ONLY: a longer string (or, for the three, an empty one) in the oracle search
 *      columns the archive already has, about 2.5 KB across the whole store, and every text
 *      predicate, bound substring set and trigram posting is built from those strings as before.
 *      Nothing on the query path moves.
 *
 *   58 (2026-10-04): THE PER-CARD COUNTS SCRYFALL SEARCHES BY (x68). `prints`, `sets`,
 *      `paperprints`, `papersets` and `illustrations` are card-level aggregates over every
 *      printing of a card in every language, and `artists` is how many artists a printing
 *      credits; each failed to parse here. The store now holds them: five u16 on the card
 *      (`assign_print_counts`, which carries the measured rule for each — `prints` is distinct
 *      (set, collector number) slots, 77 for Lightning Bolt and 3 for Reset on api.scryfall.com
 *      2026-10-03) and two bits of the printing's compat flags (`assign_artist_counts`).
 *
 *      Paired with ARCHIVE_FORMAT_VERSION 2026092601 -> 2026100401, and NEITHER ROW GROWS: the
 *      card stays 288 bytes and the printing 304. Eight of the ten bytes ride padding the card
 *      row already had and two come out of the inline name (`InlineStr<57>` -> `<55>`), so the
 *      only archive growth is the strings-table entry of each name 56 or 57 bytes long. Computed
 *      in card_engine's build, after grouping, so the native builder and the wasm import produce
 *      it from the same code and no row codec or staged draft carries a new field.
 *
 *   59 (2026-10-04): TWO OF THOSE COUNTS FOLLOWED THE WRONG RULE (x70). Compared corpus-wide
 *      against api.scryfall.com the day they shipped: `prints=1 t:goblin` was 234 against 235 and
 *      `paperprints=0` 657 against 654. (1) A VARIATION is not a print — Embermage Goblin's
 *      foil-only ons/200★ is `variation: true` and the card is `prints=1`; 81 cards have one.
 *      (2) A printing is a PAPER print by its SET, not by its own `games` — "Name Sticker"
 *      Goblin's only printing is MTGO-only in Unfinity and is `paperprints=1`; 34 cards have
 *      such a slot. 18 of 18 cards probed hold the value the two rules give. The paper/digital
 *      flag per set is `set_digital_gen.rs`, Scryfall's own, refreshed with `bun run set-digital`.
 *
 *      GENERATION-ONLY: the same five u16 hold different values for about a hundred cards. No
 *      layout, no format version, nothing on the query path.
 *
 *   60 (2026-10-04): THE VARIATION RULE IS PER SLOT. Compared again on generation 59, Monstrous
 *      Growth was `prints=10` against Scryfall's 9: its por/173† is `variation: true` in four
 *      languages and `false` in Japanese, and skipping ROWS left the slot standing on that one.
 *      A slot is out when any row of it carries the flag. GENERATION-ONLY, as 59.
 *
 *   61 (2026-10-04): THE CHEAPEST PRINTING OF EACH CARD (x71). `cheapest:usd`, `cheapest:eur` and
 *      `cheapest:tix` failed to parse here; each needs the lowest price over every printing of a
 *      card, which no stored field held. The store now holds each printing's answer as a two-bit
 *      code per foil-priced currency and one bit for tix (`assign_cheapest_codes`, which carries
 *      the rule: the minimum is over the card's canonical printings outside memorabilia sets,
 *      dollars falling back to the foil price and euros not, and the negated TERM is an
 *      expression of its own — simulated on Scryfall's own prices, 108,901 of 108,901 priced
 *      printings agree in both polarities for each currency, 2026-10-04).
 *
 *      Paired with ARCHIVE_FORMAT_VERSION 2026100401 -> 2026100402, and NEITHER ROW GROWS: the
 *      five bits are the last two spare ones of the printing's compat flags and three of the
 *      four above its finishes. Computed in card_engine's build, after grouping, like the counts
 *      of generation 58, from the prices the row already carries — so the codes are exact for
 *      the prices this store serves, and each nightly rebuild recomputes them.
 *
 *   62 (2026-10-04): SIX MORE `is:` TAGS. A sweep of 619 candidate `is:` values against
 *      api.scryfall.com found six it answers from a bulk field no row here carried as a tag:
 *      `is:contentwarning` (the `content_warning` flag, 7 cards) and the `promo_types` members
 *      `premiereshop`, `schinesealtart`, `setextension`, `singularityfoil` and `themepack` (6 /
 *      37 / 46 / 1 / 30 cards). Each answered a warned no-match. They ride the existing
 *      BOOLEAN_IS_TAGS / ARRAY_IS_TAGS tables (db-info.ts, the builder's transform.rs).
 *
 *      GENERATION-ONLY: six more values in the `card_is_tags` collection index, a few hundred
 *      printings between them. No layout, no format version, neither row touched.
 *
 *   63 (2026-10-04): A PRINTED `∞` POWER AND A PRINTED `X` OR `*` LOYALTY ARE NUMBERS. Three cards
 *      whose printed stat was held as ABSENT, which no comparison matches: Infinity Elemental
 *      (∞/5) and the planeswalkers Nissa, Steward of Elements (`X`) and B.O.B. (Bevy of Beebles)
 *      (`*`). Measured on api.scryfall.com: `pow>=0` is 18,978 there against 18,977 here,
 *      `pt>usd` 17,026 against 17,025, `loy=0` 4 against 2, `loy>=0` 330 against 328.
 *
 *      `∞` is above every value a query can name and FINITE — `!"Infinity Elemental"
 *      pow>2461449600` is 1 (the largest value Scryfall compares with; one more is `Value out of
 *      range`) and so is `pt>pow`, which an IEEE infinity cannot answer — so the column holds
 *      2^32 (card_engine's `INFINITE_STAT`). `X` and `*` loyalty are 0 (`loyalty_str_to_num`);
 *      Dungeon Master's `1d4+1` stays absent, as measured.
 *
 *      GENERATION-ONLY: the same `Option<f32>` and `Option<u8>` hold a value where they held
 *      none, on three cards. No layout, no format version, neither row touched, and nothing on
 *      the query path — the printed strings the card object serves are unchanged.
 *
 *   64 (2026-10-04): FIVE `is:` VALUES ANSWERED A DIFFERENT LIST THAN SCRYFALL'S (x72). Not drift:
 *      a different rule. Each was measured by reading every printing api.scryfall.com returns for
 *      it (`unique=prints`, extras in) and simulating rules over the same day's bulk file until
 *      one gave exactly that list, and each is a tag the importer now decides (the builder's
 *      `class_tags`): `is:bear` 2,884 printings where the merged-row rewrite answered 2,917,
 *      `is:frenchvanilla` 3,946 against a community tag's 4,508, `is:modal` 2,596 against 2,568,
 *      `is:gainland` 244 (fifteen cards by name) against 299, and `is:scryfallpreview` 7 against
 *      the 325 printings whose preview SOURCE says Scryfall. The builder run over the whole
 *      2026-10-04 `default_cards` file tags exactly Scryfall's list for all five.
 *
 *      GENERATION-ONLY: four new values in the `card_is_tags` collection index and one whose rows
 *      change, about ten thousand printings between them. No layout, no format version, neither
 *      row touched. (The same commit stops `is:flavorname` widening a search to every language
 *      and widens the `is:atypical` class — both are code on the query path reading fields the
 *      store already holds, and need no rebuild.)
 *
 *   65 (2026-10-04): THIRTY-FIVE `is:` VALUES SCRYFALL ANSWERS AND THIS PORT DID NOT (x72). Each
 *      list was read on api.scryfall.com against the same day's bulk file. Twenty-five need
 *      nothing stored: the presence tests (`is:mtgoid`, `is:arenaid`, `is:tcgplayer`,
 *      `is:cardmarket`, `is:multiverse`, `is:illustration`, `is:image`, `is:placeholderimage`,
 *      `is:printedtext`) read fields the printing already carries, `is:englishart` and `is:paperart` are true of
 *      every row, and the rest are another word for a term this port had. TEN are tags the
 *      importer writes with this generation: `is:back` (a card back that is not the ordinary
 *      one, 3,330 printings), `is:indicator` (1,002), `is:attractionlights` (135), `is:fbb` and
 *      `is:fwb` (the foreign black- and white-bordered editions, a set and a language),
 *      `is:unset` (twelve set codes, 1,411), `is:tron`, `is:vergeland`, `is:timeshifted` (247)
 *      and the `moonlitland` promo type. The builder run over the whole 2026-10-04 bulk file
 *      tags exactly Scryfall's list for each.
 *
 *      GENERATION-ONLY: ten more values in the `card_is_tags` collection index, about fifteen
 *      thousand rows of every language between them. No layout, no format version, neither row
 *      touched.
 *
 *   66 (2026-10-04): `new:rarity` (x72). Scryfall's "the first printing of this card at this
 *      rarity" failed to parse here; it needs every canonical printing of a card ordered, which no
 *      stored field held. The store now holds each printing's answer as one bit
 *      (`assign_new_rarity_flags`, which carries the rule: per card and rarity, the first
 *      canonical printing outside promo, memorabilia, from_the_vault, treasure_chest and every
 *      masterpiece set but `wot`, by release date, release batch, the collector number's first
 *      integer, variation last and Scryfall id — 38,943 of 38,943 printings, the list read whole,
 *      and a store built from the same day's `default_cards` answers that list id for id).
 *
 *      Paired with ARCHIVE_FORMAT_VERSION 2026100402 -> 2026100403, and NEITHER ROW GROWS: the
 *      bit is bit 6 of the printing's `games` byte, above its three-bit order index, which every
 *      reader of the byte now masks. Computed in card_engine's build after grouping, like the
 *      cheapest codes of generation 61.
 *
 *   67 (2026-10-04): THE NAME A
 *      REVERSIBLE PRINTING PRINTS IS A NAME OF ITS OWN. 72 cards have a reversible Secret Lair
 *      printing that prints its name twice joined ("Tuvasa the Sunlit // Tuvasa the Sunlit"), and
 *      api.scryfall.com reads that name everywhere a name is read: `usd-a` is 13 printings where
 *      this port answered 12 (the doubled name of sld/1081 holds `colossusdark` across its seam),
 *      `name:"colossus // dark"` and `name:/^tuvasa the sunlit$/` (2 printings, not the 3 a card-only
 *      read gives), `/cards/autocomplete?q=tuvasa` lists both names and the typo stage's race holds
 *      the doubled one as a candidate of its own.
 *
 *      PUBLISHED, NOT STORED: the names blob gains one record per such card — 72 lines of ~100
 *      bytes on a ~2 MB blob, beside the card's own — and the names index plans `name:`, autocomplete
 *      and `?fuzzy=` from its records, so a blob without them would route the search away from the
 *      partition that answers it. The archive is untouched: no layout, no format version, neither
 *      row, and the engine reads the doubled names off the divergent records it already stores.
 *
 *   68 (2026-10-08): PAPER BEFORE DIGITAL IN A CARD'S OWN ORDER — THE ONE PLACE THIS PORT
 *      CHOOSES NOT TO ANSWER LIKE SCRYFALL. A card's printing order led with Scryfall's label
 *      and then recency, which is api.scryfall.com's order and so answers a Magic Online or Arena
 *      printing wherever Scryfall does: Tropical Island is Vintage Masters' vma/321, and the
 *      Godzilla-series Brokkos, Apex of Forever is Magic Online's prm/80909 over the paper box
 *      topper iko/378 it copies, under `unique=art` and under its flavor name alike. The rank now
 *      leads with one key ahead of the pin: a slot printed in paper sorts before one that is not
 *      (`engine/builder/src/ranks.rs`, which carries the argument). Asked for on 2026-10-08 as a
 *      deliberate divergence. A card that exists only digitally orders exactly as before.
 *
 *      Where paper displaces a digital label, the card's paper representative takes the pin
 *      bonus as well, so the order of CARDS against each other — containment, exact-name ties —
 *      does not move.
 *
 *      GENERATION-ONLY: `prefer_score` is a stored VALUE and the order the printings are stored
 *      in follows it. No layout, no format version, neither row touched.
 *
 *   69 (2026-10-08): THE READER'S LANGUAGE AHEAD OF PAPER. Generation 68 put paper first outright,
 *      and "Battra, Dark Destroyer" — Dirge Bat's Godzilla printing, in paper only in Japan
 *      (iko/386), in English only on Magic Online (prm/80935) — answered the Japanese card to an
 *      English search, where api.scryfall.com and generation 67 answer the English one. The order
 *      is now English paper, English digital, then every other language: `NOT has_english` leads,
 *      `NOT paper` follows, the pin third. A label is an English printing wherever an English one
 *      exists, so moving the language ahead of the pin moves nothing the pin decided.
 *      `prefer:borderless` takes the same order in the engine.
 *
 *      GENERATION-ONLY, like 68: stored ranks move, nothing else.
 *
 *   70 (2026-10-08): GENERATIONS 68 AND 69 REVERTED — A CARD'S OWN ORDER IS SCRYFALL'S AGAIN. The
 *      paper-before-digital key of 68 and the language-ahead-of-paper key of 69 are both out of
 *      the builder's rank, which is back to the order every generation up to 67 stored: the label,
 *      then `has_english`, the collector-number prefix, recency. With no preference written this
 *      port answers the printing api.scryfall.com answers, a Magic Online one included (Tropical
 *      Island is vma/321 again; `!"Bio-Quartz Spacegodzilla"` is prm/80909 again).
 *
 *      `prefer:borderless` is untouched and keeps its own order in the engine — the reader's
 *      language, then paper before digital, then its tiers — because that prefer is this API's
 *      own and was never Scryfall's to match.
 *
 *      GENERATION-ONLY: the stored ranks move back, and a rebuild is the only way to move them,
 *      so the number goes forward rather than back to 67.
 *
 *   71 (2026-10-08): A COLLECTOR NUMBER ABOVE 65,535 IS THE NUMBER IT IS. The engine kept the
 *      numeric collector number as an `Option<u16>` and every loader filled it with a saturating
 *      cast, so each number past the ceiling was STORED as 65,535. Reported by the client that
 *      pins printings as `(e:<set> cn:<number>)`: `e:prm cn:80937` was a 404 where
 *      api.scryfall.com answers Crystalline Giant, `e:prm cn>65535` a 404 against Scryfall's
 *      1,951, and `e:prm cn<65536` every card in the set. 2,195 rows of the 2026-09-24 corpus are
 *      above it — Magic Online's prm and pz2, and the dated promos of pmei, pwcs and ana, whose
 *      "2026-25" is 202,625 (Scryfall concatenates the digits as this port does: `e:pmei
 *      cn>=202410` is 34 there). `order=set` moves with it — those printings all tied on the
 *      integer and fell to the string.
 *
 *      Paired with ARCHIVE_FORMAT_VERSION 2026100403 -> 2026100801 and SORT_KEY_VERSION 3 -> 4,
 *      and NEITHER ROW GROWS: the number is one u32 holding `n + 1` in the four bytes the option
 *      took (tag, pad, u16), with `collector_rank` moved ahead of it. The header cannot see a
 *      reshuffle that keeps 304 bytes, which is why the format moves; the sort key's collector
 *      segment carries four bytes of integer where it carried two, which is why its version does.
 *
 *   72 (2026-10-08): A CARD'S OWN ORDER IS IN SCRYFALL'S TIERS. The rank every generation up to 71
 *      stored — the label, an English slot, a prefixed collector number, the date — was one
 *      date-descending list with two demotions, and api.scryfall.com's order is up to three lists
 *      one after another: the default printings newest first, then every promo, treatment,
 *      second-tier set and non-English row newest first, then memorabilia. `g:war` answered
 *      Neheb's 2021 resale promo pwar/140★ where Scryfall answers war/140; `g:fin` the metal
 *      Treasure wfin/3 for tfin/23; Counterspell's printings came back dsc/114, fdc/61, sld/7117 …
 *      where Scryfall's are dsc/114, cmm/81, dmr/45 … lea/54 and only then fdc/61. Replayed over
 *      every printing of the 2,433 cards printed eight times or more, the stored order reproduced
 *      226 of Scryfall's sequences and this one 2,071; on 772 cards it was not fitted on, 218 and
 *      746 (`engine/builder/src/ranks.rs` carries the measurement, `print_tiers.tsv` the per-set
 *      half of the tier that no card field decides).
 *
 *      Inside a date the sets order by release batch and code and the printings by collector
 *      number as `order=set` reads it (Ultima: fin/38, pfin/38s, fin/328, pss5/1). And the rank is
 *      per ROW now, not per slot: the default tier is English only, so a default-tier slot's
 *      other languages rank at their date in the second — `!"Counterspell" lang:ja` and
 *      `/cards/named?fuzzy=対抗呪文` answer the Japanese mar/9 as Scryfall does, where the slot's
 *      shared rank answered the Japanese dsc/114.
 *
 *      GENERATION-ONLY: `prefer_score` is a stored VALUE and the order the printings are stored
 *      in follows it. No layout, no format version, neither row touched; `prefer:borderless`
 *      reads the same score underneath its own tiers and is otherwise unchanged.
 *
 *   73 (2026-10-08): THE RELEASE BATCHES A DATE'S CODE ORDER HIDES. `release_batches.tsv` was read
 *      off Scryfall's ascending `order=released`, where a boundary that falls in code order is
 *      invisible — `ced | cei` reads as `ced cei` — and a card's own order runs the batches
 *      DESCENDING: every Collectors' Edition card led with `ced` where Scryfall leads with `cei`
 *      (283 of the 362 sequences generation 72 still got wrong). The table now asks each such pair
 *      that shares a card `prefer:newest` and `prefer:oldest` and cuts where the two answers
 *      differ: 128 pairs, 25 boundaries, 303 rows over 143 dates (285 over 136), no listed set's
 *      ascending place moved. Replayed: 2,369 of the 2,433 sequences (2,071), 757 of the 772 held
 *      out (746), and all 101 same-tier set precedences the samples show (95).
 *
 *      GENERATION-ONLY: the batch is the high bits of the stored `release_set_key` and a key of
 *      the stored rank. `order=released` cannot change — (batch, code) is the same order with the
 *      boundary or without — so SORT_KEY_VERSION stays; no layout, no format version.
 *
 *   74 (2026-10-09): WHICH PRINTINGS `in:` COUNTS. `in:rare e:khm` under `unique=prints` was 125
 *      here against api.scryfall.com's 130 — the five Kaldheim basic lands — and three rules of
 *      `assign_in_tags` were behind that and its neighbours:
 *
 *      A `box` SET'S RARITY COUNTS; Secret Lair Drop's does not. The 2026-09-04 measurement read
 *      "`box` 466" and every one of the 466 was `sld`: `st:box -e:sld r:rare -in:rare` is 0 there
 *      and was 36 here. The basics are rare in the 2017 Gift Pack (`g17`), and in nothing else
 *      that counts.
 *
 *      AN ANNEX ROW GIVES ITS LANGUAGE AND NOTHING ELSE. A translation's rarity, games, frame,
 *      finishes and booster flag fed the union, and where they differ from the English row
 *      Scryfall reads the English row: 40 cards of The Dark rare only in Italian, 12 of Homelands
 *      uncommon only in translation, 38 cards `in:arena` by a translated row alone.
 *
 *      `astral` AND `sega` ARE GAMES: `in:astral` 12 and `in:sega` 10 there, 0 and 0 here.
 *
 *      Replayed over the 2026-09-24 bulk against Scryfall's whole lists, by Oracle id, cards over /
 *      cards missing: `in:common` 0/0 (was 0/25), `in:uncommon` 0/0 (12/18), `in:rare` 0/0
 *      (40/36), `in:mythic` 0/0 (0/9), `in:special` and `in:bonus` 0/0 as before, `in:arena` 0
 *      over (38).
 *
 *      GENERATION-ONLY. `card_in_tags` holds the same kind of word in the same column; two words
 *      join a vocabulary that already holds the games, nothing changes shape, and neither row
 *      grows. A generation-73 store still LOADS, and would keep answering from the old union —
 *      which is why this constant moves.
 *
 *   75 (2026-10-09): THE LAST ELEVEN `is:` VALUES SCRYFALL ANSWERS AND THIS PORT DID NOT. The
 *      values two sweeps found no rule for, each read whole on api.scryfall.com (`unique=prints`,
 *      extras in, by default and in every language) against the same day's bulk files. EIGHT are
 *      tags the importer writes with this generation, from Scryfall's own list copied as measured
 *      data — `engine/builder/src/is_lists.tsv`, `bun run is-lists` — at the widest key that is
 *      exact (a set, a card's oracle id, a collector number, one language's row of it):
 *      `is:intro` (224 printings; `is:beginner` is the same list and a synonym),
 *      `is:invitational` (18), `is:jumpstart` (1,760), `is:misprint` (155), `is:spellbook` (75),
 *      `is:spikey` (4,727: 678 cards that are or were banned or restricted), and two that turned
 *      out to be a rule with the list for its exceptions — `is:related` (22,339: a card some
 *      printing of which carries `all_parts`, decided per card at finalize, and 176 listed cards
 *      that carry none) and `is:covered` (56,079: a printing OUTSIDE THE DEFAULT TIER of its
 *      card's own order — the tier generation 72 fitted on sequences is a value Scryfall
 *      answers by name — with the 4,956 rows of every language where its record and
 *      `ranks::print_tier` differ). `is:gateway` and `is:lair` are accepted there and answer
 *      nothing: the parser knows them and no row carries them. The builder run over the whole
 *      2026-10-09 `all_cards` file tags, for each of the eight, exactly the rows Scryfall
 *      answers, by id, by default and in every language (examples/is_lists_audit.rs).
 *
 *      GENERATION-ONLY: eight more values in the `card_is_tags` collection index — 592,833 row
 *      memberships, 479,701 of them `covered`. The same corpus built with and without them is
 *      436,951,160 against 435,717,184 archive bytes over eleven partitions (+1,233,976, +0.28%),
 *      the largest partition 42,960,784 against 42,842,080. No layout, no format version,
 *      neither row touched; the rank a printing is stored with still comes from `print_tier`
 *      alone and does not move.
 *
 *   76 (2026-10-09): `new:card` — AND `new:paper`, `new:printed`, `new:cardboard`, ONE LIST. The
 *      card's first PAPER printing: per card, over its canonical rows that list `paper` and are
 *      not memorabilia, the first by release date, release batch, the collector number's digits as
 *      one integer, variation last and Scryfall id, flagged unless it is a variation — 35,158 of
 *      35,158 printings, both lists read whole on api.scryfall.com (card_engine
 *      `assign_new_flags` carries the evidence, and the one measured lead the order needs:
 *      plg21/J2 ahead of J1). The term failed to parse here.
 *
 *      Paired with ARCHIVE_FORMAT_VERSION 2026100801 -> 2026100901, and NEITHER ROW GROWS: the
 *      printing's release date is archived as one u32 (0 for none) where rkyv's option took
 *      eight bytes, and the four it gives back are `new_flags`, one bit a `new:` value; this is
 *      bit 0.
 *
 *   77 (2026-10-09): `new:frame`. The card's first printing in each frame — the same order and
 *      the same canonical, non-memorabilia rows as generation 76, digital printings included, one
 *      group a `frame` value: 45,058 of 45,058 printings, the list read whole. Bit 1 of
 *      `new_flags`; paired with ARCHIVE_FORMAT_VERSION 2026100901 -> 2026100902, no layout moved.
 *
 *   78 (2026-10-09): `new:mtgo`, and `new:modo`. The card's first printing on Magic Online — the
 *      order and rows of generation 76 over the printings whose `games` hold `mtgo`: 31,261 of
 *      31,262, the list read whole, the other a card object that changed after the bulk file
 *      (afc/42 gained `mtgo`). Bit 2 of `new_flags`; ARCHIVE_FORMAT_VERSION 2026100902 -> 2026100903.
 *
 *   79 (2026-10-09): `new:arena`, and `new:mtga`. The card's first printing on Arena — the order
 *      and rows of generation 76 over the printings whose `games` hold `arena`: 16,284 of 16,284,
 *      the list read whole. Bit 3 of `new_flags`; ARCHIVE_FORMAT_VERSION 2026100903 -> 2026100904.
 *
 *   80 (2026-10-09): `new:astral`. The card's first printing in Astral — the order and rows of
 *      generation 76 over the printings tagged `game_astral`: 12 of 12, the list read whole. Bit 4
 *      of `new_flags`; ARCHIVE_FORMAT_VERSION 2026100904 -> 2026100905.
 *
 *   81 (2026-10-09): `new:sega`. The card's first printing in the Sega Dreamcast game — the order
 *      and rows of generation 76 over the printings tagged `game_sega`: 10 of 10, the list read
 *      whole. Bit 5 of `new_flags`; ARCHIVE_FORMAT_VERSION 2026100905 -> 2026100906.
 *
 *   82 (2026-10-09): `new:foil`. The card's first paper printing in foil — the order and rows of
 *      generation 76 over the paper printings whose `finishes` hold `foil`: 29,668 of 29,668, the
 *      list read whole. Bit 6 of `new_flags`; ARCHIVE_FORMAT_VERSION 2026100906 -> 2026100907.
 *
 *   83 (2026-10-09): `new:nonfoil`. The card's first paper printing in nonfoil — the order and rows
 *      of generation 76 over the paper printings whose `finishes` hold `nonfoil`: 35,018 of 35,018,
 *      the list read whole. Bit 7 of `new_flags`; ARCHIVE_FORMAT_VERSION 2026100907 -> 2026100908.
 *
 *   84 (2026-10-09): `new:flavor`, and `new:ft`, `new:flavortext`. The card's first printing with
 *      each flavor text — the order and rows of generation 76 over the printings that have one and
 *      are not serialized, a text compared without case, accents, spacing or punctuation: 27,459 of
 *      27,459, the list read whole. Bit 8 of `new_flags`; ARCHIVE_FORMAT_VERSION 2026100908 ->
 *      2026100909.
 *
 *   85 (2026-10-09): `new:art`, and `new:illustration`. The first printing ANYWHERE of each
 *      artwork: the group is the illustration id across cards, so the builder's corpus-wide pass
 *      decides it (`NewArt`, riding the corpus tables through the nightly's scores phase) and marks
 *      the row with a tag card_engine turns into bit 9 of `new_flags` and removes. 52,047 of 52,047,
 *      the list read whole. ARCHIVE_FORMAT_VERSION 2026100909 -> 2026100910.
 *
 *   86 (2026-10-09): `new:language`, and `new:lang`. The card's first printing in each language —
 *      the order of generation 76 over EVERY row of the card, the annex too, outside memorabilia and
 *      serialized printings: 285,762 of 285,762, the list read whole with every language. The 232 rows
 *      generation 66 could not place were release batch boundaries generation 73 has since measured.
 *      Bit 10 of `new_flags`; ARCHIVE_FORMAT_VERSION 2026100910 -> 2026100911.
 *
 *   87 (2026-10-09): A VARIATION THAT LEADS ITS GROUP IS NEW. Generations 76-86 flagged the first
 *      printing of a group "unless it is a variation", and that was how the lists had been read,
 *      not Scryfall's rule: a search hides variations unless `include_variations=true` is sent or
 *      the query names `is:variation`, so a leading variation was missing from every list read
 *      without it. Read with it, `new:frame` is 45,061 printings (3 variations), `new:foil` 29,671
 *      (3), `new:flavor` 27,467 (8) and `new:art` 52,064 (17); the other values hold none, and
 *      `new:rarity` — which never withheld the flag — holds none either. Each group still has ONE
 *      flagged row, and the order does not move (a variation after every plain row of its date
 *      and batch). `new:frame is:variation` answered a 404 here against Scryfall's three, and
 *      `-new:art is:variation` 99 against 82. The default lists are id for id what they were: the
 *      routes' own `-is:variation` gate hides the rows, as it does for every other term.
 *
 *      31 stored bits change value and nothing else does: no layout, neither row touched, and the
 *      bit still means what it meant to every reader — "this row is the one `new:<value>`
 *      answers" — so ARCHIVE_FORMAT_VERSION stays 2026100911. An older store read by this code is
 *      read correctly and answers as generation 86 did; the generation is what rebuilds it.
 *
 *   88 (2026-10-09): THE `is:` LISTS HOLD THEIR VARIATIONS — generation 87's mistake, in the table
 *      generation 75 copied. `bun run is-lists` and the nightly's refresh read every list
 *      without `include_variations=true`, so the 122 `variation: true` rows of the corpus were
 *      in no answer; the generator set them aside as rows "no search returns" and each fell to
 *      its value's rule. Read with them the same day: `is:misprint is:variation lang:any` is 36
 *      rows on api.scryfall.com and was none here (m20/206†, mkm/310†, Fifth Edition's five,
 *      ody/72† in English and Japanese …), and `is:covered is:variation lang:any` 46 against 48 —
 *      iko/275y, mid/57† and om1/117† are not covered and ph18/4† is. `intro`, `invitational`,
 *      `jumpstart` and `spellbook` hold no variation, `spikey` 3 and `related` 21, as they were.
 *
 *      `searchQuery` (src/import-is-lists.ts), which builds every request of both, sends the
 *      parameter; the table is regenerated — 40 rows more in `misprint` and `covered`, no other
 *      line moved, 0 rows of the bulk file in no answer — and the builder run over the whole
 *      2026-10-09 `all_cards` file tags exactly Scryfall's rows for each of the eight values, id
 *      for id in every language (examples/is_lists_audit.rs: 545,425 rows, 479,699 covered,
 *      491 misprint). The tier table was read again with variations too (36,821 rows) and names
 *      the same 40 sets.
 *
 *      GENERATION-ONLY: the same tags in the same collection index, 40 rows gaining or losing
 *      one. No layout, no format version, neither row touched, nothing read at query time that
 *      was not. The regenerated table is another base for the nightly's stored refresh
 *      (`is-lists:state`), which starts over from it; its nightly request count does not move
 *      (three pages of `misprint` either way, and a set's cost was already reckoned from
 *      `card_count`, which counts variations).
 *
 *   89 (2026-10-09): A PRINTING IS RANKED IN THE TIER SCRYFALL RECORDS FOR IT. Where a variation
 *      sits in its card's own order had never been read — a search hides it. Read with
 *      `include_variations=true` on the 89 cards that have one, a variation sits beside its plain
 *      twin, as it was already ranked here, in all but three: Zilortha, Strength Incarnate is
 *      cmm/366, iko/275y, cmm/599, iko/275 (here iko/275y third), Grafted Identity mid/57, mid/57†
 *      and then five more (here mid/57† sixth), Supportive Parents spm/119, om1/117†, om1/117 (here
 *      the last two the other way round). No rule about variations is behind the three: each is
 *      a printing Scryfall keeps in ANOTHER TIER than its shape and its set say — and that is what
 *      `is:covered` records and `is_lists.tsv` holds (generation 75), which the rank did not read
 *      ("the rank a printing is stored with still comes from `print_tier` alone").
 *
 *      It reads it now (`ranks::recorded_tier`): an English printing the table lists not covered
 *      is ranked in the default tier, one it lists covered in the second. Of the 56 listed rows
 *      whose tier a sequence proves, 33 of 33 and 13 of 13 — dmr/300-314, Jumpstart 2022's Rhystic
 *      Study, m3c/315 and lcc/317, The Lord of the Rings' ltr/262-271 — and the 10 of an
 *      ALCHEMY set are listed not covered and sit in the second run all the same, so those keep
 *      the rule, as does everything the rule puts last (planes, schemes and vanguard cards are
 *      oversized and not covered) and every row that is not English. 28,049 of the 28,086 proven
 *      English rows are in their tier, where the rule alone has 28,003; 851 English rows of 762
 *      cards move, 642 into the default tier and 209 out of it. On the 89 cards, 86 whole
 *      sequences are Scryfall's (82), the other three wrong where no variation is (Island's
 *      Japanese sld/64, Shivan Dragon's p30h/4, Storm Crow's Alchemy ysos/31).
 *
 *      GENERATION-ONLY: `prefer_score` is a stored value and the order the printings are stored
 *      in follows it, as in generation 72. No layout, no format version, neither row touched,
 *      nothing read at query time. The table read is the one in force, so a set the nightly has
 *      read is ranked by what it read.
 *
 *   90 (2026-10-09): `unique=art` ANSWERS A PRINTING OF THE DAY THE ARTWORK DEBUTED, AND THE
 *      CARD'S OWN ORDER WHERE THE QUERY HOLDS NONE. `is:variation unique=art` is 90 rows on both
 *      sides, and for Vizzerdrix api.scryfall.com keeps 9ed/S7a (2005) where this port kept
 *      8ed/S5a (2003). Not the card's order, which is the same on both: the artwork's
 *      representative was "its oldest printing in scope" (2026-10-08, card_engine
 *      `artwork_prefer_key`), fitted on scopes that held each artwork's first printing, where
 *      "oldest" and "the debut" are one rule. The artwork was first printed in 7th Edition, which
 *      `is:variation` does not match — and with the debut out of scope Scryfall answers the first
 *      of the card's own order, not the oldest row left: on four scopes of reprints without their
 *      originals (`e:vma or e:ema or e:ima or e:mm3`, six Magic Online sets, the List against
 *      three masters sets, the variations) 145 of 145 artworks, where the oldest in scope is right
 *      for 35. With the debut in scope it is a printing of that DAY, the `new:art` row or not
 *      (`!"Vizzerdrix"` keeps 7ed/110 where `new:art` is the foil 7ed/110★, and still does under
 *      `-cn:"110★"`).
 *
 *      So the key is a stored bit — bit 11 of `new_flags`, "released the day its artwork was first
 *      printed", decided by the builder's corpus-wide `NewArt` pass beside `new:art` and carried
 *      to the engine as a tag it removes — and the query reads that bit where it read the date.
 *      A store built from the rows of the 3,907 cards in seven measured scopes answers Scryfall's
 *      printing for 786 of 927 artworks where the old key answered 686: 104 of the 105 that span
 *      dates against 4, and the five whole release groups among them id for id as before. What
 *      is still wrong is inside one date and set, as it was.
 *
 *      Paired with ARCHIVE_FORMAT_VERSION 2026100911 -> 2026100912: no layout moves and neither
 *      row grows, but the bit is clear in every older store, and this code reading one would
 *      answer the card's own order for EVERY artwork.
 *
 *   91 (2026-10-10): A CARD'S OWN ORDER, THE LAST THREE SEQUENCES — Shivan Dragon, Storm Crow
 *      and Island, the three of generation 89's note — and each was a different thing.
 *
 *      THE TIERS ARE TWO FACTS. A card's printings come back in the classes `(covered, extra)` =
 *      (0,0), (0,1), (1,0), (1,1), each newest first: outside the default tier or not
 *      (`is:covered`, and every row that is not English), and hidden from a default search or
 *      not (`is:extra`). The three tiers this was read as put "memorabilia, a gold border, an
 *      oversized card" last by their shape. Shivan Dragon's Arena duplicate j21/788 (2021) has
 *      none of the three and comes back among the memorabilia, between 30a/467 and o90p/5; Storm
 *      Crow's Alchemy duplicate ysos/31 (2026) after its List printing of 2020; and History of
 *      Benalia's ybro/31 (2023), an extra Scryfall does NOT record as covered, BEFORE the Magic
 *      Online promo of 2024. 151 of 151 sequences read with their own `is:covered` against the
 *      whole `is:extra` list (10,905 printings), where "extras last" alone has 116 of the first
 *      135. Both facts were already decided per row at build (`ranks::rank_class`).
 *
 *      A PRINTING'S LANGUAGES NEED NOT SHARE A DATE. The 30th Anniversary History promos are
 *      dated 2022-09-09 in Japanese and 2023-03-21 in English, and Scryfall orders each row by
 *      its own: `!"Shivan Dragon"` has p30h/4 ahead of sld/716 (2023-02). The two dates are two
 *      slots of one (set, number), and the Japanese one wrote the English rank. 25 printings.
 *      Likewise the languages of one slot need not agree on being an extra (Pradesh Gypsies'
 *      content warning is on five of seven): each kind is ranked in its own class.
 *
 *      TWO RELEASE BATCHES THE TABLE COULD NOT SEE. `!"Island"` returns Secret Lair's Japanese
 *      sld/64 ahead of the Magic Online promos of the same day (2020-07-31) and the Japanese
 *      pmps06/2 ahead of pal06/2 (2006-01-01): each a batch boundary the code order hides, which
 *      scripts/generate-release-batches.ts finds by asking both prefers of a card the two sets
 *      share — and it counted a set's cards by their English rows, so a set printed in Japanese
 *      alone shared none. It counts the canonical row now; the table is regenerated against the
 *      2026-10-10 corpus (364 dates, 148 pairs asked, 27 boundaries), which also moves `prm` on
 *      sixteen dates Scryfall re-dated its Magic Online promos to.
 *
 *      AND THE RANK NO LONGER CLAMPS AT 1,024. The five basic lands are the only cards with more
 *      ranks than that — a default-tier slot's other languages rank apart, so Forest is 956
 *      slots and 1,380 ranks — and past the clamp a row fell to the score underneath: Island came
 *      back in Scryfall's order for 745 rows and in none for the 188 after. `RANK_SPAN` is 2048,
 *      and the largest rank term one step under 2^22, so rank 0 is held as exactly as it was.
 *
 *      Replayed through the real transform and ranks over every row of 437 cards — the five
 *      basics, every card with a digital extra, and 200 drawn at random — 384 of 384 sequences
 *      (8,313 rows) are Scryfall's, where production has 343.
 *
 *      GENERATION-ONLY: `prefer_score` is a stored value and the order the printings are stored
 *      in follows it. No layout, no format version, neither row touched, nothing read at query
 *      time.
 *
 *   92 (2026-10-10): DIFFERENT CARDS THAT SHARE A NAME COME BACK IN SCRYFALL'S ORDER. 236 names
 *      are carried by more than one card — 105 by several tokens (`Elemental` by 31), about as
 *      many by a card and the token that copies it, the rest by front cards, art-series cards and
 *      seventeen by two or more real cards — and under `order=name`, or wherever another order
 *      ties and falls to the name, this port broke the tie on the oracle id: `!"Inferno"` led
 *      with the Jumpstart front card ffdn/8 where Scryfall has the instant first, and `g:ecc`'s
 *      three Elemental tokens came back tecc/2, 10, 9 against tecc/9, 2, 10. 90 of the 236 names
 *      matched, which is chance.
 *
 *      The order is a class — a card, then a token, emblem or front card, then an art-series
 *      card — and ONE string compared as Scryfall compares names (lowercased, letters and digits
 *      only): for a token the type line with the words left of its dash reversed, the colours
 *      as WUBRG letters, the power, the toughness and the rules text, face by face; for a card
 *      its rules text. One string and not columns: a token whose power is `*` sorts by what
 *      follows the star, so the red `*\/*` Elemental with rules text comes after the red-green
 *      5/5. Read with `!"<name>"` for each of the 236 (754 cards, ascending, descending, and
 *      again half an hour later): 235 names in order, 1,900 of 1,901 pairs, and the 236th — the
 *      two halves of B.F.M. — held by name. The order is ascending whatever `dir` says, and is
 *      the name tiebreak of every other order (card_engine `same_name_tie`).
 *
 *      IT RIDES `name_rank`, WHICH EVERY SORT ALREADY READS: the dense rank of the name moves
 *      above eight bits, and below it sits the card's place among the cards of its name — so the
 *      lane a tie used to cross on its way to the card id decides it, and no query does more
 *      work. A cross-partition key gains a segment between the name and the oracle id: one zero
 *      byte for a card whose string is not read (every card but ~3,600 tokens, front cards, art
 *      cards and the real cards of the seventeen names), the class and the string otherwise.
 *      Through the real builder and engine, a store of all 754 cards answers all 236 names in
 *      Scryfall's order, both directions.
 *
 *      Paired with ARCHIVE_FORMAT_VERSION 2026100912 -> 2026101001 (no layout moves and neither
 *      row grows — card 288 bytes, printing 304 — but `name_rank` means something else) and
 *      SORT_KEY_VERSION 5 -> 6 (the key gains the segment).
 *
 * 93 — THE PRINTING THAT REPRESENTS AN ARTWORK IS SCRYFALL'S RECORD OF IT. `unique=art` answered
 *      a printing of the day the artwork debuted, which is one printing for most artworks and no
 *      rule where that day holds several: `!"Cryptex" unique=art` was mkm/251 against
 *      api.scryfall.com's extended-art mkm/422, `!"Irrigated Farmland" e:who` who/288 against
 *      who/504, `!"Silvergill Mentor"` ecl/69 against the promo-pack ecl/403. Asked for an
 *      artwork's printings one at a time, Scryfall answers ONE first and then the card's own
 *      order, and which one follows no field of a card object (the best key — not a promo, then
 *      the lowest number — names 81% of 9,910 artworks with several printings on their first
 *      day). But a search matching every card returns every artwork's representative, so the
 *      record is read whole: `bun run art-reps` writes engine/builder/src/art_reps.tsv (54,746
 *      rows over 1,058 sets, 45 KB of runs; read twice the same day, the same 54,746), compiled
 *      into the builder, which sets bit 11 of `new_flags` from it. "The representative where the
 *      query holds it, else the first of the card's order" is Scryfall's answer for 3,700 of
 *      3,700 artworks with two or more printings in scope over 24 scopes (the debut rule:
 *      3,111); through the real builder and engine, 0 wrong of 2,552 over 16 scopes where
 *      production has 476.
 *
 *      NOTHING IS READ AT QUERY TIME THAT WAS NOT: the reader is `artwork_prefer_key`, the bit it
 *      already read, and neither row grows. A printing released after the table's `@written` day
 *      — a new set's, a new drop's — keeps the debut rule, which is right for every reprint;
 *      `bun run art-reps` after a release brings its new artworks in (about 25 minutes of
 *      requests; nothing runs it nightly). Scryfall's `unique_artwork` bulk file is NOT this
 *      record: it lists two rows for 51 artworks and none for 7.
 *
 *      Paired with ARCHIVE_FORMAT_VERSION 2026101001 -> 2026101002 (bit 11 means something else;
 *      no layout moves). No SORT_KEY_VERSION: no sort key reads the bit.
 *
 * 94 — `new:artist` AND `new:illustrator` ARE ANSWERED, FROM SCRYFALL'S OWN LIST. The two are one
 *      list (each without the other a 404) and nearly every row there is — 542,667 of 545,440
 *      with every language on 2026-10-10 — and they were the last `new:` values this port refused:
 *      left as written, they failed to parse. No rule gives the list. Scryfall decided the flag
 *      against the illustration ids it held when it catalogued each printing and has not decided
 *      it again since those ids were merged; the nearest rule over today's card objects (a
 *      `new:art` printing sharing an artist id with an earlier printing of its card is not new)
 *      names 2,679 of the complement's rows, misses 93 and adds 2, and 50 of the 93 are explained
 *      only by bulk files of earlier years.
 *
 *      So the COMPLEMENT IS COPIED, as the eight `is:` lists are: `-new:artist lang:any`, extras
 *      and variations in, is 2,773 rows in 261 sets (2,714 English, 32 Japanese, 18 Simplified
 *      Chinese, 9 Phyrexian; 13 variations; one annex row, tdm/400 in Japanese). It is the ninth
 *      list of engine/builder/src/is_lists.tsv (`old_artist`, 270 `row` lines, 17 KB — by row and
 *      nothing wider, because a printing's translations are new where its English row is not),
 *      tagged by the same lookup, and card_engine's `assign_new_flags` sets bit 12 of `new_flags`
 *      on every row, annex rows too, that does NOT carry the tag, and removes it. A printing the
 *      list does not name is new — which is Scryfall's answer for 99.5% of rows, and what a
 *      printing catalogued tonight gets until the list is read again.
 *
 *      AND IT IS READ AGAIN EVERY NIGHT IT MOVED, with the lists it sits beside
 *      (src/import-is-lists.ts): one first page a night says how long the list is, and its 16
 *      pages are read when that moved and once a week regardless. A typical night goes from 11
 *      requests to 12; the fixed part of the worst night from 70 to 86 of the 240. `bun run
 *      is-lists -- --only old_artist` is the same read on demand. A night's importer asks only
 *      for the lists its own compiled table counts, so a blob built before this one is not
 *      handed a table it would refuse.
 *
 *      Through the real builder over the whole 2026-10-10 `all_cards` file (545,440 rows): the
 *      2,773 rows Scryfall lists and no other, id for id.
 *
 *      Paired with ARCHIVE_FORMAT_VERSION 2026101002 -> 2026101003: no layout moves and neither
 *      row grows (card 288 bytes, printing 304), but the bit is clear in every older store, and
 *      this code reading one would answer `new:artist` with nothing. No SORT_KEY_VERSION: no sort
 *      key reads the bit. The committed table changed, so the nightly's stored state
 *      (`is-lists:state`) starts over from it.
 *
 * 95 — THE NIGHTLY READS THE NEWEST ARTWORK REPRESENTATIVES. Generation 93 marks the printing
 *      `unique=art` answers each artwork with from a compiled copy of Scryfall's record
 *      (art_reps.tsv), which speaks for printings released by the day it was written; a later
 *      one fell back to the debut rule, wrong wherever an artwork's first day holds several
 *      printings — every new set's showcase and promo twins — until someone ran `bun run
 *      art-reps` (313 pages) and committed the table.
 *
 *      SET BY SET IT CANNOT BE READ. `e:S unique=art` answers the representative only where S
 *      holds it and the first of the card's own order where it does not, and nothing in the
 *      answer says which: read against the whole record on 2026-10-10, `e:ptla`, `e:pspm` and
 *      `e:pecl` are 80, 68 and 80 rows of which none is a representative, `e:eoc` 128 of 171,
 *      `e:tle` 4 of 242; over the corpus 51,026 of the 103,554 (set, artwork) pairs have theirs
 *      in another set, and for 6,689 of those the set holds a printing of the very day the
 *      representative was released, so no date rule sorts them.
 *
 *      FROM ITS NEWEST END IT CAN. The whole-corpus answer is one row an artwork and those rows
 *      are the record; asked `order=released&dir=desc` they come by their own release day,
 *      newest first (20 pages read: 3,500 rows, never a later day after an earlier one, and
 *      exactly the compiled table's 3,015 rows released after the last day read). So the phase
 *      that refreshes the `is:` lists reads the record from the top down to 30 days before the
 *      compiled table's `@written` day — 5 pages on the day the table is written, one more for
 *      every 175 artworks printed since — when the record's size moved (its first page says so:
 *      one request a night) and once a week, and hands the builder the rows in the table it
 *      already hands over (`art_rep` lines under `# art-reps-from`). `art_reps::verdict` asks
 *      them first: a row released on or after that day is a representative exactly when the
 *      night names it, and a row before it is the compiled table's, as it was.
 *
 *      Star Trek, dated 2026-11-13, prints each shock land twice with one artwork, showcase and
 *      surge foil: Scryfall keeps the surge foil trk/495 for Sacred Foundry and the plain trk/399
 *      for Overgrown Tomb. The compiled table alone answers the plain printing of both.
 *
 *      A typical night goes from 12 requests to 13; the fixed part of the worst night from 86 to
 *      146 of the 240 only if nobody regenerates the table for two years (60 pages, after which
 *      the read is refused and last night's rows stand); with a table a quarter old it is about
 *      100. Same caps, same failure rule: a read that fails or is not the record's newest end
 *      leaves last night's rows, and nothing in the phase can stop the build. A deploy's native
 *      build reads the same rows from the same KV value (scripts/is-lists-override.ts).
 *
 *      What it does not reach — a printing catalogued late under an OLD release date that brings
 *      an artwork of its own, a representative Scryfall moves in an older set — is still
 *      `bun run art-reps`'s, which shares the request and its checks with the night.
 *
 *      GENERATION-ONLY: the bit (11 of `new_flags`) means what it meant and the reader is the
 *      same; the builder's answer for a printing released since the day changes. No format
 *      version, no layout, neither row grows. The importer gains one wasm export,
 *      `art_reps_written`; a blob without it is handed no such line and builds as before.
 *
 * 96 — `unique=art` ANSWERS AN ARTWORK TWO CARDS SHARE AS ONE ROW. Scryfall's `unique=art` is one
 *      row an ARTWORK — the face tuple, whichever card prints it — and this port answered one a
 *      card: `e:unf unique=art` 303 rows against 297, `(e:hbg or e:clb)` 1,022 against 972 (a
 *      DEFAULT search: Alchemy's rebalanced cards carry their paper originals' paintings),
 *      `(e:jmp or e:fjmp or e:m21)` 857 against 811. 410 artworks are carried by 859 cards: a
 *      Jumpstart front card and the card whose painting it borrows (300 of them), an Alchemy
 *      card and its original, a token under two oracle ids, an emblem and its planeswalker,
 *      the halves of Very Cryptic Command.
 *
 *      THE RULE, measured 2026-10-10. Which printing: the artwork's representative — Scryfall's
 *      record of it, the bit generation 93 stores — where the query holds it, 36 of 36 shared
 *      artworks of 25 kinds asked with both cards whole; with that row filtered away, the first
 *      of the query's own `order=name unique=prints` ACROSS the cards, 36 of 36 (`Goblins`'
 *      front card fj25/32 before Volley Veteran's fdn/550; the card's pio/261 before
 *      `Landfall`'s fj25/44). Under a prefer or a price order, the art-less group's keys: the
 *      oldest, the newest, the cheapest and the dearest across the cards, a promo then the name
 *      order (eight artworks, nine requests each). The row sorts by its own keys and
 *      `total_cards` counts the artwork once. Whole scopes, id for id over every page: `e:unf`
 *      297 of 297, `e:hbg` 398, `(e:hbg or e:clb)` 972, `(e:jmp or e:fjmp or e:m21)` 811, four
 *      token sets 100.
 *
 *      HOW. Two cards are two oracle ids, and the store is cut by oracle id, so no partition can
 *      know another card carries one of its artworks. The builder's corpus-wide pass does
 *      (`NewArt::observe_artwork`, riding the tables `new:art` rides: a 48-bit key an artwork
 *      and the card that carries it, a few hundred shared ones once sealed) and marks the rows
 *      with a tag card_engine turns into bit 13 of `new_flags`, spreads over the artwork group
 *      and lists (`CardIndexes::shared_art_printings`, ~250 of a partition's ~12,000 canonical
 *      printings). A `unique=art` query asks its filter of those printings alone — the art-less
 *      group's mechanism, through the same remembered gates, since nearly all are extras a
 *      default search hides. With no match the query runs exactly as it did. With one, the run
 *      is still the query's own (a `NOT shared` conjunct would cost a query matching every card
 *      its fast path), asked for as many more rows as it holds for those artworks, which are
 *      then dropped from its page and its count; and each matched artwork's best printing in
 *      the partition rides the key packet as a candidate with the artwork's identity (a hash of its resolved
 *      face tuple; a trailer under a new flag bit, like the art-less one). The gather keeps the
 *      best-ranked candidate of each identity, merges its key in and counts it once
 *      (gather.ts `mergeApart`).
 *
 *      WHAT IT COSTS. `unique=cards` and `unique=prints` never reach any of it. A `unique=art`
 *      query that matches no shared artwork pays one walk of the store's listed printings
 *      through the gates — the cost the art-less rows already have, a fraction of a microsecond
 *      on a default search — and sends the packet it always sent, byte for byte. One that
 *      matches some sends a candidate each (about 100 bytes), all of them whatever the page,
 *      because the count is theirs to give. The nightly's scores phase carries ~55,000 more
 *      table entries until it seals (26 bytes each as JSON).
 *
 *      Paired with ARCHIVE_FORMAT_VERSION 2026101003 -> 2026101004 (bit 13, and the new index
 *      array — a layout change of the index section; neither row grows: card 288 bytes,
 *      printing 304). No SORT_KEY_VERSION: no key's content or shape changes. The key packet
 *      stays version 3 with a new flag (KEY_PACKET_FLAG_SHARED): a packet without a candidate
 *      is byte for byte what it was, so two builds serve side by side through a rolling
 *      deploy — and since only a store of the new format carries the bit, a build that cannot
 *      read the trailer is never sent one by a partition serving the store it reads; where a
 *      coordinator of the old build asks a partition of the new one, the packet is refused
 *      loudly (trailing bytes), for those `unique=art` queries alone.
 *
 *   97 (2026-11-14): A PRINTED NAME IS A ROUTING KEY. `!"…"` reads a printing's printed name — a
 *      foreign one under `lang:`/include_multilingual, a canonical one always (`!"Rhilex the
 *      Accursed"` is om1/66 on api.scryfall.com) — and the lone-name pin and the list restriction
 *      place a `!` name by the routing filter's name keys, trusting a partition only when every
 *      partition `!"x"` can match in emitted x (card-restriction.ts invariant a). Without them
 *      `lang:de (!"Blitzschlag" or !"Feuerball")` asked Fireball's partition alone: 1 card of
 *      Scryfall's 2. Both builders now emit each printing's printed name (transform.rs
 *      `printed_name_routing_keys_of`: `ns:` canonical, `nw:` canonical extra, `nf:` foreign; ASCII
 *      only, since the router refuses any other needle; none for a name its card already bears).
 *      No archive or format change — the filter is rebuilt from the new keys, which only a rebuild
 *      writes, hence the generation.
 *
 *   98 (2026-11-23): RESTRICTED IN COMPETITIVE BRAWL IS NO COMMANDER. Wizards' 2026-10-12 change made
 *      Tajic, Legion's Valor, Yuriko and ten others legal in the 99 and unable to lead; Scryfall's
 *      `is:brawler` leaves them out (`!"Yuriko, the Tiger's Shadow" is:brawler` 404, `is:brawler`
 *      2,549), and the role builder, which refused only `banned`, gave 2,559. The tag is written at
 *      build (transform.rs `commander_role_tags`), so only a rebuild changes it, hence the
 *      generation. The same commit makes `f:`/`legal:` keep restricted cards and stops the parser
 *      deduplicating `f:x restricted:x` — both query-side, no store change.
 *
 *   99 (2026-12-24): EVERY FACE'S RULES TEXT IS ITS OWN. The text `o:` searches was the two faces
 *      joined and THEN stripped of reminder text, so a back face opening with a reminder lost the
 *      empty line it leaves (`o:/^$/ layout:transform` 128 printings of Scryfall's 275), and the
 *      join dropped a blank face, separator and all, from what `o:` and `fo:` read
 *      (`fo:/^$/ layout:transform` 0 of 7). Both counts are for printings before 2026-08-01. Each
 *      face is stripped apart now and a blank one keeps its place (lib.rs
 *      `searchable_oracle_text`, `searched_oracle_text`), and both columns are written at build,
 *      hence the generation.
 *
 *      Paired with ARCHIVE_FORMAT_VERSION 2026101004 -> 2026122401, though no layout moves: a
 *      deploy publishes its store before its Worker, and the running build would have bound `~` in
 *      one face to a blank face's name (`o:/~ is 4/` answering Start Your Engines! // Max Speed).
 *      Under a new format it goes on reading its own store (MANIFEST_KEY). No SORT_KEY_VERSION.
 *
 *   100 (2026-12-24): A REMINDER ON ITS OWN LINE LEAVES THE LINE. Taking a reminder out of the text
 *      `o:` searches took the line break before it as well, where Scryfall keeps it: every Room half
 *      ends in "\n(You may cast either half. …)", and `t:room o:/^$/` was 0 printings of 61. Meld
 *      halves, tokens and theme cards print such a line too; `o:/\n$/ include:extras` is 135
 *      printings on api.scryfall.com. The column is written at build (lib.rs `strip_reminder_text`),
 *      hence the generation.
 *
 *      ARCHIVE_FORMAT_VERSION stays 2026122401: no layout moves, and either build reads either
 *      store's text the way that store spells it. A push to main (Workers Builds) publishes over the
 *      running Worker's manifest, and that Worker answers these searches right a few minutes early.
 *      A code-only deploy (any from a laptop, scripts/deploy.sh) publishes no store; its Worker's own
 *      tick finds the older generation and starts the rebuild (src/import-bulk-trigger.ts).
 *
 *   101 (2026-12-25): Southport Keep (ph23/4) and Feldon's Candy Cane (hho/26) lose the stored
 *      `is:extra` tag so default `atag:dragon` and `atag:candy-cane` searches find them. PH23 #1 and #2
 *      and HHO #26p remain extras. The archive layout is unchanged.
 *
 *   102 (2026-12-27): `game_changer_category`, a key api.scryfall.com now sends on its 59 Game Changer
 *      cards (`tutor`, `fastmana`, `advantage`, `disruption`, `combo`). The builder's residue already
 *      held it and the archive dropped it; it joins the keys in `Printing::extras_id`
 *      (core_api.rs PRINTING_EXTRA_KEYS), which only a rebuild writes, hence the generation. The
 *      archive layout is unchanged, and a build that does not know the key ignores it.
 */
export const STORE_CONTENT_GENERATION = 102;

/**
 * Which per-build SIDE BLOBS — and which formats of them — the code publishing a store writes beside
 * its archives. Every publisher stamps it into the manifest as `publish_features` (the nightly's
 * stepManifest, scripts/seed-remote-kv.ts, scripts/seed-local-store.ts), and scripts/store-age.ts
 * rebuilds a live store whose manifest carries LESS than this build's value.
 *
 * WHY A THIRD NUMBER. A side blob (the card-names, printed-names and oracle-tags blobs, the routing
 * filter) is named per build and is never carried forward, so a build publishes exactly the blobs
 * its own code knew how to make. A commit that adds a new one — or a new format of one — changes
 * neither the archive's layout (ARCHIVE_FORMAT_VERSION) nor its stored values
 * (STORE_CONTENT_GENERATION), so the deploy's gate found the live store current and skipped the
 * import, and the new blob first appeared at the next 11:17 UTC nightly. That happened twice on
 * 2026-10-23: the oracle-tags map (40cc963b) and the card-names format 3 (94e73317) both deployed
 * onto stores that carried neither, on both accounts. Bumping the generation instead would have
 * worked, but it says the stored values changed when they did not, and readers of a generation
 * cannot tell the two apart.
 *
 * WHEN TO BUMP: whenever a build starts publishing a new side blob, or a new format of one that the
 * readers prefer, AND the deploy should not wait for the nightly to publish it. Add a line below.
 * A bump costs one store import per account on its first deploy (the cost of any deploy that lands
 * after a Scryfall refresh); every deploy after it reads the value back and skips again.
 *
 * ONLY EVER COMPARED WITH `<` (publishFeaturesShort). A rollback's older code meeting a manifest
 * from newer code must not rebuild: that store carries everything the older code would publish,
 * and the readers ignore blobs they do not know. A manifest without the field — every one published
 * before it existed — reads as 0.
 *
 * Unlike the generation it is NOT a claim about each blob's presence: a run that could not build
 * one (a deploy landing mid-run, a build dir without the file) still stamps the value, because the
 * value is what the publishing CODE does. Each blob stays read-tolerant, and the next nightly
 * publishes it; a rule that rebuilt until the blob appeared could rebuild on every deploy.
 *
 *   0 — the field is absent: every manifest published before 2026-10-23. Such a store may carry
 *       the card-names blob (n8, formats 1-2), the printed-names blob (x24) and the routing filter;
 *       it carries no oracle-tags blob and no names format 3.
 *   1 — the oracle-tags blob (`store:card-otags-v<fmt>-<built_at>.store:0`, manifest
 *       `otags_key`/`otags_bytes`, src/engine/oracle-tag-partitions.ts; f6ec7e6d/40cc963b): which
 *       partitions hold each `otag:` value, so an `otag:` search asks only those.
 *   2 — the card-names blob in format 3 (`sylvan-card-names/3`, CARD_NAMES_HEADER_V3 in
 *       src/engine/card-names.ts; 94e73317): its lookup tables built at publish instead of on
 *       every wake.
 */
export const STORE_PUBLISH_FEATURES = 2;

/** A manifest's `publish_features`, with anything but a non-negative integer — absent above all — read as 0. Pure. */
export function publishFeaturesOf(manifest: { publish_features?: unknown } | null | undefined): number {
	const value = manifest?.publish_features;
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Why a live store must be rebuilt for the side blobs this code publishes — or null when it carries
 * them all. `<` and never `!=`: a manifest from NEWER code (a rollback deploy) is not short of
 * anything. Pure; scripts/store-age.ts prints the reason and exits with its rebuild status.
 */
export function publishFeaturesShort(
	manifest: { publish_features?: unknown } | null | undefined,
	code: number = STORE_PUBLISH_FEATURES,
): string | null {
	const published = publishFeaturesOf(manifest);
	if (published >= code) return null;
	return (
		`the published store carries publish features ${published}, but this deploy publishes features ${code} — ` +
		"it lacks a side blob (or a blob format) this code writes beside every store."
	);
}

/**
 * Chunk key for a store. Keyed by store_key, so publishes never collide.
 *
 * THE IMMUTABILITY EVERY READER RELIES ON STARTS AT THE MANIFEST. Readers cache these keys for a
 * week (`fetchStoredChunk`, `kvArchiveStream`) on the argument that a chunk key's bytes never
 * change — but the coordinator's SAFE-cut restart (import-coordinator.ts, `restartAtSafeCut`)
 * re-puts a partition's chunks under the SAME keys with different content when one compresses
 * over KV's cap. That is safe only because nothing can learn a chunk key before the manifest
 * names it: the manifest is written after the last partition, store-age.ts probes through the
 * API and the publisher's own checks use `list`. So the invariant is: no `get` of a chunk key
 * with the long cacheTtl until its manifest exists. A pre-manifest prefetch would turn a re-cut
 * partition into a cached, readable, WRONG archive — the failure that once bricked /cards/*.
 */
export function chunkKey(storeKey: string, seq: number): string {
	return `store:${storeKey}:${seq}`;
}

/**
 * The partition-assignment function's NAME, recorded in every v2 manifest:
 * algorithm / key / vector version. FNV-1a-64 over the ASCII bytes of the
 * lowercase hyphenated oracle_id, modded by the manifest's partition_count —
 * implemented twice (card_engine's Rust, src/engine/partition.ts) and pinned to
 * each other by tests/engine/partition-hash-vectors.json.
 *
 * A loader must REFUSE a manifest naming a hash it does not implement. Loading
 * anyway and routing by the wrong function makes cards silently vanish from
 * oracle-keyed routes; the version string converts that into a loud failure,
 * and a future change to the function is a new string, not a new behavior
 * under the old one.
 */
export const PARTITION_HASH_ALGO = "fnv1a64/oracle_id/v1";

/** Chunk-family key for one partition's archive: `card-store-v<fmt>-<built_at>-p<k>.store`. */
export function partitionStoreKey(formatVersion: number, builtAt: string, partition: number): string {
	return `card-store-v${formatVersion}-${builtAt}-p${partition}.store`;
}

/** The v2 store_key stem — names the BUILD (retention family), holds no chunks itself. */
export function storeKeyStem(formatVersion: number, builtAt: string): string {
	return `card-store-v${formatVersion}-${builtAt}.store`;
}

/**
 * The KV list prefix that covers every partition chunk of one generation — and nothing else:
 * the trailing `-` excludes the suffix-less stem and the routing filter (`card-routing-`).
 */
export function partitionFamilyPrefix(formatVersion: number, builtAt: string): string {
	return `store:card-store-v${formatVersion}-${builtAt}-`;
}

/**
 * The chunk keys a partitioned manifest names that are NOT among `present` — the check the
 * coordinator runs right before writeManifest, against a fresh list of the family's keys.
 *
 * A manifest is the commit point: once written, every reader loads through it, and a chunk it
 * names that is not there is a 503 on every request rather than a failed run. Retention can
 * retire a chunk between its upload and the manifest write (see PUBLISHING_KEY for how it did),
 * so the writer cannot assume what it uploaded is still there. Pure so a test can pin it.
 */
export function missingManifestChunks(manifest: StoreManifest, present: Iterable<string>): string[] {
	const have = present instanceof Set ? present : new Set(present);
	const missing: string[] = [];
	for (const part of manifest.partitions ?? []) {
		for (let seq = 0; seq < part.chunk_count; seq++) {
			const key = chunkKey(part.store_key, seq);
			if (!have.has(key)) missing.push(key);
		}
	}
	return missing;
}

/**
 * The build's id→partition routing filter (src/engine/routing-filter.ts).
 *
 * SHAPED LIKE A CHUNK KEY ON PURPOSE. It is not a chunk — it is one ~740 KB
 * value per build — but naming it `store:card-routing-v<fmt>-<built_at>.store:0`
 * puts it inside the retention family of its own generation, so retention (kv-retention.ts)
 * retires it with the archives it describes and no second sweep exists to be
 * forgotten. A key under `store:card-` that the retention pattern did NOT match
 * would be listed on every prune and never deleted, which is the leak this
 * naming avoids rather than a detail of it.
 *
 * Immutable per build, like the chunks, so readers can cache it hard.
 */
export function routingFilterKey(formatVersion: number, builtAt: string): string {
	return `store:card-routing-v${formatVersion}-${builtAt}.store:0`;
}

/** The routing-filter key for a manifest's own generation, or null when the
 * manifest does not carry the stamps to name one. */
export function routingFilterKeyFor(manifest: StoreManifest): string | null {
	if (!manifest.format_version || !manifest.built_at) return null;
	return routingFilterKey(manifest.format_version, String(manifest.built_at));
}

/**
 * How long an isolate's colo may serve a cached routing filter.
 *
 * A week, like the archive chunks and for the same reason: the key names its
 * build, so the value under it never changes and a stale read is impossible.
 * When a new generation publishes, the key changes with it.
 */
const ROUTING_FILTER_CACHE_TTL = 604_800;
const ROUTING_FILTER_EDGE_TTL_S = 86_400;

/** Read a build's routing filter, or null when none was published for it. */
export async function readRoutingFilter(env: Env, manifest: StoreManifest): Promise<Uint8Array | null> {
	const key = routingFilterKeyFor(manifest);
	if (!key) return null;
	// Through the colo's Cache API first (edge-cache.ts): every cold isolate needs this ~778KB
	// value, and each KV get of it is a metered read. A day rather than KV's week — the key is
	// immutable, so freshness is not the question, only how long an old build's copy lingers.
	return readThroughEdgeCache(edgeCacheUrl(key), ROUTING_FILTER_EDGE_TTL_S, async () => {
		const buf = await env.STORE_KV.get(key, { type: "arrayBuffer", cacheTtl: ROUTING_FILTER_CACHE_TTL });
		return buf === null ? null : new Uint8Array(buf);
	});
}

/**
 * The build's routing filter from THIS colo's Cache API copy only, or null — never KV. What a
 * routable request may briefly wait on in a fresh isolate (liveRoutingFilter's first stage).
 */
export async function readRoutingFilterFromColo(manifest: StoreManifest): Promise<Uint8Array | null> {
	const key = routingFilterKeyFor(manifest);
	return key ? matchEdgeCache(edgeCacheUrl(key)) : null;
}

/**
 * Publish a build's routing filter.
 *
 * Deliberately NOT gated on the manifest: this runs before the manifest exists
 * (the nightly writes it right after the corpus-wide scores pass, the deploy
 * path right before the manifest put), and a filter for a build that never
 * publishes is simply a key nobody names, swept with its family.
 */
export async function writeRoutingFilter(
	env: Env,
	formatVersion: number,
	builtAt: string,
	bytes: Uint8Array,
): Promise<void> {
	if (bytes.byteLength > KV_VALUE_CAP_BYTES) {
		throw new Error(`routing filter is ${bytes.byteLength} bytes, over the ${KV_VALUE_CAP_BYTES} KV value cap`);
	}
	await env.STORE_KV.put(routingFilterKey(formatVersion, builtAt), bytes, {
		metadata: kvBytesMetadata(bytes.byteLength),
	});
}

/**
 * Shape assertion: every published manifest carries partition_count. A manifest
 * without one predates the partitioned store and nothing here can serve it.
 */
export function isPartitionedManifest(manifest: StoreManifest): boolean {
	return manifest.partition_count !== undefined;
}

/**
 * The message a reader gives when KV hands it a manifest from before the
 * partitioned store. Shared by readManifest and archiveOfManifest so the reason
 * is worded once: the store is not servable, and the fix is a rebuild, not a
 * fallback path (there is none by design).
 */
function unpartitionedManifestMessage(storeKey: string): string {
	return (
		`The store manifest (${storeKey}) carries no partition_count, so it was published by a ` +
		`builder that predates the partitioned store. This deployment serves partitioned archives only — there ` +
		`is no unpartitioned path to fall back to. The next import (scripts/import-store.sh, or the nightly ` +
		`coordinator) replaces it.`
	);
}

/**
 * The ONE archive this object should load: which chunk family, how many bytes,
 * cut how.
 *
 * This is where the loader's shape decisions live, so every consumer (loadStore,
 * the prefetch, the wedged-object confirm) agrees by construction. All three
 * refusals below are ASSERTIONS about a single-path deployment, not a choice
 * between paths — each names a bug that would otherwise be silent:
 *
 *   partitioned manifest + partition k → `partitions[k]`, the only good case
 *   manifest with no partition_count   → REFUSED: nothing here can read it (see
 *     unpartitionedManifestMessage).
 *   NO partition on the label          → REFUSED. Every engine object is
 *     `engine-<region>[-<n>]-p<k>`; a label without `-p` reaching the loader is
 *     a routing bug, and serving one partition as the whole store would answer
 *     with 1/N of the corpus without a word.
 *   a partition_hash this build does not implement → REFUSED (routing by the
 *     wrong hash makes cards silently vanish; see PARTITION_HASH_ALGO).
 *
 * Every refusal is an EngineUnavailableError: routes turn it into the loud 503,
 * never an empty result.
 */
export interface ArchiveSource {
	/** Chunk-family key holding the bytes (carries `-p<k>` when partitioned). */
	storeKey: string;
	/** Decompressed archive length — what the wasm buffer is preallocated from. */
	storeBytes: number;
	/** Bytes KV holds. Present iff the chunks are gzipped (the format flag). */
	gzipBytes?: number;
	chunkCount?: number;
	cardCount: number;
}

export function archiveOfManifest(manifest: StoreManifest, partition?: number): ArchiveSource {
	if (!isPartitionedManifest(manifest)) {
		throw new EngineUnavailableError(unpartitionedManifestMessage(manifest.store_key));
	}
	if (manifest.partition_hash !== PARTITION_HASH_ALGO) {
		throw new EngineUnavailableError(
			`Manifest ${manifest.store_key} names partition hash ${JSON.stringify(manifest.partition_hash)}, which ` +
				`this build does not implement (it speaks ${PARTITION_HASH_ALGO}). Refusing to load: routing by the ` +
				`wrong hash makes cards silently vanish from oracle-keyed routes.`,
		);
	}
	if (partition === undefined) {
		throw new EngineUnavailableError(
			`The live manifest (${manifest.store_key}) is partitioned into ${manifest.partition_count}, but this ` +
				`object's label carries no -p<k> partition. That is a NAMING BUG, not a state to serve through: ` +
				`every engine object is engine-<region>[-<n>]-p<k>, and loading one partition as the whole store ` +
				`would silently answer with 1/${manifest.partition_count} of the corpus.`,
		);
	}
	const part = manifest.partitions?.[partition];
	if (!part) {
		throw new EngineUnavailableError(
			`Manifest ${manifest.store_key} holds no record for partition ${partition} ` +
				`(partition_count ${manifest.partition_count}); this object's name is stale for this generation.`,
		);
	}
	return {
		storeKey: part.store_key,
		storeBytes: part.store_bytes,
		...(part.store_gzip_bytes !== undefined ? { gzipBytes: part.store_gzip_bytes } : {}),
		chunkCount: part.chunk_count,
		cardCount: part.card_count,
	};
}

/**
 * Why this manifest must not be published, or null when it is publishable.
 *
 * Producer-side validation shared by every publisher (the ImportCoordinator via
 * writeManifest, the seed scripts directly): the manifest is the commit point
 * readers act on, so a malformed one is a served outage, not a build failure.
 * Loader-side validation (refusing an unknown partition_hash, task 9) is the
 * consumer's own defense; this is the writer refusing to create the problem.
 */
export function manifestShapeProblem(manifest: StoreManifest): string | null {
	if (!manifest.store_key || !manifest.store_bytes || !manifest.chunk_count) {
		return `incomplete manifest (store_key=${manifest.store_key}, store_bytes=${manifest.store_bytes}, chunk_count=${manifest.chunk_count})`;
	}
	if (!isPartitionedManifest(manifest)) {
		// A BUG IN THE BUILDER, not an older mode to accommodate. Both publishers
		// emit partitions: the native builder only when run with `--partitions auto`
		// (scripts/import-store.sh step 3), and the coordinator's build loop always.
		// A manifest without partition_count therefore means one of them was changed
		// or invoked wrong, and publishing it would take the site dark.
		return (
			`the manifest carries no partition_count. Every publisher emits a partitioned manifest — the native ` +
			`builder via \`sylvan-store-builder --partitions auto\` (scripts/import-store.sh) and the ` +
			`ImportCoordinator via its partition loop — so this is a builder bug, and readers have no ` +
			`unpartitioned path to serve it through`
		);
	}
	// The manifest's KEY is derived from this (formatManifestKey), so a manifest without it has
	// nowhere to be published that any reader looks.
	if (!Number.isInteger(manifest.format_version) || manifest.format_version <= 0) {
		return `format_version ${JSON.stringify(manifest.format_version)} is not a positive integer`;
	}
	const n = manifest.partition_count as number;
	if (!Number.isInteger(n) || n < 1) return `partition_count ${n} is not a positive integer`;
	if (manifest.partition_hash !== PARTITION_HASH_ALGO) {
		return `partition_hash ${JSON.stringify(manifest.partition_hash)} is not ${PARTITION_HASH_ALGO}`;
	}
	const parts = manifest.partitions;
	if (!Array.isArray(parts) || parts.length !== n) {
		return `partitions[] holds ${parts?.length ?? "no"} records against partition_count ${n}`;
	}
	for (let k = 0; k < parts.length; k++) {
		const p = parts[k];
		if (!p?.store_key || !p.store_bytes || !p.chunk_count) {
			return `partition ${k} record is incomplete (store_key=${p?.store_key}, store_bytes=${p?.store_bytes}, chunk_count=${p?.chunk_count})`;
		}
	}
	// The totals are what store-age and the meters read; a sum that disagrees with
	// its parts means one of them lies, and there is no way to know which.
	const sum = (f: (p: StoreManifestPartition) => number) => parts.reduce((t, p) => t + f(p), 0);
	if (manifest.store_bytes !== sum((p) => p.store_bytes)) {
		return `store_bytes ${manifest.store_bytes} is not the sum of its partitions (${sum((p) => p.store_bytes)})`;
	}
	if (manifest.chunk_count !== sum((p) => p.chunk_count)) {
		return `chunk_count ${manifest.chunk_count} is not the sum of its partitions (${sum((p) => p.chunk_count)})`;
	}
	return null;
}

/**
 * The manifest blocks the NIGHTLY decides and every other publisher must carry forward from the
 * manifest it replaces: r3's cache codec (StoreManifest.cache), which only the coordinator can
 * measure the pool for, and g1's placement (StoreManifest.placement), which only its probes can
 * decide and whose two-night hysteresis lives in the block itself. A builder knows nothing of
 * either, so a deploy that published its skeleton as is would silently reset both every time —
 * placement back to the seed, its generations to 0, which would retire a flipped-back region's
 * fresh objects and re-create its old names.
 */
export const CARRIED_MANIFEST_BLOCKS = ["cache", "placement"] as const;

/** `next` with every carried block the live manifest holds and `next` does not. Pure. */
export function carryManifestBlocks<M extends object>(next: M, live: Record<string, unknown> | null): M {
	const out = { ...next } as Record<string, unknown>;
	for (const block of CARRIED_MANIFEST_BLOCKS) {
		if (out[block] === undefined && live?.[block] !== undefined) out[block] = live[block];
	}
	return out as M;
}

/**
 * Write the manifest — the commit point — refusing a malformed one.
 *
 * Every earlier write in a publish is invisible to readers (chunk keys are
 * per-build); THIS write is what makes them act, so it is the one place a shape
 * check must gate. ONE SHAPE: an unpartitioned manifest is refused here as a
 * builder bug (see manifestShapeProblem) — there is no reader that could serve
 * such a store.
 *
 * TWO KEYS AT MOST (x19): the manifest's own format's key, which is what readers of that format
 * read, and then the legacy mirror when it follows (legacyManifestFollows) — one extra small write
 * per publish. The per-format key goes first: it is the commit point for every x19 reader, and the
 * mirror only ever repeats it.
 */
export async function writeManifest(env: Env, manifest: StoreManifest): Promise<string[]> {
	const problem = manifestShapeProblem(manifest);
	if (problem) throw new Error(`refusing to publish the manifest: ${problem}`);
	const json = JSON.stringify(manifest);
	let legacy: { format_version?: unknown } | null = null;
	try {
		const text = await env.STORE_KV.get(MANIFEST_KEY, { type: "text" });
		legacy = text ? (JSON.parse(text) as { format_version?: unknown }) : null;
	} catch {
		// Unreadable or unparseable: the mirror follows (legacyManifestFollows) — a value nothing can
		// parse serves no reader, so replacing it is never the dark window.
	}
	const keys = manifestKeysToWrite(manifest.format_version, legacy);
	for (const key of keys) await env.STORE_KV.put(key, json, { metadata: kvBytesMetadata(json.length) });
	return keys;
}

// Store retention — which generations stay in KV — is decided BY ROLE in src/engine/kv-retention.ts
// (planRetention): the live family, the family it replaced, and the one upload-lease holder. The
// age-ordered `staleStoreKeys(names, KEEP_STORES_IN_KV, protect)` it replaced let a superseded
// run's newer orphan displace the rollback, and held four generations when two runs overlapped.

/** How many chunks a store of this size occupies on the grid. */
export function chunkCountFor(storeBytes: number, cut: number = KV_CHUNK_BYTES): number {
	return Math.ceil(storeBytes / cut);
}

/**
 * How close an archive is to needing one more chunk. Called with ONE PARTITION's
 * `store_bytes` (the coordinator warns per partition as it publishes each one),
 * so "the store" below means that partition's archive.
 *
 * CROSSING A BOUNDARY IS SILENT. `splitStore` is a bare `ceil` loop, and the only
 * check anywhere near it — `chunkForKv`'s fallback to `KV_CHUNK_BYTES_SAFE` —
 * asks whether a single gzipped member exceeds KV's per-VALUE cap, which is a
 * different question from how many members there are. So a store that grows past
 * `n * cut` simply becomes n+1 chunks: no throw, no warning, no failed publish,
 * and every cold load quietly pays another KV read. The manifest records
 * `chunk_count`, but nothing has ever compared it to the last one.
 *
 * That is worth a guard because the margin can be thin and growth is lumpy.
 * Measured 2026-08-12, on the single English-only archive that predates
 * partitioning: 76,656,360 bytes against a two-chunk ceiling of 76,800,000 —
 * 143,640 bytes, 0.19%, with Scryfall drift then ~19KB/day, so the trend alone
 * gave about a week and a single set release (~300 printings, ~280 new oracle
 * cards, roughly 500KB once their text and index entries land) crossed it in one
 * nightly import. A partition sized by src/import-sizing.ts starts much
 * further from its boundary than that, which is the point of sizing it there —
 * the warning is what says so if a build ever lands close anyway.
 */
export function chunkHeadroom(
	storeBytes: number,
	cut: number = KV_CHUNK_BYTES,
): { chunks: number; nextBoundary: number; headroomBytes: number; headroomPct: number } {
	const chunks = chunkCountFor(storeBytes, cut);
	// A store sitting exactly on a boundary has a full chunk of room, not zero:
	// `ceil` has already given it the chunk it fills.
	const nextBoundary = Math.max(chunks, 1) * cut;
	const headroomBytes = nextBoundary - storeBytes;
	// Relative to the STORE, not to a chunk: the question this answers is "how much
	// more store can we afford", and growth arrives as cards, not as a fraction of
	// the cut. 143,640 bytes on a 76.6MB store reads as 0.19%, which is the shape of
	// the problem; the same bytes over the 38.4MB cut would read as a roomier 0.37%.
	return {
		chunks,
		nextBoundary,
		headroomBytes,
		headroomPct: storeBytes > 0 ? (100 * headroomBytes) / storeBytes : 0,
	};
}

/**
 * Headroom below which a publish says so.
 *
 * ~4 set releases at the ~500KB apiece the 2026-08-12 corpus measurement implies,
 * or ~100 days of ordinary drift — enough notice to land a reduction before the
 * boundary arrives rather than reading about it afterwards in a latency chart.
 */
export const CHUNK_HEADROOM_WARN_BYTES = 2_000_000;

/**
 * The line a publish logs about its chunk count, or `null` when there is nothing
 * to say. Separated from the publisher so the wording is testable without a
 * Durable Object, and so the thresholds live beside the constants they compare.
 */
export function chunkHeadroomWarning(storeBytes: number, cut: number = KV_CHUNK_BYTES): string | null {
	const { chunks, headroomBytes, headroomPct } = chunkHeadroom(storeBytes, cut);
	if (headroomBytes >= CHUNK_HEADROOM_WARN_BYTES) return null;
	return (
		`Store chunking: ${storeBytes} bytes is ${chunks} chunk(s) at a ${cut}-byte cut, with only ` +
		`${headroomBytes} bytes (${headroomPct.toFixed(2)}%) before it becomes ${chunks + 1}. ` +
		`Crossing is SILENT — every cold load would just start paying another KV read.`
	);
}

/** Split a whole store buffer onto the KV grid. */
export function splitStore(store: Uint8Array, cut: number = KV_CHUNK_BYTES): Uint8Array[] {
	const chunks: Uint8Array[] = [];
	for (let at = 0; at < store.length; at += cut) {
		chunks.push(store.subarray(at, Math.min(at + cut, store.length)));
	}
	return chunks;
}

/**
 * Cut an in-memory archive into gzipped KV values, backing off if any of them
 * would exceed the cap.
 *
 * The ambitious cut (KV_CHUNK_BYTES) is safe only while the store compresses,
 * so the check is not an assertion about a belief — it is the mechanism. Try the
 * cut, compress, and if any member is over the cap, redo the whole thing at
 * KV_CHUNK_BYTES_SAFE, which cannot be over it for any input. The caller gets a
 * publishable set of chunks either way and never has to reason about ratios.
 *
 * Only the in-memory publishers can do this — the Durable Object assembles one
 * chunk per alarm from staged rows and cannot re-cut what it has already
 * written, so it detects the same condition and restarts its publish phase
 * instead (see stepPublish).
 */
export function chunkForKv(
	archive: Uint8Array,
	gzip: (bytes: Uint8Array) => Uint8Array,
): { chunks: Uint8Array[]; cut: number } {
	for (const cut of [KV_CHUNK_BYTES, KV_CHUNK_BYTES_SAFE]) {
		const chunks = splitStore(archive, cut).map(gzip);
		const worst = chunks.reduce((n, c) => Math.max(n, c.length), 0);
		if (worst <= KV_VALUE_CAP_BYTES) return { chunks, cut };
		console.warn(
			`A ${cut}-byte cut compressed to ${worst} bytes, over KV's ${KV_VALUE_CAP_BYTES} cap — ` +
				`re-cutting at ${KV_CHUNK_BYTES_SAFE}. This store compresses worse than KV_CHUNK_BYTES assumes.`,
		);
	}
	// Unreachable for any real input: a KV_CHUNK_BYTES_SAFE cut cannot exceed the
	// cap even if gzip expanded it. Throwing beats returning a store KV will reject.
	throw new Error(`archive of ${archive.length} bytes cannot be cut under KV's ${KV_VALUE_CAP_BYTES} value cap`);
}

/** One staged row as the publisher hands it over. */
export interface StagedRow {
	seq: number;
	bytes: Uint8Array;
}

/** Where a partially-consumed staging stream left off. */
export interface StagingCursor {
	/** The next staged row to read. */
	seq: number;
	/** Bytes already consumed from THAT row. */
	off: number;
}

/**
 * Fill one KV-sized buffer from staged rows, resuming from `cursor`.
 *
 * The publisher stages the store in rows sized for the DO's 2MB per-value cap
 * and then re-cuts them onto KV's much larger grid, so the two grids do not
 * align and a KV chunk boundary routinely falls INSIDE a staged row. Hence a
 * (seq, offset) cursor rather than a row range: a slice can stop 40% into row
 * 31 and the next one resumes exactly there.
 *
 * `readRows(fromSeq, limit)` returns staged rows in seq order starting at
 * `fromSeq`; returning fewer than asked is fine, returning none before the
 * buffer is full is a short store and throws.
 */
export function assembleChunk(
	want: number,
	cursor: StagingCursor,
	readRows: (fromSeq: number, limit: number) => StagedRow[],
): { bytes: Uint8Array; cursor: StagingCursor } {
	let { seq, off } = cursor;
	const bytes = new Uint8Array(want);
	let filled = 0;
	while (filled < want) {
		const rows = readRows(seq, 8);
		if (rows.length === 0) {
			throw new Error(`chunk staging ran out at seq ${seq} with ${filled}/${want} bytes filled`);
		}
		for (const row of rows) {
			if (filled >= want) break;
			const take = Math.min(row.bytes.length - off, want - filled);
			bytes.set(row.bytes.subarray(off, off + take), filled);
			filled += take;
			if (off + take >= row.bytes.length) {
				seq = row.seq + 1;
				off = 0;
			} else {
				off += take;
			}
		}
	}
	return { bytes, cursor: { seq, off } };
}

/**
 * Read the manifest of archive `format` — this build's own, unless a caller that deliberately
 * speaks for another format says so (the import harness's old-code readers). A namespace with no
 * manifest for it is "no index published for this build", reported as null; anything else (binding
 * gone, KV unreachable) becomes an EngineUnavailableError carrying the platform's own message so the
 * reason reaches the response instead of a generic 500.
 *
 * `store:manifest:v<format>` first (x19). Only when that key is ABSENT does the legacy mirror
 * answer, and only if it holds the same format: that is the migration from the single key (a
 * namespace no x19 publisher has written yet) and costs nothing once the per-format key exists —
 * the steady state reads exactly one key, as before. A legacy manifest of another format is not
 * this build's store, so it reads as null rather than as a store the engine would refuse after
 * fetching it.
 *
 * What comes back is ALWAYS the partitioned shape. An unpartitioned manifest
 * found at the key is a store that predates the partitioned format, and it is
 * reported as a loud, specific error rather than served: there is no
 * unpartitioned reader left to hand it to, and quietly returning it would push
 * the failure into whichever caller forgot to check. The next import replaces
 * it — see unpartitionedManifestMessage.
 */
export async function readManifest(env: Env, format: number = ARCHIVE_FORMAT_VERSION): Promise<StoreManifest | null> {
	let manifest: StoreManifest | null;
	let key = formatManifestKey(format);
	try {
		// cacheTtl is deliberately short: the manifest is the ONE mutable key,
		// and a nightly publish should reach isolates within minutes, not hours.
		const json = await env.STORE_KV.get(key, { type: "text", cacheTtl: 60 });
		manifest = json ? (JSON.parse(json) as StoreManifest) : null;
		if (!manifest) {
			key = MANIFEST_KEY;
			const legacy = await env.STORE_KV.get(MANIFEST_KEY, { type: "text", cacheTtl: 60 });
			const parsed = legacy ? (JSON.parse(legacy) as StoreManifest) : null;
			manifest = parsed && parsed.format_version === format ? parsed : null;
		}
	} catch (err) {
		throw new EngineUnavailableError(`Cannot read the store manifest from KV: ${err}`);
	}
	if (manifest && !isPartitionedManifest(manifest)) {
		throw new EngineUnavailableError(unpartitionedManifestMessage(manifest.store_key));
	}
	if (manifest && manifest.format_version !== format) {
		// Only a writer bug puts one format's manifest under another's key; serving it would hand
		// every engine a store it refuses after fetching all of it.
		throw new EngineUnavailableError(
			`The manifest at ${key} (${manifest.store_key}) is archive format ${manifest.format_version}, but this ` +
				`build reads format ${format}. A publisher wrote it under the wrong key; the next import replaces it.`,
		);
	}
	return manifest;
}

/**
 * Stream ONE archive's chunks out of KV in order — one partition's, which is
 * every archive there is (archiveOfManifest picks the source).
 *
 * One `get` per chunk, pulled lazily so at most one chunk is resident: the
 * whole point of the 128MB isolate discipline is that the store exists once,
 * inside wasm linear memory, and never as a second JS-side copy.
 *
 * DO NOT convert this to `type: "stream"` with the reads issued in parallel.
 * It was tried, deployed, and reverted. KV hands a ~70MB store over in ~17,900
 * pieces, and paying JS for each of them cost far more than the serialised
 * network wait it removed — Durable Object CPU on a load-carrying invocation
 * went from ~120ms to ~900ms, a clean 7x step at the deploy that introduced it.
 *
 * It looked like a win for an hour because of how it was measured. The load
 * logs "in NNNms" from Date.now() deltas, and Workers FREEZE THE CLOCK during
 * synchronous execution — so that number only ever measured I/O wait. Streaming
 * moved work out of I/O and into CPU, which made the number fall from ~2200ms
 * to ~123ms while total request time got worse. Any future attempt here has to
 * be judged on cpuTimeMs from the invocation's own event, not on that log line.
 *
 * `cacheTtl` is a week because chunk keys are immutable — a given store key's
 * bytes never change — so a colo that has loaded this store once serves later
 * loads from its own cache without a metered read.
 *
 * `onStoredChunk`, when given, sees each KV value AS STORED (the gzip member,
 * before decompression), in sequence. It exists for the compressed archive
 * cache: a partitioned load tees the COMPRESSED bytes into local storage (see
 * store-cache.ts and plan reconciliation 2 — N decompressed copies do not fit
 * the 5GB DO pool), and this hook is the one place those bytes exist whole.
 * Callback faults must be the caller's to swallow — a cache is never a reason
 * to fail a load — so the loader wraps its sink, not this stream.
 *
 * Chunks still arrive STRICTLY IN SEQUENCE, one awaited get each; partitions
 * load in parallel only because each partition is its own Durable Object
 * running its own copy of this stream.
 */
export function kvSourceStream(
	env: Env,
	source: ArchiveSource,
	onStoredChunk?: (seq: number, bytes: Uint8Array) => void,
	inflate = true,
): ReadableStream<Uint8Array> {
	return kvArchiveStream(
		env,
		source.storeKey,
		source.storeBytes,
		source.chunkCount,
		source.gzipBytes,
		onStoredChunk,
		inflate,
	);
}

/**
 * One stored chunk, exactly as KV holds it (compressed when the store was
 * published compressed). The prepare-side prefetch uses this to fill the local
 * COMPRESSED cache without paying a decompression it would throw away.
 * Immutable key, so the week-long cacheTtl mirrors the loader's.
 */
export async function fetchStoredChunk(env: Env, storeKey: string, seq: number): Promise<ReadableStream<Uint8Array>> {
	const body = await env.STORE_KV.get(chunkKey(storeKey, seq), { type: "stream", cacheTtl: 604_800 });
	if (!body) {
		throw new EngineUnavailableError(`Store ${storeKey} is missing chunk ${seq} in KV`);
	}
	return body;
}

/**
 * The chunk sequence as one continuous stream of ARCHIVE bytes.
 *
 * `expected` is always the archive's decompressed length — what the wasm buffer
 * is preallocated from. `gzipBytes` is what KV actually holds, and it is present
 * exactly when the archive was published compressed; that presence IS the format
 * flag, which is what lets one reader serve both and makes a revert a code-only
 * change with no data migration.
 *
 * Each chunk is its own gzip member with its OWN DecompressionStream, because
 * workerd rejects members concatenated into one stream ("Trailing bytes after
 * end of compressed data") where the gunzip CLI accepts them. That per-chunk
 * shape is also what keeps the publisher resumable: a chunk is compressed and
 * put inside a single alarm, so the compression unit equals the publish unit.
 *
 * ONE PIECE PER PULL, deliberately. Decompressing a whole chunk and enqueueing
 * its pieces at once would put the full 26MB decompressed chunk back in the JS
 * heap and throw away the reason for doing this: only the ~13MB COMPRESSED chunk
 * is resident, and the decompressed pieces flow into wasm and are released as
 * they arrive. Peak goes ~102.6MB -> ~89.6MB against the 128MB isolate.
 */
function kvArchiveStream(
	env: Env,
	storeKey: string,
	expected: number,
	chunkCount?: number,
	gzipBytes?: number,
	onStoredChunk?: (seq: number, bytes: Uint8Array) => void,
	/**
	 * False hands a compressed archive over AS STORED — concatenated gzip members — for a consumer
	 * that inflates it itself (the engine's `store_load_gzip_chunk`, see store.ts feedStore). The
	 * byte-count check still runs; the decompressed length is then the inflater's to enforce.
	 */
	inflate = true,
): ReadableStream<Uint8Array> {
	const compressed = gzipBytes !== undefined;
	// Bytes KV holds, which is what the integrity check can actually count.
	const expectedStored = gzipBytes ?? expected;
	// A compressed archive's chunk count cannot be derived from either byte
	// count — the cut is on RAW bytes and the stored values are smaller — so the
	// manifest must carry it. Every publisher writes it; only pre-generation
	// manifests omit it, and those are uncompressed by construction.
	if (compressed && chunkCount === undefined) {
		throw new EngineUnavailableError(`Store ${storeKey} is gzipped but its manifest carries no chunk_count`);
	}
	const total = chunkCount ?? chunkCountFor(expected);
	let seq = 0;
	let seen = 0;
	let current: ReadableStreamDefaultReader<Uint8Array> | null = null;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			for (;;) {
				if (current) {
					const { done, value } = await current.read();
					if (!done) {
						controller.enqueue(value);
						return;
					}
					current = null;
				}
				if (seq >= total) {
					if (seen !== expectedStored) {
						controller.error(
							new EngineUnavailableError(`Store ${storeKey} incomplete in KV: ${seen}/${expectedStored} bytes`),
						);
						return;
					}
					controller.close();
					return;
				}
				const key = chunkKey(storeKey, seq);
				const body = await env.STORE_KV.get(key, { type: "arrayBuffer", cacheTtl: 604_800 });
				if (!body) {
					// A manifest naming chunks KV does not have means a publish was
					// interrupted between chunks and manifest, or retention deleted a
					// store still referenced. Never serve a short store: fail the load
					// and leave the previously loaded engine in place.
					controller.error(new EngineUnavailableError(`Store ${storeKey} is missing chunk ${seq} in KV`));
					return;
				}
				const bytes = new Uint8Array(body);
				// Counted BEFORE decompression: `seen` measures what KV handed over,
				// so the check catches a truncated or missing value. The decompressed
				// total is checked independently, and better, by finish_store_load —
				// it fills a buffer preallocated to exactly `expected`.
				seen += bytes.byteLength;
				// The stored-bytes tee (compressed archive cache) — before any
				// decompression, while the whole stored value is in hand.
				onStoredChunk?.(seq, bytes);
				seq += 1;
				if (!compressed || !inflate) {
					controller.enqueue(bytes);
					return;
				}
				current = bytesStream(bytes).pipeThrough(new DecompressionStream("gzip")).getReader();
			}
		},
	});
}
