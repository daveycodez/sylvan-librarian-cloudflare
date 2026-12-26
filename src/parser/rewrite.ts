/**
 * Port of api/parsing/rewrite.py — post-parse AST rewrites.
 *
 * Three passes, applied in order at the shared parse seam:
 *  1. negate_not_prefix — `not:value` leaves become `NotNode(is:value)` (upstream #987)
 *  2. expand_derived_predicates — `is:` / frame synonyms re-parsed from DSL strings
 *  3. lower_literal_regexes — plain-literal `field:/regex/` leaves become substrings
 */

import { CardAttributeNode, CardBinaryOperatorNode, ExactNameNode } from "./card-query-nodes";
import {
	ARRAY_IS_TAGS,
	BOOLEAN_IS_TAGS,
	COMPUTED_IS_TAGS,
	type FieldInfo,
	GAME_IS_TAGS,
	gameTagKey,
	ParserClass,
} from "./db-info";
import {
	AndNode,
	BinaryOperatorNode,
	type DirectiveFound,
	DirectiveNode,
	type ExpandedDerivedTerm,
	type FilterValue,
	flattenNestedOperations,
	type LoweredRegexTerm,
	ManaValueNode,
	NotNode,
	NumericValueNode,
	nodeToJson,
	OrNode,
	Query,
	type QueryNode,
	type QueryTerm,
	RegexValueNode,
	StringValueNode,
	TrueNode,
	type ValueNode,
} from "./nodes";
import { parseQuery } from "./parser";
import { pyLower } from "./pystr";
import { canonicalStringify } from "./serialize";
import { isAsciiAlnum } from "./tokenizer";

// (original alias, lowercased value) -> expansion DSL string. Mirrors
// rewrite._DERIVED_EXPANSIONS exactly (validated upstream against Scryfall).
//
// `is:new` was `frame:2015` here, on the belief that it was the 2015 frame ONLY and deliberately
// narrower than `frame:new`. Measured 2026-08-16, that is false in both directions:
// `is:new -(frame:2003 or frame:2015 or frame:future)` and its converse are BOTH empty on
// api.scryfall.com, and `frame:new -is:new` is empty too — `is:new` IS `frame:new`, exactly. The
// old mapping under-matched by 9,201 cards, every one of them a 2003 frame.
const DERIVED_EXPANSIONS: ReadonlyMap<string, string> = new Map([
	["frame\u0000modern", "frame:2003"],
	["frame\u0000old", "frame:1993 or frame:1997"],
	["frame\u0000new", "frame:2003 or frame:2015 or frame:future"],
	["is\u0000old", "frame:1993 or frame:1997"],
	["is\u0000new", "frame:2003 or frame:2015 or frame:future"], // == frame:new, exact both ways
	["is\u0000historic", "t:legendary or t:artifact or t:saga"],
	// `Summon` is the creature spelling before Sixth Edition (Aswan Jaguar's "Summon Jaguar",
	// Old Fogey's "Summon — Dinosaur") and `Eaturecray` is Unhinged's pig-Latin one (Atinlay Igpay).
	// api.scryfall.com counts all twelve such cards as permanents (`is:permanent -t:creature
	// -t:artifact -t:enchantment -t:land -t:planeswalker -t:battle` names exactly them and one token,
	// 2026-09-26) while its `t:creature` finds none of them, so they are named as the TYPE WORDS
	// they print rather than folded into `t:creature`.
	[
		"is\u0000permanent",
		"t:creature or t:artifact or t:enchantment or t:land or t:planeswalker or t:battle or t:summon or t:eaturecray",
	],
	["is\u0000party", "t:creature (t:cleric or t:rogue or t:warrior or t:wizard or kw:changeling)"],
	["is\u0000outlaw", "t:assassin or t:mercenary or t:pirate or t:rogue or t:warlock or kw:changeling"],
	// Measured on api.scryfall.com 2026-10-04: both differences between `is:etb` and
	// `fo:enters` are empty. The full 7,890-card list includes reminder text and either face,
	// replacement effects and other-object triggers. The final `s` is deliberate: the
	// 216 cards with only `enter` (Clone, Welcoming Vampire, venture reminder text) are OUT.
	// Keep this on full Oracle text: `o:enters` drops reminder-only matches such as fabricate.
	["is\u0000etb", "fo:enters"],
	// NO `is:vanilla` HERE — it is an ENGINE predicate now; see ENGINE_IS_VALUES below and
	// `FilterExpr::VanillaFace`. Two rewrites lived here and neither could reach the answer:
	// `t:creature o=""` was `t:creature` exactly (18,753, because `o=""` is a tautology on
	// api.scryfall.com as much as here — `=` on a text column is a SUBSTRING test and every string
	// contains the empty one), and `t:creature -o:/./` — the presence regex the `has:` family uses,
	// negated — answered the same 352 on both sides and stopped 11 short of Scryfall's 363.
	//
	// The 11 are not one class, which is why the last of it had to be enumerated card by card rather
	// than reasoned about. 12 are the FRONT-FACE class: `is:vanilla o:/./` is 12 on api.scryfall.com
	// and all 12 are adventures whose creature FRONT prints nothing while the Instant/Sorcery half
	// does (Beluna's Gatekeeper // Entry Denied), and every rewrite expressible here reads the
	// MERGED row, where the join hides the blank front. The 13th moves the other way: `Dryad Arbor`
	// is in `t:creature -o:/./` on BOTH sides and is NOT `is:vanilla` on Scryfall, because a LAND is
	// never vanilla there. +12 − 1 = the 11, and the engine's set is now Scryfall's own 363 card for
	// card, not merely the same size.
	["is\u0000watermark", "has:watermark"], // Scryfall accepts both spellings; 4,656 = 4,656
	// NO `is:bear`, `is:frenchvanilla`, `is:modal` or `is:gainland` HERE any more: all four are
	// STORED tags since generation 64 (db-info.ts BEAR_IS_TAG and its neighbours). Their rewrites
	// were `t:creature pow=2 tou=2 cmc=2` over the merged row and three community `otag:`s, and
	// answered 2,917 / 4,508 / 2,568 / 299 printings against api.scryfall.com's 2,884 / 3,946 /
	// 2,596 / 244 (2026-10-04). The vendored Python keeps upstream's rewrites.
	["is\u0000split", "layout:split"],
	["is\u0000flip", "layout:flip"],
	["is\u0000transform", "layout:transform"],
	["is\u0000mdfc", "layout:modal_dfc"],
	["is\u0000meld", "layout:meld"],
	["is\u0000leveler", "layout:leveler"],
	// `is:dfc` is NOT "the gameplay double-faced cards", and the old union was wrong in BOTH
	// directions. Measured on api.scryfall.com 2026-08-16 on two independent axes — `unique=prints`
	// with `include_extras`+`include_variations`, and the plain default `unique=cards` — both set
	// differences against the five layouts below are ZERO on both. It EXCLUDES meld, which the old
	// union included: `is:meld is:dfc` is 0 while `is:meld -is:dfc` is every meld printing (72
	// prints / 21 cards). And it INCLUDES the three layouts the old comment set aside as "not
	// gameplay cards and not in our corpus" — art_series 2,650, double_faced_token 120,
	// reversible_card 81 — two of which this import demonstrably carries: counting `card_layout`
	// over the built rows gives art_series 2,650 and double_faced_token 120, agreeing with
	// Scryfall exactly.
	[
		"is\u0000dfc",
		"layout:transform or layout:modal_dfc or layout:art_series or layout:double_faced_token or " +
			"layout:reversible_card",
	],
	// `tdfc` is `transform` under another name: `is:tdfc -is:transform` and its converse are both
	// empty on api.scryfall.com.
	["is\u0000tdfc", "layout:transform"],
	// The rest of the layout family, each pinned in both directions the same way.
	//
	// `is:host` and `is:augmentation` are the SAME predicate — Unstable's two halves together, not
	// one each. All four differences are empty: `is:host -is:augmentation`, its converse, and each
	// against `layout:host or layout:augment` (46 = 29 + 17). Written out per value rather than
	// aliased, because their equality is a measurement about Scryfall and not a spelling of ours.
	//
	// `is:token` reaches past `layout:token` to the double-faced tokens and to six Wilds of
	// Eldraine Role tokens that ship as `layout:flip` (twoe/15-17, twoc/1-2, plst/TWOE-17). The
	// `t:token` clause is what catches those six, and it cannot over-catch: `t:token -is:token` is
	// empty on Scryfall, so the union is exactly `is:token` and stays so as further odd-layout
	// tokens are printed. `is:token layout:emblem` is 0 — an emblem is not a token.
	["is\u0000artseries", "layout:art_series"],
	["is\u0000augmentation", "layout:host or layout:augment"],
	["is\u0000host", "layout:host or layout:augment"],
	["is\u0000planar", "layout:planar"],
	["is\u0000reversible", "layout:reversible_card"],
	["is\u0000token", "layout:token or layout:double_faced_token or t:token"],
	// Frame-effect (stored in card_frame_data). is:colorshifted == frame:colorshifted exactly (45).
	["is\u0000colorshifted", "frame:colorshifted"],
	["is\u0000extendedart", "frame:extendedart"], // 3,629 = 3,629
	["is\u0000showcase", "frame:showcase"], // 2,213 = 2,213
	// `tombstone` is a frame EFFECT, not a promo type — the only one of the 78 `is:` values this
	// port answered 0 for that is not in `promo_types`. It reaches `card_frame_data` exactly as the
	// three above do, so it costs a rewrite rather than a stored tag. 113 on api.scryfall.com,
	// 2026-09-03.
	["is\u0000tombstone", "frame:tombstone"],
	// `is:borderless` is the BORDER column, not a frame effect and not a promo type — `is:borderless`
	// and `border:borderless` are both 3,611 on api.scryfall.com (2026-09-03) and both set
	// differences are empty. So it costs a rewrite onto a column this parser already has.
	["is\u0000borderless", "border:borderless"],
	// ── Land cycles: one alphabetized segment ────────────────────────────────
	// creatureland/manland keep the oracle-text heuristic: 48/49 vs Scryfall,
	// 0 false positives (the one miss is Alchemy-only and absent here).
	// `o:become` (substring), NOT `o:becomes` -- the looser form also catches
	// Crawling Barrens; the "still a land" clause keeps false positives at 0.
	// Backed by the community cycle/parent tags in Scryfall's oracle-tags bulk
	// export; ancestor propagation makes parent slugs self-updating as new
	// cycles are tagged. Plain parent tags preferred where they exist. Upstream
	// accepts deviations from Scryfall's own is: membership as community
	// sentiment -- otag:shockland includes Multiversal Passage. (`is:gainland` was
	// `otag:gainland` here, 43 cards against Scryfall's 15; it is a stored tag now.)
	["is\u0000battleland", "otag:cycle-tangoland"], // 10
	// The Amonkhet/Hour cycling duals. Scryfall spells them three ways; all three are 10.
	["is\u0000bicycleland", "otag:cycle-dual-cycling-land"], // 10, exact
	["is\u0000bikeland", "otag:cycle-dual-cycling-land"], // 10, exact
	["is\u0000bondland", "otag:cycle-bondland"], // 10
	["is\u0000bounceland", "otag:bounceland"], // 17, exact
	["is\u0000canland", "otag:cycle-horizon-land"], // 6; Scryfall's other spelling of canopyland
	["is\u0000canopyland", "otag:cycle-horizon-land"], // 6, exact
	["is\u0000checkland", "otag:cycle-checkland"], // 10, exact
	["is\u0000cycleland", "otag:cycle-dual-cycling-land"], // 10; third spelling of bikeland
	["is\u0000creatureland", "t:land o:become o:creature o:/still a.* land/"],
	["is\u0000dual", "otag:cycle-abu-dual-land"], // 10, the ABUR duals, exact
	["is\u0000fastland", "otag:cycle-fastland"], // 10, exact
	["is\u0000fetchland", "otag:cycle-fetchland"], // 10, exact
	["is\u0000filterland", "otag:cycle-hybrid-filterland or otag:cycle-ody-filterland"], // 20 vs 22
	["is\u0000karoo", "otag:bounceland"], // 17; Scryfall's other spelling of bounceland
	["is\u0000manland", "t:land o:become o:creature o:/still a.* land/"],
	["is\u0000pathway", "otag:cycle-pathway"], // 10, exact
	["is\u0000painland", "otag:cycle-painland"], // 10, exact
	["is\u0000scryland", "otag:cycle-block-ths-scry-land"], // 10, exact
	// shadowland/snarl: the reveal-or-tapped lands that reveal a BASIC LAND TYPE
	// card -- the basic-type regex is what separates them from the Lorwyn-style
	// typal reveal-lands, which reveal a CREATURE-type card and otherwise share
	// the wording. 10, name-verified (5 shadowlands + 5 snarls); no cycle tag
	// exists for the SOI half.
	["is\u0000shadowland", "t:land o:/reveal an? (Plains|Island|Swamp|Mountain|Forest)/"],
	["is\u0000shockland", "otag:shockland"], // 11, includes Multiversal Passage
	["is\u0000slowland", "otag:cycle-slowland"], // 10, exact
	["is\u0000snarl", "t:land o:/reveal an? (Plains|Island|Swamp|Mountain|Forest)/"], // same family
	["is\u0000surveilland", "otag:cycle-dual-surveil-land"], // 10, exact
	["is\u0000storageland", "otag:cycle-fem-storage-land or otag:cycle-mmq-storage-land or otag:cycle-tsp-storage-land"], // 15 vs 12
	["is\u0000tangoland", "otag:cycle-tangoland"], // 10; Scryfall accepts both names
	["is\u0000triland", "otag:cycle-ala-shardland or otag:cycle-ktk-wedgeland"], // 10, name-verified
	["is\u0000triome", "otag:cycle-iko-triome or otag:cycle-snc-triland"], // 10, name-verified
	// Same 10 cards as is:triome above (verified by name) — another case of Scryfall accepting
	// two names for one cycle, like tangoland/battleland.
	["is\u0000tricycleland", "otag:tricycle-land"], // 10, exact
	// ── Non-land derivables ──────────────────────────────────────────────────
	// NO `is:commander`, `is:brawler`, `is:duelcommander`, `is:oathbreaker` or `is:spell` HERE any
	// more: all five are STORED tags since generation 55 (COMMANDER_IS_TAG and its neighbours in
	// db-info.ts, decided by the builder's `commander_role_tags`). Their rewrites composed `t:`,
	// `toughness>=0` and `o:` over the MERGED row, which is every face at once, so they answered
	// for faces nobody casts — a flip card's legendary flipped half, a transform card's legendary
	// back, a meld RESULT, a planeswalker back face — and `is:spell` let in Attractions and
	// artifact lands. Who can lead a deck or be cast is a question about ONE face, and only the
	// importer holds the faces. The vendored Python keeps upstream's rewrites; parity.test.ts
	// names the five trees in PORT_ONLY_TREES.
	// `is:partner` is "pairs as a commander", not "has the Partner keyword". Scryfall counts every
	// pairing mechanic on a LEGENDARY card: Partner and its `Partner with` / `Partner—<group>` /
	// Friends forever variants (all of which carry the plain `Partner` keyword), `Choose a
	// background` and the Backgrounds it pairs with, and `Doctor's companion` and the Time Lord
	// Doctors it pairs with. The non-legendary Battlebond `Partner with` pairs (Blaring Captain,
	// Chakram Slinger, …) are OUT: `is:partner -t:legendary` is 0 there. Measured against
	// api.scryfall.com on 2026-09-22: 228 cards / 823 printings, and this expression's set
	// differences against it are empty both ways at both grains.
	//
	// The text is upstream's own since #1124 (2026-10-31): `kw:` for `keyword:`, and `t:time` for
	// `t:"time lord"` — Time is never a subtype outside Time Lord. Measured here on 2026-12-16 the two
	// spellings answer the same 228 cards / 827 printings, with nothing in either difference.
	//
	// The STORED `partner` tag (ARRAY_IS_TAGS, `keywords` ∋ Partner) is what this used to answer —
	// 134 cards, 94 missing and 10 extra — and it is upstream's definition too. This expansion
	// shadows it; the tag stays in the archive until the next content-generation bump retires it.
	[
		"is\u0000partner",
		't:legendary (kw:partner or kw:"choose a background" or kw:"doctor\'s companion" or t:background or (t:time t:doctor))',
	],
	["is\u0000companion", "kw:companion"], // 10, name-verified
	["is\u0000class", "t:class"], // 34, equals Scryfall's paper count exactly
	// is:adventure is LAYOUT semantics by Scryfall's own definition -- it equals
	// `t:adventure or t:omen` there (164 = 164; Omen cards use the adventure
	// layout with an Omen-typed face), so layout is the faithful mirror.
	["is\u0000adventure", "layout:adventure"],
	// ── Set types (the `st:` operator, added alongside) ──────────────────────
	// `is:masterpiece` and `is:alchemy` ARE their set types: both set differences against
	// `st:masterpiece` / `st:alchemy` are empty on api.scryfall.com (2026-08-16).
	//
	// `is:funny` IS NOT HERE ANY MORE. It sat beside these as `st:funny` with a note that its
	// 151/190 residual was "unobservable in this corpus" because funny sets were not imported —
	// true under `default_cards`, false since `all_cards`: unk is served, and the Mystery Booster 2
	// playtest cards are in the store as extras. Measured 2026-09-08, `t:conspiracy -is:funny`
	// answered 27 here against api.scryfall.com's 25, the two being mb2/503 and mb2/505 — playtest
	// printings in a `masters` set, which no set-type rewrite can reach, and which Scryfall calls
	// funny because its `is:funny` is a class of the PRINTING (never legal, and funny-set OR
	// playtest OR silver-bordered OR acorn-stamped, and not a token set). That is five fields read
	// together, so it is a stored tag now — `FUNNY_IS_TAG` in the builder, `COMPUTED_IS_TAGS` in
	// db-info.ts — with the rule and its 11-card residual written at the builder.
	["is\u0000alchemy", "st:alchemy"],
	["is\u0000masterpiece", "st:masterpiece"], // exact
	// (`is:oathbreaker`, `is:brawler`, `is:duelcommander` and `is:spell` lived here; the
	// over-catch their notes recorded — +15 / +27 / +121 and +48 — was the merged-row face bug plus
	// what no rewrite could read: duel's `restricted` ("banned as commander"), `competitivebrawl`,
	// and which faces are cast. All four are stored tags now; see the note above `is:partner`.)
	// A printing that is not a reprint IS the first printing, exactly — not approximately. Measured
	// on api.scryfall.com 2026-08-16: `is:firstprinting is:reprint` and `-is:firstprinting
	// -is:reprint` are both empty, so the two partition the printing space; `e:khm` is 425 prints,
	// 26 of them reprints and 399 first printings; `!"Lightning Bolt"` is 64 prints, 61 reprints and
	// 3 first printings. Ties all count — `!"Forest"` answers with BOTH lea/294 and lea/295 — which
	// falls out of the complement without a rule of its own. Scryfall accepts both spellings.
	["is\u0000firstprinting", "-is:reprint"],
	["is\u0000firstprint", "-is:reprint"],
	// ── Mana-symbol classes ──────────────────────────────────────────────────
	// Both are SYMBOL SET membership, and the sets come from Scryfall's own /symbology (fetched
	// 2026-08-16, filtered to `represents_mana`), not from a shape guess: a symbol is HYBRID when
	// it has two or more non-Phyrexian components, and PHYREXIAN when one of its components is P.
	// The two overlap on the ten two-colour Phyrexian symbols ({G/W/P} …), which are both, and
	// they part company on {B/P} (Phyrexian, not hybrid — one colour) and {C/P} (the same).
	//
	// {C/P} is in the symbology but NOT in the `m:` half below: no printed cost carries it
	// (`mana:{C/P}` and `o:"{c/p}"` both answer zero on api.scryfall.com, 2026-08-21), and the
	// mana-symbol validator (upstream #909) rejects it in a query — `{C/P}` is not one of the
	// shapes it accepts — so naming it would make the whole expansion a parse error for a term
	// that can match nothing.
	//
	// Verified against api.scryfall.com card for card — all 603 `is:hybrid` and all 73
	// `is:phyrexian` fetched and diffed against the 2026-08-16 bulk: ZERO cards Scryfall names are
	// missed by either rule, and every extra this corpus would add comes from a set this import
	// does not carry (Unknown Event, Mystery Booster playtest, Heroes of the Realm).
	//
	// `m:` and not a regex over the printed cost: the cost is stored as counted SYMBOLS, so each
	// leaf is an integer compare against the mana vocab, where a regex over the cost string
	// mismatches in both directions (measured: 5 under, 35 over).
	//
	// `is:hybrid` IS NOT HERE ANY MORE — it is a stored tag (`HYBRID_IS_TAG` in the builder,
	// `COMPUTED_IS_TAGS` in db-info.ts), because no `m:` union can express it. Scryfall's `m:`
	// matches a symbol on ANY face, while its `is:hybrid` asks only about the FRONT, so the
	// 30-term union below used to answer 605 against Scryfall's 603 — the two extras being the
	// `prepare` printings whose only hybrid pip is on the back. That gap is not a wider or
	// narrower symbol list; it is the wrong question, and the importer is the only place with the
	// faces in hand to ask the right one.
	//
	// `is:phyrexian` STAYS a rewrite, and the asymmetry is deliberate: its rule is the symbol
	// ANYWHERE on the card, which the `o:` half below already answers exactly (73 of 73, measured
	// card for card), so storing it would buy nothing but an archive value. Upstream stores both
	// (#1001, corrected by our #1011) and the vendored `db_info.py` mirrors that; the port agrees
	// on `hybrid` and deliberately differs on `phyrexian`.
	//
	// The `o:` half of `is:phyrexian` is not decoration. Scryfall's rule is the symbol ANYWHERE on
	// the card, not only in the cost — 36 of its 73 cards carry no Phyrexian symbol in any cost at
	// all (Spellskite, the Souleaters, every `{2}{B/P}: transform` back face) — and dropping it
	// leaves half the answer behind. `is:hybrid` is cost-only by the same measurement: 216 cards
	// carry a hybrid symbol in their rules text and Scryfall calls none of them hybrid.
	[
		makeKey("is", "phyrexian"),
		"m:{W/P} or m:{U/P} or m:{B/P} or m:{R/P} or m:{G/P} or m:{W/U/P} or m:{W/B/P} or " +
			"m:{U/B/P} or m:{U/R/P} or m:{B/R/P} or m:{B/G/P} or m:{R/G/P} or m:{R/W/P} or m:{G/W/P} or " +
			'm:{G/U/P} or o:"{w/p}" or o:"{u/p}" or o:"{b/p}" or o:"{r/p}" or o:"{g/p}" or o:"{c/p}" or ' +
			'o:"{w/u/p}" or o:"{w/b/p}" or o:"{u/b/p}" or o:"{u/r/p}" or o:"{b/r/p}" or o:"{b/g/p}" or ' +
			'o:"{r/g/p}" or o:"{r/w/p}" or o:"{g/w/p}" or o:"{g/u/p}"',
	],
	// Spelling aliases of tags the importer stores (db-info BOOLEAN_IS_TAGS).
	// Aliased rather than stored twice: a second copy of a 3,228-card tag is bytes for nothing.
	["is\u0000full", "is:fullart"],
	["is\u0000promostamped", "is:stamped"],
	// The stored tag follows Scryfall's own syntax page (`is:judge_gift`); Scryfall accepts the
	// short spelling too, so it aliases on rather than storing the same rows twice.
	["is\u0000judge", "is:judge_gift"],
	// THE CONCATENATED SPELLINGS OF SIX TAGS ALREADY STORED — the `promo_types` member itself,
	// which Scryfall accepts alongside its own underscored syntax-page spelling. Measured
	// 2026-09-03: `is:setpromo` 1,381, `is:promopack` 2,599, `is:mediainsert` 586,
	// `is:planeswalkerdeck` 180, `is:judgegift` 164, `is:arenaleague` 40, `is:intropack` 40 — every
	// one of them a 200 there and a warned no-match here, because this parser knew only the
	// underscored key. Aliases and not rows: the tag under both spellings is the same tag, and the
	// store already carries it.
	["is\u0000arenaleague", "is:arena_league"],
	["is\u0000intropack", "is:intro_pack"],
	["is\u0000judgegift", "is:judge_gift"],
	["is\u0000mediainsert", "is:media_insert"],
	["is\u0000planeswalkerdeck", "is:planeswalker_deck"],
	["is\u0000setpromo", "is:set_promo"],
	// `rainbow` is Scryfall's short spelling of the `rainbowfoil` promo type, not a member of its
	// own: `is:rainbow` and `is:rainbowfoil` are both 183 and both set differences are empty
	// (2026-09-03). It never appears in `promo_types`, so it can only ever be an alias.
	["is\u0000rainbow", "is:rainbowfoil"],
]);

/**
 * Scryfall's `has:` family, which asks whether a field is PRESENT rather than what it holds. The
 * vocabulary was read off the live API rather than the syntax docs, which list only two of it:
 * every candidate was probed on 2026-08-16 and the ones it accepts recorded here.
 *
 * Two shapes. The boolean half (`has:foil`, `has:booster`, …) is the SAME question `is:` asks and
 * answers with the same stored tag, so it rewrites to the `is:` value. The presence half is a
 * non-empty test on a text column, which `<field>:/./` already expresses — an unanchored
 * one-character regex over a column matches exactly the rows that have one.
 *
 * NOT here, and warning for a stated reason: `has:illustration` / `has:stamp` / `has:multiverse` /
 * `has:tcgplayer` / `has:cardmarket` / `has:image` / `has:indicator` are presence tests on columns
 * with no regex path (ids, interned compat scalars), and `has:attraction_lights` / `has:partner`
 * have no stored column at all. Each needs a presence predicate in the engine, not a rewrite.
 */
const HAS_EXPANSIONS: ReadonlyMap<string, string> = new Map([
	// Presence on a regex-capable text column.
	["artist", "artist:/./"],
	["flavor", "flavor:/./"],
	["watermark", "watermark:/./"],
	// The same question `is:` answers, off the same stored tag.
	["booster", "is:booster"],
	["etched", "is:etched"],
	["foil", "is:foil"],
	["glossy", "is:glossy"],
	["highres", "is:hires"],
	["nonfoil", "is:nonfoil"],
	["spotlight", "is:spotlight"],
	["story", "is:spotlight"],
	// The presence half again, for the one column that grew a predicate instead of a regex path:
	// `has:printedname` is the same question `is:localizedname` asks, and both counts on
	// api.scryfall.com are 31,294.
	["printedname", "is:localizedname"],
]);

/**
 * NOT a Scryfall value: the spelling the compat surface writes Scryfall's `new:rarity` as
 * (query-terms.ts NEW_KEYWORDS), answered by one bit the store's build decides (card_engine
 * `assign_new_rarity_flags`, which carries the rule — 38,943 of 38,943 printings, 2026-10-04).
 * Typed as `is:newrarity` on the compat surface it is dropped, as `is:game_paper` is.
 */
export const NEW_RARITY_IS_VALUE = "newrarity";

/**
 * NOT Scryfall values either: the spellings the compat surface writes Scryfall's other `new:`
 * values as (query-terms.ts NEW_VALUE_IS_TAGS), each answered by bits of the printing's
 * `new_flags`, which the store's build decides (card_engine `assign_new_flags`, which carries the
 * measured rule for each; mirrored there as NEW_FLAG_IS_VALUES). Typed on the compat surface they
 * are dropped, as `is:newrarity` is.
 *
 *   newcard   `new:card`, `new:paper`, `new:printed`, `new:cardboard` — the card's first paper
 *             printing; 35,158 of 35,158 printings, 2026-10-09
 *   newframe  `new:frame` — the card's first printing in each frame; 45,058 of 45,058
 *   newmtgo   `new:mtgo`, `new:modo`, `new:magiconline` — the card's first printing on Magic Online; 31,261 of 31,262
 *   newarena  `new:arena`, `new:mtga` — the card's first printing on Arena; 16,284 of 16,284
 *   newastral `new:astral`, `new:microprose`, `new:micro` — the card's first printing in Astral; 12 of 12
 *   newsega   `new:sega`, `new:dreamcast` — the card's first printing in the Sega Dreamcast game; 10 of 10
 *   newgame   `new:game`, `new:games` — first in any game: the union of the five game values;
 *             all 42,122 read, and one over, `new:mtgo`'s
 *   newfoil   `new:foil` — the card's first paper printing in foil; 29,668 of 29,668
 *   newnonfoil `new:nonfoil` — the card's first paper printing in nonfoil; 35,018 of 35,018
 *   newflavor `new:flavor`, `new:ft`, `new:flavortext` — the card's first printing with each flavor
 *             text, compared without case, accents or punctuation; 27,459 of 27,459
 *   newart    `new:art`, `new:illustration` — the first printing anywhere of each artwork, across
 *             cards; 52,047 of 52,047
 *   newlanguage `new:language`, `new:lang` — the card's first printing in each language, annex rows
 *             too; 285,762 of 285,762
 *   newartist `new:artist`, `new:illustrator` — Scryfall's own record, every row but the 2,773 its
 *             list leaves out (engine/builder/src/is_lists.tsv `old_artist`); 2,773 of 2,773
 */
export const NEW_FLAG_IS_VALUES: readonly string[] = [
	"newcard",
	"newframe",
	"newmtgo",
	"newarena",
	"newastral",
	"newsega",
	"newgame",
	"newfoil",
	"newnonfoil",
	"newflavor",
	"newart",
	"newlanguage",
	"newartist",
];

/**
 * The `is:` values no rewrite can express and no importer tag holds: the engine answers each from a
 * field it already stores. Listed here so `SUPPORTED_IS_VALUES` covers them — the alternative is a
 * predicate that works and still warns that it does not.
 *
 * `localizedname` is `printed_name_folded_id != NONE_STR`, "this printing carries a printed name",
 * which is also what Scryfall means. Measured 2026-08-16: 182 of the printings it matches are
 * ENGLISH (om1/66 prints "Rhilex the Accursed" over Agent Venom), so it is not "non-English"; it is
 * per-FACE, matching every Japanese transform printing whose printed names live on the faces and
 * not at the top level; and `is:localizedname e:dsk` counts 1,917 printings there against this
 * corpus's own 1,917. Like `lang:`, its presence WIDENS the query to the foreign annex — that is
 * how api.scryfall.com answers 31,294 cards for it with no `lang:` term in sight.
 *
 * `unique` is "this card has been printed in exactly one SET" — Scryfall's syntax page says so in
 * as many words ("cards that have only been in a single set") — and it is NOT prints=1: 2,847 of
 * its own 16,318 have more than one printing. The set count spans every language, verified on the
 * 130 cards whose only second set is a foreign-only promo (Salvat, ps11, pmei): Scryfall calls none
 * of them unique.
 *
 * `vanilla` is "a creature whose FRONT FACE prints no rules text", and the face scope is the whole
 * reason it is a predicate: every rewrite composes terms over the MERGED row, whose text is the
 * faces' joined, so a blank front hides behind the half that prints. Three more rules ride on
 * `FilterExpr::VanillaFace` rather than on anything spelled here, each measured against
 * api.scryfall.com on 2026-08-17: the FRONT alone answers (a blank creature BACK is not enough —
 * `is:vanilla` over `Kaslem's Stonetree`, `Ecstatic Awakener`, `Chosen of Markov` and
 * `Skin Invasion` is 0), the creature test is the CARD's rather than that front's
 * (`City's Blessing // Elemental` is vanilla there and its front is not a creature), and a LAND is
 * never vanilla (`is:vanilla t:land` is 0 with and without `include_extras`, which is what keeps
 * `Dryad Arbor` out). The text read is the SEARCHABLE one, reminder stripped — `Icehide Golem` and
 * `Infinity Elemental` print only reminder text and are vanilla there. 352 → 363, and the 363 is
 * Scryfall's own set card for card.
 *
 * `flavorname` is "this printing carries a flavor name", the alternate SOLD-AS name (Godzilla, the
 * Secret Lair crossovers) — a presence test on `Printing.flavor_name_id` OR any of its faces'.
 * Per-PRINTING, like `localizedname`: Command Tower's sld/1864 row matches and its other 111 do
 * not. Measured against api.scryfall.com on 2026-09-01: 476 cards / 661 printings, 15 of them
 * carrying the key on their faces alone (vow/341, sld/1807). UNLIKE `localizedname` IT DOES NOT
 * WIDEN the query to the annex: 6 of those rows are Japanese, which was read as widening, but they
 * are printings that exist only in Japanese — the canonical row. Measured 2026-10-04: 742 rows of
 * every language carry a flavor name, `is:flavorname` is 686 printings there, and this port,
 * widening, answered 740 (the Japanese row of sld/1862 beside its English one).
 * Before it was listed here it parsed, reached the engine as a tag no row carries, and answered a
 * 404 for `clive is:flavorname` where Scryfall answers the three alternate-name Clives.
 *
 * `atypical` and `default` are the FRAME CLASS — Scryfall's "atypical frame" and its complement,
 * "the default Magic frame". Not a stored tag and not a rewrite: the class is a rule over a
 * printing's border, frame effects, full-art/textless flags, promo treatments and finishes, and
 * the engine already evaluates exactly that rule for `prefer:atypical` (`printing_is_atypical`).
 * `FilterExpr::Atypical` calls the same function over the same ids, so the filter and the prefer
 * cannot disagree about which printings are the class. Measured 2026-09-03: `is:default` 33,267
 * and `is:atypical` 10,423, `is:atypical is:default` 0 and `is:default -is:atypical` 33,267 —
 * exact complements per printing, so `default` is `Not(Atypical)` in the engine. Both were the
 * largest `is:` values this port answered nothing for.
 *
 * THE CLASS WAS WIDENED 2026-10-04, read whole: `is:atypical&unique=prints` with extras is 30,837
 * printings there and was 27,369 here — every one right and 3,468 missing (gold borders,
 * oversized cards, masterpiece sets, the colorshifted frame, eight promo treatments). 30,784 now,
 * still nothing Scryfall lacks; the 53 left are in its class by no field the bulk data carries.
 * card_engine's `PreferClassIds` has the members, the counts and the thirteen `prefer:atypical`
 * probes that say the prefer ranks by the same wider class.
 *
 * THE PRESENCE TESTS (x72) — `mtgoid`, `arenaid`, `tcgplayer`, `cardmarket`, `multiverse`,
 * `illustration`, `image` and `placeholderimage`: the printing CARRIES the field. Each is read
 * off what the store already holds for the card object and the id keywords (card_engine's
 * `FieldPresent` and `ImageStatusMatch`, which carry the counts): nothing is stored for them.
 * Measured 2026-10-04 with each term and its negation against the same day's bulk file —
 * `is:mtgoid` 63,187 is `mtgo_id` present (not the foil id), `is:tcgplayer` 102,276 is
 * `tcgplayer_id` (not the etched one), `is:image` 118,216 is an `image_status` other than
 * `missing`, and every negation is the plain complement. `-mtgoid:0` was never this: it is a
 * three-valued comparison, 15,872 cards against `is:mtgoid`'s 30,931.
 *
 * `printedtext` is a `printed_text` on the printing or on its FIRST face — 364,982 rows, every
 * one of nineteen languages' counts equal and the Korean list identical; any face would be 82
 * adventure cards too many. Like `localizedname` it WIDENS the search to every language, and in
 * both polarities (the next_page echo says `include_multilingual=true` for `-is:printedtext` too).
 *
 * `englishart` and `paperart` are TRUE OF EVERY ROW there — 545,173 of 545,173 with `lang:any`,
 * each negation 0, `is:paperart is:digital` every digital printing — and so are they here.
 *
 * `newrarity` is NOT a Scryfall value — see NEW_RARITY_IS_VALUE — and neither are the
 * NEW_FLAG_IS_VALUES.
 */
export const ENGINE_IS_VALUES: ReadonlySet<string> = new Set([
	"localizedname",
	"unique",
	"vanilla",
	"flavorname",
	"atypical",
	"default",
	"mtgoid",
	"arenaid",
	"tcgplayer",
	"cardmarket",
	"multiverse",
	"illustration",
	"image",
	"placeholderimage",
	"printedtext",
	"englishart",
	"paperart",
	NEW_RARITY_IS_VALUE,
	...NEW_FLAG_IS_VALUES,
]);

for (const [value, dsl] of HAS_EXPANSIONS) {
	(DERIVED_EXPANSIONS as Map<string, string>).set(makeKey("has", value), dsl);
}

/**
 * Every `is:` value this parser can answer at all: the derivable expansions above, the booleans the
 * importer stores on the row, and the two the engine answers from a stored field. Anything else
 * reaches the engine as a tag no row carries and comes back as zero results with nothing to say why
 * — see `unsupportedIsWarnings`. Reading BOOLEAN_IS_TAGS rather than restating it is what keeps a
 * tag added to the importer from being reported unsupported by the parser.
 */
export const SUPPORTED_IS_VALUES: ReadonlySet<string> = new Set([
	...BOOLEAN_IS_TAGS.keys(),
	...ARRAY_IS_TAGS.keys(),
	// The `game_*` keys `prefixGameValues` writes. Here so `game:paper` — which IS one of these by
	// the time anything downstream reads it — is not reported as a predicate with no data behind
	// it. They are also spellable directly as `is:game_paper`, which Scryfall has no equivalent of;
	// the compat surface drops that spelling in NOT_SCRYFALL_IS_VALUES, as it drops `subtype:`.
	...GAME_IS_TAGS.values(),
	...COMPUTED_IS_TAGS,
	...ENGINE_IS_VALUES,
	...[...DERIVED_EXPANSIONS.keys()].filter((k) => k.startsWith("is\u0000")).map((k) => k.slice("is\u0000".length)),
]);

/**
 * `has:` is a TOTAL ALIAS of `is:`, not the hand-listed subset HAS_EXPANSIONS above was.
 *
 * That map was built by probing `has:`-FLAVOURED candidates — the presence questions, and the
 * boolean tags that read like presence questions — so every value nobody thought to spell against
 * `has:` was absent, and this server answered a 404 no-match where api.scryfall.com answers a full
 * list. `has:split` is the one the sweep caught (126 there, no match here); it is not special.
 *
 * MEASURED against api.scryfall.com on 2026-08-17, over 22 values chosen to span every shape the
 * `is:` vocabulary has — derived layout predicates (`split`, `dfc`, `modal`, `meld`, `flip`,
 * `leveler`), computed text predicates (`vanilla`, `frenchvanilla`, `permanent`, `spell`), importer
 * booleans (`promo`, `digital`, `reprint`, `funny`, `token`, `extra`, `etched`, `hires`,
 * `reserved`, `spotlight`, `masterpiece`) and the two set-shaped ones (`commander`, `firstprint`).
 * `is:X` and `has:X` answered the SAME `total_cards` on all 22, with no disagreement anywhere:
 *
 *     is:permanent 26220 = has:permanent      is:frenchvanilla 1095 = has:frenchvanilla
 *     is:split       126 = has:split          is:indicator      369 = has:indicator
 *
 * A value that is neither a `has:` presence test nor an `is:` tag is a 400 upstream and a warning
 * here — `has:flying` and `has:goblin` are both `bad_request` on api.scryfall.com — so the alias
 * widens the vocabulary without widening what counts as valid.
 *
 * A FALLBACK rather than entries folded into HAS_EXPANSIONS, so the presence half keeps precedence:
 * `has:watermark` asks whether a watermark is PRESENT and must not become `is:watermark`.
 */
function expansionOf(key: string): string | undefined {
	const dsl = DERIVED_EXPANSIONS.get(key);
	if (dsl !== undefined || !key.startsWith(HAS_KEY)) return dsl;
	const value = key.slice(HAS_KEY.length);
	return SUPPORTED_IS_VALUES.has(value) ? `is:${value}` : undefined;
}
/** `makeKey("has", "")`. Asked per term, not written out per value: that was 0.36ms of every isolate start. */
const HAS_KEY = "has\u0000";

/**
 * Every `has:` value this parser can answer. Same contract as SUPPORTED_IS_VALUES, and the same
 * consequence for anything outside it: a warning rather than a silent zero.
 */
export const SUPPORTED_HAS_VALUES: ReadonlySet<string> = new Set([...HAS_EXPANSIONS.keys(), ...SUPPORTED_IS_VALUES]);

function makeKey(alias: string, value: string): string {
	return `${alias}\u0000${value}`;
}

/** The same (alias, value) pair spelled the way the caller wrote it: `is:split`, `has:artist`. */
function termOf(key: string): string {
	return key.replace("\u0000", ":");
}

/** Return the (alias, value) key for a `field:value` leaf eligible for rewriting, else null. */
function leafKey(node: QueryNode): string | null {
	if (!(node instanceof BinaryOperatorNode) || node.operator !== ":") {
		return null;
	}
	// Python: getattr(node.lhs, "original_attribute", None)
	const alias = node.lhs instanceof CardAttributeNode ? node.lhs.originalAttribute : null;
	const value = (node.rhs as Partial<ValueNode>).value;
	if (alias === null || typeof value !== "string") {
		return null;
	}
	return makeKey(alias, pyLower(value));
}

/** Parse an expansion DSL string into a subtree (the production parser's output root). */
function parseExpansion(dsl: string): QueryNode {
	return parseQuery(dsl).root;
}

/**
 * Every `column:value` leaf under `node`, lowercased — what an expansion left in the tree.
 *
 * Only leaves carrying a STRING value are recorded, because only those can be confused with a term
 * a caller wrote at the granularity anything downstream compares at; a numeric or mana leaf
 * (`toughness>=0`, `m:{W/U}`) has no spelling to mistake.
 */
function collectExpandedLeaves(node: QueryNode, out: QueryTerm[]): void {
	if (node instanceof AndNode || node instanceof OrNode) {
		for (const op of node.operands) collectExpandedLeaves(op, out);
		return;
	}
	if (node instanceof NotNode) {
		collectExpandedLeaves(node.operand, out);
		return;
	}
	if (node instanceof BinaryOperatorNode && node.lhs instanceof CardAttributeNode) {
		const value = (node.rhs as Partial<ValueNode> & { value?: unknown }).value;
		if (typeof value === "string") {
			out.push({ attribute: node.lhs.attributeName, value: value.toLowerCase() });
		}
	}
}

/** Expand derived-predicate leaves in `node`; returns [node, changed]. */
function expand(
	node: QueryNode,
	inProgress: ReadonlySet<string>,
	expanded: ExpandedDerivedTerm[],
): [QueryNode, boolean] {
	const cls = (node as object).constructor;
	if (cls === AndNode || cls === OrNode) {
		let changed = false;
		const operands: QueryNode[] = [];
		for (const op of (node as AndNode | OrNode).operands) {
			const [newOp, opChanged] = expand(op, inProgress, expanded);
			operands.push(newOp);
			changed ||= opChanged;
		}
		return changed ? [cls === AndNode ? new AndNode(operands) : new OrNode(operands), true] : [node, false];
	}
	if (cls === NotNode) {
		const [newOp, changed] = expand((node as NotNode).operand, inProgress, expanded);
		return changed ? [new NotNode(newOp), true] : [node, false];
	}
	const key = leafKey(node);
	const expansion = key === null ? undefined : expansionOf(key);
	if (key !== null && expansion !== undefined && !inProgress.has(key)) {
		// Recurse into the expansion so a definition may itself reference another
		// derived predicate; `inProgress` breaks any (mis)configured cycle.
		const nested = new Set(inProgress);
		nested.add(key);
		const [subtree] = expand(parseExpansion(expansion), nested, expanded);
		// Only the OUTERMOST expansion is recorded: `is:watermark` expands to `has:watermark`, which
		// expands again to `watermark:/./`, and the term the caller wrote — the one any rule keyed on
		// the spelling has to read — is the first of those three, not the second.
		if (inProgress.size === 0) {
			const leaves: QueryTerm[] = [];
			collectExpandedLeaves(subtree, leaves);
			expanded.push({ term: termOf(key), leaves });
		}
		return [subtree, true];
	}
	return [node, false];
}

// `~` IS A METACHARACTER IN SCRYFALL'S DIALECT, and leaving it out of this set was the whole of
// the `o:/~/` bug on this side of the parser: `regexPlainLiteral` read it as the literal tilde,
// `lowerLiteralRegexes` turned `o:/~/` into the substring search `o:~`, and no oracle text on
// earth contains a tilde — 404 here against 19,228 on api.scryfall.com. An ESCAPED tilde counts
// too, because Scryfall's does: `o:/\~/` answers the same 19,228 there (2026-08-28), so the
// backslash does not turn the alias back into a character.
const REGEX_METACHARS = new Set(".*+?()[]{}|^$~");

/**
 * The exact substring an unanchored, metacharacter-free regex matches, else null.
 * Mirrors rewrite._regex_plain_literal (and the engine's regex_tier classification).
 */
export function regexPlainLiteral(pattern: string): string | null {
	const out: string[] = [];
	const chars = [...pattern];
	for (let i = 0; i < chars.length; i++) {
		const c = chars[i] as string;
		if (c === "\\") {
			i++;
			const nxt = chars[i];
			if (nxt === undefined || isAsciiAlnum(nxt)) {
				return null; // class escape (\d \w \b …) or a dangling backslash
			}
			// `\~` is still the self-reference alias, not an escaped tilde — see REGEX_METACHARS.
			if (nxt === "~") return null;
			out.push(nxt);
		} else if (REGEX_METACHARS.has(c)) {
			return null;
		} else {
			out.push(c);
		}
	}
	const joined = out.join("");
	return joined === "" ? null : joined; // empty pattern matches everything -> leave it a regex
}

/**
 * Whether a leaf's LHS names a column where a bare value is a SUBSTRING test.
 *
 * An unresolvable attribute (no field infos — a keyword the compat layer has already decided to
 * warn about) keeps the old behaviour of lowering, so nothing that used to answer stops.
 */
function isTextColumnLeaf(node: BinaryOperatorNode): boolean {
	if (!(node.lhs instanceof CardAttributeNode)) return true;
	const infos = node.lhs.fieldInfos;
	return infos.length === 0 || infos.some((fi) => fi.parserClass === ParserClass.TEXT);
}

/** Rewrite plain-literal regex leaves to substring leaves, in place, recording which terms. */
function lowerRegexLeaves(node: QueryNode, lowered: LoweredRegexTerm[]): void {
	if (node instanceof AndNode || node instanceof OrNode) {
		for (const op of node.operands) lowerRegexLeaves(op, lowered);
	} else if (node instanceof NotNode) {
		lowerRegexLeaves(node.operand, lowered);
	} else if (node instanceof BinaryOperatorNode && node.operator === ":" && node.rhs instanceof RegexValueNode) {
		// TEXT COLUMNS ONLY, because "the substring this pattern spells" is only a legal value
		// where a bare value IS a substring test. `mana:` is the one non-text column that can
		// carry a pattern (see Parser.parseManaValue), and there the two readings are different
		// queries: measured on api.scryfall.com 2026-08-28, `mana:/p/ mv=1` is 9 — every one
		// Phyrexian, the pattern run against the cost STRING — while the lowered `mana:p` is
		// `Invalid expression “mana:p” was ignored. Unknown mana symbols “P”.` and answers the
		// unfiltered 3,244. Lowering it would have thrown the whole filter away silently.
		if (!isTextColumnLeaf(node)) return;
		const literal = regexPlainLiteral(node.rhs.value);
		if (literal !== null) {
			// LITERAL, not a bare word: a regex matches the stored name as written, so the
			// lowered form must keep the quoted spelling's semantics rather than pick up the
			// bare word's separator/diacritic fold. Measured on api.scryfall.com 2026-08-16:
			// `name:/lim-dul/` answers 0 and `name:/Lim-D.l/` answers 8, so `/lim-dul/` is NOT
			// the fold that `name:limdul` (8) applies.
			//
			// `regexDerived` and the column list are the SAME fact recorded twice, deliberately:
			// on the node for whoever holds the AST, and on the Query for the route layer, which
			// only ever sees the wire tree and cannot see either flag there. See
			// `Query.loweredRegexTerms`.
			node.rhs = new StringValueNode(literal, true, true);
			if (node.lhs instanceof CardAttributeNode) {
				lowered.push({ attribute: node.lhs.attributeName, value: literal.toLowerCase() });
			}
		}
	}
}

/** Rewrite plain-literal regex leaves (`o:/foo/` -> `o:foo`) to substring leaves. */
export function lowerLiteralRegexes(query: Query): Query {
	const lowered: LoweredRegexTerm[] = [];
	lowerRegexLeaves(query.root, lowered);
	query.loweredRegexTerms = lowered;
	return query;
}

/**
 * Rewrite derived-predicate leaves (frame synonyms, derivable `is:`) into primitive subtrees,
 * recording which terms were replaced and what each left behind.
 *
 * The record is not bookkeeping: the rewrite makes `is:split` and `layout:split` the same tree, and
 * one consumer above the parser has to keep telling them apart. See `Query.expandedDerivedTerms`.
 */
export function expandDerivedPredicates(query: Query): Query {
	const expanded: ExpandedDerivedTerm[] = [];
	const [root, changed] = expand(query.root, new Set(), expanded);
	if (!changed) {
		return query;
	}
	const out = flattenNestedOperations(new Query(root));
	out.expandedDerivedTerms = expanded;
	return out;
}

/** One directive as found in the query: name, value, and whether it was nested. */
/**
 * Remove directive leaves, appending them to `found` in source order.
 *
 * Returns null when the node vanishes entirely (it WAS a directive, or a
 * compound made only of directives). A directive is removed as if never
 * written: inside an Or it does not make the Or true, and a negated directive
 * is still just a directive — Scryfall ignores the negation, so `-unique:art`
 * dedups by artwork exactly as `unique:art` does.
 *
 * `nested` marks directives under an Or or a negation. A directive always
 * applies to the WHOLE search, so one written inside such a group LOOKS scoped
 * and is not; the route layer turns the flag into an explicit warning rather
 * than a silent surprise. Parenthesised AND groups do not count — conjunction
 * is flat, so `(t:goblin sort:x) t:elf` means exactly `t:goblin sort:x t:elf`.
 */
function stripDirectives(node: QueryNode, found: DirectiveFound[], nested: boolean): QueryNode | null {
	if (node instanceof DirectiveNode) {
		found.push({ name: node.name, value: node.value, nested });
		return null;
	}
	if (node instanceof AndNode || node instanceof OrNode) {
		const innerNested = nested || node instanceof OrNode;
		const ops = node.operands.map((op) => stripDirectives(op, found, innerNested));
		const kept = ops.filter((op): op is QueryNode => op !== null);
		if (kept.length === 0) {
			return null;
		}
		if (kept.length === 1) {
			return kept[0] as QueryNode;
		}
		const unchanged = kept.length === node.operands.length && kept.every((op, i) => op === node.operands[i]);
		if (unchanged) {
			return node;
		}
		return node instanceof AndNode ? new AndNode(kept) : new OrNode(kept);
	}
	if (node instanceof NotNode) {
		const inner = stripDirectives(node.operand, found, true);
		if (inner === null) {
			return null;
		}
		return inner === node.operand ? node : new NotNode(inner);
	}
	return node;
}

/**
 * Strip result-shape directives from the filter tree, returning them alongside it.
 *
 * A query that is nothing but directives filters as the empty query does.
 */
export function extractDirectives(query: Query): { query: Query; directives: DirectiveFound[] } {
	const found: DirectiveFound[] = [];
	const root = stripDirectives(query.root, found, false);
	if (found.length === 0) {
		return { query, directives: [] };
	}
	return { query: new Query(root ?? new TrueNode()), directives: found };
}

// The post-parse rewrite pipeline, applied in order at the shared parse seam.
/** Append a warning for every `is:`/`has:` leaf naming a value this server cannot answer. */
function collectUnsupportedIs(node: QueryNode, found: string[]): void {
	const cls = (node as object).constructor;
	if (cls === AndNode || cls === OrNode) {
		for (const op of (node as AndNode | OrNode).operands) collectUnsupportedIs(op, found);
		return;
	}
	if (cls === NotNode) {
		collectUnsupportedIs((node as NotNode).operand, found);
		return;
	}
	const key = leafKey(node);
	if (key === null) return;
	const sep = key.indexOf("\u0000");
	const alias = key.slice(0, sep);
	const value = key.slice(sep + 1);
	// `not:` is `-is:` (negateNotPrefix runs after this), so its vocabulary is `is:`'s. `game:`
	// carries its own closed vocabulary, and reaches here BEFORE prefixGameValues rewrites it —
	// which is why this reads the value the caller wrote rather than the `game_` tag it becomes.
	const supported =
		alias === "is" || alias === "not"
			? SUPPORTED_IS_VALUES
			: alias === "has"
				? SUPPORTED_HAS_VALUES
				: alias === "game"
					? GAME_IS_TAGS
					: null;
	if (supported === null || supported.has(value)) return;
	found.push(
		`Unsupported term \u201c${alias}:${value}\u201d: this server has no data for that predicate, so it matched no cards.`,
	);
}

/**
 * Warnings for the `is:` values in `query` that this server cannot answer, in source order.
 *
 * A tag no row carries is indistinguishable from a tag every row happens to miss: both come back as
 * zero results, and the caller cannot tell an empty answer from an unimplemented predicate.
 * Scryfall answers an unknown `is:` value by IGNORING the term and warning (measured 2026-08-16:
 * `is:notarealtag e:khm` returns the whole set with "Invalid expression … was ignored"). This server
 * keeps the term — so the result is a no-match, not a widened one — and says so, which is the honest
 * version of the same courtesy. Whether to adopt the ignore-and-continue policy wholesale is a
 * separate decision that touches every operator, not just this one.
 *
 * Runs BEFORE `expandDerivedPredicates`, which replaces exactly the leaves this reads.
 */
export function unsupportedIsWarnings(query: Query): string[] {
	const found: string[] = [];
	collectUnsupportedIs(query.root, found);
	return found;
}

/**
 * Replace `not:value` leaves with `NotNode(is:value)`; return `[node, changed]`.
 *
 * Reuses the leaf's own operator and rhs untouched — only `lhs` changes, from the `not` FieldInfo
 * to `is`'s — so the wrapped leaf is indistinguishable from a user-typed `is:value` and
 * expandDerivedPredicates (which runs next) still applies is:'s expansion table to it (`not:vanilla`
 * negates the same subtree `is:vanilla` expands to).
 */
function swapNotLeaves(node: QueryNode): [QueryNode, boolean] {
	const cls = (node as object).constructor;
	if (cls === AndNode || cls === OrNode) {
		let changed = false;
		const operands: QueryNode[] = [];
		for (const op of (node as AndNode | OrNode).operands) {
			const [newOp, opChanged] = swapNotLeaves(op);
			operands.push(newOp);
			changed ||= opChanged;
		}
		return changed ? [cls === AndNode ? new AndNode(operands) : new OrNode(operands), true] : [node, false];
	}
	if (cls === NotNode) {
		const [newOp, changed] = swapNotLeaves((node as NotNode).operand);
		return changed ? [new NotNode(newOp), true] : [node, false];
	}
	if (
		node instanceof BinaryOperatorNode &&
		node.lhs instanceof CardAttributeNode &&
		node.lhs.originalAttribute === "not"
	) {
		const isLhs = new CardAttributeNode("is", node.lhs.matchedParserClass);
		// `type(node)(...)`: the leaf is always a CardBinaryOperatorNode here (the parser builds no
		// other BinaryOperatorNode with a CardAttributeNode lhs), and rebuilding through that class
		// is what keeps the constructor's own lowering intact.
		return [new NotNode(new CardBinaryOperatorNode(isLhs, node.operator, node.rhs)), true];
	}
	return [node, false];
}

/**
 * Rewrite `not:value` leaves into `NotNode(is:value)`.
 *
 * Scryfall's docs: `is:` "has a convenient inverted mode `not:` which is the same as `-is:`". Runs
 * FIRST so every later pass sees a plain `is:` leaf under a NotNode; flattening afterward folds the
 * new NotNode into whatever surrounds it exactly as a typed `-is:` would have been.
 */
export function negateNotPrefix(query: Query): Query {
	const [root, changed] = swapNotLeaves(query.root);
	if (!changed) {
		return query;
	}
	return flattenNestedOperations(new Query(root));
}

/** Replace `game:value` leaves with the `is:game_value` tag leaf; return `[node, changed]`. */
function swapGameLeaves(node: QueryNode): [QueryNode, boolean] {
	const cls = (node as object).constructor;
	if (cls === AndNode || cls === OrNode) {
		let changed = false;
		const operands: QueryNode[] = [];
		for (const op of (node as AndNode | OrNode).operands) {
			const [newOp, opChanged] = swapGameLeaves(op);
			operands.push(newOp);
			changed ||= opChanged;
		}
		return changed ? [cls === AndNode ? new AndNode(operands) : new OrNode(operands), true] : [node, false];
	}
	if (cls === NotNode) {
		const [newOp, changed] = swapGameLeaves((node as NotNode).operand);
		return changed ? [new NotNode(newOp), true] : [node, false];
	}
	if (
		node instanceof BinaryOperatorNode &&
		node.lhs instanceof CardAttributeNode &&
		node.lhs.originalAttribute === "game"
	) {
		const value = (node.rhs as Partial<ValueNode>).value;
		if (typeof value !== "string") return [node, false];
		// A REGEX VALUE FOLDS TOO, and deliberately: a `RegexValueNode` carries its pattern as a
		// plain string, so `game:/^prom/` becomes the tag `game_^prom` — one no row carries — rather
		// than surviving as a regex over `card_is_tags`, where `^prom` would have matched the
		// `promo` tag. That is the same collision the prefix exists to prevent, arriving through the
		// one value shape that is not a literal. `/cards/search` never gets this far: the compat
		// surface drops it with Scryfall's own `Unknown regular expression keyword “game”.`
		const isLhs = new CardAttributeNode("is", node.lhs.matchedParserClass);
		return [new CardBinaryOperatorNode(isLhs, node.operator, new StringValueNode(gameTagKey(pyLower(value)))), true];
	}
	return [node, false];
}

/**
 * Rewrite `game:paper` into the `is:game_paper` tag leaf the importer stores.
 *
 * ─── WHY A PASS AND NOT A DERIVED_EXPANSIONS ROW ─────────────────────────────────────────────
 *
 * Because the mapping has to be TOTAL. An expansion table covers the values it lists and leaves
 * every other one alone — and `game:` shares its column with `is:`, so an unlisted `game:promo`
 * would fall through as the tag `promo` and answer 6,126 promo printings where api.scryfall.com
 * answers ``Unknown game `promo` `` and ignores the term. Every `game:` value goes through
 * `gameTagKey` here, so a value outside the vocabulary becomes a `game_promo` tag no row carries:
 * a no-match, which is the honest end of "this server has no data for that", and
 * `collectUnsupportedIs` has already said so in a warning.
 *
 * Runs FIRST, before `negateNotPrefix`, so every later pass — and every leaf-spelling rule
 * downstream — sees an ordinary `is:` leaf. `-game:paper` is 1 on `e:khm t:god` there against
 * `game:paper`'s 12, so the negation is nothing special: it wraps the rewritten leaf exactly as
 * it wrapped the original.
 */
export function prefixGameValues(query: Query): Query {
	const [root, changed] = swapGameLeaves(query.root);
	if (!changed) {
		return query;
	}
	return flattenNestedOperations(new Query(root));
}

/** The aliases a pass below reads: `is:`, `not:`, `has:`, `game:` and whatever else has an expansion. */
const REWRITTEN_ALIASES: ReadonlySet<string> = new Set([
	"is",
	"not",
	"has",
	"game",
	...[...DERIVED_EXPANSIONS.keys()].map((key) => key.slice(0, key.indexOf("\u0000"))),
]);

/**
 * Whether any leaf is one a pass of `rewriteQuery` could touch: a directive, a regex, or a term under
 * one of the aliases above. Each pass walks the whole tree and returns it untouched for any other, so
 * a list of words was walked six times for nothing.
 */
export function hasRewritableLeaf(node: QueryNode): boolean {
	if (node instanceof AndNode || node instanceof OrNode) return node.operands.some(hasRewritableLeaf);
	if (node instanceof NotNode) return hasRewritableLeaf(node.operand);
	if (node instanceof DirectiveNode) return true;
	if (!(node instanceof BinaryOperatorNode)) return false;
	return (
		node.rhs instanceof RegexValueNode ||
		(node.lhs instanceof CardAttributeNode && REWRITTEN_ALIASES.has(node.lhs.originalAttribute))
	);
}

const REWRITE_PASSES: ReadonlyArray<(q: Query) => Query> = [
	prefixGameValues,
	negateNotPrefix,
	expandDerivedPredicates,
	lowerLiteralRegexes,
];

/**
 * A hashable key for one operand, order-insensitive within a compound
 * (mirrors rewrite._operand_dedup_key).
 *
 * A compound's key folds its children into a SET, so `AND(cmc<2, c=w)` and `AND(c=w, cmc<2)` are
 * one operand under a shared OR — which is the case a written-order key would miss and the whole
 * reason the key is not just the serialized subtree.
 *
 * LEAVES KEY ON THEIR RAW FIELDS, exactly as upstream's `hash(node)` does — NOT on their wire
 * JSON, which this used to do. The wire form is rendered: titlecased type names, collated card
 * names, `2` against `2.0`. Python's hashes read the fields as typed (nodes.py): a ValueNode is
 * `(class, value)` with `2 == 2.0`, an AttributeNode `(class, attribute_name)` — the mapped
 * column, never the alias the user wrote — a BinaryOperatorNode `(class, lhs, operator, rhs)`,
 * ExactNameNode `("ExactNameNode", value)`, TrueNode a constant, and `literal` is in none of
 * them. Keying on the rendering diverged both ways: `t:goblin t:Goblin` collapsed here and not
 * upstream, `name:fire name:"fire"` collapsed upstream and not here. Every leaf class the parser
 * emits is enumerated below; anything else falls back to its canonical JSON.
 */
function dedupKeyOf(item: Normalized): string {
	if (item.key === undefined) {
		const { node, operands } = item;
		if (operands !== undefined) {
			item.key = `${node.nodeType}(${operands.map(dedupKeyOf).sort().join(",")})`;
		} else if (node instanceof NotNode) {
			item.key = `NotNode(${dedupKeyOf(item.operand as Normalized)})`;
		} else {
			item.key = `leaf:${leafHashKey(node)}`;
		}
	}
	return item.key;
}

/** `leafHashKey` of an attribute, by its FieldInfo, which fixes the column and so the whole key. */
const FIELD_KEYS = new WeakMap<FieldInfo, string>();

/** The raw-field key of one non-compound node: upstream's `hash(node)`, spelled structurally. */
function leafHashKey(node: QueryNode): string {
	if (node instanceof BinaryOperatorNode) {
		return `${node.nodeType}(${leafHashKey(node.lhs)},${JSON.stringify(node.operator)},${leafHashKey(node.rhs)})`;
	}
	if (node instanceof CardAttributeNode) {
		// THE LEGALITY ALIAS IS PART OF WHAT A TERM MEANS: `f:`, `banned:` and `restricted:` all map
		// to `card_legalities`, and which one was written decides the status the engine tests. Keyed
		// on the column alone, `f:vintage restricted:vintage` deduplicated to `f:vintage` and answered
		// 32,443 cards where api.scryfall.com answers 52 (measured 2026-11-23); `banned:x f:x` the same.
		if (node.attributeName === "card_legalities") {
			return `${node.nodeType}(${JSON.stringify(node.attributeName)},${JSON.stringify(legalityStatusOf(node.originalAttribute))})`;
		}
		// THE FIELD, NOT THE COLUMN (upstream #1098, CardAttributeNode._identity): two FieldInfos can
		// share a column and ask different questions of it. `date:` and `year:` both read
		// `released_at`, so keyed on the column `date:2020 year:2020` deduplicated to `date:2020` —
		// the one day 2020-01-01 where the pair means that day AND that year. The resolved FieldInfo
		// is the (aliases, parser class) pair, so plain synonyms (`c`/`color`, `t`/`type`) still key
		// alike and a genuinely repeated filter still collapses.
		const field = node.fieldInfos[0] as FieldInfo;
		let key = FIELD_KEYS.get(field);
		if (key === undefined) {
			key = `${node.nodeType}(${JSON.stringify(node.attributeName)},${JSON.stringify(field.parserClass)},${JSON.stringify(field.searchAliases)})`;
			FIELD_KEYS.set(field, key);
		}
		return key;
	}
	if (node instanceof NumericValueNode) {
		// Python: hash(2) == hash(2.0) and 2 == 2.0, so an integral float keys as its int.
		const n = node.value;
		const rendered =
			n.isFloat && !Number.isInteger(n.toNumber()) ? String(n.toNumber()) : n.toBigIntTruncated().toString();
		return `${node.nodeType}(${rendered})`;
	}
	if (
		node instanceof StringValueNode ||
		node instanceof ManaValueNode ||
		node instanceof RegexValueNode ||
		node instanceof ExactNameNode
	) {
		return `${node.nodeType}(${JSON.stringify(node.value)})`;
	}
	if (node instanceof TrueNode) return "TrueNode";
	return `json:${canonicalStringify(nodeToJson(node) as FilterValue)}`;
}

/** Which status a legality alias tests: `f:`, `format:` and `legal:` are one term; `banned:` and `restricted:` their own. */
function legalityStatusOf(originalAttribute: string): string {
	return originalAttribute === "banned" || originalAttribute === "restricted" ? originalAttribute : "legal";
}

/**
 * A subtree with nothing left to flatten or drop, and what its dedup key is made of. The key is kept
 * once asked for: worked out afresh at each level, a leaf was keyed once per compound above it.
 */
interface Normalized {
	readonly node: QueryNode;
	readonly changed: boolean;
	/** What an AND or OR holds, no two keyed alike. */
	readonly operands?: readonly Normalized[];
	/** What a NOT negates. */
	readonly operand?: Normalized;
	key?: string;
}

/** Bottom-up flatten, dedupe, and unwrap singleton And/Or nodes. */
function normalizeCompoundOperands(node: QueryNode): Normalized {
	if (node instanceof AndNode || node instanceof OrNode) {
		const ctor = node instanceof AndNode ? AndNode : OrNode;
		let changed = false;
		// Drop duplicate operands, keeping the first. Order-insensitive within one compound.
		const seen = new Set<string>();
		const operands: Normalized[] = [];
		const add = (item: Normalized): void => {
			const key = dedupKeyOf(item);
			if (seen.has(key)) {
				changed = true;
				return;
			}
			seen.add(key);
			operands.push(item);
		};
		for (const operand of node.operands) {
			const normalized = normalizeCompoundOperands(operand);
			// Same-type children merge upward: the pass runs bottom-up, so a child that BECAME this
			// type during its own normalization is absorbed here rather than needing a second sweep.
			if (normalized.node instanceof ctor) {
				changed = true;
				for (const item of normalized.operands as readonly Normalized[]) add(item);
			} else {
				changed ||= normalized.changed;
				add(normalized);
			}
		}
		if (operands.length === 1) return { ...(operands[0] as Normalized), changed: true };
		if (!changed || operands.length === 0) return { node, changed, operands };
		return { node: new ctor(operands.map((item) => item.node)), changed: true, operands };
	}
	if (node instanceof NotNode) {
		const operand = normalizeCompoundOperands(node.operand);
		return { node: operand.changed ? new NotNode(operand.node) : node, changed: operand.changed, operand };
	}
	return { node, changed: false };
}

/**
 * Flatten nested AND/OR chains, drop duplicate operands, unwrap singleton compounds
 * (port of rewrite.flatten_and_deduplicate_compounds, upstream #1050).
 *
 * Runs LATE — after `validateRegexPatterns` — so two identical regex leaves still both count
 * toward the public leaf limit. Deduping first would let `o:/…/ o:/…/ …` past a budget the
 * repetition is exactly what the budget is for.
 *
 * The out-of-band term lists ride across the fresh Query. Upstream's version drops them, because
 * `Query.directives` there is written after this pass by a caller that re-reads it; here
 * `parseScryfallQueryWithDirectives` reads them off the returned object, so losing them would
 * silently stop applying every in-query `sort:`/`unique:` the moment a query also contained a
 * duplicate operand.
 */
export function flattenAndDeduplicateCompounds(queryIn: Query): Query {
	// No separate pre-flatten (upstream #1054 removed one here): `normalizeCompoundOperands` already
	// merges a same-type child into its parent's operand list as part of its own bottom-up walk (the
	// `normalized.node instanceof ctor` branch above), which is exactly what `flattenNestedOperations`
	// does — so calling it first flattened the same chains twice, rebuilding every node with nothing
	// left for the second pass to change.
	const { node: root, changed } = normalizeCompoundOperands(queryIn.root);
	if (!changed) return queryIn;
	const out = new Query(root);
	out.directives = queryIn.directives;
	out.warnings = queryIn.warnings;
	out.loweredRegexTerms = queryIn.loweredRegexTerms;
	out.expandedDerivedTerms = queryIn.expandedDerivedTerms;
	return out;
}

/** Apply every post-parse AST rewrite, in order. The single seam both parsers call. */
export function rewriteQuery(queryIn: Query): Query {
	if (!hasRewritableLeaf(queryIn.root)) {
		// What the passes would have attached: nothing, whatever an earlier rewrite of this Query left.
		queryIn.directives = [];
		queryIn.warnings = [];
		queryIn.loweredRegexTerms = [];
		return queryIn;
	}
	// The `is:` check reads the very leaves expandDerivedPredicates replaces, so it runs first.
	// Strip next: a directive is not a filter, so no pass should ever see one. Both the pairs and
	// the warnings are attached AFTER, because each pass returns a fresh Query.
	const warnings = unsupportedIsWarnings(queryIn);
	const { query: stripped, directives } = extractDirectives(queryIn);
	let query = stripped;
	for (const rewritePass of REWRITE_PASSES) {
		query = rewritePass(query);
	}
	query.directives = directives;
	query.warnings = warnings;
	return query;
}
