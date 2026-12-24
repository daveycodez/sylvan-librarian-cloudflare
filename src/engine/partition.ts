/**
 * The TypeScript twin of `card_engine::partition` (vendor/sylvan_librarian/
 * card_engine/src/partition.rs). The Rust builder assigns every card to a
 * partition; this file lets the router compute the same assignment from an
 * oracle_id so single-card routes make exactly one RPC. The two
 * implementations are pinned to each other by
 * tests/engine/partition-hash-vectors.json — if they ever disagree, the router
 * asks the wrong partition and cards silently vanish from results, which is
 * why the vectors are asserted by both `cargo test` and `bun test`.
 *
 * partition_count is never a constant: it comes from the manifest of the
 * generation the request is pinned to (the builder auto-sizes it from the
 * corpus). Callers must pass `manifest.partition_count`, and single-card
 * routes that miss should re-read the manifest and retry once — a stale
 * isolate manifest means a stale modulus.
 */

// The offset basis 0xcbf29ce484222325 and the prime 0x100000001b3 (2^40 + 0x1b3), in 32-bit halves.
const FNV_OFFSET_HI = 0xcbf29ce4 | 0;
const FNV_OFFSET_LO = 0x84222325 | 0;
const FNV_PRIME_LOW = 0x1b3;

/**
 * FNV-1a 64 over the ASCII bytes of the lowercase hyphenated oracle_id.
 *
 * In two 32-bit halves, and a BigInt only for the result: `gatherPartitionOf` runs this over a whole
 * filter tree, in the Worker, where a list of thirty names is about 16KB of it. As BigInts that was
 * three allocations a character, and the largest single cost of routing such a search
 * (scripts/bench-search-routing.ts).
 */
export function fnv1a64OracleId(oracleId: string): bigint {
	let hi = FNV_OFFSET_HI;
	let lo = FNV_OFFSET_LO;
	const lowered = oracleId.toLowerCase();
	for (let i = 0; i < lowered.length; i++) {
		lo ^= lowered.charCodeAt(i);
		// (hi:lo) * (2^40 + 0x1b3) mod 2^64. The 2^40 term is lo << 8 in the high half; the low half's
		// product is taken 16 bits at a time, so those partial products are int32 and the
		// carry into the high half is exact. The high half's sum can pass 32 bits; `| 0` reduces it.
		const low = (lo & 0xffff) * FNV_PRIME_LOW;
		const mid = (lo >>> 16) * FNV_PRIME_LOW + (low >>> 16);
		hi = (Math.imul(hi, FNV_PRIME_LOW) + (mid >>> 16) + (lo << 8)) | 0;
		lo = (mid << 16) | (low & 0xffff);
	}
	return (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
}

/** The partition owning `oracleId` in a store cut into `partitionCount` partitions. */
export function partitionOfOracleId(oracleId: string, partitionCount: number): number {
	if (!Number.isInteger(partitionCount) || partitionCount <= 0) {
		throw new Error(`partitionCount must be a positive integer, got ${partitionCount}`);
	}
	return Number(fnv1a64OracleId(oracleId) % BigInt(partitionCount));
}

/**
 * The gather partition for a query: a deterministic spread of coordinator work
 * across the N partition objects, so no single partition becomes the region's
 * merge hot spot. Any stable function of the query text works; FNV-1a of the
 * raw string reuses the hash above (the INPUT is not an oracle_id here, and
 * nothing depends on agreement with Rust — this is routing, not addressing).
 */
export function gatherPartitionOf(query: string, partitionCount: number): number {
	if (!Number.isInteger(partitionCount) || partitionCount <= 0) {
		throw new Error(`partitionCount must be a positive integer, got ${partitionCount}`);
	}
	return Number(fnv1a64OracleId(query) % BigInt(partitionCount));
}
