// scripts/eager-functions.ts overwrites the list a deploy compiles, so a --share it cannot read has to
// stop it before it writes: NaN used to list every function in the bundle.

import { expect, test } from "bun:test";
import { shareOf } from "../../scripts/eager-functions";

test("--share is a fraction above 0 and up to 1, and 0.5 when it is not given", () => {
	expect(shareOf([])).toBe(0.5);
	expect(shareOf(["--share", "0.75"])).toBe(0.75);
	expect(shareOf(["--share=.3"])).toBe(0.3);
	expect(shareOf(["--share", "1"])).toBe(1);
});

test("any other --share is refused", () => {
	for (const value of ["", " ", "50%", "half", "NaN", "Infinity", "0", "0.0", "1.01", "50", "0x1", "1e-1", "0.5 "]) {
		expect(() => shareOf([`--share=${value}`])).toThrow("--share");
	}
	expect(() => shareOf(["--share"])).toThrow();
	expect(() => shareOf(["--share", "-0.5"])).toThrow();
	expect(() => shareOf(["0.5"])).toThrow();
});
