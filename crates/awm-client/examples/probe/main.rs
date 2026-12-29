//! Test tool, never shipped: runs one function of the library, so the `plugin/test/client-*.test.mjs` tests can compare
//! it with its Node original (`plugin/test/helpers/client-probe.mjs`). `probe <function> <json array of arguments>`,
//! environment as for a hook; prints `{"value": ...}` (no `value` = undefined) or `{"error": "<message>"}`.

mod api;
mod board;
mod doc;
mod lock;
mod orchestrate;
mod outbox;
mod pure;
mod review;
mod scripts;
mod state;
mod stop;
mod tests;

use awm_client::js;
use serde_json::{Value, json};

/// What a probed function did: `Ok(None)` = undefined, `Err` = it threw.
type Outcome = Result<Option<Value>, String>;
type Area = fn(&str, &[Value]) -> Option<Outcome>;

fn main() {
    let mut argv = std::env::args().skip(1);
    let name = argv.next().expect("function name");
    let mut text = argv.next().unwrap_or_else(|| "[]".into());
    // Arguments too long for a command line come on stdin.
    if text == "-" {
        text = std::io::read_to_string(std::io::stdin()).expect("arguments on stdin");
    }
    let args: Vec<Value> = js::parse(&text)
        .and_then(|v| v.as_array().cloned())
        .expect("JSON array of arguments");
    // One module per area; each answers `None` for a function it does not know.
    let areas: &[Area] = &[
        state::call,
        pure::call,
        api::call,
        board::call,
        outbox::call,
        scripts::call,
        review::call,
        doc::call,
        lock::call,
        orchestrate::call,
        stop::call,
        tests::call,
    ];
    let outcome = areas
        .iter()
        .find_map(|call| call(&name, &args))
        .unwrap_or_else(|| panic!("unknown function {name}"));
    let out = match outcome {
        Ok(Some(value)) => json!({ "value": value }),
        Ok(None) => json!({}),
        Err(message) => json!({ "error": message }),
    };
    println!("{}", js::stringify(&out));
}
