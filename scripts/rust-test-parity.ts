/**
 * Do ci.yml's fast test jobs, together, run exactly the tests of the whole-workspace suite?
 *
 *   bun scripts/rust-test-parity.ts "scripts/with-rust.sh cargo test --release --workspace"
 *   bun scripts/rust-test-parity.ts --toolchain     the toolchain ci.yml pins, for the workflow
 *
 * ci.yml splits `cargo test --workspace` over several jobs, and nothing about a green run says the
 * split is still whole: a test no job selects does not fail, it is not there. So both sides are run
 * for real, the given command and every `test …` entry read out of ci.yml's own matrix, with cargo
 * handed a recorder (rust-test-recorder.ts) that lists each binary's tests instead of running them.
 *
 * Compared as a multiset of (package, target, test name, ignored or not), never as a total: one
 * test lost and another run twice is two differences here and none in a count.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestRecord } from "./rust-test-recorder";

const RECORDER = join(import.meta.dir, "rust-test-recorder.ts");
const CI_YML = join(import.meta.dir, "../.github/workflows/ci.yml");
const SHOWN = 100;

export type FastJobs = { env: Record<string, string>; jobs: { name: string; run: string }[] };
/** One test as one side of the comparison sees it; `job` is what selected it. */
export type Seen = { package: string; target: string; name: string; ignored: boolean; job: string };
export type Difference = { kind: "missing" | "extra" | "ignored"; line: string };

type Yaml = Record<string, unknown>;
const isMap = (value: unknown): value is Yaml => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The matrix commands this understands: one plain command, nothing for a shell to decide. An `if` on
 * the event would skip a job's tests on a pull request and still list them here at night.
 */
const PLAIN = "[\\w./=:,@+ -]+";
const RUNS_TESTS = [
	new RegExp(`^scripts/with-rust\\.sh cargo test( ${PLAIN})?$`),
	new RegExp(`^scripts/test-builder-part\\.sh ${PLAIN}$`),
];
const RUNS_NO_TESTS = [
	/^(CLIPPY_FORCE=1 )?scripts\/clippy\.sh$/,
	new RegExp(`^scripts/with-rust\\.sh cargo (build|check|clippy|rustc) ${PLAIN}$`),
];
/**
 * What a command that may run Rust tests has in it, for the jobs that are not the matrix. A `$` is a
 * subcommand this cannot see.
 */
const COULD_RUN_TESTS =
	/\b(cargo|wasm-pack|with-rust)\b[^;&|\n]*(\$|\b(test|t|nextest|bench|miri|llvm-cov|tarpaulin)\b)|\b(test-builder-part|gate)\b/;
/**
 * The job's env that means the same to cargo here as there. A test runner or a rustdoc of its own
 * would not: `collect` puts the recorder in their place, and lists tests that never ran.
 */
const KNOWN_ENV = /^(RUSTUP_TOOLCHAIN|RUSTFLAGS|RUST_BACKTRACE|CARGO_(PROFILE_\w+|INCREMENTAL|TERM_COLOR|BUILD_JOBS))$/;

/**
 * The matrix entries of ci.yml's `rust` job whose name starts with `test`, and the job's env.
 *
 * Everything here is a list of what is understood, and anything else is refused. A setting this did
 * not know could keep the jobs from running at all (`needs: smoke` skips them on every pull request)
 * or run tests a second time beside the matrix, and the comparison would still come out equal.
 * tests/scripts/rust-test-parity.test.ts reads the real file, so a refusal is red on the pull
 * request that causes it.
 */
export function fastJobs(yml: string): FastJobs {
	const refuse = (why: string): never => {
		throw new Error(`ci.yml: ${why}. scripts/rust-test-parity.ts reads the fast test jobs from there; teach it.`);
	};
	const only = (map: Yaml, known: string[], what: string) => {
		const other = Object.keys(map).filter((key) => !known.includes(key));
		if (other.length > 0) refuse(`${what} has \`${other.join("`, `")}\``);
	};
	const literal = (value: unknown, what: string): string => {
		if (typeof value !== "string" || value.trim() === "" || value.includes("${" + "{"))
			refuse(`${what} is not plain text`);
		return value as string;
	};

	const root = Bun.YAML.parse(yml);
	if (!isMap(root) || !isMap(root.jobs) || !isMap(root.jobs.rust)) return refuse("there is no `rust` job");
	only(root, ["name", "on", "jobs", "permissions", "concurrency", "run-name"], "the workflow");
	if (!Bun.deepEquals(root.on, { pull_request: null, push: { branches: ["main"] } })) {
		refuse("it does not run on exactly every pull request and every push to main");
	}

	const rust = root.jobs.rust;
	only(rust, ["name", "runs-on", "strategy", "env", "steps", "timeout-minutes"], "the rust job");
	if (rust["runs-on"] !== "ubuntu-latest") refuse("the rust job does not run on ubuntu-latest, where the nightly does");

	let matrixSteps = 0;
	for (const step of Array.isArray(rust.steps) ? rust.steps : []) {
		if (!isMap(step)) return refuse("a rust step is not a map");
		if (step.run === "${" + "{ matrix.run }}") {
			only(step, ["name", "run"], "the rust step that runs the matrix command");
			matrixSteps++;
		} else if (/^rustup toolchain install [^;&|`\n]*$/.test(String(step.run))) {
			only(step, ["name", "run"], "the rust step that installs the toolchain");
		} else if (/^actions\/checkout@/.test(String(step.uses))) {
			only(step, ["name", "uses"], "the rust job's checkout");
		} else if (/^actions\/cache@/.test(String(step.uses))) {
			only(step, ["name", "uses", "with"], "the rust job's cache");
		} else refuse(`the rust job has a step of another kind: ${JSON.stringify(step.run ?? step.uses)}`);
	}
	if (matrixSteps !== 1) refuse(`the rust job runs its matrix command ${matrixSteps} times`);

	const strategy = isMap(rust.strategy) ? rust.strategy : {};
	only(strategy, ["fail-fast", "matrix"], "the rust job's strategy");
	const matrix = strategy.matrix;
	if (!isMap(matrix) || Object.keys(matrix).join() !== "include" || !Array.isArray(matrix.include)) {
		return refuse("the rust job's matrix is not a plain `include` list");
	}
	const jobs: FastJobs["jobs"] = [];
	for (const entry of matrix.include as unknown[]) {
		if (!isMap(entry) || Object.keys(entry).sort().join() !== "name,run") {
			return refuse("a rust matrix entry is not exactly `name` and `run`");
		}
		const name = literal(entry.name, "a matrix name");
		const run = literal(entry.run, "a matrix command").trim();
		const isOneOf = (known: RegExp[]) => known.some((command) => command.test(run));
		if (/^test\b/.test(name)) {
			if (!isOneOf(RUNS_TESTS)) refuse(`matrix entry \`${name}\` is not one plain test command: ${run}`);
			jobs.push({ name, run });
		} else if (!isOneOf(RUNS_NO_TESTS)) {
			refuse(`matrix entry \`${name}\` is not named \`test …\` and its command may run tests: ${run}`);
		}
	}
	if (jobs.length === 0) refuse("no rust matrix entry is named `test …`");

	for (const [name, job] of Object.entries(root.jobs)) {
		if (name === "rust") continue;
		const steps = isMap(job) && Array.isArray(job.steps) ? job.steps.filter(isMap) : undefined;
		if (!steps) return refuse(`job \`${name}\` has no steps to read`);
		const suspect = steps.find((step) => COULD_RUN_TESTS.test(String(step.run ?? "").replaceAll("\\\n", " ")));
		if (suspect) refuse(`job \`${name}\` may run Rust tests beside the matrix: ${String(suspect.run).trim()}`);
	}

	const env = isMap(rust.env) ? rust.env : {};
	const unknown = Object.keys(env).filter((key) => !KNOWN_ENV.test(key));
	if (unknown.length > 0) refuse(`the rust job's env has \`${unknown.join("`, `")}\``);
	return {
		env: Object.fromEntries(Object.entries(env).map(([key, value]) => [key, literal(value, `env ${key}`)])),
		jobs,
	};
}

/**
 * The tests one command recorded, matched against the binaries cargo said it was running.
 *
 * A record alone cannot tell a library's unit tests from those of a program of the same name; cargo's
 * `Running unittests src/lib.rs (…/name-hash)` line can. Two programs built from one source file differ
 * only in the name before the hash, so a target is named by both. And a `Running` line without its
 * record is a binary the recorder never saw, which would otherwise read as tests that do not exist.
 */
export function seenBy(job: string, records: TestRecord[], cargoOutput: string): Seen[] {
	const targets = new Map<string, string>();
	const announced: string[] = [];
	for (const line of cargoOutput.split("\n")) {
		const running = /^\s*Running (.+) \((.+)\)\s*$/.exec(line);
		const doctests = /^\s*Doc-tests (\S+)\s*$/.exec(line);
		if (running?.[1] && running[2]) {
			const unit = running[2].split(/[\\/]/).pop() ?? "";
			targets.set(unit, running[1]);
			announced.push(`binary ${unit}`);
		} else if (doctests?.[1]) announced.push(`doctests ${doctests[1]}`);
	}
	const recorded = records.map((r) => `${r.kind} ${r.unit}`);
	if (announced.sort().join("\n") !== recorded.sort().join("\n")) {
		const lost = announced.filter((unit) => !recorded.includes(unit));
		const stray = recorded.filter((unit) => !announced.includes(unit));
		throw new Error(
			`${job}: cargo announced ${announced.length} test binaries and ${recorded.length} were recorded ` +
				`(not recorded: ${lost.join(", ") || "none"}; not announced: ${stray.join(", ") || "none"})`,
		);
	}
	// Two binaries under one identity could stand in for each other: cargo names the programs `a-b`
	// and `a_b` alike, and only the hash, which no two profiles share, would tell them apart.
	const units = new Map<string, string>();
	const seen = records.flatMap((r) => {
		const target =
			r.kind === "doctests"
				? `doctests of ${r.unit}`
				: `${targets.get(r.unit)} (${r.unit.replace(/-[0-9a-f]{16}$/, "")})`;
		const id = `${r.package} | ${target}`;
		const other = units.get(id) ?? r.unit;
		if (other !== r.unit) {
			throw new Error(`${job}: ${other} and ${r.unit} are both ${id}: two targets of one name, or one built twice`);
		}
		units.set(id, r.unit);
		return r.tests.map((test) => ({ package: r.package, target, ...test, job }));
	});
	if (seen.length === 0) throw new Error(`${job}: no tests at all, from ${records.length} test binaries`);
	return seen;
}

/** Every way the fast jobs' tests differ from the full suite's; empty when they are the same multiset. */
export function compare(full: Seen[], fast: Seen[]): Difference[] {
	type Tally = { full: [number, number]; fast: [number, number]; jobs: string[] };
	const tallies = new Map<string, Tally>();
	const count = (seen: Seen[], side: "full" | "fast") => {
		for (const test of seen) {
			const id = `${test.package} | ${test.target} | ${test.name}`;
			const tally = tallies.get(id) ?? { full: [0, 0], fast: [0, 0], jobs: [] };
			tally[side][test.ignored ? 1 : 0]++;
			if (side === "fast") tally.jobs.push(test.job);
			tallies.set(id, tally);
		}
	};
	count(full, "full");
	count(fast, "fast");
	const differences: Difference[] = [];
	for (const [id, { full: a, fast: b, jobs }] of [...tallies].sort(([x], [y]) => (x < y ? -1 : 1))) {
		if (a[0] === b[0] && a[1] === b[1]) continue;
		const was = a[0] + a[1];
		const is = b[0] + b[1];
		const by = jobs.length > 0 ? ` (${jobs.join(", ")})` : "";
		if (is < was) differences.push({ kind: "missing", line: `${id}: ${was} in the full suite, ${is} in CI${by}` });
		else if (is > was) differences.push({ kind: "extra", line: `${id}: ${was} in the full suite, ${is} in CI${by}` });
		else {
			const say = ([run, ignored]: [number, number]) => `${run} run and ${ignored} ignored`;
			differences.push({ kind: "ignored", line: `${id}: ${say(a)} in the full suite, ${say(b)} in CI${by}` });
		}
	}
	return differences;
}

const ADVICE: Record<Difference["kind"], string> = {
	missing: "no fast job runs these, so a pull request that breaks them is green. Select them in ci.yml's rust matrix",
	extra: "CI runs these more often than the full suite does. Two `test …` jobs in ci.yml select the same target",
	ignored: "ignored on one side only. Look for a cfg on profile or features around #[ignore]",
};

export function report(differences: Difference[]): string {
	const parts: string[] = [];
	for (const kind of ["missing", "extra", "ignored"] as const) {
		const lines = differences.filter((d) => d.kind === kind).map((d) => `  ${d.line}`);
		if (lines.length === 0) continue;
		parts.push(`${kind.toUpperCase()} (${lines.length}): ${ADVICE[kind]}.`, ...lines.slice(0, SHOWN));
		if (lines.length > SHOWN) parts.push(`  … and ${lines.length - SHOWN} more`);
	}
	return parts.join("\n");
}

export type Toolchain = { triple: string; rustdoc: string };

/** Run one command as a workflow step would, with cargo listing tests instead of running them. */
export async function collect(
	job: string,
	command: string,
	env: Record<string, string>,
	toolchain: Toolchain,
): Promise<Seen[]> {
	const dir = mkdtempSync(join(tmpdir(), "rust-tests-"));
	try {
		console.log(`==> ${job}: ${command}`);
		const child = Bun.spawn(["bash", "-e", "-c", command], {
			env: {
				...process.env,
				...env,
				CARGO_TERM_COLOR: "never",
				[`CARGO_TARGET_${toolchain.triple.toUpperCase().replaceAll("-", "_")}_RUNNER`]: `${RECORDER} run`,
				RUSTDOC: RECORDER,
				REAL_RUSTDOC: toolchain.rustdoc,
				RUST_TEST_RECORDS: dir,
			},
			stdout: "inherit",
			stderr: "pipe",
		});
		let output = "";
		const decoder = new TextDecoder();
		for await (const chunk of child.stderr) {
			process.stderr.write(chunk);
			output += decoder.decode(chunk, { stream: true });
		}
		const code = await child.exited;
		if (code !== 0) throw new Error(`${job}: exit ${code}, so its list of tests is incomplete`);
		const records = readdirSync(dir).map((file) => JSON.parse(readFileSync(join(dir, file), "utf-8")) as TestRecord);
		const seen = seenBy(job, records, output);
		console.log(`    ${seen.length} tests in ${records.length} binaries`);
		return seen;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function rustc(env: Record<string, string>, ...args: string[]): string {
	const child = Bun.spawnSync([join(import.meta.dir, "with-rust.sh"), "rustc", ...args], {
		env: { ...process.env, ...env },
		stderr: "inherit",
	});
	if (child.exitCode !== 0) throw new Error(`rustc ${args.join(" ")}: exit ${child.exitCode}`);
	return child.stdout.toString().trim();
}

async function main(args: string[]): Promise<void> {
	const { env, jobs } = fastJobs(readFileSync(CI_YML, "utf-8"));
	const pinned = env.RUSTUP_TOOLCHAIN;
	if (!pinned) throw new Error("ci.yml: the rust job pins no RUSTUP_TOOLCHAIN");
	if (args[0] === "--toolchain") return console.log(pinned);
	const full = args[0];
	if (!full || args.length !== 1) throw new Error('usage: rust-test-parity.ts "<full test command>" | --toolchain');

	const pin = { RUSTUP_TOOLCHAIN: pinned };
	const triple = /^host: (\S+)$/m.exec(rustc(pin, "-vV"))?.[1];
	if (!triple) throw new Error("rustc -vV names no host");
	const toolchain = { triple, rustdoc: join(rustc(pin, "--print", "sysroot"), "bin/rustdoc") };

	const whole = await collect("the full suite", full, pin, toolchain);
	const fast: Seen[] = [];
	// One after another: they share a target directory, and with it most of the compiling.
	for (const job of jobs) fast.push(...(await collect(job.name, job.run, env, toolchain)));

	const differences = compare(whole, fast);
	if (differences.length > 0) {
		console.log(`\n${report(differences)}\n`);
		throw new Error(`ci.yml's fast test jobs and the full suite differ in ${differences.length} tests, listed above`);
	}
	const ignored = whole.filter((test) => test.ignored).length;
	console.log(
		`\nThe ${jobs.length} fast jobs hold exactly the full suite's ${whole.length} tests (${ignored} of them ignored).`,
	);
}

if (import.meta.main) {
	try {
		await main(process.argv.slice(2));
	} catch (error) {
		console.error(`::error::rust-test-parity: ${error instanceof Error ? error.message : error}`);
		process.exit(1);
	}
}
