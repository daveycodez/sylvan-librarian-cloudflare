// The warm split (src/engine/warm-split.ts): who is enrolled, what a ticket allows, and that a gather
// split over two invocations hedges exactly as one invocation does. The whole path through the
// SearchEngine object is in rendezvous.test.ts, beside the store it mocks.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HedgeEvidence, HedgePhase, setSiblingHedgeForTests } from "../../src/engine/sibling-hedge";
import { SiblingLimiter } from "../../src/engine/sibling-limit";
import type { GroupedKeys } from "../../src/engine/sibling-split";
import { GatherEvidence, GroupCall, GroupDesk, warmSplitArm, warmSplitPlan } from "../../src/engine/warm-split";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("WARM_SPLIT_EXPERIMENT", () => {
	test("unset, or anything but a whole percentage from 1 to 100, is off", () => {
		expect(warmSplitArm({}, () => 0)).toBeNull();
		for (const value of ["", "0", "false", "true", "on", "-5", "101", "5%", "0.5", " 10", "1e1", null, undefined]) {
			expect(warmSplitArm({ WARM_SPLIT_EXPERIMENT: value }, () => 0)).toBeNull();
		}
	});

	test("the percentage is enrolled, half of it split and half control", () => {
		const count = (value: string | number) => {
			const arms = Array.from({ length: 1000 }, (_, i) =>
				warmSplitArm({ WARM_SPLIT_EXPERIMENT: value }, () => i / 1000),
			);
			return [arms.filter((a) => a === "split").length, arms.filter((a) => a === "control").length];
		};
		expect(count("10")).toEqual([50, 50]);
		expect(count(10)).toEqual([50, 50]);
		expect(count("100")).toEqual([500, 500]);
	});
});

describe("warmSplitPlan", () => {
	test("splits only where it saves a wave of calls, at any partition count", () => {
		// 7 partitions fit one wave; 13 siblings-and-self leave seven for the group, two waves again.
		const splits = Array.from({ length: 24 }, (_, i) => i + 1).filter((width) => warmSplitPlan(width, 0) !== null);
		expect(splits).toEqual([8, 9, 10, 11, 12, 14, 15, 16, 17, 18, 20, 21, 22, 23, 24]);
		expect(warmSplitPlan(12, 5)).toMatchObject({ direct: [0, 1, 2, 3, 4], grouped: [6, 7, 8, 9, 10, 11] });
		expect(warmSplitPlan(12, undefined)).toBeNull();
	});
});

describe("a split gather hedges as an ordinary one does", () => {
	let restore = () => {};
	beforeEach(() => {
		restore = setSiblingHedgeForTests({ floorMs: 30, wakingFloorMs: 30 });
	});
	afterEach(() => restore());

	/**
	 * Eleven siblings, `stuck` of them not answering until everything else is done. Returns the ones the
	 * neighbour was asked for, and the ones asked a second time themselves first. `naive` gives each invocation evidence of its own, as the cold split does.
	 */
	async function hedged(mode: "ordinary" | "naive" | "shared", stuck: number[]) {
		let release = () => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const shared = new HedgeEvidence(11);
		const invocation = () => {
			const evidence = mode === "shared" ? shared : new HedgeEvidence();
			return { limiter: new SiblingLimiter(), evidence, phase: new HedgePhase(Date.now, evidence) };
		};
		const first = invocation();
		const second = mode === "ordinary" ? first : invocation();
		const crossed: number[] = [];
		const asked: number[] = [];
		const calls = Array.from({ length: 11 }, (_, i) => i + 1).map((p) => {
			const { limiter, evidence, phase } = p > 5 ? second : first;
			return phase.run(
				() => {
					asked.push(p);
					return stuck.includes(p) ? released.then(() => p) : pause(1).then(() => p);
				},
				(task) => limiter.run(task),
				{
					free: () => evidence.free(limiter),
					scheduleHedge: (task) => limiter.run(task, true),
					cross: () => ({
						region: "enam",
						send: async () => {
							crossed.push(p);
							await pause(20); // A round trip: every late call is judged before the first is answered.
							return p;
						},
					}),
				},
			);
		});
		const all = Promise.all(calls);
		// Long enough for every hedge that is coming; a gather still waiting then waits out the stall.
		await Promise.race([all, pause(400)]);
		release();
		for (const [i, call] of (await all).entries()) expect(call).toMatchObject({ ok: true, value: i + 1 });
		const order = (list: number[]) => list.sort((a, b) => a - b);
		return { crossed: order(crossed), again: order(asked.filter((p, i) => asked.indexOf(p) !== i)) };
	}

	for (const stuck of [
		[6, 7, 8, 9],
		[6, 7, 8, 9, 10],
		[1, 2, 3, 4],
		[3, 4, 7, 8],
	]) {
		test(`siblings ${stuck.join(",")} stuck: all of them rescued, in one invocation or two`, async () => {
			const [ordinary, shared] = await Promise.all([hedged("ordinary", stuck), hedged("shared", stuck)]);
			// This many late together go straight to the neighbour, whichever invocation each is in.
			expect(ordinary).toEqual({ crossed: stuck, again: [] });
			expect(shared).toEqual(ordinary);
		});
	}

	test("the naive split does not rescue four in one half: why the evidence is shared", async () => {
		expect(await hedged("naive", [6, 7, 8, 9])).toEqual({ crossed: [], again: [] });
	});

	test("six of eleven stuck is past the quorum either way: neither hedges", async () => {
		const stuck = [6, 7, 8, 9, 10, 11];
		expect(await Promise.all([hedged("ordinary", stuck), hedged("shared", stuck)])).toEqual([
			{ crossed: [], again: [] },
			{ crossed: [], again: [] },
		]);
	});
});

describe("the group call and its ticket", () => {
	const replies: GroupedKeys[] = [{ partition: 7, ok: false, error: "x", timing: null }];
	/** `arrives`: when the second invocation starts, `returns`: when the call's own return lands. */
	function call(arrives: Promise<void>, returns: Promise<void>, arrivalMs = 20) {
		const desk = new GroupDesk();
		const evidence = new GatherEvidence(11);
		const seen: { ran: boolean; id: string } = { ran: false, id: "" };
		const group = new GroupCall(
			desk,
			evidence,
			async (id) => {
				seen.id = id;
				await arrives;
				const ticket = desk.take(id);
				if (ticket) {
					expect(ticket.evidence).toBe(evidence);
					seen.ran = true;
					ticket.calls = replies;
				}
				await returns;
			},
			arrivalMs,
		);
		return { desk, group, seen };
	}
	const now = Promise.resolve();
	const never = new Promise<void>(() => {});

	test("answered: the replies come off the ticket, and nothing is left on the desk", async () => {
		const { desk, group } = call(now, now);
		expect(await group.ask()).toEqual({ calls: replies });
		expect(group.outcome).toBe("answered");
		expect(desk.size).toBe(0);
	});

	test("not started in time: abandoned with no replies, and a late arrival finds no ticket", async () => {
		let arrive = () => {};
		const arrives = new Promise<void>((resolve) => {
			arrive = resolve;
		});
		const { desk, group, seen } = call(arrives, now);
		expect(await group.ask()).toEqual({ calls: [] });
		expect(group.outcome).toBe("abandoned");
		expect(desk.size).toBe(0);
		arrive();
		await pause(1);
		expect(seen.ran).toBe(false);
		expect(group.outcome).toBe("abandoned");
	});

	test("answered but its return is lost: the replies are read off the ticket", async () => {
		const { group } = call(now, never);
		expect(await group.ask()).toEqual({ calls: replies });
		expect(group.outcome).toBe("recovered");
	});

	test("the return fails: with replies on the ticket they stand, without them the group failed", async () => {
		const lost = () => pause(1).then(() => Promise.reject(new Error("Network connection lost.")));
		const after = call(now, lost(), 1000);
		expect(await after.group.ask()).toEqual({ calls: replies });
		expect(after.group.outcome).toBe("recovered");
		const before = call(lost(), now, 1000);
		expect(await before.group.ask()).toEqual({ calls: [] });
		expect(before.group.outcome).toBe("failed");
		expect(before.desk.size).toBe(0);
	});

	test("the gather ending first withdraws the ticket and leaves no timer to answer for it", async () => {
		const { desk, group } = call(never, never, 5);
		let answered = false;
		group.ask().then(() => {
			answered = true;
		});
		expect(desk.size).toBe(1);
		group.close();
		expect(desk.size).toBe(0);
		await pause(20);
		expect(answered).toBe(false);
	});

	test("a ticket is taken once, and only by its own id", () => {
		const desk = new GroupDesk();
		const a = { evidence: new GatherEvidence(11), calls: null };
		const b = { evidence: new GatherEvidence(11), calls: null };
		const [ida, idb] = [desk.offer(a), desk.offer(b)];
		expect(desk.take(idb)).toBe(b);
		expect(desk.take(idb)).toBeNull();
		expect(desk.take("0")).toBeNull();
		expect(desk.take(ida)).toBe(a);
	});
});
