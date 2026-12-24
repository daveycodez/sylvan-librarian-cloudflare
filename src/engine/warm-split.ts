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
 * case, 3.2s against 0.5s with production's stall and floor. So here each invocation is judged by
 * BOTH halves' evidence (GatherEvidence): the answers so far, how many calls are open and late (three
 * late together go straight to the neighbour), and the build the answers name.
 *
 * HOW IT IS SHARED. The second invocation runs in the same object, so everything is handed over in
 * memory: the coordinator leaves a ticket on the object's GroupDesk and sends only its id. Each half
 * writes its own evidence and reads both. Every timer, stub and limiter belongs to the invocation
 * that made it, and each still has at most six calls open.
 *
 * WHEN THE GROUP CALL GOES WRONG. A ticket is taken once. A group that has not started within
 * GROUP_ARRIVAL_MS has its ticket taken back, its siblings are asked directly, and if it lands later
 * it asks nobody. The call is a fetch, not an RPC, because a fetch can be ABORTED: the coordinator's
 * other five calls may be stuck too, and a call merely ignored would hold the sixth slot, leaving
 * none for the siblings now to be asked directly. A group that started but lost its connection has
 * GROUP_ARRIVAL_MS more to finish. It hands over each reply as it comes, so what it has by then is
 * kept, with all that was learnt from it, exactly as if this gather had asked; only the siblings that
 * have not answered are asked again. The group sends and hedges nothing more from then on; its calls
 * already out finish by themselves, so what is asked twice on this account had not answered.
 */

import { builtAtOfStoreKey } from "./gather";
import { HedgeEvidence, PhaseBuild } from "./sibling-hedge";
import { SIBLING_CALLS_AT_ONCE } from "./sibling-limit";
import type { GroupedEntry, GroupedKeys, SearchKeysGroupReply, SplitPlan } from "./sibling-split";
import { planSplit } from "./sibling-split";

/**
 * How long the group call may take to START before the coordinator asks its siblings directly, and how
 * long one that started has to publish after its connection is lost. Not measured in production:
 * chosen as about one warm sibling round trip, which is all the split can save.
 */
export const GROUP_ARRIVAL_MS = 50;

/** The path of an object's group call to itself, before the ticket's id. */
export const GROUP_PATH = "/engine/group/";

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

/** What one gather, or one half of a split one, has learnt from the siblings it asked. */
export class GatherEvidence {
	readonly keys: HedgeEvidence;
	/** Partitions whose keys the neighbour region supplied: their rows are asked of it too. */
	readonly keysFromNeighbour = new Set<number>();

	/** `split`: a split gather's: how many siblings it asks in all, and the build its coordinator held
	 * when it began. */
	constructor(
		private readonly split?: { siblings: number; build: string },
		private readonly build = new PhaseBuild(),
	) {
		this.keys = new HedgeEvidence(split?.siblings);
	}

	/** The second half's: judged with this one's, pinned to the same build. Which keys came from the
	 * neighbour is NOT shared: the coordinator notes it for the replies it accepts. */
	half(): GatherEvidence {
		const other = new GatherEvidence(this.split, this.build);
		this.keys.link(other.keys);
		return other;
	}

	/**
	 * One of this region's own answers. Not from a call this half's gather no longer waits for, nor, in
	 * a split gather, from any build but the coordinator's. A split gather asks everybody at once, so it
	 * hears a sibling on another build in time for that to stop every rescue, where an unsplit one often
	 * has not asked it yet. A rescue is provisional either way: the page is pinned to the newest build
	 * answered from, and every reply from an older one is asked for again (gather.ts pinGeneration).
	 */
	noteBuild(reply: Parameters<PhaseBuild["note"]>[0]): void {
		if (this.keys.over) return;
		if (this.split && builtAtOfStoreKey(reply.storeKey) !== this.split.build) return;
		this.build.note(reply);
	}

	/** `ownBuild`: what this object holds now. A split gather goes by what it held when it began, so
	 * that a swap halfway does not have its two halves judge by different builds. */
	refuse(reply: Parameters<PhaseBuild["refuse"]>[0], ownBuild: string | undefined): string | null {
		return this.build.refuse(reply, this.split?.build ?? ownBuild);
	}
}

interface GroupTicket {
	/** Ask the group's siblings, giving each reply to `publish` as it comes: run by the second
	 * invocation, so every call it makes is that one's. */
	ask: (publish: (entry: GroupedKeys) => void) => Promise<unknown>;
	started: boolean;
	done: boolean;
	/** The replies so far, left in memory for the coordinator: nothing is serialized a second time. */
	calls: GroupedKeys[];
}

/** One object's group calls that have been sent and not yet started. */
export class GroupDesk {
	private readonly waiting = new Map<string, GroupTicket>();

	get size(): number {
		return this.waiting.size;
	}

	/** The id is random, not a count: a call sent by an instance since replaced must match nothing here. */
	offer(ask: GroupTicket["ask"]): { id: string; ticket: GroupTicket } {
		const id = crypto.randomUUID();
		const ticket: GroupTicket = { ask, started: false, done: false, calls: [] };
		this.waiting.set(id, ticket);
		return { id, ticket };
	}

	withdraw(id: string): void {
		this.waiting.delete(id);
	}

	/** The second invocation: ask the ticket's siblings and publish their replies. Nothing, when the
	 * ticket has been taken already, was withdrawn, or was never this object's. */
	async serve(id: string): Promise<void> {
		const ticket = this.waiting.get(id);
		if (!ticket) return;
		this.waiting.delete(id);
		ticket.started = true;
		await ticket.ask((entry) => ticket.calls.push(entry)).catch(() => {});
		ticket.done = true;
	}
}

/**
 * How a group call ended: its replies came back; they were read from memory when the call's own
 * return was late or lost; it had not started in time; or it failed. The last two leave the grouped
 * siblings it has no reply from to be asked directly.
 */
export type GroupOutcome = "answered" | "recovered" | "abandoned" | "failed";

/** One gather's group call. `send` makes it, and must let go of its slot when the signal aborts. */
export class GroupCall {
	outcome: GroupOutcome | "unsent" | "pending" = "unsent";
	private timer: ReturnType<typeof setTimeout> | undefined;
	private id = "";
	private readonly abort = new AbortController();
	private resolve: (reply: SearchKeysGroupReply) => void = () => {};

	constructor(
		private readonly desk: GroupDesk,
		private readonly evidence: GatherEvidence,
		private readonly send: (ticket: string, signal: AbortSignal) => Promise<unknown>,
		private readonly arrivalMs = GROUP_ARRIVAL_MS,
	) {}

	/**
	 * Ask, and hear of each sibling by itself. A FAILURE is heard as soon as it is published: the
	 * coordinator asks that sibling again directly, and the answer may be the one that lets the stuck
	 * calls the group is still waiting for be hedged. The answers come together when the group ends, in
	 * the order they arrived, so that whoever watches (gather-telemetry.ts) sees which was last.
	 */
	entries(siblings: GroupTicket["ask"]): GroupedEntry {
		const heard = new Map<number, GroupedKeys>();
		const waiting = new Map<number, (entry: GroupedKeys | undefined) => void>();
		let ended = false;
		const tell = (entry: GroupedKeys) => {
			heard.set(entry.partition, entry);
			waiting.get(entry.partition)?.(entry);
		};
		this.ask((publish) =>
			siblings((entry) => {
				publish(entry);
				if (!entry.ok) tell(entry);
			}),
		).then(({ calls }) => {
			ended = true;
			for (const entry of calls) tell(entry);
			// Those it has no reply from. (A waiter already told hears nothing more.)
			for (const hear of waiting.values()) hear(undefined);
		});
		return (partition) =>
			new Promise((resolve) => {
				if (ended || heard.has(partition)) resolve(heard.get(partition));
				else waiting.set(partition, resolve);
			});
	}

	/** Never rejects: a sibling with no entry in the reply was not answered for. */
	ask(siblings: GroupTicket["ask"]): Promise<SearchKeysGroupReply> {
		const { id, ticket } = this.desk.offer(siblings);
		this.id = id;
		this.outcome = "pending";
		return new Promise((resolve) => {
			this.resolve = resolve;
			let lost = false;
			// Looked at by this invocation's own timer; the other one only ever writes the ticket.
			const look = () => {
				if (ticket.done) this.finish("recovered", ticket.calls);
				else if (!ticket.started) this.finish("abandoned");
				else if (lost) this.finish("failed", ticket.calls);
				else this.timer = setTimeout(look, this.arrivalMs);
			};
			const gone = () => {
				if (this.outcome !== "pending") return;
				if (ticket.done) this.finish("recovered", ticket.calls);
				else if (!ticket.started) this.finish("failed");
				else {
					lost = true;
					clearTimeout(this.timer);
					this.timer = setTimeout(look, this.arrivalMs);
				}
			};
			this.timer = setTimeout(look, this.arrivalMs);
			this.send(id, this.abort.signal).then(() => (ticket.done ? this.finish("answered", ticket.calls) : gone()), gone);
		});
	}

	/** The gather is over. A group still pending ends here, and asks nothing more. */
	close(): void {
		this.finish("failed");
	}

	/** Once, and leaving nothing behind: no ticket, no timer, and no call still holding a slot. */
	private finish(outcome: GroupOutcome, replies: readonly GroupedKeys[] = []): void {
		if (this.outcome !== "pending") return;
		const calls = [...replies];
		this.outcome = calls.length === 0 && outcome !== "abandoned" ? "failed" : outcome;
		// Unless every call is in: whatever the group still has out is this gather's no longer.
		if (this.outcome === "abandoned" || this.outcome === "failed") this.evidence.keys.end();
		clearTimeout(this.timer);
		this.desk.withdraw(this.id);
		this.abort.abort();
		this.resolve({ calls });
	}
}
