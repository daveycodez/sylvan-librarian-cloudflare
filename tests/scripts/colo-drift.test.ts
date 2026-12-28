// The weekly colo-table check warns about a few changed locations and fails on many, or on a table
// the generator did not write (scripts/colo-drift.ts).

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COLO_DRIFT_LIMIT, coloDrift } from "../../scripts/colo-drift";

const table = readFileSync(join(import.meta.dir, "../../src/engine/colos.gen.ts"), "utf-8");
const codes = [...table.matchAll(/^\t(\w+): /gm)].map((m) => m[1] as string);

/** The table as generated when Cloudflare lists all but `n` of today's locations. */
function without(n: number): string {
	const gone = new Set(codes.slice(0, n));
	return table
		.split("\n")
		.filter((line) => !gone.has(/^\t(\w+): /.exec(line)?.[1] ?? ""))
		.join("\n")
		.replace(`// ${codes.length} Cloudflare`, `// ${codes.length - n} Cloudflare`);
}

describe("coloDrift", () => {
	test("the same table has not drifted", () => {
		expect(codes.length).toBeGreaterThan(300);
		expect(coloDrift(table, table)).toEqual({ added: [], removed: [], changed: [], edited: false, fails: false });
	});

	test("locations added or removed are named, and only a warning below the limit", () => {
		const few = codes.slice(0, COLO_DRIFT_LIMIT - 1);
		expect(coloDrift(without(few.length), table)).toMatchObject({
			added: few,
			removed: [],
			edited: false,
			fails: false,
		});
		expect(coloDrift(table, without(few.length))).toMatchObject({
			added: [],
			removed: few,
			edited: false,
			fails: false,
		});
	});

	test("the limit itself fails, in either direction", () => {
		expect(coloDrift(without(COLO_DRIFT_LIMIT), table).fails).toBe(true);
		expect(coloDrift(table, without(COLO_DRIFT_LIMIT)).fails).toBe(true);
	});

	test("a location that moved region counts as changed", () => {
		const moved = table.replace(/^(\tAMS: .*)"EU"\],$/m, '$1"AF"],');
		expect(coloDrift(table, moved)).toMatchObject({
			added: [],
			removed: [],
			changed: ["AMS"],
			edited: false,
			fails: false,
		});
	});

	test("a difference Cloudflare's list does not explain fails", () => {
		expect(coloDrift(`${table}// by hand\n`, table)).toMatchObject({ edited: true, fails: true });
		expect(coloDrift(table.replace(/^\/\/ \d+ /m, "// 5 "), table)).toMatchObject({ edited: true, fails: true });
	});
});
