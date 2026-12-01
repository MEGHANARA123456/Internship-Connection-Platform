"""Chatbot-only configuration. This module deliberately does not import app settings."""

import logging
import os
import re
from collections import Counter
from dataclasses import dataclass, field, replace
from io import StringIO
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import dotenv_values

logger = logging.getLogger("internsphere.chatbot")

CHATBOT_ENV_NAMES = (
    "CHATBOT_ENABLED",
    "CHATBOT_MODE",
    "CHATBOT_PROVIDER",
    "CHATBOT_BASE_URL",
    "CHATBOT_API_KEY",
    "CHATBOT_FALLBACK_BASE_URL",
    "CHATBOT_FALLBACK_API_KEY",
    "CHATBOT_FALLBACK_MODEL",
    "ANTHROPIC_API_KEY",
    "CHATBOT_MODEL",
    "CHATBOT_ROUTER_MODEL",
    "CHATBOT_MAX_TOKENS",
    "CHATBOT_TEMPERATURE",
    "CHATBOT_RETRIES",
    "CHATBOT_TOP_K",
    "CHATBOT_MIN_SCORE",
    "CHATBOT_TIMEOUT_SECONDS",
    "CHATBOT_USER_PER_MINUTE",
    "CHATBOT_USER_PER_DAY",
    "CHATBOT_GUEST_PER_MINUTE",
    "CHATBOT_TOKENS_PER_MINUTE",
    "CHATBOT_TOKENS_PER_DAY",
    "CHATBOT_REQUESTS_PER_MINUTE",
    "CHATBOT_REQUESTS_PER_DAY",
    "CHATBOT_CHUNK_WORDS",
    "CHATBOT_CHUNK_OVERLAP",
    "RAG_ENABLED",
    "CHATBOT_VECTOR_ENABLED",
    "EMBEDDING_MODEL",
    "EMBEDDING_DIM",
    "RAG_TOP_K",
    "RAG_MIN_SCORE",
    "KB_PATH",
)
DEFAULT_KB_PATH = Path(__file__).resolve().parents[2] / "kb"


def _chatbot_dotenv() -> dict[str, str | None]:
    """Load chatbot settings from the root and runtime dotenv files, with runtime precedence."""
    project_root = Path(__file__).resolve().parents[3]
    env_files = tuple(dict.fromkeys((project_root / ".env", Path.cwd() / ".env")))
    values: dict[str, str | None] = {}
    for env_file in env_files:
        if not env_file.is_file():
            continue
        chatbot_lines = []
        counts: Counter[str] = Counter()
        for line in env_file.read_text(encoding="utf-8").splitlines():
            match = re.match(r"\s*([A-Z][A-Z0-9_]*)\s*=", line)
            if match and match.group(1) in CHATBOT_ENV_NAMES:
                counts[match.group(1)] += 1
                chatbot_lines.append(line)
        duplicates = sorted(name for name, count in counts.items() if count > 1)
        if duplicates:
            logger.warning(
                "chatbot_duplicate_environment_keys file=%s keys=%s",
                env_file.name,
                ", ".join(duplicates),
                extra={"chatbot_meta": {"keys": duplicates}},
            )
        values.update(dotenv_values(stream=StringIO("\n".join(chatbot_lines))))
    return values


@dataclass(frozen=True)
class ChatbotConfig:
    enabled: bool = False
    mode: str = "retrieval"
    provider: str = "openai-compatible"
    base_url: str = "https://api.groq.com/openai"
    api_key: str = field(default="", repr=False)
    model: str = "openai/gpt-oss-20b"
    fallback_base_url: str = ""
    fallback_api_key: str = field(default="", repr=False)
    fallback_model: str = ""
    router_model: str = ""
    max_tokens: int = 600
    temperature: float = 0.1
    retries: int = 1
    top_k: int = 3
    min_score: float = 4.0
    timeout_seconds: float = 8.0
    user_per_minute: int = 20
    user_per_day: int = 200
    guest_per_minute: int = 5
    tokens_per_minute: int = 7500
    tokens_per_day: int = 190000
    requests_per_minute: int = 30
    requests_per_day: int = 1000
    chunk_words: int = 400
    chunk_overlap: int = 50
    rag_enabled: bool = False
    vector_enabled: bool | None = None
    embedding_model: str = "BAAI/bge-small-en-v1.5"
    embedding_dim: int = 384
    rag_top_k: int = 5
    rag_min_score: float = 0.55
    fallback_reason: str | None = None
    kb_path: Path = DEFAULT_KB_PATH

    @property
    def uses_vector(self) -> bool:
        """Use vector retrieval only when explicitly enabled; keep rag_enabled for older callers."""
        return self.rag_enabled if self.vector_enabled is None else self.vector_enabled


def load_config() -> ChatbotConfig:
    """Read CHATBOT_* process or .env values without loading unrelated secrets."""
    dotenv = _chatbot_dotenv()

    def setting(name: str, default: str) -> str:
        """Resolve a setting from the process environment, then filtered dotenv."""
        if name in os.environ:
            return os.environ[name]
        value = dotenv.get(name)
        return default if value is None else value

    def boolean_setting(name: str, default: bool) -> bool:
        """Interpret common affirmative strings as true and all others as false."""
        return setting(name, str(default)).strip().lower() in {"1", "true", "yes", "on"}

    provider = setting("CHATBOT_PROVIDER", "openai-compatible").strip().lower()
    def base_url_setting(name: str) -> str:
        """Normalize an OpenAI-compatible endpoint without duplicating its version path."""
        base_url_value = setting(name, "").strip().rstrip("/")
        if base_url_value.lower().endswith("/v1"):
            base_url_value = base_url_value[:-3].rstrip("/")
            logger.warning(
                "chatbot_base_url_version_suffix_removed",
                extra={"chatbot_meta": {"setting": name, "reason": "duplicate_v1_path"}},
            )
        return base_url_value

    default_base_url = (
        "https://api.groq.com/openai"
        if provider == "openai-compatible"
        else ""
    )
    base_url = base_url_setting("CHATBOT_BASE_URL") or default_base_url
    default_model = (
        "openai/gpt-oss-20b"
        if provider == "openai-compatible"
        else "claude-haiku-5-5"
    )
    config = ChatbotConfig(
        enabled=setting("CHATBOT_ENABLED", "false").strip().lower() in {"1", "true", "yes", "on"},
        mode=setting("CHATBOT_MODE", "retrieval").strip().lower(),
        provider=provider,
        base_url=base_url,
        api_key=setting(
            "ANTHROPIC_API_KEY" if provider == "anthropic" else "CHATBOT_API_KEY",
            "",
        ).strip(),
        model=setting("CHATBOT_MODEL", default_model).strip(),
        fallback_base_url=base_url_setting("CHATBOT_FALLBACK_BASE_URL"),
        fallback_api_key=setting("CHATBOT_FALLBACK_API_KEY", "").strip(),
        fallback_model=setting("CHATBOT_FALLBACK_MODEL", "").strip(),
        router_model=setting(
            "CHATBOT_ROUTER_MODEL",
            setting("CHATBOT_MODEL", default_model),
        ).strip(),
        max_tokens=max(1, min(1500, int(setting("CHATBOT_MAX_TOKENS", "600")))),
        temperature=max(0.0, min(0.2, float(setting("CHATBOT_TEMPERATURE", "0.1")))),
        retries=max(0, min(1, int(setting("CHATBOT_RETRIES", "1")))),
        top_k=max(1, min(8, int(setting("CHATBOT_TOP_K", "3")))),
        min_score=max(4.0, float(setting("CHATBOT_MIN_SCORE", "4.0"))),
        timeout_seconds=min(8.0, max(0.1, float(setting("CHATBOT_TIMEOUT_SECONDS", "8")))),
        user_per_minute=max(1, int(setting("CHATBOT_USER_PER_MINUTE", "20"))),
        user_per_day=max(1, int(setting("CHATBOT_USER_PER_DAY", "200"))),
        guest_per_minute=max(1, int(setting("CHATBOT_GUEST_PER_MINUTE", "5"))),
        tokens_per_minute=max(1, int(setting("CHATBOT_TOKENS_PER_MINUTE", "7500"))),
        tokens_per_day=max(1, int(setting("CHATBOT_TOKENS_PER_DAY", "190000"))),
        requests_per_minute=max(1, int(setting("CHATBOT_REQUESTS_PER_MINUTE", "30"))),
        requests_per_day=max(1, int(setting("CHATBOT_REQUESTS_PER_DAY", "1000"))),
        chunk_words=max(1, int(setting("CHATBOT_CHUNK_WORDS", "400"))),
        chunk_overlap=max(0, int(setting("CHATBOT_CHUNK_OVERLAP", "50"))),
        rag_enabled=boolean_setting(
            "CHATBOT_VECTOR_ENABLED",
            boolean_setting("RAG_ENABLED", False),
        ),
        vector_enabled=boolean_setting(
            "CHATBOT_VECTOR_ENABLED",
            boolean_setting("RAG_ENABLED", False),
        ),
        embedding_model=setting("EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5").strip(),
        embedding_dim=max(1, int(setting("EMBEDDING_DIM", "384"))),
        rag_top_k=max(1, min(5, int(setting("RAG_TOP_K", "5")))),
        rag_min_score=max(0.0, min(1.0, float(setting("RAG_MIN_SCORE", "0.55")))),
        kb_path=Path(setting("KB_PATH", str(DEFAULT_KB_PATH))).expanduser(),
    )
    if config.mode not in {"retrieval", "llm"}:
        raise ValueError("CHATBOT_MODE must be 'retrieval' or 'llm'.")
    if config.provider not in {"anthropic", "openai-compatible"}:
        raise ValueError("CHATBOT_PROVIDER must be 'anthropic' or 'openai-compatible'.")
    if config.mode == "llm" and not provider_configured(config):
        logger.warning(
            "CHATBOT_MODE=llm requested without provider configuration "
            "(provider_not_configured); falling back to retrieval mode.",
            extra={"chatbot_meta": {"reason": "provider_not_configured"}},
        )
        config = replace(
            config,
            mode="retrieval",
            fallback_reason="provider_not_configured",
        )
    return config


def provider_configured(config: ChatbotConfig) -> bool:
    """Report whether the selected LLM provider has its required endpoint and credentials."""
    parsed_url = urlsplit(config.base_url)
    local_provider = parsed_url.hostname in {"localhost", "127.0.0.1", "::1"}
    if config.provider == "anthropic":
        return bool(config.api_key and config.model and config.router_model)
    return bool(
        parsed_url.scheme in {"http", "https"}
        and parsed_url.hostname
        and config.model
        and (config.api_key or local_provider)
    )


def fallback_provider_configured(config: ChatbotConfig) -> bool:
    """Report whether all required settings for the optional compatible fallback exist."""
    parsed_url = urlsplit(config.fallback_base_url)
    local_provider = parsed_url.hostname in {"localhost", "127.0.0.1", "::1"}
    return bool(
        parsed_url.scheme in {"http", "https"}
        and parsed_url.hostname
        and config.fallback_model
        and (config.fallback_api_key or local_provider)
    )


def provider_name(config: ChatbotConfig) -> str:
    """Return a safe provider label for admin status without exposing credentials."""
    if config.provider == "anthropic":
        return "anthropic"
    hostname = urlsplit(config.base_url).hostname
    if hostname and hostname.endswith(".groq.com"):
        return "groq"
    return hostname or config.provider
