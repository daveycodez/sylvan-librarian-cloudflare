/**
 * EXPERIMENT, OFF BY DEFAULT: a WARM full gather's first page asked of its siblings in one wave.
 *
 * At twelve partitions a coordinator has eleven siblings and six calls (sibling-limit.ts), so five
 * wait for a slot. sibling-split.ts already sends a COLD gather in one wave, through a second
 * invocation of the coordinator. This does the same for a warm one, where a wave is worth a sibling
 * round trip (10–60ms in wnam) and costs one more Durable Object request.
 *
 * WHY IT IS NOT THE COLD SPLIT SWITCHED ON. There each invocation judges its late calls against its
 * own (HedgePhase), and half of them must have answered before one is hedged. Four stuck calls of
 * eleven are hedged by an ordinary gather; when all four land in the group of six, the group has two
 * answers, never reaches three, and waits the stall out: 241ms against 47 in the lab's synthetic
 * case, 3.2s against 0.5s with production's stall and floor. So here BOTH invocations read and write
 * one record of the gather (GatherEvidence): the answers so far, how many calls are open and late
 * (three late together go straight to the neighbour), the build the answers name, and which partitions the neighbour region answered for, which phase 2 needs.
 *
 * HOW IT IS SHARED. The second invocation runs in the same object, so the record is handed over in
 * memory: the coordinator leaves a ticket on the object's GroupDesk and sends its id with the call.
 * Only data crosses. Every timer, stub, call and limiter belongs to the invocation that made it, and
 * each still has at most six calls open.
 *
 * A ticket is taken ONCE. The group takes it as it sends its calls; a coordinator whose group has not
 * started within GROUP_ARRIVAL_MS takes it back and asks those siblings itself, and the group call,
 * if it ever lands, finds nothing and asks nobody. The same holds for a repeated call and for one
 * that lands on a restarted object.
 */

import { HedgeEvidence, PhaseBuild } from "./sibling-hedge";
import { SIBLING_CALLS_AT_ONCE } from "./sibling-limit";
import type { SearchKeysGroupReply, SplitPlan } from "./sibling-split";
import { planSplit } from "./sibling-split";

/**
 * How long the group call may take to START before the coordinator asks its siblings directly. Not
 * measured in production: chosen as about one warm sibling round trip, which is all the split can
 * save, and giving up costs only that saving.
 */
export const GROUP_ARRIVAL_MS = 50;

export type WarmSplitArm = "split" | "control";

/**
 * Which arm this eligible gather is in, or null when it is not in the trial. WARM_SPLIT_EXPERIMENT
 * is the percentage of eligible gathers enrolled, a whole number from 1 to 100; half of those split
 * and half are controls that only log. Unset, or anything else, is off.
 */
export function warmSplitArm(env: object, roll: () => number = Math.random): WarmSplitArm | null {
	const value = String((env as { WARM_SPLIT_EXPERIMENT?: unknown }).WARM_SPLIT_EXPERIMENT ?? "");
	if (!/^(?:100|[1-9][0-9]?)$/.test(value)) return null;
	const at = roll() * 100;
	if (at >= Number(value)) return null;
	return at < Number(value) / 2 ? "split" : "control";
}

/** The split for a warm gather, or null when it would not save a wave of calls. */
export function warmSplitPlan(width: number, own: number | undefined, limit = SIBLING_CALLS_AT_ONCE): SplitPlan | null {
	const plan = planSplit(width, own, () => true, limit);
	if (plan === null) return null;
	const waves = (calls: number) => Math.ceil(calls / limit);
	return waves(plan.grouped.length) < waves(width - 1) ? plan : null;
}

/** What one gather has learnt from its siblings, whichever of its invocations asked them. */
export class GatherEvidence {
	readonly keys: HedgeEvidence;
	readonly build = new PhaseBuild();
	/** Partitions whose keys the neighbour region supplied: their rows are asked of it too. */
	readonly keysFromNeighbour = new Set<number>();

	/** `siblings`: how many the whole gather asks, when no one invocation asks them all. */
	constructor(siblings?: number) {
		this.keys = new HedgeEvidence(siblings);
	}
}

export interface GroupTicket {
	evidence: GatherEvidence;
	/** The group's replies, left here by the second invocation: same object, so nothing is re-serialized. */
	calls: SearchKeysGroupReply["calls"] | null;
}

/** One object's group calls that have been sent and not yet started. */
export class GroupDesk {
	private readonly waiting = new Map<string, GroupTicket>();

	get size(): number {
		return this.waiting.size;
	}

	/** The id is random, not a count: a call sent by an instance since replaced must match nothing here. */
	offer(ticket: GroupTicket): string {
		const id = crypto.randomUUID();
		this.waiting.set(id, ticket);
		return id;
	}

	/** The ticket, once; null when it has been taken already or was never this object's. */
	take(id: string): GroupTicket | null {
		const ticket = this.waiting.get(id) ?? null;
		this.waiting.delete(id);
		return ticket;
	}
}

/**
 * How a group call ended: its replies came back; they were read off the ticket when the call's own
 * return was late or lost; it had not started in time; or it failed. The last two leave every
 * grouped sibling to be asked directly.
 */
export type GroupOutcome = "answered" | "recovered" | "abandoned" | "failed";

/** One gather's group call. `send` makes it, carrying the ticket's id. */
export class GroupCall {
	outcome: GroupOutcome | "unsent" | "pending" = "unsent";
	private timer: ReturnType<typeof setTimeout> | undefined;
	private id = "";

	constructor(
		private readonly desk: GroupDesk,
		private readonly evidence: GatherEvidence,
		private readonly send: (ticket: string) => Promise<unknown>,
		private readonly arrivalMs = GROUP_ARRIVAL_MS,
	) {}

	/** Never rejects: no calls means none of the group's siblings was answered for. */
	ask(): Promise<SearchKeysGroupReply> {
		const ticket: GroupTicket = { evidence: this.evidence, calls: null };
		this.id = this.desk.offer(ticket);
		this.outcome = "pending";
		return new Promise((resolve) => {
			const finish = (outcome: GroupOutcome) => {
				if (this.outcome !== "pending") return;
				this.close();
				this.outcome = outcome;
				resolve({ calls: ticket.calls ?? [] });
			};
			// Looked at by this invocation's own timer; the other one only ever writes the ticket.
			const look = () => {
				if (ticket.calls !== null) finish("recovered");
				else if (this.desk.take(this.id) !== null) finish("abandoned");
				else this.timer = setTimeout(look, this.arrivalMs);
			};
			this.timer = setTimeout(look, this.arrivalMs);
			this.send(this.id).then(
				() => finish(ticket.calls === null ? "failed" : "answered"),
				() => finish(ticket.calls === null ? "failed" : "recovered"),
			);
		});
	}

	/** The gather is over: a group that has not started will find no ticket, and nothing is left running. */
	close(): void {
		clearTimeout(this.timer);
		this.desk.take(this.id);
		if (this.outcome === "pending") this.outcome = "failed";
	}
}
