//! Probe area of api.rs and hook.rs.

use awm_client::{api, env, hook};
use serde_json::{Value, json};

use crate::Outcome;

fn request(init: &Value) -> api::Request {
    let mut req = api::Request {
        body: init.get("body").cloned(),
        ..Default::default()
    };
    if let Some(ms) = init["timeoutMs"].as_u64() {
        req.timeout_ms = ms;
    }
    if let Some(headers) = init["headers"].as_object() {
        req.headers = headers
            .iter()
            .map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_owned()))
            .collect();
    }
    req
}

fn answer(result: Result<Value, api::Error>) -> Value {
    match result {
        Ok(value) => json!({ "value": value }),
        Err(e) => {
            let retry_after = match &e {
                api::Error::Api { retry_after, .. } => retry_after.clone(),
                api::Error::Other(_) => None,
            };
            json!({
                "error": e.to_string(),
                "status": e.status(),
                "retryAfter": retry_after,
                "unknownAgent": api::is_unknown_agent(&e),
            })
        }
    }
}

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    let arg = |i: usize| args.get(i).cloned().unwrap_or_default();
    let s = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or_default();
    let value = match name {
        // api(path, init), as in JavaScript.
        "api" => {
            let init = arg(1);
            let method = init["method"].as_str().unwrap_or("GET");
            let mut out = answer(api::api(method, s(0), request(&init)));
            out["responded"] = api::server_responded().into();
            out
        }
        // The same path twice from two threads.
        "apiParallel" => std::thread::scope(|scope| {
            let calls: Vec<_> = (0..2)
                .map(|_| scope.spawn(|| answer(api::api("GET", s(0), Default::default()))))
                .collect();
            calls
                .into_iter()
                .map(|c| c.join().unwrap_or_default())
                .collect()
        }),
        "acquireOnce" => hook::acquire_once(s(1), &arg(0)).into(),
        "dedupeWindowMs" => hook::dedupe_window_ms().into(),
        // Ends the process as a hook command does; prints only what the body emits.
        "run" => {
            let mode = s(1).to_owned();
            let _ = hook::run(s(0), |input| {
                match mode.as_str() {
                    "fail" => return Err(api::Error::Other("body failed".to_owned())),
                    "panic" => panic!("body panicked"),
                    "threadPanic" => std::thread::scope(|scope| {
                        scope.spawn(|| panic!("thread panicked"));
                    }),
                    // Reaches the board when the payload names a `ping` path.
                    "api" => {
                        if let Some(path) = input["ping"].as_str() {
                            let _ = api::api("GET", path, Default::default());
                        }
                    }
                    _ => hook::emit(input),
                }
                env::debug("body done");
                Ok(())
            });
            std::process::exit(0);
        }
        _ => return None,
    };
    Some(Ok(Some(value)))
}
