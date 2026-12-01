"""Optional-auth HTTP boundary for the stateless chatbot."""

import asyncio
import hashlib
import hmac
import logging
import secrets
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from typing import Annotated
from urllib.parse import urlsplit

from app.api.v1.dependencies import (
    DbSession,
    get_current_user,
    get_current_user_optional,
    require_roles,
)
from app.models import ChatbotFeedback, ChatbotLowConfidenceLog, User, UserRole
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import func, select
from sqlalchemy.exc import SQLAlchemyError

from ..schemas.chatbot import (
    ChatAskRequest,
    ChatAskResponse,
    ChatFeedbackRequest,
    ChatLink,
    ChatSource,
)
from ..services.chatbot_service import ChatbotProviderFailure, ChatbotService
from .chatbot_config import (
    fallback_provider_configured,
    load_config,
    provider_configured,
    provider_name,
)
from .guardrails import is_role_capability_question
from .orchestrator import Intent, classify_intent_with_examples, resolve_followup
from .rag.ingest import ingest_knowledge
from .redaction import contains_secret
from .scope import ScopeDecision, decide_scope
from .tools.read_only import execute_read_tool

logger = logging.getLogger("internsphere.chatbot")
router = APIRouter(prefix="/chatbot", tags=["chatbot"])
_settings = load_config()
_service = ChatbotService(config=_settings, enable_configured_fallbacks=True)
_rate_limit_salt = secrets.token_bytes(32)
_reindex_last_requested: dict[int, float] = {}
_reindex_rate_limit_seconds = 60

logger.info(
    "chatbot_startup mode=%s provider=%s model=%s base_host=%s retrieval=%s api_key_present=%s",
    _settings.mode,
    _settings.provider,
    _settings.model,
    urlsplit(_settings.base_url).hostname or "none",
    "hybrid" if _service.vector_available else "bm25",
    bool(_settings.api_key),
    extra={
        "chatbot_meta": {
            "effective_mode": _settings.mode,
            "provider": _settings.provider,
            "model": _settings.model,
            "base_host": urlsplit(_settings.base_url).hostname,
            "retrieval": "hybrid" if _service.vector_available else "bm25",
            "api_key_present": bool(_settings.api_key),
            "fallback_reason": _settings.fallback_reason,
        }
    },
)


def _rate_key(request: Request, user, role: str) -> tuple[str, bool]:
    """Build a salted stable key for signed-in users or fall back to the client's IP for guests."""
    authorization = request.headers.get("authorization", "")
    stable_id = getattr(user, "id", None)
    if role != "guest" and stable_id is not None:
        fingerprint = hmac.new(
            _rate_limit_salt,
            f"user:{stable_id}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        return f"user-token:{fingerprint}", True
    if role != "guest" and authorization.lower().startswith("bearer "):
        fingerprint = hmac.new(
            _rate_limit_salt,
            authorization[7:].encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        return f"user-token:{fingerprint}", True
    client_ip = request.client.host if request.client else "unknown"
    return f"guest-ip:{client_ip}", False


@router.post("/ask", response_model=ChatAskResponse)
async def ask(
    body: ChatAskRequest,
    request: Request,
    db: DbSession,
    user: Annotated[object | None, Depends(get_current_user_optional)],
) -> ChatAskResponse:
    """Apply availability, role, rate, scope, intent, and live-tool checks before returning an answer."""
    config = _service.config
    if not config.enabled:
        return ChatAskResponse(
            answer="The assistant isn't available right now.",
            links=[],
            sources=[],
            source_type="none",
            suggested_followups=[
                "How do I search internships?",
                "How do I track an application?",
                "How do I manage a company posting?",
            ],
            category="disabled",
            refused=True,
        )
    role_value = getattr(getattr(user, "role", None), "value", "guest")
    role = str(role_value).lower()
    if role not in {"student", "company", "admin"}:
        role = "guest"

    # Never pass identity fields to the chatbot pipeline.
    rate_key, authenticated = _rate_key(request, user, role)
    retry_after = _service.check_rate_limit(rate_key, authenticated=authenticated)
    if retry_after is not None:
        raise HTTPException(
            status_code=429,
            detail=f"Chatbot limit reached. Try again in {retry_after} seconds.",
            headers={"Retry-After": str(retry_after)},
        )
    history = [(turn.role.value, turn.content) for turn in body.history]
    contextual_message = resolve_followup(body.message, history, body.page.value)
    intent_message = contextual_message if contextual_message != body.message else body.message
    threshold = config.rag_min_score if config.rag_enabled else config.min_score
    preflight = decide_scope(body.message, [], threshold, role)
    if any(contains_secret(content) for _, content in history) and not contains_secret(body.message):
        preflight = ScopeDecision("credential", False, True, "credential_detected")
    if preflight.refusal_reason == "personal_data_export":
        intent_message = body.message
    live_answer: str | None = None
    live_route: str | None = None
    live_links: tuple[tuple[str, str], ...] = ()
    intent = (
        Intent("out_of_scope", refusal_reason=preflight.refusal_reason)
        if preflight.refused and preflight.refusal_reason != "no_product_intent_or_knowledge_match"
        else await classify_intent_with_examples(intent_message, role, config.embedding_model)
    )
    if intent.needs_clarification:
        return ChatAskResponse(
            answer=intent.needs_clarification,
            links=[],
            sources=[],
            source_type="none",
            suggested_followups=[],
            category="clarification",
            refused=False,
            needs_clarification=intent.needs_clarification,
        )
    router_intent = None
    if (
        config.mode == "llm"
        and not preflight.refused
        and not is_role_capability_question(intent_message)
    ):
        router_intent = await _service.classify_intent_hint(intent_message, role)
        if router_intent == "both" and intent.tool_name:
            intent = replace(intent, category="both")
    if (
        not preflight.refused
        or preflight.refusal_reason == "no_product_intent_or_knowledge_match"
    ) and intent.category in {"live_data", "both"}:
        if intent.tool_name and (
            isinstance(user, User) or intent.tool_name == "public_open_internships_count"
        ):
            try:
                tool_result = await execute_read_tool(
                    intent.tool_name,
                    dict(intent.args),
                    user, # type: ignore
                    db,
                )
                live_answer = tool_result.answer
                live_route = tool_result.route
                live_links = tool_result.links
            except asyncio.TimeoutError:
                logger.warning("chatbot_tool_timeout", extra={"chatbot_meta": {"category": "live_data"}})
                live_answer = "Live platform data is taking longer than expected. Please retry."
            except SQLAlchemyError as error:
                logger.warning(
                    "chatbot_tool_database_fallback",
                    extra={"chatbot_meta": {"category": "live_data", "reason": type(error).__name__}},
                )
                live_answer = "Live platform data is temporarily unavailable. Please retry."
        elif intent.tool_name and user is None:
            live_answer = (
                "Sign in to InternSphere to view live information for your own account."
            )
            live_route = "/login"

    try:
        result = await _service.ask(
            intent_message,
            history,
            role,
            body.page.value,
            db=db,
            include_docs=intent.category in {"rag_help", "both"},
            live_answer=live_answer,
            live_route=live_route,
            live_links=live_links,
            previous_suggestions=body.previous_suggestions,
            matched_intent=intent.tool_name,
            budget_key=rate_key,
        )
    except ChatbotProviderFailure as error:
        await db.commit()
        headers = (
            {"Retry-After": str(error.retry_after)}
            if error.retry_after is not None
            else None
        )
        raise HTTPException(
            status_code=503,
            detail=error.failure_code,
            headers=headers,
        ) from error
    await db.commit()
    return ChatAskResponse(
        answer=result.answer,
        links=[ChatLink(label=label, route=route) for label, route in result.links],
        sources=[
            ChatSource(id=source_id, title=title, route=route)
            for source_id, title, route in result.sources
        ],
        source_type=result.source_type,
        suggested_followups=list(result.suggested_followups),
        category=result.category,
        refused=result.refused,
        needs_clarification=result.needs_clarification,
        provider_fallback_reason=result.provider_fallback_reason,
        provider_retry_after=result.provider_retry_after,
    )


@router.get("/status")
async def chatbot_status(
    db: DbSession,
    user: Annotated[object | None, Depends(get_current_user_optional)],
) -> dict[str, object]:
    """Report chatbot configuration and, when RAG is enabled, indexed chunk totals and latest update."""
    from sqlalchemy import text

    indexed_chunks = 0
    last_indexed_at = None
    vector_enabled = _settings.uses_vector and _service.vector_available
    if vector_enabled:
        try:
            row = (await db.execute(
                text("SELECT count(*) AS chunk_count, max(updated_at) AS indexed_at FROM kb_chunks")
            )).mappings().one()
            indexed_chunks = int(row["chunk_count"])
            last_indexed_at = row["indexed_at"].isoformat() if row["indexed_at"] else None
        except SQLAlchemyError as error:
            await db.rollback()
            _service.vector_available = False
            vector_enabled = False
            logger.warning(
                "chatbot_status_vector_fallback",
                extra={"chatbot_meta": {"reason": type(error).__name__, "retrieval": "bm25"}},
            )
    result: dict[str, object] = {
        "enabled": _settings.enabled,
        "mode": _settings.mode,
        "retrieval": "hybrid" if vector_enabled else "bm25",
        "provider_ok": provider_configured(_settings),
        "provider_configured": provider_configured(_settings),
        "fallback_reason": (
            _settings.fallback_reason or _service.last_provider_fallback_reason
        ),
        "rag_enabled": vector_enabled,
        "indexed_chunk_count": indexed_chunks,
        "last_indexed_at": last_indexed_at,
    }
    if getattr(getattr(user, "role", None), "value", "").lower() == "admin":
        fallback_config = getattr(_service.fallback_provider, "_config", None)
        if not isinstance(fallback_config, type(_settings)) and fallback_provider_configured(
            _settings
        ):
            fallback_config = replace(
                _settings,
                provider="openai-compatible",
                base_url=_settings.fallback_base_url,
                api_key=_settings.fallback_api_key,
                model=_settings.fallback_model,
                router_model=_settings.fallback_model,
            )
        path_names = ("curated", "tool", "retrieval", "llm", "fallback", "refusal")
        metrics = {
            **dict(_service.metrics),
            **{name: _service.metrics.get(name, 0) for name in path_names},
            "provider_name": provider_name(_settings),
            "fallback_provider_configured": bool(_service.fallback_providers),
            "fallback_provider_name": (
                provider_name(fallback_config)
                if isinstance(fallback_config, type(_settings))
                else None
            ),
            "provider_fallback_attempts": _service.metrics.get(
                "provider_fallback_attempts", 0
            ),
            "provider_fallback_successes": _service.metrics.get(
                "provider_fallback_successes", 0
            ),
            "provider_fallback_failures": _service.metrics.get(
                "provider_fallback_failures", 0
            ),
        }
        result["metrics"] = metrics
        result["provider_usage"] = _service.provider_budget.snapshot()
        result["fallback_provider_usage"] = (
            _service.fallback_provider_budget.snapshot()
            if _service.fallback_provider_budget is not None
            else None
        )
        since = datetime.now(timezone.utc) - timedelta(days=30)
        rows = (await db.execute(
            select(
                ChatbotLowConfidenceLog.role,
                ChatbotLowConfidenceLog.question,
                func.count().label("occurrences"),
                func.max(ChatbotLowConfidenceLog.created_at).label("last_seen"),
            )
            .where(ChatbotLowConfidenceLog.created_at >= since)
            .group_by(ChatbotLowConfidenceLog.role, ChatbotLowConfidenceLog.question)
            .order_by(func.count().desc(), func.max(ChatbotLowConfidenceLog.created_at).desc())
            .limit(10)
        )).all()
        result["low_confidence_questions"] = [
            {
                "role": row.role,
                "question": row.question,
                "occurrences": int(row.occurrences),
                "last_seen": row.last_seen.isoformat() if row.last_seen else None,
            }
            for row in rows
        ]
    return result


@router.post("/reindex")
async def reindex_chatbot_knowledge(
    user: Annotated[User, Depends(require_roles(UserRole("ADMIN")))],
) -> dict[str, int]:
    """Rate-limit administrator-triggered knowledge reindexing and return its chunk counts."""
    config = load_config()
    if not config.enabled or not config.rag_enabled:
        raise HTTPException(status_code=404, detail="Knowledge indexing is not available.")
    now = asyncio.get_running_loop().time()
    previous = _reindex_last_requested.get(user.id)
    if previous is not None and now - previous < _reindex_rate_limit_seconds:
        retry_after = int(_reindex_rate_limit_seconds - (now - previous) + 0.999)
        raise HTTPException(
            status_code=429,
            detail=f"Reindex limit reached. Try again in {retry_after} seconds.",
            headers={"Retry-After": str(retry_after)},
        )
    _reindex_last_requested[user.id] = now
    result = await ingest_knowledge(config)
    return result


@router.post("/feedback", status_code=204)
async def chatbot_feedback(
    body: ChatFeedbackRequest,
    db: DbSession,
    user: Annotated[User, Depends(get_current_user)],
) -> None:
    """Persist feedback metadata without storing the question or answer text."""
    db.add(ChatbotFeedback(
        user_id=user.id,
        role=user.role.value.lower(),
        rating=body.rating,
        source_type=body.source_type,
        turn_id=body.turn_id,
    ))
    await db.commit()
    logger.info(
        "chatbot_feedback role=%s rating=%s source_type=%s",
        user.role.value.lower(),
        body.rating,
        body.source_type,
        extra={
            "chatbot_meta": {
                "role": user.role.value.lower(),
                "rating": body.rating,
                "source_type": body.source_type,
            }
        },
    )
