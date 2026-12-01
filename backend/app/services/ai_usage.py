"""Metadata-only LLM usage events shared by the provider-backed features."""

from app.models import InterviewStudioUsageEvent
from sqlalchemy.ext.asyncio import AsyncSession


def record_ai_usage_event(
    db: AsyncSession,
    *,
    feature: str,
    status: str,
    duration_ms: int,
    provider: str | None = None,
    model: str | None = None,
    error_code: str | None = None,
    http_status: int | None = None,
) -> None:
    db.add(
        InterviewStudioUsageEvent(
            event_type="LLM",
            feature_name=feature,
            status=status,
            duration_ms=max(0, duration_ms),
            provider_name=provider,
            model_name=model,
            error_code=error_code,
            http_status=http_status,
        )
    )
