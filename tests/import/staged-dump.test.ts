// The staged dumps (tags, labels, rulings) are inflated no faster than they are read.
//
// On 2026-12-29 the free account's imports started dying in the tags phase at 282MB: the rows went
// through `pipeThrough(new DecompressionStream("gzip"))`, which in workerd pulls and inflates every
// row whether or not anyone reads, and oracle_cards is 211.9MB raw. No deploy preceded it. bun's
// streams do not have that behaviour, so what is pinned here is the property that replaced the race:
// row k+1 is not read until the consumer has taken everything row k holds.

import { describe, expect, test } from "bun:test";
import { gzipBytes } from "../../src/engine/store-kv";
import { wholeLines } from "../../src/import-lines";
import { STAGED_FEED_BYTES, stagedDumpBytes } from "../../src/import-recode";
import { instantiate } from "./inflate-host";

const ROW = 200_000;

const inflater = () => {
	const host = instantiate();
	host.begin();
	return host.resumable();
};

/** JSONL about as compressible as the dumps, with multi-byte text, blank lines and lines of very different lengths. */
function makeRaw(bytes: number): Uint8Array {
	let s = 7;
	const rand = () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 2 ** 32;
	};
	const pad = (n: number) => Array.from({ length: n }, () => rand().toString(36).slice(2, 6)).join("-");
	const lines: string[] = [];
	for (let i = 0, total = 0; total < bytes; i++) {
		const line = i % 97 === 0 ? "" : `{"id":"${rand()}${rand()}","name":"稲妻 é ${i}","pad":"${pad(rand() * 300)}"}`;
		lines.push(line);
		total += line.length + 1;
	}
	return new TextEncoder().encode(lines.join("\n"));
}

function rowsOf(file: Uint8Array): { read: (seq: number) => Uint8Array | null; reads: () => number } {
	let reads = 0;
	return {
		read: (seq) => {
			const row = file.slice(seq * ROW, (seq + 1) * ROW);
			if (row.length === 0) return null;
			reads = Math.max(reads, seq + 1);
			return row;
		},
		reads: () => reads,
	};
}

async function concat(source: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	for await (const c of source) parts.push(c.slice());
	return Buffer.concat(parts);
}

describe("stagedDumpBytes", () => {
	const raw = makeRaw(6_000_000);

	test("yields the dump byte for byte", async () => {
		const rows = rowsOf(await gzipBytes(raw));
		expect(Buffer.compare(await concat(stagedDumpBytes(rows.read, inflater)), raw)).toBe(0);
		expect(rows.reads()).toBeGreaterThan(3);
	});

	test("a reader that stops leaves the rest of the rows unread", async () => {
		const file = await gzipBytes(raw);
		const rows = rowsOf(file);
		const it = stagedDumpBytes(rows.read, inflater);
		await it.next();
		await new Promise((r) => setTimeout(r, 20));
		expect(rows.reads()).toBe(1);
		// ...and at every later point no more than the row being fed has been read ahead of the output.
		let taken = 0;
		for await (const chunk of it) {
			taken += chunk.length;
			expect((rows.reads() - 1) * ROW).toBeLessThanOrEqual(
				(taken / raw.length) * file.length * 1.1 + STAGED_FEED_BYTES,
			);
		}
	});

	test("a dump that is not gzip passes through, and an absent one is empty", async () => {
		const rows = rowsOf(raw);
		const none = () => {
			throw new Error("no inflater wanted");
		};
		expect(Buffer.compare(await concat(stagedDumpBytes(rows.read, none)), raw)).toBe(0);
		expect((await concat(stagedDumpBytes(() => null, none))).length).toBe(0);
	});

	test("a truncated dump throws rather than reading short", async () => {
		const file = await gzipBytes(raw);
		const rows = rowsOf(file.slice(0, file.length - 100));
		await expect(concat(stagedDumpBytes(rows.read, inflater))).rejects.toThrow(/truncated/);
	});
});

describe("wholeLines", () => {
	const decode = (b: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);

	test.each([1, 7, 1000, 65_536])("cuts only at line ends, in chunks of %p", async (size) => {
		const text = `${decode(makeRaw(60_000))}\n\n{"last":"稲妻"}`;
		const bytes = new TextEncoder().encode(text);
		const chunks = async function* () {
			for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
		};
		const lines: string[] = [];
		// `fatal`: a block that split a character would throw here.
		for await (const block of wholeLines(chunks())) lines.push(...decode(block).split("\n"));
		const wanted = (l: string) => l.length > 0;
		expect(lines.filter(wanted)).toEqual(text.split("\n").filter(wanted));
	});
});
