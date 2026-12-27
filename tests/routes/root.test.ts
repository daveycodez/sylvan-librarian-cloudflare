// _root SSR: placeholder replacement with embedded results, no-query and
// failure paths, cache headers, site naming; plus the card page and the legacy
// index redirects.

import { describe, expect, test } from "bun:test";
import { serializeEmbeddedJson } from "../../src/routes/html";
import { buildImageUrl, createCardHtml, scryfallImageUrl } from "../../src/routes/noscript";
import { FakeEngine, json, makeCtx, testDispatch, useFakeParser } from "./harness";

useFakeParser();

describe("_root without a query", () => {
	test("serves the index page with placeholders intact, revalidated by the browser", async () => {
		const res = await testDispatch(makeCtx(), "/");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/html");
		expect(res.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate, s-maxage=3600");
		const html = await res.text();
		expect(html).toContain("<!-- SERVER_SIDE_RESULTS -->");
		expect(html).toContain("<!-- SERVER_SIDE_RESULTS_COUNT -->");
		expect(html).toContain("<!-- SERVER_SIDE_EMBEDDED_DATA -->");
	});

	// app.js's loadRandomCards() fetch, started from the head. `crossorigin` is what makes the
	// preload reusable by a default-mode fetch(); without it the browser fetches twice.
	test("preloads the random sample app.js will fetch, keyed on `q` exactly as app.js is", async () => {
		const tag = '<link rel="preload" href="/random_search?num_cards=12&amp;shape=columnar" as="fetch" crossorigin />';
		for (const path of ["/", "/?q=", "/?query=elf"]) {
			const html = await (await testDispatch(makeCtx(), path)).text();
			expect(html.split(tag).length - 1).toBe(1);
			expect(html.indexOf(tag)).toBeLessThan(html.indexOf("</head>"));
		}
	});

	test("site name is derived from the request host", async () => {
		const res = await testDispatch(makeCtx({ requestHost: "sylvan-librarian.com" }), "/");
		const html = await res.text();
		expect(html).toContain("<title>Sylvan Librarian - Magic: The Gathering Card Search</title>");
		expect(html).not.toContain("%%%SITENAME%%%");
	});

	test("every host gets the fixed Sylvan Librarian title (deliberate deviation)", async () => {
		const res = await testDispatch(makeCtx({ requestHost: "127.0.0.1:8080" }), "/");
		expect(await res.text()).toContain("<title>Sylvan Librarian - Magic: The Gathering Card Search</title>");
	});

	test("shared fragments and content-addressed asset URLs are spliced in", async () => {
		const html = await (await testDispatch(makeCtx(), "/")).text();
		expect(html).not.toContain("<!-- FOOTER -->");
		expect(html).not.toContain("<!-- CSS -->");
		expect(html).toContain('<footer class="footer">');
		expect(html).toMatch(/\/static\/styles\.[0-9a-f]{12}\.css/);
		expect(html).toMatch(/\/static\/app\.[0-9a-f]{12}\.min\.js/);
		// The query form is what let a browser pin pre-fix bytes under the post-fix URL.
		expect(html).not.toContain("?v=");
		// Critical CSS inlined into the <style> block.
		expect(html).toContain(".results-container{");
	});
});

describe("_root with a search query", () => {
	test("embeds server-side results, count and envelope, cached 90s", async () => {
		const res = await testDispatch(makeCtx(), "/?q=elf");
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe(
			"public, max-age=0, must-revalidate, s-maxage=3600, stale-while-revalidate=86400",
		);
		const html = await res.text();
		expect(html).not.toContain("<!-- SERVER_SIDE_RESULTS -->");
		expect(html).not.toContain("<!-- SERVER_SIDE_EMBEDDED_DATA -->");
		expect(html).toContain('window.EMBEDDED_SEARCH_RESULTS = {"cards":');
		expect(html).toContain('<div class="results-count">Found 17 cards matching "elf"</div>');
		expect(html).toContain('data-card-id="0"');
		expect(html).toContain('<div class="card-name">Llanowar Elves</div>');
		// Mana symbols render as span markup, not raw braces.
		expect(html).toContain('<span class="mana-symbol ms ms-g ms-cost"></span>');
		// Card images link to the card page.
		expect(html).toContain('<a href="/card/m19/314" class="card-page-link">');
	});

	// THE EMBEDDED ENVELOPE SITS INSIDE A <script> BLOCK, and an HTML parser scanning for
	// `</script` does not know it is inside a JSON string literal. A card whose oracle text held
	// that sequence would close the block early and everything after it would parse as markup — so
	// every `<` is escaped to `\u003c`, which is the same string to JSON.parse and invisible to the
	// tokenizer (upstream #1037).
	test("a '<' in a card field cannot close the embedded script block", async () => {
		const engine = new FakeEngine();
		engine.cards = [{ name: "</script><img src=x onerror=alert(1)>", set_code: "m19", collector_number: "1" }];
		engine.totalCards = 1;
		const html = await (await testDispatch(makeCtx({ engine }), "/?q=elf")).text();

		const embedded = html.slice(html.indexOf("window.EMBEDDED_SEARCH_RESULTS"));
		// The payload is one line; the real `</script>` is several lines later. If the card name had
		// gone in raw, a closing tag would appear on the assignment line itself.
		const payload = embedded.slice(0, embedded.indexOf("\n"));
		expect(payload).not.toContain("</script");
		expect(payload).toContain("\\u003c/script");
		// And it is still the same JSON: the escape is a JSON escape, not a mangling.
		const parsed = JSON.parse(payload.slice(payload.indexOf("{"), payload.lastIndexOf("}") + 1));
		expect(parsed.cards[0].name).toBe("</script><img src=x onerror=alert(1)>");
	});

	// The rows are spliced as the engine's bytes, not re-serialized: the embedded envelope must
	// still be exactly what serializeEmbeddedJson would have written for the same data.
	test("the spliced envelope is byte-identical to serializeEmbeddedJson of its own value", async () => {
		const engine = new FakeEngine();
		engine.cards = [
			{ name: 'A <b> & "c" — Æther\n ', set_code: "m19", collector_number: "1", power: null },
			...engine.cards.slice(0, 3),
		];
		const html = await (await testDispatch(makeCtx({ engine }), "/?q=%3Celf")).text();
		const line = html.slice(html.indexOf("window.EMBEDDED_SEARCH_RESULTS = "));
		const payload = line.slice("window.EMBEDDED_SEARCH_RESULTS = ".length, line.indexOf(";\n"));
		const value = JSON.parse(payload);
		expect(payload).toBe(serializeEmbeddedJson(value));
		expect(Object.keys(value)[0]).toBe("cards");
		expect(value.query).toBe("<elf");
		expect(payload).not.toContain("<");
		expect(value.cards[0].name).toBe('A <b> & "c" — Æther\n ');
		// The no-JS markup still renders from the parsed rows.
		expect(html).toContain('<div class="card-name">A &lt;b&gt; &amp; &quot;c&quot; — Æther\n </div>');
	});

	test("a results page does not preload the random sample it will never fetch", async () => {
		const html = await (await testDispatch(makeCtx(), "/?q=elf")).text();
		expect(html).not.toContain("/random_search");
	});

	test("bad enum on _root is a binding 400, not a soft failure", async () => {
		const res = await testDispatch(makeCtx(), "/?q=elf&orderby=bogus");
		expect(res.status).toBe(400);
		expect((await json(res)).title).toBe("Invalid Parameter");
	});

	test("parse failure serves the page without results, revalidated by the browser", async () => {
		const res = await testDispatch(makeCtx(), "/?q=PARSE_FAIL((");
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate, s-maxage=3600");
		const html = await res.text();
		expect(html).toContain("<!-- SERVER_SIDE_RESULTS -->");
		expect(html).toContain("<!-- SERVER_SIDE_EMBEDDED_DATA -->");
	});

	test("an engine fault serves the page without results, NOT cached", async () => {
		// A parse failure is the query's fault and may sit at the edge for the hour; an engine
		// fault is transient, and cached it pinned an empty page into every edge for that URL.
		const engine = new FakeEngine();
		engine.searchError = new Error("wasm trap");
		const res = await testDispatch(makeCtx({ engine }), "/?q=elf");
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const html = await res.text();
		expect(html).toContain("<!-- SERVER_SIDE_RESULTS -->");
	});

	test("unloaded engine propagates as a 503 (upstream's setup-incomplete parity)", async () => {
		const res = await testDispatch(makeCtx({ engine: null }), "/?q=elf");
		expect(res.status).toBe(503);
	});
});

describe("card page", () => {
	test("serves the card shell for /card/{set}/{collector}, revalidated by the browser", async () => {
		const res = await testDispatch(makeCtx(), "/card/m19/314");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/html");
		expect(res.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate, s-maxage=3600");
		const html = await res.text();
		expect(html).toContain("Sylvan Librarian");
		expect(html).not.toContain("%%%SITENAME%%%");
		expect(html).toMatch(/\/static\/card\.[0-9a-f]{12}\.js/);
		expect(html).not.toContain("?v=");
	});

	test("query param colliding with a path segment is upstream's TypeError 400", async () => {
		const res = await testDispatch(makeCtx(), "/card/m19/314?set_code=neo");
		expect(res.status).toBe(400);
		expect(await json(res)).toEqual({
			title: "400 Bad Request",
			description: "APIResource.card() got multiple values for set_code",
		});
	});

	test("three path segments no longer resolve to the card route", async () => {
		const res = await testDispatch(makeCtx(), "/card/a/b/c");
		expect(res.status).toBe(404);
	});
});

describe("legacy index redirects", () => {
	for (const path of ["/index", "/index.html"]) {
		test(`${path} answers 301 to /`, async () => {
			const res = await testDispatch(makeCtx(), path);
			expect(res.status).toBe(301);
			expect(res.headers.get("Location")).toBe("/");
		});
	}
});

// Card images are a DELIBERATE DEVIATION: Scryfall's CDN, not upstream's CloudFront
// mirror. The port has no pipeline to populate that mirror, and the mirror is wrong
// for exactly the cards this matters for — its face-1 object is the BACK face's art
// for every transform/MDFC card, and it has no face-2 object at all.
//
// Worth pinning rather than trusting: an image URL that silently 404s looks like a
// missing image, not like a bug, and nothing else in the suite would notice.
describe("card images come from Scryfall, derived from scryfall_id", () => {
	const ID = "9d9a9350-4734-4cc1-986d-467e6715199f";

	test("the front URL shards on the first two characters of the id", () => {
		expect(scryfallImageUrl(ID, "grid")).toBe(`https://cards.scryfall.io/grid/front/9/d/${ID}.webp`);
	});

	test("the back face is a side, not a face index", () => {
		expect(scryfallImageUrl(ID, "grid", true)).toContain("/back/");
		expect(scryfallImageUrl(ID, "grid", false)).toContain("/front/");
	});

	test("a row without scryfall_id yields no URL rather than a 404-ing one", () => {
		expect(buildImageUrl({ name: "Whatever", set_code: "bot", collector_number: "6" }, "grid")).toBe("");
	});

	test("a rendered card names Scryfall and never the CloudFront mirror", () => {
		const html = createCardHtml({ name: "Slicer, Hired Muscle", scryfall_id: ID }, 0);
		expect(html).toContain("cards.scryfall.io");
		expect(html).not.toContain("cloudfront.net");
		// The srcset advertises the widths Scryfall actually publishes. Claiming a
		// width the CDN does not serve makes the browser pick the wrong source.
		expect(html).toContain(`https://cards.scryfall.io/grid/front/9/d/${ID}.webp 488w`);
		expect(html).toContain(`https://cards.scryfall.io/display/front/9/d/${ID}.webp 672w`);
		expect(html).not.toContain("745w");
	});

	// Scryfall retires the small, large, border_crop and art_crop JPEGs, and hotlinking its PNGs, on
	// 2027-01-01. The browser scripts build their own URLs, so read what they ship as well.
	test("no page asks for an image version Scryfall retires on 2027-01-01", async () => {
		const html = createCardHtml({ name: "Slicer, Hired Muscle", scryfall_id: ID }, 0);
		expect(html).not.toMatch(/\.(jpg|png)\b/);
		for (const file of ["app.js", "app.min.js", "card.js"]) {
			const js = await Bun.file(new URL(`../../public/static/${file}`, import.meta.url)).text();
			const versions = [...js.matchAll(/buildImageUrl\(\s*\w+,\s*["'](\w+)["']/g)].map((m) => m[1] as string);
			expect(versions.length, `${file} names an image version`).toBeGreaterThan(0);
			for (const version of versions) expect(["grid", "display"], `${file}: ${version}`).toContain(version);
			expect(js, file).not.toMatch(/["'](small|large|png|border_crop|art_crop)["']/);
		}
	});
});

// The mana font is the one that flashes visibly: a mana symbol is
// <span class="ms ms-g"> with no text of its own, so before the font arrives
// there is no glyph at all, and it pops in afterwards. The font stylesheets
// deliberately load with media="print" to stay off the critical path, which
// means the browser cannot discover the woff2 until it has parsed the CSS —
// unless it is preloaded. Pinned because losing a preload costs nothing at
// build time and shows up only as a flicker on someone else's machine.
describe("font loading hints", () => {
	const FONTS = ["mana/mana-subset", "beleren/beleren-subset", "mplantin/mplantin-subset"];
	const CDN = "https://d1hot9ps2xugbc.cloudfront.net/cdn/fonts";

	/** Each <link> as its own chunk — the markup is prettier-wrapped across lines. */
	const links = (html: string) => html.split("<link").map((chunk) => chunk.replace(/\s+/g, " "));

	test("every font stylesheet and its woff2 are preloaded", async () => {
		const all = links(await (await testDispatch(makeCtx(), "/")).text());
		for (const font of FONTS) {
			expect(
				all.some((l) => l.includes('as="font"') && l.includes(`${CDN}/${font}.woff2`)),
				`${font}.woff2 must be preloaded, or the browser cannot start fetching it until the CSS is parsed`,
			).toBe(true);
			expect(
				all.some((l) => l.includes('as="style"') && l.includes(`${CDN}/${font}.css`)),
				`${font}.css must be preloaded`,
			).toBe(true);
		}
	});

	test("font preloads carry crossorigin, without which they are fetched twice", async () => {
		const all = links(await (await testDispatch(makeCtx(), "/")).text());
		const fontPreloads = all.filter((l) => l.includes('as="font"'));
		expect(fontPreloads.length).toBe(FONTS.length);
		for (const link of fontPreloads) {
			expect(link, "a font preload without crossorigin is discarded and refetched").toContain("crossorigin");
		}
	});

	test("the connection is warmed in both credential modes", async () => {
		const all = links(await (await testDispatch(makeCtx(), "/")).text());
		const preconnects = all.filter((l) => l.includes('rel="preconnect"'));
		// A preconnect's crossorigin flag is part of its identity, so the anonymous
		// connection the fonts need is not the one the stylesheets use.
		expect(preconnects.some((l) => !l.includes("crossorigin"))).toBe(true);
		expect(preconnects.some((l) => l.includes("crossorigin"))).toBe(true);
	});
});

describe("103 Early Hints (backlog h8)", () => {
	test("/ sends a Link header naming exactly what its <head> loads early", async () => {
		const res = await testDispatch(makeCtx(), "/");
		const link = res.headers.get("Link") ?? "";
		const html = await res.text();
		const head = html.slice(0, html.indexOf("</head>"));
		const app = /<script\b[^>]*\bsrc="(\/static\/app\.[0-9a-f]+\.min\.js)"/.exec(head)?.[1];
		const css = /href="(\/static\/styles\.[0-9a-f]+\.css)"/.exec(head)?.[1];
		expect(app).toBeDefined();
		expect(css).toBeDefined();
		expect(link).toContain(`<${app}>; rel=preload; as=script`);
		expect(link).toContain(`<${css}>; rel=preload; as=style`);
		expect(link).toContain("<https://cards.scryfall.io>; rel=preconnect");
		// Every URL in the header is one the page itself names — derived, never listed by hand.
		for (const [, url] of link.matchAll(/<([^>]+)>/g)) expect(head).toContain(url as string);
		// Font preloads keep their CORS mode, or the browser would fetch the font twice.
		expect(link).toMatch(/mana-subset\.woff2>; rel=preload; as=font; type="font\/woff2"; crossorigin/);
	});

	test("the random-cards preload stays out: hints are per path, and /?q= shares /'s", async () => {
		const plain = (await testDispatch(makeCtx(), "/")).headers.get("Link") ?? "";
		const searched = (await testDispatch(makeCtx(), "/?q=elf")).headers.get("Link") ?? "";
		expect(plain).not.toContain("random_search");
		expect(searched).toBe(plain);
	});
});
