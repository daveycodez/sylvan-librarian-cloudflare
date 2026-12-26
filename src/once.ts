/**
 * `make`'s value, built the first time it is asked for and kept.
 *
 * For what module scope would otherwise build in EVERY isolate and few requests read: a table only
 * an unusual term consults, or a regex with `\p{…}` classes, which V8 expands through ICU when the
 * literal is evaluated (0.2–0.3ms each) rather than when it first matches.
 */
export function once<T extends object>(make: () => T): () => T {
	let made: T | undefined;
	return () => {
		made ??= make();
		return made;
	};
}

const NON_ASCII_RE = /[\u0080-\uffff]/;

/** Whether every character is ASCII, where `\p{L}` is `A-Za-z` and the three number classes are `0-9`. */
export function isAscii(text: string): boolean {
	return !NON_ASCII_RE.test(text);
}
