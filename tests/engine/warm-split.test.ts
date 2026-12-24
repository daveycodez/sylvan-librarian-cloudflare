// The warm split (src/engine/warm-split.ts): who is enrolled, what a ticket allows, and that a gather
// split over two invocations hedges exactly as one invocation does. The whole path through the
// SearchEngine object is in rendezvous.test.ts, beside the store it mocks.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PartitionClient } from "../../src/engine/gather";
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

const reply = (build: string, sortKeyVersion = 1) => ({ storeKey: `card-store-v1-${build}-p1.store`, sortKeyVersion });

/** The half takes this reply for the partition, through the clients it watches. */
const hears = async (half: GatherEvidence, partition: number, answer: ReturnType<typeof reply>) => {
	const client = { searchKeys: async () => answer } as unknown as PartitionClient;
	const [...clients] = half.watch(Array.from({ length: 12 }, () => client));
	await (clients[partition] as PartitionClient).searchKeys({} as never, 0, {} as never);
};

describe("evidence of a gather's two halves", () => {
	test("each reads both; once a half is ended its answers stand, and nothing it has out or hears counts", async () => {
		const whole = new GatherEvidence(11);
		const half = whole.half();
		whole.keys.noteAnswer(5);
		half.keys.noteAnswer(7);
		await hears(half, 1, reply("7"));
		half.keys.noteUnhedged(1);
		half.keys.track(new Promise(() => {}));
		expect([...whole.keys.answers].sort()).toEqual([5, 7]);
		expect([...half.keys.answers].sort()).toEqual([5, 7]);
		expect([whole.keys.unhedged, whole.keys.issued, half.keys.issued]).toEqual([1, 11, 11]);
		expect(whole.keys.free(new SiblingLimiter())).toBe(5);
		expect(whole.refuse(4, reply("7"), "7")).toBeNull();

		half.keys.end();
		half.keys.noteAnswer(9);
		await hears(half, 2, { ...reply("7"), sortKeyVersion: 2 });
		await hears(half, 3, reply("8"));
		half.keysFromNeighbour.add(3);
		expect([...whole.keys.answers].sort()).toEqual([5, 7]);
		expect(whole.keys.unhedged).toBe(0);
		expect(whole.keys.free(new SiblingLimiter())).toBe(6);
		expect(whole.refuse(4, reply("7"), "7")).toBeNull();
		expect(whole.keysFromNeighbour.size).toBe(0);
		expect(whole.keys.over).toBe(false);
	});
});

describe("which neighbours' replies a gather can use", () => {
	/** A split gather whose partitions 0 and up have answered from these builds, half by half in turn. */
	const split = async (...builds: string[]) => {
		const whole = new GatherEvidence(11);
		const half = whole.half();
		for (const [p, build] of builds.entries()) await hears(p % 2 ? half : whole, p, reply(build));
		return { whole, half };
	};

	test("split, a first ask: any build answered from, whichever half heard it, and no other", async () => {
		const { whole, half } = await split("9", "10");
		for (const judge of [whole, half]) {
			expect(judge.refuse(5, reply("9"), "12")).toBeNull();
			expect(judge.refuse(5, reply("10"), undefined)).toBeNull();
			expect(judge.refuse(5, reply("11"), "11")).toBe("build 11 where 10 is pinned");
			expect(judge.refuse(5, reply("8"), "8")).toBe("build 8 where 10 is pinned");
		}
		expect(new GatherEvidence(11).refuse(5, reply("9"), "9")).toContain("nothing has answered");
	});

	test("split, a partition that has answered already: the newest build alone", async () => {
		const { whole } = await split("9", "10");
		expect(whole.refuse(0, reply("9"), "9")).toBe("build 9 where 10 is pinned");
		expect(whole.refuse(0, reply("10"), "9")).toBeNull();
	});

	test("split: the sort-key version that build answered in", async () => {
		const { whole } = await split("9", "10");
		await hears(whole, 2, reply("11", 2));
		expect(whole.refuse(5, reply("11", 2), "9")).toBeNull();
		expect(whole.refuse(5, reply("11", 1), "9")).toBe("sort-key version 1 where 2 is pinned");
		expect(whole.refuse(5, reply("9", 2), "9")).toBe("sort-key version 2 where 1 is pinned");
		await hears(whole, 3, reply("11", 1));
		expect(whole.refuse(5, reply("11", 2), "9")).toBe("sort-key version 2 where 2,1 is pinned");
	});

	test("unsplit: the one build every answer names, and this object holds, as ever", () => {
		const judged = (own: string | undefined, ...builds: string[]) => {
			const evidence = new GatherEvidence();
			for (const build of builds) evidence.heard(reply(build));
			return evidence.refuse(5, reply("10"), own);
		};
		expect(judged("10", "10")).toBeNull();
		expect(judged("10", "9", "10")).toBe("this region's answers name 2 builds");
		expect(judged("9", "10")).toBe("this object holds build 9 and its siblings 10");
	});
});

describe("a half nobody is waiting for any more", () => {
	let restore = () => {};
	beforeEach(() => {
		restore = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossAfterMs: 5, coolingFloorMs: 5 });
	});
	afterEach(() => restore());

	/** Two answers in hand and one call late: who is asked, when nobody waits for it from `cut` on. */
	async function late(cut: "at once" | "after the first hedge" | "never", cooling = false) {
		const evidence = new HedgeEvidence();
		const phase = new HedgePhase(Date.now, evidence);
		const sent: string[] = [];
		await Promise.all([phase.run(async () => 1), phase.run(async () => 1)]);
		let land = (_: number) => {};
		const call = phase.run(
			() => {
				sent.push("here");
				if (sent.length === 2 && cut === "after the first hedge") evidence.end();
				return new Promise<number>((resolve) => {
					if (sent.length === 1) land = resolve;
				});
			},
			undefined,
			{
				cooling: () => cooling,
				cross: () => ({
					region: "enam",
					send: () => {
						sent.push("neighbour");
						return new Promise<number>(() => {});
					},
				}),
			},
		);
		if (cut === "at once") evidence.end();
		await pause(40);
		land(7);
		expect(await call).toMatchObject({ ok: true, value: 7 });
		return sent;
	}

	test("its late call is not hedged, cooling or not, and still ends when the original lands", async () => {
		expect(await late("never")).toEqual(["here", "here", "neighbour"]);
		expect(await late("at once")).toEqual(["here"]);
		expect(await late("never", true)).toEqual(["here", "neighbour"]);
		expect(await late("at once", true)).toEqual(["here"]);
	});

	test("a neighbour's turn that comes up after the cut is not taken", async () => {
		expect(await late("after the first hedge")).toEqual(["here", "here"]);
	});

	test("a call or a hedge still waiting for a slot is not sent, and took no time", async () => {
		const evidence = new HedgeEvidence();
		// A clock that never reads the same twice.
		let tick = 0;
		const phase = new HedgePhase(() => Date.now() + tick++ / 1000, evidence);
		const limiter = new SiblingLimiter(undefined, 1);
		await Promise.all([phase.run(async () => 1), phase.run(async () => 1)]);
		const sent: string[] = [];
		const land: ((value: number) => void)[] = [];
		const send = (name: string) => () => {
			sent.push(name);
			return new Promise<number>((resolve) => land.push(resolve));
		};
		const calls = ["first", "second"].map((name) =>
			phase.run(send(name), (task) => limiter.run(task), { scheduleHedge: (task) => limiter.run(task, true) }),
		);
		// The first call's hedge and the second call, both behind the one slot.
		await pause(20);
		expect(limiter.queued).toBe(2);
		evidence.end();
		land[0]?.(7);
		expect(await calls[0]).toMatchObject({ ok: true, value: 7 });
		expect(await calls[1]).toMatchObject({ ok: false, ms: 0, hedge: null });
		expect(sent).toEqual(["first"]);
		expect(limiter.open).toBe(0);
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
			group.ask(async (publish) => {
				seen.ran += 1;
				await asked;
				for (const reply of replies) publish(reply);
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
		expect(mid.half.keys.over).toBe(true);
		expect(mid.whole.keys.over).toBe(false);
		const before = call({ arrives: never, connection: lost(3), arrivalMs: 1000 });
		expect(await before.ask()).toEqual({ calls: [] });
		expect(before.group.outcome).toBe("failed");
		expect(before.desk.size).toBe(0);
	});

	test("the connection lost with some siblings still to answer: the replies in hand are kept", async () => {
		const desk = new GroupDesk();
		const half = new GatherEvidence(11).half();
		const group = new GroupCall(desk, half, (id) => Promise.race([desk.serve(id), lost(3)]), 20);
		let more = (_: GroupedKeys) => {};
		const reply = await group.ask((publish) => {
			for (const entry of replies) publish(entry);
			more = publish;
			return never;
		});
		expect(reply).toEqual({ calls: replies });
		expect(group.outcome).toBe("failed");
		expect(half.keys.over).toBe(true);
		more({ partition: 8, ok: false, error: "late", timing: null });
		expect(reply.calls).toHaveLength(1);
	});

	test("a failure is heard at once, or on asking when it came first; an answer with the whole group", async () => {
		const desk = new GroupDesk();
		const group = new GroupCall(desk, new GatherEvidence(11).half(), (id) => desk.serve(id), 1000);
		const broken = (partition: number): GroupedKeys => ({ partition, ok: false, error: "x", timing: null });
		const entry = group.entries((publish) => {
			publish(broken(6));
			publish(broken(7));
			return never;
		});
		const six = entry(6);
		await pause(0);
		expect(await six).toEqual(broken(6));
		expect(await entry(7)).toEqual(broken(7));
		expect(group.outcome).toBe("pending");
		const eight = entry(8);
		group.close();
		expect(await eight).toBeUndefined();
		expect(await entry(9)).toBeUndefined();
	});

	test("answers are handed over in the order they came, whatever order they were asked for in", async () => {
		const desk = new GroupDesk();
		const half = new GatherEvidence(11).half();
		const group = new GroupCall(desk, half, (id) => desk.serve(id), 1000);
		const answer = (partition: number) => ({ partition, ok: true, reply: {}, timing: null }) as unknown as GroupedKeys;
		const entry = group.entries(async (publish) => {
			for (const p of [8, 7, 6]) publish(answer(p));
		});
		const order: number[] = [];
		await Promise.all([6, 7, 8].map((p) => entry(p).then((e) => order.push(e?.partition as number))));
		expect(order).toEqual([8, 7, 6]);
	});

	test("the gather ending first ends the group: no calls, no ticket, the call aborted, its half cut off", async () => {
		const { desk, group, seen, ask, half } = call({ arrives: never, connection: never, arrivalMs: 5 });
		const reply = ask();
		expect(desk.size).toBe(1);
		group.close();
		expect(desk.size).toBe(0);
		expect(seen.aborted).toBe(true);
		expect(half.keys.over).toBe(true);
		expect(await reply).toEqual({ calls: [] });
		expect(group.outcome).toBe("failed");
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
