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

// The offset basis 0xcbf29ce484222325 in 16-bit limbs, lowest first. The prime is 2^40 + 0x1b3.
const FNV_OFFSET = [0x2325, 0x8422, 0x9ce4, 0xcbf2] as const;
const FNV_PRIME_LOW = 0x1b3;

/**
 * FNV-1a 64 over the ASCII bytes of the lowercase hyphenated oracle_id.
 *
 * In four 16-bit limbs, and a BigInt only for the result: `gatherPartitionOf` runs this over a whole
 * filter tree, in the Worker, where a list of thirty names is about 16KB of it. As BigInts that was
 * three allocations a character, and the largest single cost of routing such a search
 * (scripts/bench-search-routing.ts). As two 32-bit halves it was still the most an isolate's first
 * search allocated, about 40KB: a value past 31 bits is a heap number until the loop is compiled.
 * Every value below stays under 2^26.
 */
export function fnv1a64OracleId(oracleId: string): bigint {
	let [a, b, c, d] = FNV_OFFSET as readonly number[] as [number, number, number, number];
	const lowered = oracleId.toLowerCase();
	for (let i = 0; i < lowered.length; i++) {
		a ^= lowered.charCodeAt(i);
		// (d:c:b:a) * (2^40 + 0x1b3) mod 2^64. The 2^40 term is `a << 8` in limb c and `b << 8` in limb d.
		const ra = a * FNV_PRIME_LOW;
		const rb = b * FNV_PRIME_LOW + (ra >>> 16);
		const rc = c * FNV_PRIME_LOW + (rb >>> 16) + (a << 8);
		const rd = d * FNV_PRIME_LOW + (rc >>> 16) + (b << 8);
		a = ra & 0xffff;
		b = rb & 0xffff;
		c = rc & 0xffff;
		d = rd & 0xffff;
	}
	return (BigInt(d * 0x10000 + c) << 32n) | BigInt(b * 0x10000 + a);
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
