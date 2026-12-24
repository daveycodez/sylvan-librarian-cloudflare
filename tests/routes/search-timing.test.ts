// The search envelope's timings cover the time spent WAITING for the engine.
//
// `engine_query` was timed with the synchronous Timer.time(), whose span closed as soon as the
// engine call returned its promise, so production reported 0 ms for every search. The clock here is
// a fake that moves only while the engine is being awaited: a span that closes early reads exactly
// 0, and one that waits reads exactly WAIT_MS.

import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import {
	type EngineSearchOptions,
	type EngineSerializedResult,
	EngineUnavailableError,
	type ResultShape,
} from "../../src/engine/types";
import type { RouteContext } from "../../src/routes/registry";
import {
	EngineQueryError,
	type RunSearchOptions,
	runSearchParts,
	runSearchPartsAtAddress,
	type SearchParts,
} from "../../src/routes/search";
import { Timer } from "../../src/routes/timer";
import { FakeEngine, json, makeCtx, testDispatch, useFakeParser } from "./harness";

const WAIT_MS = 125;
const WAITED = { count: 1, duration: 0.125, duration_ms: WAIT_MS, frequency: 8 };
const INSTANT = { count: 1, duration: 0, duration_ms: 0, frequency: 0 };

useFakeParser();

let now = 0;
let clock: Mock<typeof performance.now>;
beforeEach(() => {
	now = 1000;
	clock = spyOn(performance, "now").mockImplementation(() => now);
});
afterEach(() => {
	clock.mockRestore();
});

/** I/O: the clock moves after the caller has been handed its promise, never before. */
async function wait(ms: number): Promise<void> {
	await Promise.resolve();
	now += ms;
}

/** Answers, or fails with `searchError`, WAIT_MS after it is asked. */
class WaitingEngine extends FakeEngine {
	override async searchCardsAsJson(opts: EngineSearchOptions, shape: ResultShape): Promise<EngineSerializedResult> {
		await wait(WAIT_MS);
		return super.searchCardsAsJson(opts, shape);
	}

	async searchCardsAtAddress(opts: EngineSearchOptions, shape: ResultShape): Promise<EngineSerializedResult> {
		return this.searchCardsAsJson(opts, shape);
	}
}

const OPTS: RunSearchOptions = {
	query: "elf",
	unique: "card",
	prefer: "default",
	orderby: "name",
	direction: "asc",
};

const PATHS: {
	name: string;
	run: (ctx: RouteContext) => Promise<SearchParts | null>;
	timings: Record<string, unknown>;
}[] = [
	{
		name: "runSearchParts",
		run: (ctx) => runSearchParts(ctx, OPTS, "rows"),
		timings: { parse: { _meta: INSTANT }, engine_query: { _meta: WAITED }, engine_collect: { _meta: INSTANT } },
	},
	{
		name: "runSearchPartsAtAddress",
		run: (ctx) => runSearchPartsAtAddress(ctx, OPTS, "rows", "sn:m19/314"),
		timings: { parse: { _meta: INSTANT }, engine_query: { _meta: WAITED } },
	},
];

for (const path of PATHS) {
	describe(path.name, () => {
		test("engine_query covers the wait, in both timing trees, and the spans around it do not", async () => {
			const parts = await path.run(makeCtx({ engine: new WaitingEngine() }));
			const body = JSON.parse(`{"cards":[]${parts?.tail}`);
			expect(body.inner_timings).toEqual(path.timings);
			expect(body.outer_timings).toEqual(path.timings);
			expect(Object.keys(body.inner_timings)).toEqual(Object.keys(path.timings));
		});

		test("an engine failure keeps its error and closes the span at the time it failed", async () => {
			const timeAsync = spyOn(Timer.prototype, "timeAsync");
			try {
				const crash = new Error("engine crashed");
				const unavailable = new EngineUnavailableError("not loaded");
				for (const failure of [crash, unavailable]) {
					timeAsync.mockClear();
					const engine = new WaitingEngine();
					engine.searchError = failure;
					const thrown = await path.run(makeCtx({ engine })).then(
						() => null,
						(err: unknown) => err,
					);
					if (failure === crash) {
						expect(thrown).toBeInstanceOf(EngineQueryError);
						expect((thrown as EngineQueryError).cause).toBe(crash);
					} else {
						expect(thrown).toBe(unavailable);
					}

					expect(timeAsync).toHaveBeenCalledTimes(1);
					const timer = timeAsync.mock.contexts[0] as Timer;
					// Lands beside engine_query rather than inside it only if the failed span was closed.
					timer.time("after", () => {});
					expect(timer.getTimings()).toEqual({
						parse: { _meta: INSTANT },
						engine_query: { _meta: WAITED },
						after: { _meta: INSTANT },
					});
				}
			} finally {
				timeAsync.mockRestore();
			}
		});
	});
}

test("GET /search reports the wait", async () => {
	const body = await json(await testDispatch(makeCtx({ engine: new WaitingEngine() }), "/search?q=elf"));
	expect(body.inner_timings).toEqual(PATHS[0]?.timings);
	expect(body.outer_timings).toEqual(PATHS[0]?.timings);
});

describe("Timer", () => {
	test("sync and async spans nest, accumulate and measure alike", async () => {
		const timer = new Timer();
		const answer = await timer.timeAsync("outer", async () => {
			await wait(100);
			for (let i = 0; i < 2; i++) await timer.timeAsync("inner", () => wait(50));
			return timer.time("sync", () => {
				now += 50;
				return 42;
			});
		});
		expect(answer).toBe(42);
		expect(timer.getTimings()).toEqual({
			outer: {
				_meta: { count: 1, duration: 0.25, duration_ms: 250, frequency: 4 },
				_children: {
					inner: { _meta: { count: 2, duration: 0.1, duration_ms: 100, frequency: 20 } },
					sync: { _meta: { count: 1, duration: 0.05, duration_ms: 50, frequency: 20 } },
				},
			},
		});
	});

	test("a span closes once however its block fails, and later spans keep their place", async () => {
		const timer = new Timer();
		const failure = new Error("failed");
		const fail = (): never => {
			throw failure;
		};
		await timer.timeAsync("outer", async () => {
			await expect(timer.timeAsync("rejects", () => wait(WAIT_MS).then(fail))).rejects.toBe(failure);
			await expect(timer.timeAsync("throws", fail)).rejects.toBe(failure);
			expect(() => timer.time("sync", fail)).toThrow(failure);
			timer.time("child", () => {});
		});
		timer.time("sibling", () => {});
		expect(timer.getTimings()).toEqual({
			outer: {
				_meta: WAITED,
				_children: {
					rejects: { _meta: WAITED },
					throws: { _meta: INSTANT },
					sync: { _meta: INSTANT },
					child: { _meta: INSTANT },
				},
			},
			sibling: { _meta: INSTANT },
		});
	});
});
