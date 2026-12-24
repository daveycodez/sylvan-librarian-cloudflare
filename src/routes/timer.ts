// Port of api/utils/timer.py Timer: hierarchical span timing whose
// get_timings() tree feeds the search envelope's inner_timings/outer_timings.
// Note that Workers freeze the clock during synchronous execution, so spans
// around synchronous work routinely measure 0 ms; the clock moves across I/O,
// which only timeAsync() keeps a span open for. Frequency (count/duration) is
// reported as 0 for a 0 ms span rather than dividing by zero (Python never hits
// this because time.monotonic() always advances there).

interface TimingNode {
	_children?: Record<string, TimingNode>;
	_meta?: Record<string, number>;
}

function roundPy(value: number, digits: number): number {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}

export class Timer {
	private timingsDict: TimingNode = {};
	private ptrs: TimingNode[] = [this.timingsDict];

	/**
	 * Equivalent of `with timer(name):` around a synchronous block. The span closes when `fn`
	 * returns, so a callback that returns a promise belongs in timeAsync().
	 */
	time<T>(name: string, fn: () => T): T {
		const end = this.begin(name);
		try {
			return fn();
		} finally {
			end();
		}
	}

	/**
	 * `with timer(name):` around an awaited block: the span stays open until the promise settles,
	 * either way. Await it before opening the next span — nesting is one stack per Timer, so spans
	 * that overlap without one enclosing the other would be filed under the wrong parent.
	 */
	async timeAsync<T>(name: string, fn: () => Promise<T>): Promise<T> {
		const end = this.begin(name);
		try {
			return await fn();
		} finally {
			end();
		}
	}

	/** Open a span under the current one; the returned function records and closes it. */
	private begin(name: string): () => void {
		const parent = this.ptrs[this.ptrs.length - 1] as TimingNode;
		if (!parent._children) {
			parent._children = {};
		}
		const children = parent._children;
		if (!children[name]) {
			children[name] = {};
		}
		const node = children[name];
		this.ptrs.push(node);
		const start = performance.now();
		return () => {
			const duration = (performance.now() - start) / 1000; // seconds, like time.monotonic() deltas
			if (!node._meta) {
				node._meta = {};
			}
			const meta = node._meta;
			const count = (meta.count ?? 0) + 1;
			const total = duration + (meta.duration ?? 0);
			meta.count = count;
			meta.duration = total;
			meta.duration_ms = total * 1000;
			meta.frequency = total > 0 ? count / total : 0;
			this.ptrs.pop();
		};
	}

	/** Nested timing tree with rounded _meta values, keyed like upstream get_timings(). */
	getTimings(): Record<string, TimingNode> {
		const clone = structuredClone(this.timingsDict);
		const recurseRound = (node: TimingNode): void => {
			if (node._meta) {
				for (const [k, v] of Object.entries(node._meta)) {
					node._meta[k] = roundPy(v, 3);
				}
			}
			for (const child of Object.values(node._children ?? {})) {
				recurseRound(child);
			}
		};
		recurseRound(clone);
		return clone._children ?? {};
	}
}
