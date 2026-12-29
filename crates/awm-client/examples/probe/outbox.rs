use serde_json::Value;

use crate::Outcome;

pub fn call(_name: &str, _args: &[Value]) -> Option<Outcome> {
    None
}
