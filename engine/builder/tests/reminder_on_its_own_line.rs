//! A reminder on a line of its own leaves the line behind, empty, in what `o:` searches — through
//! the whole native pipeline: Scryfall JSON → transform → finalize → store → query.
//!
//! Each half of a Room ends in "\n(You may cast either half. …)". api.scryfall.com takes the
//! reminder and keeps the line break, so `t:room o:/^$/` is 61 printings there; this engine took
//! the break as well and answered none. Nothing about it is a Room's: `o:/\n$/ include:extras` is
//! 135 printings, meld halves, tokens and theme cards among them, and each ends a face so. Every
//! assertion is a probe measured there on 2026-12-24, scoped to the four cards below, but for the
//! last test, whose creatures are made up.
//!
//! `\n$` is the probe, not `^$`: Scryfall answers `o:/^$/` for every one-faced card, Lightning Bolt
//! included, which is a difference of its own and not this file's. Only the two-faced cards are
//! asked it here.

use std::sync::atomic::{AtomicUsize, Ordering};

use card_engine::{BufferStore, QueryOptions};
use serde_json::{json, Value};
use sylvan_store_builder::tags::TagData;
use sylvan_store_builder::transform::{finalize, transform_row};

/// A Room, a meld half, and two controls: a reminder that ends its line (cleave's) and a two-faced
/// card with no reminder.
const FIXTURES: &[&str] = &[
    "meat_locker_drowned_diner_dsk_65",
    "hanweir_garrison_emn_130",
    "fierce_retribution_vow_13",
    "fire_ice",
];

fn fixture(name: &str) -> Value {
    let path = format!("{}/src/fixtures/{name}.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn store() -> BufferStore {
    store_of(&FIXTURES.iter().map(|name| fixture(name)).collect::<Vec<_>>())
}

fn store_of(objects: &[Value]) -> BufferStore {
    // One directory per CALL, not per process: the tests below run on parallel threads of one
    // process, and a shared directory lets one test delete the store file another is reading.
    static BUILDS: AtomicUsize = AtomicUsize::new(0);
    let build = BUILDS.fetch_add(1, Ordering::Relaxed);
    let drafts = objects.iter().map(|card| transform_row(card, true).unwrap().unwrap()).collect();
    let rows: Vec<Value> = finalize(drafts, &TagData::default()).collect();
    let out_dir = std::env::temp_dir().join(format!("sylvan-reminder-line-{}-{build}", std::process::id()));
    let manifest = sylvan_store_builder::build_store(rows.into_iter(), &out_dir, "1754000000").expect("build");
    let bytes = std::fs::read(out_dir.join(&manifest.store_key)).unwrap();
    std::fs::remove_dir_all(&out_dir).ok();
    BufferStore::from_bytes(&bytes).expect("store loads")
}

fn regex(alias: &str, pattern: &str) -> Value {
    json!({
        "node_type": "CardBinaryOperatorNode",
        "kwargs": {
            "lhs": {"node_type": "CardAttributeNode", "kwargs": {"attribute_name": "oracle_text", "original_attribute": alias}},
            "op": ":",
            "rhs": {"node_type": "RegexValueNode", "kwargs": {"value": pattern}},
        },
    })
}

/// Every card a tree matches, as full card objects, by name.
fn cards(store: &BufferStore, tree: &Value) -> Vec<Value> {
    let opts = QueryOptions {
        unique: "card".to_owned(),
        orderby: "name".to_owned(),
        fields: Some(["scryfall_id", "name", "oracle_text", "card_faces"].map(str::to_owned).to_vec()),
        ..QueryOptions::default()
    };
    let bytes = store.scryfall_search_bytes(tree, &opts, "https://sylvan.example").expect("query");
    let text = std::str::from_utf8(&bytes).unwrap();
    let (_, body) = text.split_once('\n').unwrap();
    serde_json::from_str::<Vec<Value>>(body).unwrap()
}

fn names(store: &BufferStore, alias: &str, pattern: &str) -> Vec<String> {
    cards(store, &regex(alias, pattern)).iter().map(|c| c["name"].as_str().unwrap().to_owned()).collect()
}

const NONE: [&str; 0] = [];
const ROOM: &str = "Meat Locker // Drowned Diner";
const MELD: &str = "Hanweir Garrison";

#[test]
fn the_reminders_line_stays_and_is_empty() {
    let store = store();
    assert_eq!(names(&store, "o", r"\n$"), [MELD, ROOM]);
    let empty_line = names(&store, "o", "^$");
    assert!(empty_line.contains(&ROOM.to_owned()), "{empty_line:?}");
    assert!(!empty_line.contains(&"Fire // Ice".to_owned()), "{empty_line:?}");
    assert_eq!(names(&store, "o", r"attacking\.\n$"), [MELD]);
    // Both halves of the Room, each on its own.
    assert_eq!(names(&store, "o", r"on it\.\n$"), [ROOM]);
    assert_eq!(names(&store, "o", r"discard a card\.\n$"), [ROOM]);
    // One break, and the text before it still ends its line.
    assert_eq!(names(&store, "o", r"\n\n"), NONE);
    assert_eq!(names(&store, "o", r"attacking\.$"), [MELD]);
    assert_eq!(names(&store, "o", r"on it\.$"), [ROOM]);
}

#[test]
fn a_negated_term_sees_the_line_too() {
    let store = store();
    let not = json!({"node_type": "NotNode", "kwargs": {"operand": regex("o", r"\n$")}});
    let left: Vec<Value> = cards(&store, &not).iter().map(|c| c["name"].clone()).collect();
    assert_eq!(left, ["Fierce Retribution", "Fire // Ice"]);
}

#[test]
fn a_reminder_that_ends_its_line_still_gives_up_its_space() {
    let store = store();
    // Meat Locker's stun reminder and cleave's: no space is left before the break.
    assert_eq!(names(&store, "o", r" $"), NONE);
    assert_eq!(names(&store, "o", r"on it\. \n"), NONE);
    assert_eq!(names(&store, "o", r"cleave \{5\}\{w\}\ndestroy"), ["Fierce Retribution"]);
    assert_eq!(names(&store, "o", r"\("), NONE);
}

#[test]
fn the_faces_the_full_text_and_the_printed_text_are_untouched() {
    let store = store();
    assert_eq!(names(&store, "o", r"on it(.|\n)*when you unlock"), NONE, "no pattern crosses the two faces");
    assert!(!names(&store, "fo", "^$").contains(&ROOM.to_owned()));
    assert_eq!(names(&store, "fo", r"\n$"), NONE);
    assert_eq!(names(&store, "fo", r"attacking\.\n\(melds with hanweir battlements\.\)$"), [MELD]);
    let found = cards(&store, &regex("o", r"\n$"));
    assert_eq!(found[0]["oracle_text"], fixture("hanweir_garrison_emn_130")["oracle_text"]);
    let printed = fixture("meat_locker_drowned_diner_dsk_65");
    for face in 0..2 {
        assert_eq!(found[1]["card_faces"][face]["oracle_text"], printed["card_faces"][face]["oracle_text"]);
    }
}

/// `is:vanilla` reads the same text and asks whether anything is left of it. Two lines of nothing
/// but reminders leave the break between them, and the creature is as vanilla as with one line. No
/// printed creature is so (the theme card Vampires is, and is no creature), so this one is made up.
#[test]
fn a_creature_of_two_reminder_lines_is_still_vanilla() {
    let creature = |name: &str, id: &str, text: &str| {
        let mut card = fixture("hanweir_garrison_emn_130");
        for (key, value) in [("name", name), ("id", id), ("oracle_id", id), ("oracle_text", text)] {
            card[key] = json!(value);
        }
        card
    };
    let store = store_of(&[
        creature("Two Reminders", "00000000-0000-4000-8000-000000000001", "(Reminder one.)\n(Reminder two.)"),
        creature("One Ability", "00000000-0000-4000-8000-000000000002", "Flying\n(Reminder two.)"),
    ]);
    assert_eq!(names(&store, "o", r"^\n$"), ["Two Reminders"], "the break is there to be trimmed");
    let vanilla = json!({
        "node_type": "CardBinaryOperatorNode",
        "kwargs": {
            "lhs": {"node_type": "CardAttributeNode", "kwargs": {"attribute_name": "card_is_tags", "original_attribute": "is"}},
            "op": ":",
            "rhs": ["vanilla"],
        },
    });
    let found: Vec<Value> = cards(&store, &vanilla).iter().map(|c| c["name"].clone()).collect();
    assert_eq!(found, ["Two Reminders"]);
}
