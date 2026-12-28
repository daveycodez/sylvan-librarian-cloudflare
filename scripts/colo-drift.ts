// How far the committed colo table (src/engine/colos.gen.ts) is from the one generated today — the
// weekly check's verdict, `bun scripts/gen-colo-table.ts --check`.
//
// Seven locations came or went between 2026-09-25 and 2026-12-28, and a colo the table does not know
// is still routed, by the client's continent (region.ts regionHint). Failing on the first of them
// turned the workflow red every week from 2026-10-05, which would have hidden a new Durable Object
// region. So a few are a warning, and the check fails once there are enough to be worth a refresh.

/** Locations added, removed or changed at which the check fails instead of warning. */
export const COLO_DRIFT_LIMIT = 10;

export interface ColoDrift {
	added: string[];
	removed: string[];
	/** In both tables, with different coordinates, country or region. */
	changed: string[];
	/** The committed file is not one the generator writes, for any list of locations: see `written`. */
	edited: boolean;
	fails: boolean;
}

/** A row exactly as gen-colo-table.ts writes it. */
const ROW = /^\t([A-Z]{3}): (\[-?\d+(?:\.\d+)?, -?\d+(?:\.\d+)?, "[A-Z]{2}", "[A-Z]{2}"\]),\n/gm;

const rowsOf = (table: string) => new Map([...table.matchAll(ROW)].map((m) => [m[1] as string, m[2] as string]));

/**
 * The file the generator would write for `rows`, with `latest` supplying everything around them. A
 * committed table that differs from this for its own rows has a malformed, repeated or misplaced
 * row, a wrong count or other changed text, however little Cloudflare's list has moved.
 */
function written(rows: Map<string, string>, latest: string): string {
	const at = latest.search(ROW);
	const around = latest.replace(ROW, "");
	const lines = [...rows].sort(([a], [b]) => a.localeCompare(b)).map(([colo, row]) => `\t${colo}: ${row},\n`);
	return (around.slice(0, at) + lines.join("") + around.slice(at)).replace(
		/^\/\/ \d+ (?=Cloudflare locations)/m,
		`// ${rows.size} `,
	);
}

export function coloDrift(committed: string, latest: string): ColoDrift {
	const ours = rowsOf(committed);
	const theirs = rowsOf(latest);
	const added = [...theirs.keys()].filter((c) => !ours.has(c));
	const removed = [...ours.keys()].filter((c) => !theirs.has(c));
	const changed = [...ours.keys()].filter((c) => theirs.has(c) && theirs.get(c) !== ours.get(c));
	const edited = committed !== written(ours, latest);
	const behind = added.length + removed.length + changed.length;
	return { added, removed, changed, edited, fails: edited || behind >= COLO_DRIFT_LIMIT };
}
