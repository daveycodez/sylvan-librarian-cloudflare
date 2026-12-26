/**
 * LZ4 on the large replies of a gather's first phase, between Durable Objects.
 *
 * WHAT IS COMPRESSED. A first page of card objects comes back from each sibling as one key packet of
 * 32–256KiB, most of it JSON that repeats itself. The work a frame costs is the sender's encode and
 * the coordinator's decode. It shipped behind a switch until production had been measured (2026-12-24,
 * off / on / off over 26 first pages, both accounts): 68% fewer bytes of key packets, each query
 * weighing the same, and 72% fewer for a full page of 175, whose median gather went from 256–298ms
 * to 96ms on DeckGen and 61–64ms to 32ms on the free account. CPU there, summed over the objects,
 * was about 2ms a search higher, on too few minutes to tell that from none (95%: -0.3 to +4.9ms).
 * Small pages sent 7% fewer bytes, most of their replies being under the bound, and showed no clear
 * change in latency.
 *
 * HOW IT IS NEGOTIATED. The coordinator names the encoding in the ask (`RowShaping.accept`), and a
 * reply that used it says so (`SearchKeysReply.encoding`); the bytes are never inspected to find
 * out. A sibling on a build from before LZ4 ignores `accept` and answers raw. A coordinator on one,
 * or on a build whose switch was off, never sends it, so it is never sent a frame. The ask travels
 * inside the shaping, so the retry, the hedge, the neighbour's copy and a split gather's relay all
 * repeat it, and a frame crosses the relay as it was sent.
 *
 * WHAT STAYS RAW: this object's own partition, the keys of every page but the first, row and column
 * shapes (a CSV page's among them, csv-page.ts), the deep-page probe, phase 2, a packet with no rows in
 * it or outside the bounds, and one a frame would not shrink. The rows a later page's siblings send
 * beside their keys (next-page.ts) are framed on the same terms, on their own.
 *
 * WHERE IT IS UNDONE. Once per accepted reply, in runTwoPhase, after the replies agree on a build (the
 * caller's, where it can use only one), a sort-key version and a shape, and the caller still wants
 * them. `reply.packed` keeps the bytes that crossed the wire.
 */

import type { RowShaping, SearchKeysReply } from "./gather";

/** The one encoding there is: a 12-byte header (raw length with the top bit set, block length, low
 * half of the block's xxh3-64; u32 LE each) and one LZ4 block — engine/wasm `reply_lz4_encode`. A
 * change to either is a new name. */
export const REPLY_LZ4 = "lz4-xxh3-v1";
export type ReplyEncoding = typeof REPLY_LZ4;

/** The raw packets worth a frame, inclusive. Twinned in engine/wasm (REPLY_LZ4_MIN_RAW, _MAX_RAW). */
export const REPLY_LZ4_MIN_RAW = 32 * 1024;
export const REPLY_LZ4_MAX_RAW = 256 * 1024;

/** Where a key packet counts its inline rows (gather.ts decodeKeyPacket). */
const KEY_PACKET_INLINE_AT = 12;
const FRAME_HEADER = 12;
/** The header bit that says the checksum is xxh3, which every reply's is. */
const FRAME_XXH3 = 0x8000_0000;

/** What a partition sends for `packed`: a frame, labelled, when it was asked for one and it is smaller. */
export function encodeReply(
	packed: Uint8Array,
	inlineRows: number,
	shaping: RowShaping,
	encode: (packet: Uint8Array) => Uint8Array,
): Pick<SearchKeysReply, "packed" | "encoding"> {
	if (shaping.accept !== REPLY_LZ4 || shaping.shape !== "cards" || inlineRows <= 0) return { packed };
	if (packed.byteLength < REPLY_LZ4_MIN_RAW || packed.byteLength > REPLY_LZ4_MAX_RAW) return { packed };
	// The rows it CARRIES, not the rows asked for: a `unique=art` packet can be all candidates.
	if (new DataView(packed.buffer, packed.byteOffset).getUint32(KEY_PACKET_INLINE_AT, true) === 0) return { packed };
	const frame = encode(packed);
	return frame.byteLength > 0 && frame.byteLength < packed.byteLength
		? { packed: frame, encoding: REPLY_LZ4 }
		: { packed };
}

/**
 * The key packet in `reply`: its own bytes, or what its frame holds. The frame's lengths are checked
 * here, before any of it is copied into wasm or an output is allocated there; the engine checks them
 * again with the checksum. Throws on an encoding `accepted` does not name, and on a bad frame: like
 * every other wire mismatch in the gather, it is a loud failure rather than a page built from it.
 */
export function decodeReply(
	reply: SearchKeysReply,
	accepted: ReplyEncoding | undefined,
	decode: ((frame: Uint8Array) => Uint8Array) | undefined,
): Uint8Array {
	const { packed, encoding } = reply;
	if (encoding === undefined) return packed;
	if (encoding !== accepted || decode === undefined || reply.shape !== "cards") {
		throw new Error(`gather: a ${reply.shape ?? "unshaped"} reply is encoded as ${encoding}, which was not asked for`);
	}
	return undoFrame(packed, encoding, decode);
}

/** A frame's bytes, its lengths checked against the bounds and each other first. */
function undoFrame(packed: Uint8Array, encoding: ReplyEncoding, decode: (frame: Uint8Array) => Uint8Array): Uint8Array {
	const size = packed.byteLength;
	if (size <= FRAME_HEADER || size >= REPLY_LZ4_MAX_RAW) throw new Error(`gather: a ${size}-byte ${encoding} reply`);
	const header = new DataView(packed.buffer, packed.byteOffset, FRAME_HEADER);
	const word = header.getUint32(0, true);
	const raw = word - FRAME_XXH3;
	const block = header.getUint32(4, true);
	if (raw < REPLY_LZ4_MIN_RAW || raw > REPLY_LZ4_MAX_RAW || size >= raw || block !== size - FRAME_HEADER) {
		const sum = word < FRAME_XXH3 ? " and no xxh3 sum" : "";
		throw new Error(
			`gather: a ${size}-byte ${encoding} reply declares ${block} bytes of ${word % FRAME_XXH3} raw${sum}`,
		);
	}
	const packet = decode(packed);
	if (packet.byteLength !== raw) {
		throw new Error(`gather: a ${encoding} reply decoded to ${packet.byteLength} bytes, not ${raw}`);
	}
	return packet;
}

/**
 * A row packet (gather.ts decodeRowPacket) that a partition sends beside its keys (next-page.ts): a
 * frame when the asker takes one, the packet is within the bounds and the frame is smaller.
 */
export function packRows(
	packed: Uint8Array,
	accept: ReplyEncoding | undefined,
	encode: (packet: Uint8Array) => Uint8Array,
): { packed: Uint8Array; encoding?: ReplyEncoding } {
	if (accept !== REPLY_LZ4) return { packed };
	if (packed.byteLength < REPLY_LZ4_MIN_RAW || packed.byteLength > REPLY_LZ4_MAX_RAW) return { packed };
	const frame = encode(packed);
	return frame.byteLength > 0 && frame.byteLength < packed.byteLength
		? { packed: frame, encoding: REPLY_LZ4 }
		: { packed };
}

/** {@link packRows} undone. Throws on an encoding that was not asked for and on a bad frame. */
export function unpackRows(
	{ packed, encoding }: { packed: Uint8Array; encoding?: ReplyEncoding },
	accepted: ReplyEncoding | undefined,
	decode: ((frame: Uint8Array) => Uint8Array) | undefined,
): Uint8Array {
	if (encoding === undefined) return packed;
	if (encoding !== accepted || decode === undefined)
		throw new Error(`rows encoded as ${encoding}, which was not asked for`);
	return undoFrame(packed, encoding, decode);
}
