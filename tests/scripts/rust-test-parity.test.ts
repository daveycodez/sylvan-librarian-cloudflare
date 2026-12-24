import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, compare, fastJobs, report, type Seen, seenBy } from "../../scripts/rust-test-parity";
import { markIgnored, parseListing } from "../../scripts/rust-test-recorder";

// The nightly workflow (rust-nightly.yml) compares ci.yml's fast test jobs with the whole Rust suite.
// These are the ways that comparison could say "the same" when it is not.

const seen = (name: string, over: Partial<Seen> = {}): Seen => ({
	package: "builder",
	target: "unittests src/lib.rs",
	name,
	ignored: false,
	job: "test builder 1",
	...over,
});
const full = ["a", "b", "c"].map((name) => seen(name, { job: "the full suite" }));

describe("compare", () => {
	test("the same tests over several jobs, in any order, are no difference", () => {
		expect(compare(full, [seen("c", { job: "test rest" }), seen("a"), seen("b")])).toEqual([]);
	});

	test("one test missing and another run twice are two differences, though the totals agree", () => {
		const fast = [seen("a"), seen("b"), seen("b", { job: "test rest" })];
		expect(fast.length).toBe(full.length);
		const differences = compare(full, fast);
		expect(differences.map((d) => d.kind)).toEqual(["extra", "missing"]);
		const text = report(differences);
		expect(text).toContain("builder | unittests src/lib.rs | c: 1 in the full suite, 0 in CI");
		expect(text).toContain("b: 1 in the full suite, 2 in CI (test builder 1, test rest)");
	});

	test("a test CI has and the full suite does not is an extra", () => {
		expect(compare(full, [...full, seen("d")]).map((d) => d.kind)).toEqual(["extra"]);
	});

	test("the same name in another target or package is another test", () => {
		const main = { target: "unittests src/main.rs" };
		const both = [seen("t"), seen("t", main)];
		expect(compare(both, both)).toEqual([]);
		expect(compare(both, [seen("t"), seen("t")]).map((d) => d.kind)).toEqual(["extra", "missing"]);
		expect(compare([seen("t")], [seen("t", { package: "engine" })]).map((d) => d.kind)).toEqual(["missing", "extra"]);
	});

	test("a test ignored on one side only is a difference", () => {
		const [difference] = compare([seen("a")], [seen("a", { ignored: true })]);
		expect(difference?.kind).toBe("ignored");
		expect(difference?.line).toContain("1 run and 0 ignored in the full suite, 0 run and 1 ignored in CI");
	});

	test("a test the full suite itself holds twice must be there twice", () => {
		expect(compare([seen("a"), seen("a")], [seen("a"), seen("a")])).toEqual([]);
		expect(compare([seen("a"), seen("a")], [seen("a")]).map((d) => d.kind)).toEqual(["missing"]);
	});
});

describe("the listing", () => {
	test("names come back whole, and only when they add up to the count", () => {
		expect(parseListing("m::a: test\nsrc/lib.rs - f (line 3): test\n\n2 tests, 0 benchmarks\n", "x")).toEqual([
			"m::a",
			"src/lib.rs - f (line 3)",
		]);
		expect(parseListing("0 tests, 0 benchmarks\n", "x")).toEqual([]);
		expect(() => parseListing("m::a: test\n\n2 tests, 0 benchmarks\n", "x")).toThrow("says 2 tests and names 1");
		expect(() => parseListing("m::a: test\n", "x")).toThrow("harness = false");
		expect(() => parseListing("", "x")).toThrow("harness = false");
		expect(() => parseListing("hello\n0 tests, 0 benchmarks\n", "x")).toThrow("not a line of a libtest listing");
	});

	test("ignored is marked by name, as many times as it is listed", () => {
		expect(markIgnored(["a", "b"], ["b"], "x")).toEqual([
			{ name: "a", ignored: false },
			{ name: "b", ignored: true },
		]);
		expect(() => markIgnored(["a"], ["z"], "x")).toThrow("ignored but not listed: z");
	});
});

describe("what one command ran", () => {
	const record = (unit: string, names: string[]) => ({
		kind: "binary" as const,
		package: "p",
		unit,
		tests: names.map((name) => ({ name, ignored: false })),
	});
	const lib = "     Running unittests src/lib.rs (target/release/deps/p-1111)\n";
	const main = "     Running unittests src/main.rs (target/release/deps/p-2222)\n";

	test("a library and a program of the same name are told apart by cargo's own line", () => {
		const both = seenBy("j", [record("p-1111", ["t"]), record("p-2222", ["t"])], lib + main);
		expect(both.map((t) => t.target)).toEqual(["unittests src/lib.rs", "unittests src/main.rs"]);
	});

	test("a binary cargo ran and nobody recorded is an error, not a target without tests", () => {
		expect(() => seenBy("j", [record("p-1111", ["t"])], lib + main)).toThrow("not recorded: binary p-2222");
		expect(() => seenBy("j", [record("p-1111", ["t"])], `${lib}   Doc-tests p\n`)).toThrow("not recorded: doctests p");
		expect(() => seenBy("j", [record("p-1111", ["t"])], "")).toThrow("not announced: binary p-1111");
	});

	test("a command that found no tests at all is an error", () => {
		expect(() => seenBy("j", [], "")).toThrow("j: no tests at all");
		expect(() => seenBy("j", [record("p-1111", [])], lib)).toThrow("j: no tests at all");
	});
});

describe("ci.yml", () => {
	const yml = readFileSync(join(import.meta.dir, "../../.github/workflows/ci.yml"), "utf-8");

	test("the real file still has the shape the nightly check reads", () => {
		const { env, jobs } = fastJobs(yml);
		expect(env.RUSTUP_TOOLCHAIN).toMatch(/^\d+\.\d+\.\d+$/);
		expect(jobs.length).toBeGreaterThan(0);
		for (const job of jobs) expect(job.name).toStartWith("test");
	});

	const rust = (over: string, entry = "{ name: test a, run: cargo test }") =>
		`jobs:\n  rust:\n    strategy: { matrix: { include: [${entry}] } }\n${over}`;
	const steps = `    steps: [{ run: "\${{ matrix.run }}" }]\n`;

	test("only the test entries are taken, with the job's env", () => {
		const entries = "{ name: clippy, run: lint }, { name: test a, run: cargo test -p a }";
		expect(fastJobs(rust(`    env: { A: "1" }\n${steps}`, entries))).toEqual({
			env: { A: "1" },
			jobs: [{ name: "test a", run: "cargo test -p a" }],
		});
	});

	test("a shape it would misread is refused", () => {
		expect(() => fastJobs("jobs: {}")).toThrow("no `rust` job");
		expect(() => fastJobs(rust(steps, "{ name: clippy, run: lint }"))).toThrow("no rust matrix entry is named");
		expect(() => fastJobs(rust(`    if: false\n${steps}`))).toThrow("the rust job has `if`");
		expect(() => fastJobs(rust(`    steps: [{ run: "\${{ matrix.run }} --lib" }]\n`))).toThrow("one plain step");
		expect(() => fastJobs(rust(`    steps: [{ run: "\${{ matrix.run }}", if: x }]\n`))).toThrow("one plain step");
		expect(() => fastJobs(rust(steps, "{ name: test a, run: cargo test, os: x }"))).toThrow("exactly `name` and `run`");
		expect(() => fastJobs(rust(steps, `{ name: test a, run: "cargo test \${{ x }}" }`))).toThrow("not plain text");
	});
});

// The whole path but the compiler: a stand-in for cargo that announces a binary and hands it to
// whatever runner it was given, as cargo does.
describe("collect", () => {
	const triple = "test-triple";
	const at = async (work: (dir: string) => Promise<void>) => {
		const dir = mkdtempSync(join(tmpdir(), "parity-test-"));
		try {
			const binary = join(dir, "it-abc");
			writeFileSync(
				binary,
				`#!/usr/bin/env bash
case " $* " in
  *" --skip slow "*) [[ " $* " == *" --ignored "* ]] && printf '0 tests, 0 benchmarks\\n' || printf 'fast: test\\n\\n1 test, 0 benchmarks\\n' ;;
  *" --ignored "*) printf 'slow: test\\n\\n1 test, 0 benchmarks\\n' ;;
  *) printf 'fast: test\\nslow: test\\n\\n2 tests, 0 benchmarks\\n' ;;
esac
`,
			);
			chmodSync(binary, 0o755);
			await work(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
	const run = (dir: string, command: string) =>
		collect("test it", command, { CARGO_PKG_NAME: "p", DIR: dir }, { triple, rustdoc: "/none" });
	const announce = `echo "     Running tests/it.rs (target/deps/it-abc)" >&2`;
	const binary = `$CARGO_TARGET_TEST_TRIPLE_RUNNER "$DIR/it-abc"`;

	test("lists the binary's tests, ignored ones marked, and honours the command's own filter", () =>
		at(async (dir) => {
			const it = { package: "p", target: "tests/it.rs", job: "test it" };
			expect(await run(dir, `${announce}; ${binary}`)).toEqual([
				{ ...it, name: "fast", ignored: false },
				{ ...it, name: "slow", ignored: true },
			]);
			expect((await run(dir, `${announce}; ${binary} --skip slow`)).map((t) => t.name)).toEqual(["fast"]);
		}));

	test("a command that fails, or whose binaries were not recorded, throws", () =>
		at(async (dir) => {
			await expect(run(dir, `${announce}; ${binary}; exit 3`)).rejects.toThrow("exit 3");
			await expect(run(dir, announce)).rejects.toThrow("not recorded: binary it-abc");
			await expect(run(dir, `${announce}; $CARGO_TARGET_TEST_TRIPLE_RUNNER false`)).rejects.toThrow("exit 1");
		}));
});
