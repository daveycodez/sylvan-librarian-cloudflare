// A nightly started by code of another archive format or content generation must not be finished by
// this one: its manifest would name the family by the format it recorded over archives the new wasm
// wrote in its own, or call drafts of the old generation the new one's. A deploy that imports a
// store fences such runs; one that finds its store already published, or a rollback, does not.

import { expect, test } from "bun:test";
import { join } from "node:path";

interface Resumed {
	recorded: string;
	after: string;
	armed: boolean;
	again: { skipped?: string; alreadyRunning?: boolean };
	released: boolean;
}

interface Results {
	code: string;
	same: Resumed;
	format: Resumed;
	generation: Resumed;
	unrecorded: Resumed;
	finished: { same: Resumed["again"]; older: Resumed["again"] };
	resets: Record<string, { calls: number; wrong: string[] }>;
}

test("a run that resumes under code building another store retires, and its dumps may be started over", async () => {
	const script = join(import.meta.dir, "../../scripts/import-harness/run-code-check.ts");
	const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
	const [out, err, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exit, err).toBe(0);
	const { code, same, finished, resets, ...others } = JSON.parse(out) as Results;

	expect(same.recorded).toBe(code);
	expect(same.after).toBe("running");
	expect(same.armed).toBe(true);
	expect(same.again.alreadyRunning).toBe(true);

	// A run that ENDED tried its dumps for this code's store, or for another's: only the first refuses
	// the tick that finds an older generation live (src/import-bulk-trigger.ts).
	expect(finished.same.skipped).toContain("already tried");
	expect(finished.older.skipped).toBeUndefined();
	expect(finished.older.alreadyRunning).toBeUndefined();

	// The object may be reset at any await. Whichever call a run's last alarm was in — retiring, done
	// or failed — the retried alarm must leave it ended: a `running` record under an idle phase is a
	// run no alarm, kick or release can end, and a start answers `alreadyRunning`.
	expect(Object.keys(resets)).toEqual(["retire", "done", "failed"]);
	for (const [ending, { calls, wrong }] of Object.entries(resets)) {
		expect(calls, ending).toBeGreaterThan(5);
		expect(wrong, ending).toEqual([]);
	}

	expect(Object.keys(others)).toEqual(["format", "generation", "unrecorded"]);
	for (const [what, run] of Object.entries(others)) {
		expect(run.after, what).toBe("superseded");
		expect(run.armed, what).toBe(false);
		// The pointer still names this coordinator, so its object is kept for the next run…
		expect(run.released, what).toBe(false);
		// …which the same dumps may start: nobody else is importing them.
		expect(run.again.skipped, what).toBeUndefined();
		expect(run.again.alreadyRunning, what).toBeUndefined();
	}
}, 30_000);
