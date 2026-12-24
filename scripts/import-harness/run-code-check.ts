// A run that resumes under code building another store retires — the real coordinator, a few alarms.
//
//   bun scripts/import-harness/run-code-check.ts
//
// No dumps and no corpus: the fence is read before an alarm does anything, so a run stopped in its
// first phase is enough. tests/import/run-code.test.ts runs this in a process of its own (the shims
// replace modules for the whole process); failover.ts's scenario 11 is the same thing mid-upload.

import "./shims";
import { FakeKV, MeteredStorage } from "./storage";

const { ImportCoordinator } = await import("../../src/import-coordinator");
const { ARCHIVE_FORMAT_VERSION, PUBLISHING_KEY, STORE_CONTENT_GENERATION } = await import("../../src/engine/store-kv");
const { encodeUploadLease } = await import("../../src/engine/kv-retention");
const { LEGACY_COORDINATOR_NAME } = await import("../../src/import-watchdog");
const { BULK_REFRESH_REASON } = await import("../../src/import-bulk-trigger");

type Coordinator = { fetch(request: Request): Promise<Response>; alarm(): Promise<void> };

const BULK_MS = Date.now();

/** Start a run, change what it recorded about its code, deliver one alarm, and ask for it again. */
async function resume(change: (storage: MeteredStorage) => void) {
	const kv = new FakeKV();
	const storage = new MeteredStorage();
	const ctx = { storage, abort: (why?: string) => Promise.reject(new Error(`ctx.abort: ${why}`)) };
	const env = { STORE_KV: kv, SCRYFALL_API_URL: "http://127.0.0.1:9" };
	const coordinator = new (ImportCoordinator as unknown as new (c: unknown, e: unknown) => Coordinator)(ctx, env);
	const start = async () => {
		const params = new URLSearchParams({ reason: BULK_REFRESH_REASON, bulk: String(BULK_MS) });
		const response = await coordinator.fetch(new Request(`https://coordinator/start-import?${params}`));
		return (await response.json()) as { skipped?: string; alreadyRunning?: boolean };
	};
	const state = async () => {
		const response = await coordinator.fetch(new Request("https://coordinator/status"));
		return ((await response.json()) as { state: string }).state;
	};
	await start();
	const recorded = storage.db.query("SELECT value FROM meta WHERE key = 'run_code'").all() as { value: string }[];
	change(storage);
	// Its "reset" purge, or the retire that replaces it: one alarm each, on an empty object.
	await storage.deleteAlarm();
	await coordinator.alarm();
	const after = await state();
	const armed = (await storage.getAlarm()) !== null;
	const again = await start();
	return { recorded: recorded[0]?.value, after, armed, again, released: storage.deleteAllCalls > 0 };
}

/** A run that ENDED under `code`, asked for the same dumps again: what the start answers. */
async function finishedUnder(code: string) {
	const storage = new MeteredStorage();
	const ctx = { storage, abort: (why?: string) => Promise.reject(new Error(`ctx.abort: ${why}`)) };
	const env = { STORE_KV: new FakeKV(), SCRYFALL_API_URL: "http://127.0.0.1:9" };
	const coordinator = new (ImportCoordinator as unknown as new (c: unknown, e: unknown) => Coordinator)(ctx, env);
	const params = new URLSearchParams({ reason: BULK_REFRESH_REASON, bulk: String(BULK_MS) });
	const start = async () => {
		const response = await coordinator.fetch(new Request(`https://coordinator/start-import?${params}`));
		return (await response.json()) as { skipped?: string; alreadyRunning?: boolean };
	};
	await start();
	setCode(code)(storage);
	await storage.put("run", { state: "done", startedAt: new Date().toISOString() });
	return start();
}

/** Every asynchronous call an alarm makes that the object can be reset during. */
const CALLS = {
	kv: ["get", "put", "delete", "list"],
	storage: ["get", "put", "delete", "setAlarm", "getAlarm", "deleteAlarm"],
} as const;

/**
 * An alarm that ends a run, reset at its n-th storage or KV call: `before` the call takes effect, or
 * `after`. A new instance over the same storage then gets the platform's retry of that alarm. Returns
 * null when the alarm makes no n-th call, else what is left.
 */
async function resetAt(n: number, when: "before" | "after", arrange: (s: MeteredStorage, kv: FakeKV) => Promise<void>) {
	const kv = new FakeKV();
	const storage = new MeteredStorage();
	const ctx = {
		storage,
		exports: { default: { purgeCache: async () => ({ success: true, errors: [] }) } },
		abort: (why?: string) => Promise.reject(new Error(`ctx.abort: ${why}`)),
	};
	const env = { STORE_KV: kv, SCRYFALL_API_URL: "http://127.0.0.1:9" };
	const instance = () => new (ImportCoordinator as unknown as new (c: unknown, e: unknown) => Coordinator)(ctx, env);
	const first = instance();
	await first.fetch(new Request("https://coordinator/start-import?reason=cron"));
	await arrange(storage, kv);
	await storage.deleteAlarm();

	let calls = 0;
	let reset = () => {};
	const stopped = new Promise<"reset">((resolve) => {
		reset = () => resolve("reset");
	});
	const restore: (() => void)[] = [];
	for (const [target, names] of [
		[kv, CALLS.kv],
		[storage, CALLS.storage],
	] as const) {
		const methods = target as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
		for (const name of names) {
			const real = methods[name];
			if (!real) throw new Error(`the harness has no ${name} to interrupt`);
			methods[name] = async (...args) => {
				if (calls++ !== n) return real.apply(target, args);
				if (when === "after") await real.apply(target, args);
				reset();
				return new Promise(() => {}); // this instance never hears back
			};
			restore.push(() => {
				methods[name] = real;
			});
		}
	}
	const ended = await Promise.race([first.alarm().then(() => "finished" as const), stopped]);
	for (const undo of restore) undo();
	if (ended === "finished") return null;

	const second = instance();
	await second.alarm();
	const status = await second.fetch(new Request("https://coordinator/status"));
	const start = await second.fetch(new Request("https://coordinator/start-import?reason=manual"));
	return {
		state: ((await status.json()) as { state: string }).state,
		stuck: ((await start.json()) as { alreadyRunning?: boolean }).alreadyRunning === true,
	};
}

/** `resetAt` for every call the alarm makes, both ways: how many there were, and the runs that did not end. */
async function resetEverywhere(state: string, arrange: (s: MeteredStorage, kv: FakeKV) => Promise<void>) {
	const wrong: string[] = [];
	let calls = 0;
	for (const when of ["before", "after"] as const) {
		for (let n = 0; ; n++) {
			const left = await resetAt(n, when, arrange);
			if (!left) {
				calls = n;
				break;
			}
			if (left.state !== state || left.stuck) wrong.push(`${when} call ${n}: ${JSON.stringify(left)}`);
		}
	}
	return { calls, wrong };
}

const setMeta = (s: MeteredStorage, key: string, value: string) =>
	s.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [key, value]);
/** Mid-upload: a family stamped, and its lease held. */
const uploading = async (s: MeteredStorage, kv: FakeKV) => {
	setMeta(s, "built_at", "1700000000");
	await kv.put(PUBLISHING_KEY, encodeUploadLease({ built_at: "1700000000", owner: LEGACY_COORDINATOR_NAME, epoch: 0 }));
};

const setCode = (code: string) => (s: MeteredStorage) => {
	s.db.run("UPDATE meta SET value = ? WHERE key = 'run_code'", [code]);
};

const log = console.log;
console.log = console.warn = () => {};
const results = {
	code: `${ARCHIVE_FORMAT_VERSION}/${STORE_CONTENT_GENERATION}`,
	same: await resume(() => {}),
	format: await resume(setCode(`${ARCHIVE_FORMAT_VERSION - 1}/${STORE_CONTENT_GENERATION}`)),
	generation: await resume(setCode(`${ARCHIVE_FORMAT_VERSION}/${STORE_CONTENT_GENERATION - 1}`)),
	unrecorded: await resume((s) => s.db.run("DELETE FROM meta WHERE key = 'run_code'")),
	finished: {
		same: await finishedUnder(`${ARCHIVE_FORMAT_VERSION}/${STORE_CONTENT_GENERATION}`),
		older: await finishedUnder(`${ARCHIVE_FORMAT_VERSION}/${STORE_CONTENT_GENERATION - 1}`),
	},
	resets: {
		retire: await resetEverywhere("superseded", async (s, kv) => {
			s.db.run("DELETE FROM meta WHERE key = 'run_code'");
			await uploading(s, kv);
		}),
		// The last edge-cache purge, which ends a run that published.
		done: await resetEverywhere("done", async (s) => {
			setMeta(s, "phase", "purge");
			setMeta(s, "purge_scope", "");
			setMeta(s, "purges_done", "99");
		}),
		// A purge with no kinds is a fatal error, which ends the run at once.
		failed: await resetEverywhere("failed", async (s, kv) => {
			setMeta(s, "purge_scope", "blobs");
			setMeta(s, "purge_table", "stage_blobs");
			await uploading(s, kv);
		}),
	},
};
log(JSON.stringify(results));
process.exit(0);
