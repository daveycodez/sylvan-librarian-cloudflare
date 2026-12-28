// The weekly colo-table check warns about a few changed locations, and fails on many, on a table the
// generator did not write, or on a list it cannot trust (scripts/colo-table.ts, gen-colo-table.ts).

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	COLO_DRIFT_LIMIT,
	type ColoRow,
	coloDrift,
	coloRows,
	coloTable,
	isGenerated,
	REGION_CODES,
} from "../../scripts/colo-table";

const table = readFileSync(join(import.meta.dir, "../../src/engine/colos.gen.ts"), "utf-8");
const rows = coloRows(table);
const codes = rows.map((r) => r.iata);
const without = (n: number) => coloTable(rows.slice(n));

describe("coloDrift", () => {
	test("the same table has not drifted", () => {
		expect(rows.length).toBeGreaterThan(300);
		expect(coloDrift(table, table)).toEqual({ added: [], removed: [], changed: [], fails: false });
	});

	test("locations added or removed are named, and only a warning below the limit", () => {
		const few = codes.slice(0, COLO_DRIFT_LIMIT - 1);
		expect(coloDrift(without(few.length), table)).toEqual({ added: few, removed: [], changed: [], fails: false });
		expect(coloDrift(table, without(few.length))).toEqual({ added: [], removed: few, changed: [], fails: false });
	});

	test("the limit itself fails, in either direction", () => {
		expect(coloDrift(without(COLO_DRIFT_LIMIT), table).fails).toBe(true);
		expect(coloDrift(table, without(COLO_DRIFT_LIMIT)).fails).toBe(true);
	});

	test("a location that moved counts as changed", () => {
		const moved = coloTable(rows.map((r) => (r.iata === "AMS" ? { ...r, lat: r.lat + 1 } : r)));
		expect(coloDrift(table, moved)).toEqual({ added: [], removed: [], changed: ["AMS"], fails: false });
	});
});

describe("isGenerated", () => {
	test("the committed table, and an older or newer one", () => {
		for (const t of [table, without(3), without(COLO_DRIFT_LIMIT)]) expect(isGenerated(t)).toBe(true);
	});

	const aae = `${table.split("\n").find((l) => l.startsWith("\tAAE: "))}\n`;
	const count = `// ${rows.length} Cloudflare locations`;
	const edits: Record<string, string> = {
		"a comment on a row": table.replace(aae, aae.replace("\n", " // edited\n")),
		"a number written another way": table.replace(aae, aae.replace("36.82", "36.820")),
		"a coordinate that is not rounded": table.replace(aae, aae.replace("36.82", "36.821")),
		"a region code that does not exist": table.replace(aae, aae.replace('"AF"', '"ZZ"')),
		"a wrong count": table.replace(count, "// 5 Cloudflare locations"),
		"a repeated row, counted": table
			.replace(aae, aae + aae)
			.replace(count, `// ${rows.length + 1} Cloudflare locations`),
		"a row out of order": table.replace(aae, "").replace("\n};", `\n${aae}};`),
		"text after the table": `${table}// by hand\n`,
	};
	for (const [what, edited] of Object.entries(edits)) {
		test(`not ${what}`, () => {
			expect(edited).not.toBe(table);
			expect(isGenerated(edited)).toBe(false);
		});
	}
});

describe("gen-colo-table.ts --check", () => {
	/** The script's exit code and output when Cloudflare's endpoint answers with `list`. */
	function check(list: readonly ColoRow[]): { code: number; out: string } {
		const names = Object.fromEntries(Object.entries(REGION_CODES).map(([name, code]) => [code, name]));
		const body = JSON.stringify(list.map((r) => ({ ...r, cca2: r.country, region: names[r.region] })));
		const script = join(import.meta.dir, "../../scripts/gen-colo-table.ts");
		const run = Bun.spawnSync([
			process.execPath,
			"-e",
			`globalThis.fetch = async () => new Response(${JSON.stringify(body)});
			process.argv.push("--check");
			await import(${JSON.stringify(script)});`,
		]);
		return { code: run.exitCode, out: `${run.stdout}${run.stderr}` };
	}

	test("passes on the same list, and warns on a few changes", () => {
		expect(check(rows)).toEqual({ code: 0, out: `colo table current (${rows.length} locations)\n` });
		const { code, out } = check(rows.slice(3));
		expect(code).toBe(0);
		expect(out).toStartWith(`::warning::the colo table is 3 location(s) behind`);
		expect(out).toContain(`removed ${codes.slice(0, 3).join(", ")}`);
	});

	test("fails at the limit", () => {
		const { code, out } = check(rows.slice(COLO_DRIFT_LIMIT));
		expect(code).toBe(1);
		expect(out).toStartWith("::error::");
	});

	test("fails on a list that repeats a location, even with other coordinates", () => {
		const first = rows[0] as ColoRow;
		for (const copy of [first, { ...first, lat: first.lat + 1 }]) {
			const { code, out } = check([copy, ...rows]);
			expect(code).toBe(1);
			expect(out).toContain("repeats a location");
		}
	});
});
