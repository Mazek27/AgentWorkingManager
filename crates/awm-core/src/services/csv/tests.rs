//! Ported from `services/csv.test.ts`, plus the Node-recorded cases of `golden/project-export/csv-cases.json`
//! (every function over edge-case inputs: the Rust output must equal what Node printed).

use super::*;
use serde_json::Value;

fn rows(v: &[&[&str]]) -> Vec<Vec<String>> {
    v.iter()
        .map(|r| r.iter().map(|c| c.to_string()).collect())
        .collect()
}

fn parse(s: &str) -> Vec<Vec<String>> {
    parse_csv(s, None)
}

// Ported from csv.test.ts "parseCsv parses plain rows with LF, CRLF and CR"
#[test]
fn parses_plain_rows_with_lf_crlf_and_cr() {
    let want = rows(&[&["a", "b"], &["1", "2"]]);
    assert_eq!(parse("a,b\n1,2"), want);
    assert_eq!(parse("a,b\r\n1,2\r\n"), want);
    assert_eq!(parse("a,b\r1,2\r"), want);
}

// Ported from csv.test.ts "handles quotes, doubled quotes and embedded newlines and delimiters"
#[test]
fn handles_quotes_and_embedded_newlines() {
    assert_eq!(
        parse("a,b\n\"x, \"\"y\"\"\",\"l1\nl2\"\n"),
        rows(&[&["a", "b"], &["x, \"y\"", "l1\nl2"]])
    );
    assert_eq!(parse("\"a\r\nb\",c"), rows(&[&["a\r\nb", "c"]]));
}

// Ported from csv.test.ts "strips a BOM and ignores blank lines"
#[test]
fn strips_a_bom_and_ignores_blank_lines() {
    assert_eq!(
        parse("\u{feff}a,b\n\n1,2\n\n"),
        rows(&[&["a", "b"], &["1", "2"]])
    );
}

// Ported from csv.test.ts "keeps empty cells, quoted empty cells and ragged rows"
#[test]
fn keeps_empty_cells_and_ragged_rows() {
    assert_eq!(
        parse("a,b,c\n1,,3\n4\n\"\",x"),
        rows(&[&["a", "b", "c"], &["1", "", "3"], &["4"], &["", "x"]])
    );
    assert_eq!(parse("a,b\n,"), rows(&[&["a", "b"], &["", ""]]));
}

// Ported from csv.test.ts "sniffs ; and TAB from the header line and honours an explicit delimiter"
#[test]
fn sniffs_delimiters_and_honours_an_explicit_one() {
    assert_eq!(sniff_delimiter("a;b;c\n1,2,3"), CsvDelimiter::Semicolon);
    assert_eq!(sniff_delimiter("a\tb\tc"), CsvDelimiter::Tab);
    assert_eq!(sniff_delimiter("\"a;b\",c,d"), CsvDelimiter::Comma);
    assert_eq!(sniff_delimiter("single"), CsvDelimiter::Comma);
    assert_eq!(parse("a;b\n1;2"), rows(&[&["a", "b"], &["1", "2"]]));
    assert_eq!(parse("a\tb\n1\t2"), rows(&[&["a", "b"], &["1", "2"]]));
    assert_eq!(
        parse_csv("a;b,c\n1;2,3", Some(CsvDelimiter::Comma)),
        rows(&[&["a;b", "c"], &["1;2", "3"]])
    );
}

// Ported from csv.test.ts "returns no rows for empty input"
#[test]
fn returns_no_rows_for_empty_input() {
    assert!(parse("").is_empty());
    assert!(parse("\n\n").is_empty());
}

// Ported from csv.test.ts "stringifyCsv quotes only where needed and ends rows with CRLF"
#[test]
fn stringify_quotes_only_where_needed() {
    let r = rows(&[&["a", "b,c", "d\"e", "f\ng"], &["", "x", "y", "z"]]);
    assert_eq!(
        stringify_csv(&r, CsvDelimiter::Comma),
        "a,\"b,c\",\"d\"\"e\",\"f\ng\"\r\n,x,y,z\r\n"
    );
}

// Ported from csv.test.ts "round-trips through parseCsv"
#[test]
fn stringify_round_trips_through_parse() {
    let r = rows(&[
        &["t", "d"],
        &["a;b", "multi\nline \"q\""],
        &["", ","],
        &["\ttab", "x"],
    ]);
    for d in CsvDelimiter::ALL {
        assert_eq!(parse_csv(&stringify_csv(&r, d), Some(d)), r);
    }
}

// Ported from csv.test.ts "joinList / splitList round-trips items with ; and backslashes"
#[test]
fn list_round_trips_items_with_semicolons_and_backslashes() {
    let items = ["a", "b;c", "d\\e", "x\\;y", ";", "\\"];
    assert_eq!(split_list(&join_list(&items)), items);
}

// Ported from csv.test.ts "joins with \"; \" and escapes"
#[test]
fn joins_with_semicolon_space_and_escapes() {
    assert_eq!(join_list(&["a", "b;c", "d\\"]), "a; b\\;c; d\\\\");
    assert_eq!(join_list::<&str>(&[]), "");
}

// Ported from csv.test.ts "splits foreign input leniently"
#[test]
fn splits_foreign_input_leniently() {
    assert!(split_list("").is_empty());
    assert_eq!(split_list(" a ;b;; c "), ["a", "b", "c"]);
}

// Ported from csv.test.ts "guardCell / unguardCell prefixes cells that start with = + - @ TAB CR"
#[test]
fn guard_prefixes_trigger_cells() {
    for c in ["=1+1", "+1", "-1", "@x", "\tx", "\rx"] {
        assert_eq!(guard_cell(c), format!("'{c}"));
        assert_eq!(unguard_cell(&guard_cell(c)), c);
    }
}

// Ported from csv.test.ts "leaves other cells alone and round-trips an apostrophe before a trigger"
#[test]
fn guard_leaves_other_cells_alone() {
    for c in ["hello", "it's", "", "'plain", "a=b"] {
        assert_eq!(guard_cell(c), c);
        assert_eq!(unguard_cell(c), c);
    }
    for c in ["'=x", "''-1"] {
        assert_eq!(unguard_cell(&guard_cell(c)), c);
    }
}

// Ported from csv.test.ts "only strips the apostrophe before a trigger character"
#[test]
fn unguard_only_strips_before_a_trigger() {
    assert_eq!(unguard_cell("'abc"), "'abc");
    assert_eq!(unguard_cell("'=SUM(A1)"), "=SUM(A1)");
}

// ---------------------------------------------------------------------------
// Node golden
// ---------------------------------------------------------------------------

const GOLDEN: &str = include_str!("../../../golden/project-export/csv-cases.json");

fn golden(section: &str) -> Vec<Value> {
    let v: Value = serde_json::from_str(GOLDEN).unwrap();
    v[section].as_array().unwrap().clone()
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| s(x).to_string())
        .collect()
}

fn delim(v: &Value) -> Option<CsvDelimiter> {
    v.as_str()
        .map(|d| CsvDelimiter::from_char(d.chars().next().unwrap()).unwrap())
}

#[test]
fn golden_guard_and_unguard() {
    let cases = golden("guard");
    assert!(cases.len() > 20);
    for c in cases {
        assert_eq!(guard_cell(s(&c["in"])), s(&c["guard"]), "{c}");
        assert_eq!(unguard_cell(s(&c["in"])), s(&c["unguard"]), "{c}");
    }
}

#[test]
fn golden_lists() {
    for c in golden("joinList") {
        let items = strings(&c["in"]);
        assert_eq!(join_list(&items), s(&c["joined"]), "{c}");
        assert_eq!(split_list(&join_list(&items)), strings(&c["split"]), "{c}");
    }
    for c in golden("splitList") {
        assert_eq!(split_list(s(&c["in"])), strings(&c["out"]), "{c}");
    }
}

#[test]
fn golden_sniff_and_parse() {
    for c in golden("sniff") {
        assert_eq!(
            sniff_delimiter(s(&c["in"])).as_char().to_string(),
            s(&c["out"]),
            "{c}"
        );
    }
    let cases = golden("parse");
    assert!(cases.len() > 80);
    for c in cases {
        let want: Vec<Vec<String>> = c["out"].as_array().unwrap().iter().map(strings).collect();
        assert_eq!(parse_csv(s(&c["in"]), delim(&c["delimiter"])), want, "{c}");
    }
}

#[test]
fn golden_stringify() {
    for c in golden("stringify") {
        let r: Vec<Vec<String>> = c["rows"].as_array().unwrap().iter().map(strings).collect();
        assert_eq!(
            stringify_csv(&r, delim(&c["delimiter"]).unwrap()),
            s(&c["out"]),
            "{c}"
        );
    }
}
