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
		const whole = new HedgeEvidence(11);
		const invocation = () => {
			const evidence = mode === "shared" ? new HedgeEvidence(11) : new HedgeEvidence();
			if (mode === "shared") whole.link(evidence);
			return { limiter: new SiblingLimiter(), evidence, phase: new HedgePhase(Date.now, evidence) };
		};
		const first =
			mode === "shared"
				? { limiter: new SiblingLimiter(), evidence: whole, phase: new HedgePhase(Date.now, whole) }
				: invocation();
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

describe("evidence of a gather's two halves", () => {
	const reply = (build: string) => ({ storeKey: `card-store-v1-${build}-p1.store`, sortKeyVersion: 1 });

	test("each reads both; a half cut off neither reads nor is read, whatever it hears later", () => {
		const whole = new GatherEvidence(11);
		const half = whole.half();
		whole.keys.noteAnswer(5);
		half.keys.noteAnswer(7);
		half.noteBuild(reply("7"));
		half.keys.noteUnhedged(1);
		half.keys.track(new Promise(() => {}));
		expect([...whole.keys.answers].sort()).toEqual([5, 7]);
		expect([...half.keys.answers].sort()).toEqual([5, 7]);
		expect([whole.keys.unhedged, whole.keys.issued, half.keys.issued]).toEqual([1, 11, 11]);
		expect(whole.keys.free(new SiblingLimiter())).toBe(5);
		expect(whole.build.refuse(reply("7"), "7")).toBeNull();

		half.supersede();
		half.keys.noteAnswer(9);
		half.noteBuild(reply("8"));
		half.keysFromNeighbour.add(3);
		expect(whole.keys.answers).toEqual([5]);
		expect(whole.keys.unhedged).toBe(0);
		expect(whole.keys.free(new SiblingLimiter())).toBe(6);
		expect(whole.build.refuse(reply("7"), "7")).toBeNull();
		expect(whole.keysFromNeighbour.size).toBe(0);
	});
});

describe("the group call and its ticket", () => {
	const replies: GroupedKeys[] = [{ partition: 7, ok: false, error: "x", timing: null }];
	const now = Promise.resolve();
	const never = new Promise<void>(() => {});
	const lost = (ms: number) => pause(ms).then(() => Promise.reject(new Error("Network connection lost.")));

	/** `arrives`: when the second invocation starts; `asked`: when its siblings have answered;
	 * `connection`: settles when the caller's side of the call does, answered or lost. */
	function call({ arrives = now, asked = now, connection = undefined as Promise<void> | undefined, arrivalMs = 20 }) {
		const desk = new GroupDesk();
		const whole = new GatherEvidence(11);
		const half = whole.half();
		const seen = { ran: 0, aborted: false, id: "" };
		const group = new GroupCall(
			desk,
			half,
			(id, signal) => {
				seen.id = id;
				signal.addEventListener("abort", () => {
					seen.aborted = true;
				});
				const served = arrives.then(() => desk.serve(id));
				return connection ?? served;
			},
			arrivalMs,
		);
		const ask = () =>
			group.ask(async () => {
				seen.ran += 1;
				await asked;
				return replies;
			});
		return { desk, group, seen, ask, whole, half };
	}

	test("answered: the replies come from memory, and nothing is left on the desk", async () => {
		const { desk, group, ask } = call({});
		expect(await ask()).toEqual({ calls: replies });
		expect(group.outcome).toBe("answered");
		expect(desk.size).toBe(0);
	});

	test("not started in time: the call is aborted, not left holding its slot, and a late arrival asks nobody", async () => {
		const { desk, group, seen, ask } = call({ arrives: pause(40) });
		expect(await ask()).toEqual({ calls: [] });
		expect(group.outcome).toBe("abandoned");
		expect(seen.aborted).toBe(true);
		expect(desk.size).toBe(0);
		await pause(40);
		expect(seen.ran).toBe(0);
	});

	test("answered but its return is late: the replies are read from memory", async () => {
		const { group, seen, ask } = call({ connection: never });
		expect(await ask()).toEqual({ calls: replies });
		expect(group.outcome).toBe("recovered");
		expect(seen.aborted).toBe(true);
	});

	test("the connection lost while the group is asking: its replies are waited for, not asked for again", async () => {
		const { group, seen, ask } = call({ asked: pause(15), connection: lost(3), arrivalMs: 60 });
		expect(await ask()).toEqual({ calls: replies });
		expect(group.outcome).toBe("recovered");
		expect(seen.ran).toBe(1);
	});

	test("the connection lost and no replies in time, or lost before it started: failed", async () => {
		const mid = call({ asked: never, connection: lost(3) });
		expect(await mid.ask()).toEqual({ calls: [] });
		expect(mid.group.outcome).toBe("failed");
		// Its siblings are being asked again: what the group left running hears is no evidence now.
		mid.half.keys.noteAnswer(9);
		expect(mid.whole.keys.answers).toEqual([]);
		const before = call({ arrives: never, connection: lost(3), arrivalMs: 1000 });
		expect(await before.ask()).toEqual({ calls: [] });
		expect(before.group.outcome).toBe("failed");
		expect(before.desk.size).toBe(0);
	});

	test("the gather ending first withdraws the ticket, aborts the call, and leaves no timer", async () => {
		const { desk, group, seen, ask } = call({ arrives: never, connection: never, arrivalMs: 5 });
		let answered = false;
		ask().then(() => {
			answered = true;
		});
		expect(desk.size).toBe(1);
		group.close();
		expect(desk.size).toBe(0);
		expect(seen.aborted).toBe(true);
		await pause(20);
		expect(answered).toBe(false);
	});

	test("a ticket is served once, and only by its own id", async () => {
		const desk = new GroupDesk();
		const ran: string[] = [];
		const ticket = (name: string) =>
			desk.offer(async () => {
				ran.push(name);
				return [];
			});
		const [a, b] = [ticket("a"), ticket("b")];
		await desk.serve(b.id);
		await desk.serve(b.id);
		await desk.serve("0");
		expect(ran).toEqual(["b"]);
		await desk.serve(a.id);
		expect(ran).toEqual(["b", "a"]);
	});
});
