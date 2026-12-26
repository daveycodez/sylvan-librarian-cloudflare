// What a sampled gather measured about itself: where its time went, what it moved, and what it
// threw away. How to read the output, field by field: GATHER-TELEMETRY.md.
//
// THE PATH OF ONE SAMPLE. The Worker decides (sampleGather, once per gathered search, never from
// anything a client sent) and sets `EngineSearchOptions.measureGather`, which every transport already
// carries. The coordinator that sees it builds a GatherMeter, the siblings that see it say whether
// they were warm, and the coordinator's reply carries one short text of numbers back (`gatherReport`,
// or the GATHER_REPORT_HEADER header). RemoteEngine takes that off the reply, adds what only it can
// time — its own call to the coordinator — and the route appends the result to the line it already
// writes for the search. No call is added, and no line.
//
// THREE RULES.
//   - Unsampled, nothing here runs: every hook is an optional argument that is absent.
//   - Nothing here is read by a decision. The stall verdict (gather-health.ts), the hedges
//     (sibling-hedge.ts) and the autoscaler keep the clocks they had; in particular a wait for a slot
//     is measured beside SiblingCallTiming and never added to it.
//   - A number is reported only if this gather saw it. A hedge that lost is counted as sent, because
//     that is known; what it computed or moved is not, because it is not.

import { type GatherObserver, type GatherPhase, type MergedRef, type PartitionClient, replyBytes } from "./gather";
import type { CarriedPage } from "./next-page";
import type { HedgeNote } from "./sibling-hedge";
import type { SlotObserver } from "./sibling-limit";

// ── Sampling (the Worker) ─────────────────────────────────────────────────────

/** The share of gathered searches measured when GATHER_SAMPLE_RATE does not say otherwise. */
export const GATHER_SAMPLE_RATE = 0.01;

/** The configured rate as a number in [0, 1]; anything unset or unreadable is the default. */
export function gatherSampleRate(configured: unknown): number {
	if (typeof configured === "string" ? configured.trim() === "" : typeof configured !== "number") {
		return GATHER_SAMPLE_RATE;
	}
	const rate = Number(configured);
	return Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : GATHER_SAMPLE_RATE;
}

/** Whether to measure this gather. 0 never does, 1 (a benchmark's setting) always does. */
export function sampleGather(configured: unknown, random: () => number = Math.random): boolean {
	return random() < gatherSampleRate(configured);
}

// ── The sibling calls (the coordinator) ───────────────────────────────────────

/** Sums over sibling calls. Additive, so a split gather's second invocation can hand its own over. */
export interface CallTotals {
	/** Calls the gather asked for, one per partition per ask, however many RPCs each took. */
	calls: number;
	/** RPCs actually sent to siblings: calls, their retries and their hedges. */
	rpcs: number;
	/** Of those, second attempts after a transient failure (remote-engine.ts siblingCall). */
	retries: number;
	/** Of those, hedges — to the same object or the neighbour region's. */
	hedges: number;
	/** Calls whose answer came from a hedge. */
	hedgeWins: number;
	/** Calls that ended in an error (and were then asked again some other way, or the gather failed). */
	failed: number;
	/** Calls that found no free slot. */
	queued: number;
	/** The longest any call waited for one. */
	waitMax: number;
	/** The longest any call took from being SENT to being answered. */
	callMax: number;
}

/** What a split gather's second invocation reports beside its replies (sibling-split.ts). */
export interface GroupMeasure {
	/** From the start of the second invocation to its last sibling settling. */
	ms: number;
	totals: CallTotals;
}

type Method = "searchKeys" | "fetchRows";

/** One answered call as the gather experienced it. */
interface CallTiming {
	waitMs: number;
	callMs: number;
	relayed: boolean;
}

const noTotals = (): CallTotals => ({
	calls: 0,
	rpcs: 0,
	retries: 0,
	hedges: 0,
	hedgeWins: 0,
	failed: 0,
	queued: 0,
	waitMax: 0,
	callMax: 0,
});

/** How many hedge RPCs a note stands for: a direct cross-region hedge is one, a follow-up is a second. */
const hedgesSent = (note: HedgeNote): number => (note.cross && !note.cross.direct ? 2 : 1);

interface Relay {
	sends: number;
	waitMs: number;
	ms: number | null;
	innerMs: number | null;
	replies: number;
	bytes: number;
}

/** Counts and times the sibling calls of one invocation. */
export class CallTally {
	readonly totals = noTotals();
	/** Each partition's last answered call — the one whose reply the gather holds. */
	private readonly answered = new Map<string, CallTiming>();
	/** The call to the gather's own second invocation, when it made one; `ms` is null unless it answered. */
	relay: Relay | null = null;
	private readonly startedAt: number;

	constructor(private readonly now: () => number = Date.now) {
		this.startedAt = now();
	}

	/** One sibling call: `started` goes to the limiter, `settled` hears how it ended. */
	call(
		partition: number,
		method: Method,
	): { started: SlotObserver; settled: (ok: boolean, callMs: number, hedge: HedgeNote | null) => void } {
		let waitMs = 0;
		this.totals.calls += 1;
		return {
			started: (waited, queued) => {
				waitMs = waited;
				if (queued) this.totals.queued += 1;
				this.totals.waitMax = Math.max(this.totals.waitMax, waited);
			},
			settled: (ok, callMs, hedge) => {
				if (hedge) {
					this.totals.hedges += hedgesSent(hedge);
					if (hedge.won === "hedge") this.totals.hedgeWins += 1;
				}
				this.totals.callMax = Math.max(this.totals.callMax, callMs);
				if (ok) this.answered.set(`${method}:${partition}`, { waitMs, callMs, relayed: false });
				else this.totals.failed += 1;
			},
		};
	}

	/** `rpc`, counted each time it is sent. For a call to the neighbour, which is never retried. */
	sent<S, R>(rpc: (stub: S) => Promise<R>): (stub: S) => Promise<R> {
		return (stub) => {
			this.totals.rpcs += 1;
			return rpc(stub);
		};
	}

	/** The same for ONE siblingCall, whose second send is a retry. Every siblingCall needs its own. */
	counted<S, R>(rpc: (stub: S) => Promise<R>): (stub: S) => Promise<R> {
		const send = this.sent(rpc);
		let sent = 0;
		return (stub) => {
			if (sent++ > 0) this.totals.retries += 1;
			return send(stub);
		};
	}

	/** The one call that carries a split gather's grouped siblings. */
	relayCall<S, R extends { measure?: GroupMeasure }>(
		rpc: (stub: S) => Promise<R>,
	): { rpc: (stub: S) => Promise<R>; started: SlotObserver; answered: (reply: R) => R } {
		const relay: Relay = { sends: 0, waitMs: 0, ms: null, innerMs: null, replies: 0, bytes: 0 };
		this.relay = relay;
		let sentAt = this.now();
		return {
			rpc: (stub) => {
				relay.sends += 1;
				return rpc(stub);
			},
			started: (waited) => {
				relay.waitMs = waited;
				sentAt = this.now();
			},
			answered: (reply) => {
				relay.ms = this.now() - sentAt;
				// Absent from an invocation that did not measure: its calls are then simply not counted.
				if (reply.measure) {
					relay.innerMs = reply.measure.ms;
					this.absorb(reply.measure.totals);
				}
				return reply;
			},
		};
	}

	/** A grouped sibling's reply came out of the relay: the gather waited for it as long as for the relay. */
	relayed(partition: number, bytes: number): void {
		const relay = this.relay;
		if (relay === null) return;
		relay.replies += 1;
		relay.bytes += bytes;
		this.answered.set(`searchKeys:${partition}`, { waitMs: relay.waitMs, callMs: relay.ms ?? 0, relayed: true });
	}

	/** This invocation's calls, for the one that relayed them here. */
	groupMeasure(): GroupMeasure {
		return { ms: this.now() - this.startedAt, totals: this.totals };
	}

	timingOf(partition: number, method: Method): CallTiming | undefined {
		return this.answered.get(`${method}:${partition}`);
	}

	private absorb(other: CallTotals): void {
		const { waitMax, callMax, ...sums } = other;
		for (const key of Object.keys(sums) as (keyof typeof sums)[]) this.totals[key] += sums[key];
		this.totals.waitMax = Math.max(this.totals.waitMax, waitMax);
		this.totals.callMax = Math.max(this.totals.callMax, callMax);
	}
}

// ── The gather (the coordinator) ──────────────────────────────────────────────

/** A reply the gather holds, as it arrived. */
interface Arrival {
	partition: number;
	local: boolean;
	/** Bytes of the packet as the client delivered it, before anything reads it. */
	bytes: number;
	/** When, from the start of the phase; and the order, which breaks ties on a clock that stands still. */
	atMs: number;
	order: number;
}

/** One run of the two phases. A gather usually has one; a page thrown away for its build has another. */
class Pass {
	readonly probe = new Map<number, Arrival>();
	readonly keys = new Map<number, Arrival>();
	readonly rows = new Map<number, Arrival>();
	readonly spent: Partial<Record<GatherPhase, number>> = {};
	rowsAsked = 0;
	pageRows = 0;
	ownRows = 0;
	inline = 0;
	inlineUsed = 0;
	inlineBytes = 0;
	inlineUsedBytes = 0;
	/** What GatherObserver.followed said, when the page could have had rows sent ahead. */
	followed: { known: boolean; ahead: CarriedPage | null } | null = null;
	aheadUsed = 0;
	aheadUsedBytes = 0;

	constructor(
		readonly startedAt: number,
		readonly clients: number,
		readonly remote: number,
	) {}
}

const remoteBytes = (arrivals: Iterable<Arrival>): number => {
	let bytes = 0;
	for (const a of arrivals) if (!a.local) bytes += a.bytes;
	return bytes;
};

const lastOf = (arrivals: Iterable<Arrival>): Arrival | undefined => {
	let last: Arrival | undefined;
	for (const a of arrivals) if (last === undefined || a.order > last.order) last = a;
	return last;
};

/** Whether a partition had its store when it was asked. One cold reply outranks any number of warm ones. */
type Warmth = "cold" | "unknown" | "warm";
type Acquisition = { acquireMs?: number; warm?: boolean };
const WARMTH: Warmth[] = ["cold", "unknown", "warm"];

/** Measures one gather, start to finish; `report` is what crosses back to the Worker. */
export class GatherMeter implements GatherObserver {
	readonly tally: CallTally;
	private readonly startedAt: number;
	private passes = 0;
	private pass: Pass | null = null;
	private current: { phase: GatherPhase; since: number } | null = null;
	private order = 0;
	/** Replies that arrived and were then thrown away for the build they came from. */
	private old = 0;
	private oldBytes = 0;
	private readonly warmth = new Map<number, Warmth>();
	private loadMs = 0;

	/** `ownWarm`: whether the coordinator held its own store before anything acquired it. */
	constructor(
		private readonly ownWarm: boolean,
		private readonly now: () => number = Date.now,
	) {
		this.startedAt = now();
		this.tally = new CallTally(now);
	}

	/** A store load this gather waited for, whether or not the page kept what it led to. */
	loaded(ms: number): void {
		this.loadMs = Math.max(this.loadMs, ms);
	}

	/** A run begins with these clients. Any earlier run's replies are what the gather threw away. */
	observe(clients: PartitionClient[]): PartitionClient[] {
		if (this.pass) {
			for (const arrivals of [this.pass.probe, this.pass.keys, this.pass.rows]) {
				for (const arrival of arrivals.values()) this.discard(arrival);
			}
		}
		this.passes += 1;
		const pass = new Pass(this.now(), clients.length, clients.filter((c) => c.who?.local !== true).length);
		this.pass = pass;
		this.current = null;
		return clients.map((client, index) => this.watched(client, index, pass));
	}

	phase(phase: GatherPhase): void {
		const now = this.now();
		if (this.pass && this.current) {
			const { phase: ended, since } = this.current;
			this.pass.spent[ended] = (this.pass.spent[ended] ?? 0) + (now - since);
		}
		this.current = { phase, since: now };
	}

	followed(known: boolean, ahead: CarriedPage | null): void {
		if (this.pass) this.pass.followed = { known, ahead };
	}

	page(page: readonly MergedRef[], inlineRows: readonly (readonly Uint8Array[])[], locals: readonly boolean[]): void {
		const pass = this.pass;
		if (!pass) return;
		pass.pageRows = page.length;
		for (let p = 0; p < inlineRows.length; p++) {
			if (locals[p]) continue;
			for (const row of inlineRows[p] as readonly Uint8Array[]) {
				pass.inline += 1;
				pass.inlineBytes += row.byteLength;
			}
		}
		for (const ref of page) {
			const row = inlineRows[ref.partition]?.[ref.index];
			const ahead = pass.followed?.ahead?.rows[ref.partition]?.[ref.index];
			if (locals[ref.partition]) pass.ownRows += 1;
			else if (ahead !== undefined) {
				pass.aheadUsed += 1;
				pass.aheadUsedBytes += ahead.byteLength;
			} else if (row === undefined) pass.rowsAsked += 1;
			else {
				pass.inlineUsed += 1;
				pass.inlineUsedBytes += row.byteLength;
			}
		}
	}

	/** The gather as `v=1 total=49 …`. */
	report(): string {
		const now = this.now();
		const pass = this.pass;
		const { totals, relay } = this.tally;
		const count = (warmth: Warmth) => [...this.warmth.values()].filter((w) => w === warmth).length;
		const fields: Record<string, number> = {
			v: 1,
			total: now - this.startedAt,
			prep: (pass?.startedAt ?? now) - this.startedAt,
			keys: pass?.spent.keys ?? 0,
			rows: pass?.spent.rows ?? 0,
			passes: this.passes,
			asked: pass?.clients ?? 0,
			remote: pass?.remote ?? 0,
			own_warm: this.ownWarm ? 1 : 0,
			warm: count("warm"),
			cold: count("cold"),
			unknown: count("unknown"),
			load: this.loadMs,
			calls: totals.calls,
			rpcs: totals.rpcs,
			retries: totals.retries,
			hedges: totals.hedges,
			hedge_won: totals.hedgeWins,
			failed: totals.failed,
			queued: totals.queued,
			wait_max: totals.waitMax,
			call_max: totals.callMax,
		};
		if (pass) {
			const own = [...pass.keys.values()].find((a) => a.local);
			if (own) fields.own_keys = own.atMs;
			this.addLast(fields, "keys", "searchKeys", pass.keys);
			Object.assign(fields, {
				key_bytes: remoteBytes(pass.keys.values()),
				page: pass.pageRows,
				own_rows: pass.ownRows,
				inline: pass.inline,
				inline_used: pass.inlineUsed,
				inline_bytes: pass.inlineBytes,
				inline_used_bytes: pass.inlineUsedBytes,
				row_calls: [...pass.rows.values()].filter((a) => !a.local).length,
				row_bytes: remoteBytes(pass.rows.values()),
				rows_asked: pass.rowsAsked,
			});
			if (pass.rows.size > 0) this.addLast(fields, "rows", "fetchRows", pass.rows);
			if (pass.followed) {
				const { known, ahead } = pass.followed;
				Object.assign(fields, { next_known: known ? 1 : 0, next_asked: ahead ? 1 : 0 });
				if (ahead) {
					Object.assign(fields, {
						next_rows: ahead.sent,
						next_bytes: ahead.sentBytes,
						next_used: pass.aheadUsed,
						next_used_bytes: pass.aheadUsedBytes,
					});
				}
			}
			if (pass.probe.size > 0) {
				fields.probe = pass.spent.probe ?? 0;
				fields.probe_calls = [...pass.probe.values()].filter((a) => !a.local).length;
				fields.probe_bytes = remoteBytes(pass.probe.values());
			}
		}
		if (this.old > 0) Object.assign(fields, { old: this.old, old_bytes: this.oldBytes });
		if (relay) {
			Object.assign(fields, {
				relay_sends: relay.sends,
				relay_wait: relay.waitMs,
				relay_replies: relay.replies,
				relay_bytes: relay.bytes,
			});
			if (relay.ms !== null) fields.relay_ms = relay.ms;
			if (relay.innerMs !== null) fields.relay_inner = relay.innerMs;
		}
		return Object.entries(fields)
			.map(([key, value]) => `${key}=${Math.round(value)}`)
			.join(" ");
	}

	/** The last reply a phase needed: when it came, from which partition, and how that partition was asked. */
	private addLast(
		fields: Record<string, number>,
		phase: "keys" | "rows",
		method: Method,
		arrivals: Map<number, Arrival>,
	): void {
		const last = lastOf(arrivals.values());
		if (!last) return;
		fields[`${phase}_last`] = last.atMs;
		fields[`${phase}_last_p`] = last.partition;
		if (last.local) return;
		const timing = this.tally.timingOf(last.partition, method);
		if (!timing) return;
		fields[`${phase}_last_wait`] = timing.waitMs;
		fields[`${phase}_last_call`] = timing.callMs;
		if (timing.relayed) fields[`${phase}_last_relayed`] = 1;
	}

	/** `client`, noting each reply as it lands. Asked in the same tick, with the same arguments. */
	private watched(client: PartitionClient, index: number, pass: Pass): PartitionClient {
		const local = client.who?.local === true;
		const partition = client.who?.partition ?? index;
		const arrived = (into: Map<number, Arrival>, bytes: number) => {
			const superseded = into.get(index);
			if (superseded) this.discard(superseded);
			const atMs = this.now() - (this.current?.since ?? pass.startedAt);
			into.set(index, { partition, local, bytes, atMs, order: this.order++ });
		};
		return {
			who: client.who,
			searchKeys: (opts, inlineRows, shaping, sent) =>
				client.searchKeys(opts, inlineRows, shaping, sent).then((reply) => {
					arrived(this.current?.phase === "probe" ? pass.probe : pass.keys, replyBytes(reply));
					this.acquired(partition, local, reply);
					return reply;
				}),
			fetchRows: (vpids, fields, storeKey, shaping) =>
				client.fetchRows(vpids, fields, storeKey, shaping).then((reply) => {
					arrived(pass.rows, reply.rowsBytes.byteLength);
					this.acquired(partition, local, reply);
					return reply;
				}),
			...(client.refresh ? { refresh: client.refresh.bind(client) } : {}),
		};
	}

	/** What a reply, of keys or of rows, says of its partition's store. */
	private acquired(partition: number, local: boolean, { acquireMs = 0, warm }: Acquisition): void {
		this.loaded(acquireMs);
		if (local) return;
		const said: Warmth = warm === undefined ? "unknown" : warm ? "warm" : "cold";
		const held = this.warmth.get(partition) ?? "warm";
		this.warmth.set(partition, WARMTH[Math.min(WARMTH.indexOf(said), WARMTH.indexOf(held))] as Warmth);
	}

	private discard(arrival: Arrival): void {
		if (arrival.local) return;
		this.old += 1;
		this.oldBytes += arrival.bytes;
	}
}

// ── The call to the coordinator (the Worker) ──────────────────────────────────

/** Where a page streamed back over `fetch` carries the report. In ENGINE_TELEMETRY_HEADERS, so it is
 * taken off before the response goes anywhere. */
export const GATHER_REPORT_HEADER = "x-gather-report";

/** The most of a report the Worker will log. A real one is about 600 characters. */
const REPORT_MAX_CHARS = 1_200;

/** `raw` if it is nothing but `key=integer` pairs, else null: no other text can reach a log line. */
export function readGatherReport(raw: unknown): string | null {
	if (typeof raw !== "string" || raw.length > REPORT_MAX_CHARS) return null;
	return /^v=\d{1,3}(?: [a-z][a-z_]{0,23}=-?\d{1,15})*$/.test(raw) ? raw : null;
}

interface AskNote {
	/** The answering call alone, sent → answered; null when none answered. */
	rpcMs: number | null;
	/** From the first send to the end, retries and hedges included. */
	askMs: number;
	sends: number;
	neighbour: boolean;
	/** The first coordinator failed and another partition's was asked instead. */
	moved: boolean;
	report: string;
}

/**
 * Notes keyed by the very object an engine call returned or threw, so a request that runs several
 * searches cannot swap them, and so nothing is added to an answer that a route might serialize.
 */
const notes = new WeakMap<object, AskNote>();
const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** Times one sampled search's call to its coordinator, whichever copy of the call answers. */
export class GatherAsk {
	private readonly startedAt: number;
	private sends = 0;
	private readonly took = new WeakMap<object, number>();

	constructor(private readonly now: () => number = Date.now) {
		this.startedAt = now();
	}

	/** One attempt: the first, a retry, or the neighbour's. */
	async send<T extends object>(call: () => Promise<T>): Promise<T> {
		const at = this.now();
		this.sends += 1;
		const answer = await call();
		this.took.set(answer, this.now() - at);
		return answer;
	}

	/** `raw` is the reply `send` returned, `answer` what the caller is given in its place. */
	answered(raw: object, answer: object, neighbour: boolean, report: unknown): void {
		this.note(answer, this.took.get(raw) ?? null, neighbour, readGatherReport(report) ?? "unreported");
	}

	failed(err: unknown): void {
		if (isObject(err)) this.note(err, null, false, "failed");
	}

	private note(on: object, rpcMs: number | null, neighbour: boolean, report: string): void {
		notes.set(on, { rpcMs, askMs: this.now() - this.startedAt, sends: this.sends, neighbour, moved: false, report });
	}
}

/** The answer (or error) came from the second coordinator asked. */
export function noteGatherMoved(answer: unknown): void {
	const note = isObject(answer) ? notes.get(answer) : undefined;
	if (note) note.moved = true;
}

/** What to append to the log line of the search that got `answer` (or threw it): "" when unsampled. */
export function gatherLogSuffix(answer: unknown): string {
	const note = isObject(answer) ? notes.get(answer) : undefined;
	if (!note) return "";
	const { rpcMs, askMs, sends, neighbour, moved, report } = note;
	return (
		` gather[rpc=${rpcMs ?? "-"} ask=${askMs} sends=${sends} neighbour=${neighbour ? 1 : 0} ` +
		`moved=${moved ? 1 : 0} ${report}]`
	);
}
