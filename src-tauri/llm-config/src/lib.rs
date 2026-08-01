//! Small, dependency-free LLM endpoint helpers.
//!
//! Keeping protocol-specific URL construction here lets these safety-critical
//! rules be tested without compiling the desktop application and its native
//! dependencies.

/// Returns the OpenAI-compatible chat completion endpoint for `provider`.
///
/// OpenRouter's base URL already ends in `/api/v1`, while a conventional
/// OpenAI-compatible base URL may end in `/v1` or omit it.
pub fn chat_completion_url(provider: &str, base: &str) -> String {
    if provider == "openrouter" {
        format!("{}/chat/completions", base.trim_end_matches('/'))
    } else {
        format!(
            "{}/v1/chat/completions",
            base.trim_end_matches('/').trim_end_matches("/v1")
        )
    }
}

#[cfg(test)]
mod tests {
    use super::chat_completion_url;

    #[test]
    fn openrouter_uses_its_api_v1_chat_path_once() {
        assert_eq!(
            chat_completion_url("openrouter", "https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/chat/completions"
        );
    }

    #[test]
    fn openai_compatible_urls_contain_one_v1_path() {
        assert_eq!(
            chat_completion_url("openai-compatible", "http://192.168.1.50:8000/v1"),
            "http://192.168.1.50:8000/v1/chat/completions"
        );
        assert_eq!(
            chat_completion_url("openai-compatible", "http://192.168.1.50:8000"),
            "http://192.168.1.50:8000/v1/chat/completions"
        );
    }
}
