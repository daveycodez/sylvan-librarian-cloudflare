// The TS half of the query_keys wire contract: decode the COMMITTED packet bytes — emitted by
// the REAL Rust packer off a deterministic store (engine/wasm/src/lib.rs's
// query_keys_packet_matches_the_committed_wire_fixture, the other half of this pin) — with
// gather.ts's own codec, and hold every layout fact the merge relies on. If either side changes
// its layout alone, exactly one of the two suites goes red against the shared file.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compareKeys, decodeKeyPacket, decodeRowPacket, KEY_PACKET_VERSION } from "../../src/engine/gather";

const fixture = JSON.parse(readFileSync(`${import.meta.dir}/gather-wire-fixture.json`, "utf8")) as {
	packet_version: number;
	sort_key_version: number;
	total: number;
	entries: number;
	inline_rows: number;
	widened: boolean;
	packed_hex: string;
	rows_packed_hex: string;
	artless_packed_hex: string;
	shared_packed_hex: string;
};

function hexBytes(hex: string): Uint8Array {
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

describe("query_keys wire fixture (Rust packer ↔ gather.ts codec)", () => {
	test("the committed packet decodes to the pinned shape", () => {
		const packet = decodeKeyPacket(hexBytes(fixture.packed_hex));
		expect(packet.total).toBe(fixture.total);
		expect(packet.entries.length).toBe(fixture.entries);
		// The v3 flags word: a TrueNode query over an English-only store never widens.
		expect(packet.widened).toBe(fixture.widened);
		for (const entry of packet.entries) {
			// Every key leads with the layout version and carries the fixed 57-byte tail after
			// its variable primary segment (see encode_sort_key's layout doc).
			expect(entry.key[0]).toBe(fixture.sort_key_version);
			expect(entry.key.length).toBeGreaterThan(57);
			expect(entry.vpid).toBeGreaterThanOrEqual(0);
		}
		// The stream arrives in page order: bytewise nondecreasing under the merge comparator.
		const entries = [...packet.entries];
		for (let i = 1; i < entries.length; i++) {
			const prev = entries[i - 1];
			const cur = entries[i];
			if (prev === undefined || cur === undefined) throw new Error("unreachable");
			expect(compareKeys(prev.key, cur.key)).toBeLessThanOrEqual(0);
		}
	});

	test("both sides agree on the packet layout version", () => {
		expect(fixture.packet_version).toBe(KEY_PACKET_VERSION);
	});

	test("the inline-row section carries real, parseable rows for the leading entries", () => {
		// The half a keys-only fixture would leave unpinned: the framed rows that let
		// the gather answer page 1 without a phase-2 call. The fixture was emitted with
		// fields=["name"], so the row is the projected object and nothing else.
		const packet = decodeKeyPacket(hexBytes(fixture.packed_hex));
		expect(packet.inlineRows.length).toBe(fixture.inline_rows);
		const first = packet.inlineRows[0];
		if (first === undefined) throw new Error("the fixture must carry at least one inline row");
		expect(JSON.parse(new TextDecoder().decode(first))).toEqual({ name: "Wire Alpha" });
	});

	test("a truncated packet is a loud error, never a short page", () => {
		const bytes = hexBytes(fixture.packed_hex);
		expect(() => decodeKeyPacket(bytes.subarray(0, bytes.length - 3))).toThrow();
	});

	test("the phase-2 row packet frames both entries, in the same framing as an inline row", () => {
		// fetch_rows for both of the fixture's entries, shape=rows: the count header, then two
		// frames. The first must be byte-identical to the inline row above — the property that
		// lets one page mix inline and fetched rows.
		const rows = decodeRowPacket(hexBytes(fixture.rows_packed_hex));
		expect(rows.length).toBe(fixture.entries);
		expect(rows.map((r) => JSON.parse(new TextDecoder().decode(r)))).toEqual([
			{ name: "Wire Alpha" },
			{ name: "Wire Beta" },
		]);
		const inline = decodeKeyPacket(hexBytes(fixture.packed_hex)).inlineRows[0];
		expect(rows[0]).toEqual(inline);
		const bytes = hexBytes(fixture.rows_packed_hex);
		expect(() => decodeRowPacket(bytes.subarray(0, bytes.length - 1))).toThrow();
	});

	test("the art-less trailer the Rust packer writes is the one this codec reads", () => {
		// `unique=artwork` over three cards, one with an illustration id: that one is the packet's
		// only entry and its whole total, and the two art-less cards' one row rides after the
		// inline rows as a candidate — rank, sort key, vpid (KEY_PACKET_FLAG_ARTLESS).
		const packet = decodeKeyPacket(hexBytes(fixture.artless_packed_hex));
		expect(packet.total).toBe(1);
		expect(packet.entries.length).toBe(1);
		expect(packet.inlineRows.map((r) => JSON.parse(new TextDecoder().decode(r)))).toEqual([{ name: "Wire Alpha" }]);
		const artless = packet.artless;
		if (artless === undefined) throw new Error("the fixture's second packet must carry an art-less candidate");
		// The candidate's key is a sort key like any entry's: same version byte, and "wirebeta"
		// sorts after the entry's "wirealpha" under the one comparator the merge has.
		expect(artless.key[0]).toBe(fixture.sort_key_version);
		expect(compareKeys(([...packet.entries][0] as { key: Uint8Array }).key, artless.key)).toBeLessThan(0);
		// With no prefer and a name order, the rank is rule 0 and then that same name-order key.
		expect(artless.rank[0]).toBe(0);
		expect([...artless.rank.subarray(1)]).toEqual([...artless.key]);
		// Wire Beta is the second card of three; its printing is not the entry's.
		expect(artless.vpid).not.toBe(([...packet.entries][0] as { vpid: number }).vpid);
		// Cut anywhere inside the trailer, the packet is refused.
		const bytes = hexBytes(fixture.artless_packed_hex);
		expect(() => decodeKeyPacket(bytes.subarray(0, bytes.length - 3))).toThrow();
	});

	test("the shared-artwork trailer the Rust packer writes is the one this codec reads", () => {
		// `unique=artwork` over three cards, two of them carrying ONE illustration: the third is
		// the packet's only entry and its whole total, and the shared artwork's one row rides
		// after the inline rows as a candidate with the artwork's identity (KEY_PACKET_FLAG_SHARED).
		const packet = decodeKeyPacket(hexBytes(fixture.shared_packed_hex));
		expect(packet.total).toBe(1);
		expect(packet.entries.length).toBe(1);
		expect(packet.inlineRows.map((r) => JSON.parse(new TextDecoder().decode(r)))).toEqual([{ name: "Wire Gamma" }]);
		expect(packet.artless).toBeUndefined();
		const shared = packet.shared;
		if (shared === undefined) throw new Error("the fixture's third packet must carry a shared-artwork candidate");
		expect(shared.length).toBe(1);
		const [candidate] = shared as [NonNullable<typeof shared>[number]];
		expect(candidate.art.byteLength).toBe(16);
		// Wire Alpha represents the artwork: a sort key like any entry's, sorting before Wire Gamma's.
		expect(candidate.key[0]).toBe(fixture.sort_key_version);
		expect(compareKeys(candidate.key, ([...packet.entries][0] as { key: Uint8Array }).key)).toBeLessThan(0);
		// With no prefer: rule 0, then whether the row is the artwork's recorded representative
		// (neither card's is, here: 2), then the name-order key.
		expect([...candidate.rank.subarray(0, 2)]).toEqual([0, 2]);
		expect([...candidate.rank.subarray(2)]).toEqual([...candidate.key]);
		expect(candidate.vpid).not.toBe(([...packet.entries][0] as { vpid: number }).vpid);
		// Cut anywhere inside the trailer, the packet is refused.
		const bytes = hexBytes(fixture.shared_packed_hex);
		for (const cut of [1, 3, 5, 40]) expect(() => decodeKeyPacket(bytes.subarray(0, bytes.length - cut))).toThrow();
	});
});
