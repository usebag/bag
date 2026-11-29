use super::{Category, classify, first_non_public, is_ip_literal_host, parse_ip};
use std::collections::BTreeMap;
use std::net::IpAddr;

/// The shared case file, which packages/core/test/net.test.ts reads too: the two cores cannot hold different rows.
const CASES: &str = include_str!("../../../../spec/vectors/net.json");

fn cases() -> serde_json::Value {
    serde_json::from_str(CASES).expect("spec/vectors/net.json is JSON")
}

fn texts(v: &serde_json::Value) -> Vec<String> {
    v.as_array().expect("a list").iter().map(|t| t.as_str().expect("a string").to_owned()).collect()
}

/// Its `classified` rows: an address and its category's name.
fn classified() -> Vec<(String, String)> {
    let v = cases();
    let rows = v["classified"].as_array().expect("classified rows");
    rows.iter().map(|r| (r[0].as_str().unwrap().to_owned(), r[1].as_str().unwrap().to_owned())).collect()
}

fn category(name: &str) -> Category {
    Category::ALL.into_iter().find(|c| c.as_str() == name).unwrap_or_else(|| panic!("no category {name}"))
}

#[test]
fn every_row_of_the_table_classifies_as_its_category() {
    for (text, name) in classified() {
        let ip = parse_ip(&text).unwrap_or_else(|| panic!("{text} is an address"));
        assert_eq!(classify(ip), category(&name), "{text}");
        assert_eq!(classify(ip).is_public(), name == "public", "{text}");
    }
}

#[test]
fn the_table_has_every_category_with_these_counts() {
    let mut counts: BTreeMap<&str, usize> = Category::ALL.iter().map(|c| (c.as_str(), 0)).collect();
    let rows = classified();
    for (_, name) in &rows {
        *counts.get_mut(name.as_str()).unwrap() += 1;
    }
    let expected = [
        ("public", 32),
        ("unspecified", 3),
        ("loopback", 5),
        ("link-local", 6),
        ("private", 8),
        ("shared", 2),
        ("ula", 3),
        ("multicast", 4),
        ("documentation", 5),
        ("benchmarking", 2),
        ("special", 8),
        ("reserved", 10),
    ];
    assert_eq!(counts, expected.into_iter().collect());
    let distinct: std::collections::BTreeSet<&str> = rows.iter().map(|(t, _)| t.as_str()).collect();
    assert_eq!((rows.len(), distinct.len()), (88, 88));
}

#[test]
fn text_that_is_no_address_parses_to_none() {
    let unparsed = texts(&cases()["unparsed"]);
    assert_eq!(unparsed.len(), 21);
    for text in unparsed {
        assert_eq!(parse_ip(&text), None, "{text:?}");
    }
}

#[test]
fn the_names_are_the_typescript_core_s() {
    let names: Vec<&str> = Category::ALL.iter().map(|c| c.as_str()).collect();
    assert_eq!(
        names,
        [
            "public",
            "unspecified",
            "loopback",
            "link-local",
            "private",
            "shared",
            "ula",
            "multicast",
            "documentation",
            "benchmarking",
            "special",
            "reserved"
        ]
    );
}

#[test]
fn a_host_is_judged_by_its_first_address_that_is_not_public() {
    let ip = |t: &str| t.parse::<IpAddr>().unwrap();
    assert_eq!(first_non_public(&[]), None);
    assert_eq!(first_non_public(&[ip("8.8.8.8"), ip("2606:4700:4700::1111")]), None);
    assert_eq!(
        first_non_public(&[ip("8.8.8.8"), ip("10.0.0.1"), ip("127.0.0.1")]),
        Some((ip("10.0.0.1"), Category::Private))
    );
}

#[test]
fn ip_literal_hosts_are_the_typescript_core_s() {
    let cases = [
        ("1.2.3.4", true),
        ("127.1", true),
        ("0177.0.0.1", true),
        ("0x7f.1", true),
        ("1.0x7f", true),
        ("1.0X7F", true),
        ("example.0x", true),
        ("2130706433", true),
        ("1.2.3.4.", true),
        ("::1", true),
        ("[::1]", true),
        ("[fe80::1]", true),
        ("acme.example", false),
        ("acme.example.", false),
        ("0x7f.example", false),
        ("a1.b2", false),
        ("1a.2b", false),
        (".", false),
        ("", false),
        ("[acme.example]", false),
    ];
    for (host, literal) in cases {
        assert_eq!(is_ip_literal_host(host), literal, "{host:?}");
    }
    assert!(!is_ip_literal_host("0x7g") && !is_ip_literal_host("a..") && !is_ip_literal_host("["));
}

#[test]
fn every_block_of_the_special_purpose_registries_is_not_public_and_the_space_beside_it_is() {
    let v = cases();
    let blocks = v["registry"].as_array().expect("registry rows");
    assert_eq!(blocks.len(), 50);
    for b in blocks {
        let block = b["block"].as_str().expect("a block");
        for text in texts(&b["inside"]) {
            let ip = parse_ip(&text).unwrap_or_else(|| panic!("{text} is an address"));
            assert!(!classify(ip).is_public(), "{block}: {text}");
        }
        for text in texts(&b["public"]) {
            let ip = parse_ip(&text).unwrap_or_else(|| panic!("{text} is an address"));
            assert!(classify(ip).is_public(), "{block}: {text}");
        }
    }
}
