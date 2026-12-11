//! Model price helpers of `index.ts`: `DEFAULT_MODEL_PRICES`, `normalizeModelId`, `priceForModel`, `effortCostUsd`.

use super::{JS_SPACE_CLASS, js_trim};
use regex::Regex;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::LazyLock;

/// USD price of a model per 1M tokens; `cache_read` absent = 0.1 x `input` (`ModelPriceSchema`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelPrice {
    #[serde(serialize_with = "crate::js_num::f64")]
    pub input: f64,
    #[serde(serialize_with = "crate::js_num::f64")]
    pub output: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(serialize_with = "crate::js_num::opt")]
    pub cache_read: Option<f64>,
}

/// Price table keyed by a model-id PREFIX (lower-case); the longest matching key wins (`ModelPricesSchema`).
pub type ModelPrices = BTreeMap<String, ModelPrice>;

/// Port of `DEFAULT_MODEL_PRICES`: built-in USD per 1M tokens (input / output / cache read).
pub static DEFAULT_MODEL_PRICES: LazyLock<ModelPrices> = LazyLock::new(|| {
    let p = |input, output, cache_read| ModelPrice {
        input,
        output,
        cache_read: Some(cache_read),
    };
    [
        ("claude-fable-5-1", p(10.0, 50.0, 0.25)),
        ("claude-fable-5", p(10.0, 50.0, 1.0)),
        ("claude-mythos-5", p(10.0, 50.0, 1.0)),
        ("claude-opus-5-5", p(4.0, 20.0, 0.2)),
        ("claude-opus-5", p(5.0, 25.0, 0.5)),
        ("claude-opus-4-8", p(5.0, 25.0, 0.5)),
        ("claude-opus-4-7", p(5.0, 25.0, 0.5)),
        ("claude-opus-4-6", p(5.0, 25.0, 0.5)),
        ("claude-opus-4-5", p(5.0, 25.0, 0.5)),
        ("claude-opus-4", p(15.0, 75.0, 1.5)),
        ("claude-sonnet-5-5", p(2.0, 10.0, 0.2)),
        ("claude-sonnet-5", p(2.0, 10.0, 0.2)),
        ("claude-sonnet-4", p(3.0, 15.0, 0.3)),
        ("claude-3-7-sonnet", p(3.0, 15.0, 0.3)),
        ("claude-haiku-5-5", p(0.1, 0.5, 0.01)),
        ("claude-haiku-4-5", p(1.0, 5.0, 0.1)),
        ("claude-3-5-haiku", p(0.8, 4.0, 0.08)),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect()
});

static SUFFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"\[[^\]]*\][{JS_SPACE_CLASS}]*$")).unwrap());
static PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[a-z]{2,4}\.)?anthropic\.").unwrap());

/// Port of `normalizeModelId`: trimmed, lower-case, no `[1m]`-style suffix, no `anthropic.` / `us.anthropic.` prefix.
pub fn normalize_model_id(model: &str) -> String {
    let lower = js_trim(model).to_lowercase();
    let no_suffix = SUFFIX_RE.replace(&lower, "");
    let no_prefix = PREFIX_RE.replace(&no_suffix, "");
    js_trim(&no_prefix).to_string()
}

/// Port of `priceForModel`: the longest key that is a prefix of the normalized id; None when none (or no model).
/// Returns the normalized (trimmed, lower-case) key and the price.
pub fn price_for_model<'a, K, I>(prices: I, model: Option<&str>) -> Option<(String, ModelPrice)>
where
    K: AsRef<str> + 'a,
    I: IntoIterator<Item = (&'a K, &'a ModelPrice)>,
{
    let model = model.filter(|m| !m.is_empty())?;
    let id = normalize_model_id(model);
    // (normalized key, price); ties on length keep the first, like the TS `>`.
    let mut best: Option<(String, ModelPrice)> = None;
    for (key, price) in prices {
        let k = js_trim(key.as_ref()).to_lowercase();
        if !k.is_empty()
            && id.starts_with(&k)
            && best
                .as_ref()
                .is_none_or(|(b, _)| k.encode_utf16().count() > b.encode_utf16().count())
        {
            best = Some((k, *price));
        }
    }
    best
}

/// Token counts of one effort entry (`effortCostUsd` input); a missing count is 0.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EffortTokens {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
}

/// Port of `effortCostUsd`: USD cost of one effort entry (unrounded); cache reads at `cache_read` (default 0.1 x input).
pub fn effort_cost_usd(effort: EffortTokens, price: &ModelPrice) -> f64 {
    let cache_read = price.cache_read.unwrap_or(price.input * 0.1);
    (effort.input_tokens.unwrap_or(0) as f64 * price.input
        + effort.output_tokens.unwrap_or(0) as f64 * price.output
        + effort.cache_read_tokens.unwrap_or(0) as f64 * cache_read)
        / 1_000_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(model: &str) -> Option<String> {
        price_for_model(&*DEFAULT_MODEL_PRICES, Some(model)).map(|(k, _)| k)
    }

    #[test]
    fn matches_by_prefix_and_the_longest_key_wins() {
        assert_eq!(
            key("claude-opus-4-1-20250805").as_deref(),
            Some("claude-opus-4")
        );
        assert_eq!(
            key("claude-opus-4-5-20251101").as_deref(),
            Some("claude-opus-4-5")
        );
        let (_, price) =
            price_for_model(&*DEFAULT_MODEL_PRICES, Some("claude-sonnet-5-5")).unwrap();
        assert_eq!(
            price,
            ModelPrice {
                input: 2.0,
                output: 10.0,
                cache_read: Some(0.2)
            }
        );
        assert_eq!(
            key("claude-fable-5-1-x").as_deref(),
            Some("claude-fable-5-1")
        );
        assert_eq!(key("claude-fable-5").as_deref(), Some("claude-fable-5"));
    }

    #[test]
    fn normalizes_case_whitespace_suffix_and_provider_prefixes() {
        assert_eq!(
            normalize_model_id("  Claude-Sonnet-4-5[1m] "),
            "claude-sonnet-4-5"
        );
        assert_eq!(
            key("anthropic.claude-haiku-4-5-v1:0").as_deref(),
            Some("claude-haiku-4-5")
        );
        assert_eq!(
            key("us.anthropic.claude-3-5-haiku-20241022").as_deref(),
            Some("claude-3-5-haiku")
        );
        assert_eq!(key("CLAUDE-OPUS-5[1M]").as_deref(), Some("claude-opus-5"));
    }

    #[test]
    fn returns_none_for_unknown_or_missing_models() {
        assert_eq!(key("gpt-5"), None);
        assert_eq!(key(""), None);
        assert!(price_for_model(&*DEFAULT_MODEL_PRICES, None).is_none());
    }

    #[test]
    fn prices_input_output_and_cache_reads_per_1m_tokens() {
        let t = EffortTokens {
            input_tokens: Some(1_000_000),
            output_tokens: Some(100_000),
            cache_read_tokens: Some(1_000_000),
        };
        let cost = effort_cost_usd(
            t,
            &ModelPrice {
                input: 2.0,
                output: 10.0,
                cache_read: Some(0.2),
            },
        );
        assert!((cost - 3.2).abs() < 1e-10);
    }

    #[test]
    fn cache_read_absent_is_a_tenth_of_input_and_missing_counts_are_zero() {
        let t = EffortTokens {
            cache_read_tokens: Some(1_000_000),
            ..Default::default()
        };
        let price = ModelPrice {
            input: 5.0,
            output: 25.0,
            cache_read: None,
        };
        assert!((effort_cost_usd(t, &price) - 0.5).abs() < 1e-10);
        assert_eq!(effort_cost_usd(EffortTokens::default(), &price), 0.0);
    }
}
