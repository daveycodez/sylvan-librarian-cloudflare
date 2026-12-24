import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, compare, fastJobs, report, type Seen, seenBy } from "../../scripts/rust-test-parity";
import { checkArguments, markIgnored, parseListing, splitRustdocArguments } from "../../scripts/rust-test-recorder";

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
		expect(() => parseListing("a: test\n\n1 test, 0 benchmarks\nb: test\n", "x")).toThrow("without a count");
	});

	// rustdoc 1.97.1 on an edition-2024 crate: the doctests it merged, those it ran apart, timings.
	const MERGED = "s.rs - f (line 1): test\ns.rs - f (line 7): test\n\n2 tests, 0 benchmarks\n";
	const APART = "s.rs - f (line 10): test\n\n1 test, 0 benchmarks\n";
	const TIMINGS = "all doctests ran in 0.33s; merged doctests compilation took 0.14s\n";

	test("doctests may come in several lists and end in timings, each list still held to its count", () => {
		expect(parseListing(MERGED + APART + TIMINGS, "x", "doctests")).toEqual([
			"s.rs - f (line 1)",
			"s.rs - f (line 7)",
			"s.rs - f (line 10)",
		]);
		expect(parseListing(MERGED + TIMINGS, "x", "doctests").length).toBe(2);
		expect(() => parseListing(MERGED + APART.replace("1 test,", "2 tests,"), "x", "doctests")).toThrow("names 1");
		expect(() => parseListing(TIMINGS, "x", "doctests")).toThrow("without a count");
		expect(() => parseListing(MERGED + TIMINGS, "x")).toThrow("not a line of a libtest listing");
		expect(() => parseListing(MERGED + APART, "x")).toThrow("2 listings from one test binary");
	});

	test("an argument that changes what runs but not what is listed is refused", () => {
		checkArguments(["name", "--skip", "--odd-name", "--skip=b", "--exact", "--nocapture", "--test-threads=1"], "x");
		for (const arg of ["--bench", "--test", "--ignored", "--include-ignored", "--shuffle", "-q", "--format=json"]) {
			expect(() => checkArguments(["a", arg], "x")).toThrow(`what \`${arg}\` does`);
		}
	});

	test("rustdoc's arguments come apart, and cargo's runner is left out", () => {
		const args = ["--test", "--test-runtool", "/r", "--test-runtool-arg", "run", "--test-args", "--bench", "a.rs"];
		expect(splitRustdocArguments(args)).toEqual({ rustdoc: ["--test", "a.rs"], harness: ["--bench"] });
		expect(splitRustdocArguments(["--test-args=--skip x", "a.rs"])).toEqual({
			rustdoc: ["a.rs"],
			harness: ["--skip", "x"],
		});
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
		expect(both.map((t) => t.target)).toEqual(["unittests src/lib.rs (p-1111)", "unittests src/main.rs (p-2222)"]);
	});

	test("two programs built from one source file are two targets, whatever their hashes", () => {
		const unit = (name: string, hash: string) => `${name}-${hash.repeat(16)}`;
		const line = (u: string) => `     Running unittests src/main.rs (target/x/deps/${u})\n`;
		const ran = (...units: string[]) =>
			seenBy(
				"j",
				units.map((u) => record(u, ["same"])),
				units.map(line).join(""),
			);
		const both = ran(unit("one", "a"), unit("two", "b"));
		expect(compare(both, ran(unit("one", "c"), unit("two", "d")))).toEqual([]);
		expect(compare(both, ran(unit("one", "c"), unit("one", "c"))).map((d) => d.kind)).toEqual(["extra", "missing"]);
	});

	// rustc 1.97.1 on programs `one-two` and `one_two`, both from src/main.rs.
	test("two binaries cargo gives one name are refused, not counted as one target twice", () => {
		const units = ["one_two-58aa1c6744a09dc8", "one_two-02a565d8e7b83632"];
		const lines = units.map((u) => `     Running unittests src/main.rs (target/x/deps/${u})\n`).join("");
		const records = units.map((u) => record(u, ["same"]));
		expect(() => seenBy("j", records, lines)).toThrow("two targets of one name, or one built twice");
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
	const root = join(import.meta.dir, "../..");
	const real = readFileSync(join(root, ".github/workflows/ci.yml"), "utf-8");
	/** ci.yml in small: edits are tried here, so that rewording the real file breaks no test. */
	const yml = `name: ci
on:
  pull_request:
  push:
    branches: [main]
jobs:
  js:
    runs-on: ubuntu-latest
    steps:
      - run: bun run typecheck
  rust:
    name: rust (${"$"}{{ matrix.name }})
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        include:
          - name: clippy
            run: CLIPPY_FORCE=1 scripts/clippy.sh
          - name: test engine
            run: scripts/with-rust.sh cargo test --profile fast-native -p card_engine
          - name: test builder 1
            run: scripts/test-builder-part.sh 1 1 --profile fast-native
    env:
      RUSTUP_TOOLCHAIN: "1.97.1"
    steps:
      - uses: actions/checkout@v4
      - run: ${"$"}{{ matrix.run }}
`;
	/** That file with one edit, which has to have found its place. */
	const edited = (from: string, to: string) => {
		expect(yml.split(from).length).toBe(2);
		return yml.replace(from, () => to);
	};
	const RUST = "  rust:\n    name:";
	const MATRIX_STEP = "      - run: ${" + "{ matrix.run }}\n";
	const CLIPPY = "          - name: clippy\n";

	test("the real file still has the shape the nightly check reads", () => {
		const { env, jobs } = fastJobs(real);
		expect(env.RUSTUP_TOOLCHAIN).toMatch(/^\d+\.\d+\.\d+$/);
		expect(jobs.length).toBeGreaterThan(0);
		for (const job of jobs) expect(job.name).toStartWith("test");
		expect(jobs.map((job) => job.name)).not.toContain("clippy");
	});

	// A command is read off ci.yml; what the scripts behind it decide by themselves is not.
	test("the scripts behind the test jobs do not ask which event or runner they are on", () => {
		for (const script of ["scripts/with-rust.sh", "scripts/test-builder-part.sh"]) {
			expect(readFileSync(join(root, script), "utf-8")).not.toMatch(/\b(GITHUB|RUNNER)_[A-Z]|\$\{?CI\b/);
		}
	});

	test("cargo's own configuration names no runner or rustdoc for the recorder to hide", () => {
		expect(readFileSync(join(root, ".cargo/config.toml"), "utf-8")).not.toMatch(/^\s*[\w.-]*(runner|rustdoc)\s*=/m);
	});

	test("edits that select no other tests are accepted", () => {
		const { jobs } = fastJobs(yml);
		expect(jobs.map((job) => job.name)).toEqual(["test engine", "test builder 1"]);
		const same = (from: string, to: string) => expect(fastJobs(edited(from, to)).jobs).toEqual(jobs);
		same("\njobs:\n", "\nconcurrency: { group: x, cancel-in-progress: true }\njobs:\n");
		same("bun run typecheck", "bun run lint:types");
		same("bun run typecheck", "cargo --version && bun test tests");
		same("  js:\n", "  lint:\n");
	});

	// Each of these would leave the comparison equal while the jobs on GitHub ran something else.
	const engine = "scripts/with-rust.sh cargo test -p card_engine";
	const ENGINE = "scripts/with-rust.sh cargo test --profile fast-native -p card_engine";
	const cases: [string, string, string, string][] = [
		["a job that waits for one a pull request skips", RUST, `  rust:\n    needs: smoke\n    name:`, "has `needs`"],
		["a condition on the job", RUST, `  rust:\n    if: false\n    name:`, "has `if`"],
		["another runner", "    strategy:\n", "    container: x\n    strategy:\n", "has `container`"],
		["env for the whole workflow", "\njobs:\n", "\nenv: { RUSTFLAGS: x }\njobs:\n", "the workflow has `env`"],
		["a shell for the whole workflow", "\njobs:\n", "\ndefaults: { run: { shell: sh } }\njobs:\n", "has `defaults`"],
		["fewer pull requests", "  pull_request:\n", "  pull_request: { paths: [src] }\n", "every pull request"],
		["a second test step", MATRIX_STEP, `${MATRIX_STEP}      - run: ${engine}\n`, "step of another kind"],
		["the matrix command twice", MATRIX_STEP, MATRIX_STEP + MATRIX_STEP, "runs its matrix command 2 times"],
		["no matrix command", MATRIX_STEP, "", "runs its matrix command 0 times"],
		["a condition on the step", MATRIX_STEP, `${MATRIX_STEP}        if: false\n`, "has `if`"],
		[
			"a step allowed to fail",
			MATRIX_STEP,
			`${MATRIX_STEP}        continue-on-error: true\n`,
			"has `continue-on-error`",
		],
		[
			"tests under another name",
			CLIPPY,
			`          - name: engine again\n            run: ${engine}\n${CLIPPY}`,
			"may run tests",
		],
		[
			"tests behind a lint",
			"run: CLIPPY_FORCE=1 scripts/clippy.sh",
			`run: scripts/clippy.sh && ${engine}`,
			"may run tests",
		],
		["an excluded entry", "        include:\n", "        exclude: []\n        include:\n", "plain `include` list"],
		[
			"tests in another job",
			"      - run: bun run typecheck\n",
			`      - run: ${engine}\n`,
			"job `js` may run Rust tests",
		],
		["a command filled in by GitHub", `-p card_engine\n`, "-p ${" + "{ github.actor }}\n", "not plain text"],
		[
			"tests skipped on one event",
			`run: ${ENGINE}\n`,
			`run: |\n              if [[ "$GITHUB_EVENT_NAME" == pull_request ]]; then exit 0; fi\n              ${ENGINE}\n`,
			"not one plain test command",
		],
		[
			"a runner that runs nothing",
			"    env:\n",
			"    env:\n      CARGO_TARGET_X_RUNNER: x\n",
			"`CARGO_TARGET_X_RUNNER`",
		],
		["another rustdoc", "    env:\n", "    env:\n      RUSTDOC: x\n", "env has `RUSTDOC`"],
		[
			"a cargo subcommand filled in later",
			"bun run typecheck",
			"scripts/with-rust.sh cargo ${" + "{ matrix.command }} -p card_engine",
			"job `js` may run Rust tests",
		],
		["a variable in the command", "-p card_engine\n", "-p card_engine $EXTRA\n", "not one plain test command"],
		["a command before the tests", ENGINE, `true || ${ENGINE}`, "not one plain test command"],
		["a failure let through", ENGINE, `${ENGINE} || true`, "not one plain test command"],
		["a test entry that runs none", ENGINE, "scripts/with-rust.sh cargo build -p x", "not one plain test command"],
		[
			"tests in another job over two lines",
			"bun run typecheck",
			"|\n          cargo \\\n            test",
			"job `js` may",
		],
	];
	for (const [what, from, to, why] of cases) {
		test(`refused: ${what}`, () => {
			expect(() => fastJobs(edited(from, to))).toThrow(why);
		});
	}

	test("refused: no rust job, or no test entry in it", () => {
		expect(() => fastJobs("jobs: {}")).toThrow("no `rust` job");
		expect(() => fastJobs(yml.replaceAll("- name: test ", "- name: check "))).toThrow("may run tests");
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
			const it = { package: "p", target: "tests/it.rs (it-abc)", job: "test it" };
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
			await expect(run(dir, `${announce}; ${binary} --bench`)).rejects.toThrow("exit 1");
		}));
});
