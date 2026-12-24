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
const { ARCHIVE_FORMAT_VERSION, STORE_CONTENT_GENERATION } = await import("../../src/engine/store-kv");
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
};
log(JSON.stringify(results));
process.exit(0);
