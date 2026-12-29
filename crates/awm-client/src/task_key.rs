//! Task keys (`AWM-12`) in free text (`scripts/lib/taskKey.mjs`: findTaskKeys, the same as `@awm/shared`).

/// The keys mentioned in `text`, upper case, unique, in order of first appearance.
pub fn find_task_keys(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    // The pattern has lookarounds (not in regex-lite): a key is an alphanumeric run, one '-', a numeric run.
    let mut prefix = "";
    let mut rest = text;
    while !rest.is_empty() {
        let end = rest
            .find(|c: char| !c.is_ascii_alphanumeric())
            .unwrap_or(rest.len());
        let (run, after) = rest.split_at(end);
        if (2..=10).contains(&prefix.len())
            && prefix.starts_with(|c: char| c.is_ascii_alphabetic())
            && (1..=9).contains(&run.len())
            && !run.starts_with('0')
            && run.bytes().all(|b| b.is_ascii_digit())
        {
            let key = format!("{}-{run}", prefix.to_ascii_uppercase());
            if !out.contains(&key) {
                out.push(key);
            }
        }
        let mut chars = after.chars();
        prefix = match chars.next() {
            Some('-') => run,
            _ => "",
        };
        rest = chars.as_str();
    }
    out
}
