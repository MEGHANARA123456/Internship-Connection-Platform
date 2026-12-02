"""Persistence and state transitions for student text interview sessions."""

import asyncio
import hashlib
import logging
import random
import re
import time
from datetime import datetime, timedelta, timezone
from statistics import mean

from app.core.config import get_settings
from app.models import (
    InterviewAnswer,
    InterviewConsent,
    InterviewEvaluation,
    InterviewProctoringEvent,
    InterviewQuestion,
    InterviewQuestionBank,
    InterviewReport,
    InterviewSession,
    InterviewStudioUsageEvent,
    MockTest,
    MockTestCategory,
    MockTestQuestion,
    StudentProfile,
    User,
)
from app.schemas.interview import (
    InterviewAnswerRecord,
    InterviewAnswerReview,
    InterviewAnswerView,
    InterviewAttemptAnswerEvaluation,
    InterviewEvaluationRetryView,
    InterviewEvaluationView,
    InterviewLLMEvaluation,
    InterviewNextQuestionView,
    InterviewPracticeAnswerEvaluation,
    InterviewPracticeContext,
    InterviewPracticeReportText,
    InterviewProctoringEventCreate,
    InterviewProctoringEventResult,
    InterviewProctoringSummary,
    InterviewQuestionView,
    InterviewReportView,
    InterviewSessionCreate,
    InterviewSessionView,
    MockTestAttemptCreate,
)
from app.services.ai_usage import record_ai_usage_event
from app.services.interview_llm import (
    InterviewAttemptLLMResult,
    InterviewLLMProvider,
    InterviewPracticeAnswerLLMResult,
    InterviewProviderError,
    generate_questions,
    get_interview_provider,
)
from app.services.interview_studio_settings import (
    get_interview_studio_setting,
    interview_studio_feature_enabled,
)
from app.services.interview_voice import (
    InterviewVoiceError,
    count_voice_metrics,
    create_audio_duration_token,
    transcribe_audio_clip,
    verify_audio_delivery_metrics_token,
)
from pydantic import ValidationError
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

SESSIONS_PER_DAY = 5
ANSWER_MAX_LENGTH = 5000
SESSION_TIME_LIMIT_SECONDS = 20 * 60
RECENT_QUESTION_WINDOW = timedelta(days=30)
_EVALUATION_FIELDS = (
    "relevance",
    "technical_correctness",
    "completeness",
    "communication",
    "structure",
)
_PRACTICE_DIMENSIONS = (
    "technical_knowledge",
    "correctness",
    "problem_solving",
    "communication",
    "practical_understanding",
    "question_comprehension",
)
_PRACTICE_VERDICT_THRESHOLDS = (
    (85, "Strong Hire"),
    (70, "Hire"),
    (55, "Borderline"),
)
logger = logging.getLogger(__name__)


def _public_provider_failure_code(code: str) -> str:
    return {
        "provider_timeout": "question_generation_provider_timeout",
        "provider_unavailable": "question_generation_provider_unavailable",
        "timeout": "question_generation_provider_timeout",
        "provider_rate_limited": "question_generation_provider_rate_limited",
        "provider_insufficient_quota": "question_generation_provider_insufficient_quota",
        "rate_limited": "question_generation_provider_rate_limited",
        "provider_invalid_key": "question_generation_provider_invalid_key",
        "auth_failed": "question_generation_provider_invalid_key",
        "provider_model_not_found": "question_generation_provider_model_not_found",
        "provider_not_configured": "question_generation_provider_not_configured",
        "not_configured": "question_generation_provider_not_configured",
        "invalid_model_output": "question_generation_invalid_model_output",
        "provider_rejected_request": "question_generation_provider_rejected_request",
        "invalid_response": "question_generation_invalid_model_output",
    }.get(code, "invalid_response")


def _practice_verdict(score: float) -> str:
    return next(
        (verdict for threshold, verdict in _PRACTICE_VERDICT_THRESHOLDS if score >= threshold),
        "Needs Improvement",
    )


def _approved_question_clause():
    return InterviewQuestionBank.source_metadata["status"].as_string() == "APPROVED"


class InterviewStudioError(Exception):
    def __init__(
        self,
        status_code: int,
        code: str,
        retry_after_seconds: int | None = None,
    ):
        super().__init__(code)
        self.status_code = status_code
        self.code = code
        self.retry_after_seconds = retry_after_seconds


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def _session_view(session: InterviewSession) -> InterviewSessionView:
    return InterviewSessionView(
        id=session.id,
        mock_test_id=session.mock_test_id,
        mock_test_version=session.mock_test_version,
        session_type=session.session_type,
        interview_mode=session.interview_mode,
        category=session.category,
        difficulty=session.difficulty,
        practice_context=(
            InterviewPracticeContext.model_validate(session.practice_context)
            if session.practice_context
            else None
        ),
        question_count=session.question_count,
        time_limit_seconds=session.time_limit_seconds,
        status=session.status,
        consent_acknowledged=session.consent_acknowledged,
        video_storage_consent=session.video_storage_consent,
        proctoring_consent_acknowledged=session.proctoring_consent_acknowledged,
        proctoring_max_violations=session.proctoring_max_violations,
        retake_of_session_id=session.retake_of_session_id,
        created_at=session.created_at,
        started_at=session.started_at,
        expires_at=session.expires_at,
        completed_at=session.completed_at,
    )


def _evaluation_view(evaluation: InterviewEvaluation) -> InterviewEvaluationView | None:
    if evaluation.status != "COMPLETED":
        return None
    return InterviewEvaluationView(
        relevance=evaluation.relevance,
        technical_correctness=evaluation.technical_correctness,
        completeness=evaluation.completeness,
        communication=evaluation.communication,
        structure=evaluation.structure,
        feedback=evaluation.feedback or "",
        strengths=evaluation.strengths or [],
        improvements=evaluation.improvements or [],
        score=evaluation.score,
        dimension_scores=evaluation.dimension_scores,
        interviewer_response=evaluation.interviewer_response,
        suggested_answer=evaluation.suggested_answer,
    )


async def _owned_session(
    db: AsyncSession,
    student_id: int,
    session_id: int,
    *,
    lock: bool = False,
) -> InterviewSession:
    statement = select(InterviewSession).where(
        InterviewSession.id == session_id,
        InterviewSession.student_id == student_id,
    )
    if lock:
        statement = statement.with_for_update()
    session = await db.scalar(statement)
    if session is None:
        raise InterviewStudioError(404, "session_not_found")
    return session


def _expire_if_due(session: InterviewSession, now: datetime) -> bool:
    if (
        session.status == "IN_PROGRESS"
        and session.expires_at is not None
        and _aware(session.expires_at) <= now
    ):
        session.status = "EXPIRED"
        return True
    return False


async def _require_in_progress(
    db: AsyncSession,
    session: InterviewSession,
    now: datetime,
) -> None:
    if _expire_if_due(session, now):
        await db.commit()
        raise InterviewStudioError(409, "session_expired")
    if session.status == "EXPIRED":
        raise InterviewStudioError(409, "session_expired")
    if session.status != "IN_PROGRESS":
        raise InterviewStudioError(
            409,
            "session_not_active"
            if session.session_type == "PRACTICE"
            else "invalid_session_transition",
        )


async def create_session(
    db: AsyncSession,
    student_id: int,
    request: InterviewSessionCreate,
) -> InterviewSessionView:
    now = _now()
    student = await db.scalar(
        select(User)
        .where(User.id == student_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if student is None:
        raise InterviewStudioError(404, "student_not_found")
    if request.category not in {"HR", "TECHNICAL"}:
        raise InterviewStudioError(422, "Category must be HR or TECHNICAL")
    difficulty = "INTERMEDIATE"

    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    day_end = day_start + timedelta(days=1)
    daily_count = int(
        await db.scalar(
            select(func.count(InterviewSession.id)).where(
                InterviewSession.student_id == student_id,
                InterviewSession.created_at >= day_start,
                InterviewSession.created_at < day_end,
            )
        )
        or 0
    )
    sessions_per_day = int(
        await get_interview_studio_setting(db, "sessions_per_day")
    )
    if daily_count >= sessions_per_day:
        await db.rollback()
        raise InterviewStudioError(429, "daily_session_limit_reached")
    if request.interview_mode == "VOICE" and not await interview_studio_feature_enabled(
        db, "voice_enabled"
    ):
        raise InterviewStudioError(403, "voice_mode_disabled")
    if request.interview_mode == "VIDEO":
        if not await interview_studio_feature_enabled(db, "video_enabled"):
            raise InterviewStudioError(403, "video_mode_disabled")
        if not await interview_studio_feature_enabled(db, "voice_enabled"):
            raise InterviewStudioError(403, "voice_mode_disabled")

    if request.retake_of_session_id is not None:
        await _owned_session(db, student_id, request.retake_of_session_id)

    categories = (request.category,)
    available_questions = int(
        await db.scalar(
            select(func.count(InterviewQuestionBank.id)).where(
                InterviewQuestionBank.active.is_(True),
                _approved_question_clause(),
                InterviewQuestionBank.category.in_(categories),
                InterviewQuestionBank.difficulty == difficulty,
            )
        )
        or 0
    )
    if available_questions < request.question_count:
        await db.rollback()
        raise InterviewStudioError(503, "question_bank_not_seeded")

    session = InterviewSession(
        student_id=student_id,
        session_type=request.session_type,
        interview_mode=request.interview_mode,
        category=request.category,
        difficulty=difficulty,
        practice_context=(
            request.practice_context.model_dump()
            if request.practice_context
            else {
                "role": "Software Engineer" if request.category == "TECHNICAL" else "General",
                "level": "INTERN",
                "interview_type": (
                    "TECHNICAL" if request.category == "TECHNICAL" else "HR"
                ),
                "skills": [],
            }
        ),
        question_count=request.question_count,
        time_limit_seconds=SESSION_TIME_LIMIT_SECONDS,
        status="CREATED",
        consent_acknowledged=True,
        consent_acknowledged_at=now,
        video_storage_consent=request.video_storage_consent,
        video_storage_consent_at=now if request.video_storage_consent else None,
        proctoring_max_violations=get_settings().interview_proctoring_max_violations,
        retake_of_session_id=request.retake_of_session_id,
        created_at=now,
    )
    db.add(session)
    await db.flush()

    generated_questions = None
    generation_started = time.perf_counter()
    try:
        if request.practice_context:
            student_name = await db.scalar(
                select(StudentProfile.full_name).where(
                    StudentProfile.user_id == student.id
                )
            ) or student.email.partition("@")[0]
            generated_questions = await generate_questions(
                request.category,
                difficulty,
                request.question_count,
                practice_context=request.practice_context.model_dump(),
                student_name=student_name,
                db=db,
            )
        else:
            generated_questions = await generate_questions(
                request.category,
                difficulty,
                request.question_count,
                db=db,
            )
    except (InterviewProviderError, ValidationError, ValueError, TypeError, AttributeError) as error:
        if request.session_type == "PRACTICE" and request.practice_context is not None:
            await db.rollback()
            record_ai_usage_event(
                db,
                feature="interview",
                status="FAILED",
                duration_ms=round((time.perf_counter() - generation_started) * 1000),
                provider=error.provider if isinstance(error, InterviewProviderError) else None,
                model=error.model if isinstance(error, InterviewProviderError) else None,
                error_code=(
                    error.failure_code
                    if isinstance(error, InterviewProviderError)
                    else "invalid_model_output"
                ),
                http_status=(
                    error.http_status if isinstance(error, InterviewProviderError) else None
                ),
            )
            await db.commit()
            if isinstance(error, InterviewProviderError):
                logger.error(
                    "Practice interview question generation failed: provider=%s model=%s "
                    "failure_code=%s provider_code=%s error_type=%s",
                    error.provider or "unknown",
                    error.model or "unknown",
                    error.failure_code,
                    error.provider_error_code or "none",
                    error.error_type or type(error).__name__,
                )
                code = _public_provider_failure_code(error.failure_code)
            else:
                logger.error(
                    "Practice interview question generation failed: error_type=%s",
                    type(error).__name__,
                )
                code = "invalid_model_output"
            raise InterviewStudioError(503, code) from None
        generated_questions = None

    if generated_questions:
        for position, generated in enumerate(generated_questions, start=1):
            db.add(
                InterviewQuestion(
                    session_id=session.id,
                    question_bank_id=None,
                    position=position,
                    prompt=generated.prompt,
                    hint=generated.hint,
                    rubric=generated.rubric,
                    skill_tags=[generated.skill_tag],
                    is_follow_up=False,
                    source_metadata={"source": "AI"},
                )
            )
    await db.commit()
    await db.refresh(session)
    return _session_view(session)


async def create_mock_test_session(
    db: AsyncSession,
    student_id: int,
    test_id: int,
    request: MockTestAttemptCreate,
) -> InterviewSessionView:
    now = _now()
    if request.video_storage_consent and request.interview_mode != "VIDEO":
        raise InterviewStudioError(422, "video_mode_required")
    student = await db.scalar(
        select(User)
        .where(User.id == student_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if student is None:
        raise InterviewStudioError(404, "student_not_found")
    if request.interview_mode == "VOICE" and not await interview_studio_feature_enabled(
        db, "voice_enabled"
    ):
        raise InterviewStudioError(403, "voice_mode_disabled")
    if request.interview_mode == "VIDEO":
        if not await interview_studio_feature_enabled(db, "video_enabled"):
            raise InterviewStudioError(403, "video_mode_disabled")
        if not await interview_studio_feature_enabled(db, "voice_enabled"):
            raise InterviewStudioError(403, "voice_mode_disabled")

    test_row = await db.execute(
        select(MockTest, MockTestCategory)
        .join(MockTestCategory, MockTestCategory.id == MockTest.category_id)
        .where(
            MockTest.id == test_id,
            MockTest.active.is_(True),
            MockTestCategory.active.is_(True),
        )
    )
    test_and_category = test_row.first()
    if test_and_category is None:
        raise InterviewStudioError(404, "mock_test_not_found")
    test, category = test_and_category
    category_slug = category.slug.upper()
    mapped_category = (
        "HR" if category_slug in {"HR", "BEHAVIORAL"}
        else "TECHNICAL" if category_slug in {"TECHNICAL", "DATA_SCIENCE", "DATA_ANALYST"}
        else None
    )
    if mapped_category is None:
        raise InterviewStudioError(422, "Category must be HR or TECHNICAL")

    question_rows = int(
        await db.scalar(
            select(func.count(MockTestQuestion.id))
            .join(
                InterviewQuestionBank,
                InterviewQuestionBank.id == MockTestQuestion.question_bank_id,
            )
            .where(
                MockTestQuestion.mock_test_id == test.id,
                MockTestQuestion.version == test.version,
                InterviewQuestionBank.active.is_(True),
                _approved_question_clause(),
            )
        )
        or 0
    )
    if question_rows != test.question_count:
        await db.rollback()
        raise InterviewStudioError(503, "mock_test_questions_unavailable")

    session_type = request.session_type or test.default_mode
    if request.retake_of_session_id is None:
        unstarted = await db.scalar(
            select(InterviewSession)
            .where(
                InterviewSession.student_id == student_id,
                InterviewSession.mock_test_id == test.id,
                InterviewSession.mock_test_version == test.version,
                InterviewSession.session_type == session_type,
                InterviewSession.interview_mode == request.interview_mode,
                InterviewSession.status == "CREATED",
                InterviewSession.started_at.is_(None),
                InterviewSession.retake_of_session_id.is_(None),
            )
            .order_by(InterviewSession.created_at.desc(), InterviewSession.id.desc())
            .limit(1)
            .with_for_update()
        )
        if unstarted is not None:
            return _session_view(unstarted)

    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    daily_count = int(
        await db.scalar(
            select(func.count(InterviewSession.id)).where(
                InterviewSession.student_id == student_id,
                InterviewSession.created_at >= day_start,
                InterviewSession.created_at < day_start + timedelta(days=1),
            )
        )
        or 0
    )
    sessions_per_day = int(
        await get_interview_studio_setting(db, "sessions_per_day")
    )
    if daily_count >= sessions_per_day:
        await db.rollback()
        raise InterviewStudioError(429, "daily_session_limit_reached")

    retake_of_session_id = request.retake_of_session_id
    if retake_of_session_id is not None:
        previous = await _owned_session(db, student_id, retake_of_session_id)
        if (
            previous.mock_test_id != test.id
            or previous.mock_test_version != test.version
        ):
            raise InterviewStudioError(422, "retake_test_version_mismatch")

    session = InterviewSession(
        student_id=student_id,
        mock_test_id=test.id,
        mock_test_version=test.version,
        session_type=session_type,
        interview_mode=request.interview_mode,
        category=mapped_category,
        difficulty="INTERMEDIATE",
        practice_context={
            "role": test.title,
            "level": "INTERN",
            "interview_type": (
                "HR" if mapped_category == "HR" else "TECHNICAL"
            ),
            "skills": test.skill_tags or [],
        },
        question_count=test.question_count,
        time_limit_seconds=min(test.time_limit_seconds, SESSION_TIME_LIMIT_SECONDS),
        status="CREATED",
        consent_acknowledged=True,
        consent_acknowledged_at=now,
        video_storage_consent=request.video_storage_consent,
        video_storage_consent_at=now if request.video_storage_consent else None,
        proctoring_max_violations=get_settings().interview_proctoring_max_violations,
        retake_of_session_id=retake_of_session_id,
        created_at=now,
    )
    db.add(session)
    await db.commit()
    await db.refresh(session)
    return _session_view(session)


async def list_sessions(
    db: AsyncSession,
    student_id: int,
) -> list[InterviewSessionView]:
    rows = (
        await db.execute(
            select(
                InterviewSession.id,
                InterviewSession.mock_test_id,
                InterviewSession.mock_test_version,
                InterviewSession.session_type,
                InterviewSession.interview_mode,
                InterviewSession.category,
                InterviewSession.difficulty,
                InterviewSession.question_count,
                InterviewSession.time_limit_seconds,
                InterviewSession.status,
                InterviewSession.consent_acknowledged,
                InterviewSession.video_storage_consent,
                InterviewSession.proctoring_consent_acknowledged,
                InterviewSession.proctoring_max_violations,
                InterviewSession.retake_of_session_id,
                InterviewSession.created_at,
                InterviewSession.started_at,
                InterviewSession.expires_at,
                InterviewSession.completed_at,
            )
            .where(InterviewSession.student_id == student_id)
            .order_by(InterviewSession.created_at.desc(), InterviewSession.id.desc())
        )
    ).mappings().all()

    now = _now()
    views: list[InterviewSessionView] = []
    expired_session_ids: list[int] = []
    for row in rows:
        session_status = row["status"]
        if (
            session_status == "IN_PROGRESS"
            and row["expires_at"] is not None
            and _aware(row["expires_at"]) <= now
        ):
            session_status = "EXPIRED"
            expired_session_ids.append(row["id"])
        views.append(
            InterviewSessionView(
                id=row["id"],
                mock_test_id=row["mock_test_id"],
                mock_test_version=row["mock_test_version"],
                session_type=row["session_type"],
                interview_mode=row["interview_mode"],
                category=row["category"],
                difficulty=row["difficulty"],
                question_count=row["question_count"],
                time_limit_seconds=row["time_limit_seconds"],
                status=session_status,
                consent_acknowledged=row["consent_acknowledged"],
                video_storage_consent=row["video_storage_consent"],
                proctoring_consent_acknowledged=row["proctoring_consent_acknowledged"],
                proctoring_max_violations=row["proctoring_max_violations"],
                retake_of_session_id=row["retake_of_session_id"],
                created_at=row["created_at"],
                started_at=row["started_at"],
                expires_at=row["expires_at"],
                completed_at=row["completed_at"],
            )
        )
    if expired_session_ids:
        await db.execute(
            update(InterviewSession)
            .where(
                InterviewSession.id.in_(expired_session_ids),
                InterviewSession.student_id == student_id,
                InterviewSession.status == "IN_PROGRESS",
            )
            .values(status="EXPIRED")
        )
        await db.commit()
    return views


async def get_session_detail(
    db: AsyncSession,
    student_id: int,
    session_id: int,
) -> dict[str, object]:
    session = await _owned_session(db, student_id, session_id, lock=True)
    if _expire_if_due(session, _now()):
        await db.commit()
    answered_question_count = int(
        await db.scalar(
            select(func.count(func.distinct(InterviewAnswer.question_id)))
            .join(InterviewQuestion, InterviewQuestion.id == InterviewAnswer.question_id)
            .where(InterviewQuestion.session_id == session.id)
        )
        or 0
    )
    return {
        "session": _session_view(session),
        "answered_question_count": answered_question_count,
    }


async def get_session_answers(
    db: AsyncSession,
    student_id: int,
    session_id: int,
) -> list[InterviewAnswerRecord]:
    session = await _owned_session(db, student_id, session_id)
    pairs = await _latest_answer_pairs(db, session.id)
    results = []
    for answer, question in pairs:
        evaluation = await db.scalar(
            select(InterviewEvaluation).where(
                InterviewEvaluation.answer_id == answer.id
            )
        )
        results.append(InterviewAnswerRecord(
            answer_id=answer.id,
            question_id=question.id,
            position=question.position,
            answer_text=answer.answer_text,
            submitted_at=answer.submitted_at,
            evaluation_status=evaluation.status if evaluation else "PENDING",
            failure_code=evaluation.failure_code if evaluation else None,
            interviewer_response=(
                evaluation.interviewer_response
                if evaluation and session.status == "IN_PROGRESS"
                else None
            ),
            evaluation=(
                _evaluation_view(evaluation)
                if evaluation and session.status == "COMPLETED"
                else None
            ),
        ))
    return results


async def acknowledge_proctoring_consent(
    db: AsyncSession,
    student_id: int,
    session_id: int,
) -> InterviewSessionView:
    session = await _owned_session(db, student_id, session_id, lock=True)
    if session.interview_mode not in {"TEXT", "VIDEO"}:
        raise InterviewStudioError(422, "proctoring_not_enabled_for_mode")
    if session.status != "CREATED":
        raise InterviewStudioError(409, "invalid_session_transition")
    if session.session_type == "PRACTICE":
        return _session_view(session)

    now = _now()
    if not session.proctoring_consent_acknowledged:
        consent_exists = await db.scalar(
            select(InterviewConsent.id).where(
                InterviewConsent.session_id == session.id,
                InterviewConsent.consent_type == "PROCTORING",
                InterviewConsent.version == "1",
            )
        )
        if consent_exists is None:
            db.add(
                InterviewConsent(
                    session_id=session.id,
                    student_id=student_id,
                    consent_type="PROCTORING",
                    version="1",
                    acknowledged_at=now,
                )
            )
        session.proctoring_consent_acknowledged = True
        session.proctoring_consent_acknowledged_at = now
        await db.commit()
        await db.refresh(session)
    return _session_view(session)


async def start_session(
    db: AsyncSession,
    student_id: int,
    session_id: int,
) -> InterviewSessionView:
    session = await _owned_session(db, student_id, session_id, lock=True)
    if session.started_at is not None:
        if session.status == "IN_PROGRESS" and _expire_if_due(session, _now()):
            await db.commit()
            await db.refresh(session)
        return _session_view(session)
    if session.status != "CREATED":
        raise InterviewStudioError(409, "invalid_session_transition")
    if (
        session.session_type != "PRACTICE"
        and session.interview_mode in {"TEXT", "VIDEO"}
        and not session.proctoring_consent_acknowledged
    ):
        raise InterviewStudioError(409, "proctoring_consent_required")
    now = _now()
    session.status = "IN_PROGRESS"
    session.started_at = now
    session.expires_at = now + timedelta(seconds=session.time_limit_seconds)
    await db.commit()
    await db.refresh(session)
    return _session_view(session)


async def _next_bank_question(
    db: AsyncSession,
    session: InterviewSession,
    position: int,
    now: datetime,
) -> InterviewQuestion:
    if session.mock_test_id is not None:
        test_question_result = await db.execute(
            select(MockTestQuestion, InterviewQuestionBank)
            .join(
                InterviewQuestionBank,
                InterviewQuestionBank.id == MockTestQuestion.question_bank_id,
            )
            .where(
                MockTestQuestion.mock_test_id == session.mock_test_id,
                MockTestQuestion.version == session.mock_test_version,
                MockTestQuestion.position == position,
                InterviewQuestionBank.active.is_(True),
                _approved_question_clause(),
            )
        )
        test_question_pair = test_question_result.first()
        if test_question_pair is None:
            raise InterviewStudioError(503, "mock_test_questions_unavailable")
        test_question, bank_question = test_question_pair
        question = InterviewQuestion(
            session_id=session.id,
            question_bank_id=bank_question.id,
            position=position,
            prompt=bank_question.prompt,
            hint=bank_question.hint,
            rubric=bank_question.rubric,
            skill_tags=test_question.skill_tags,
            is_follow_up=False,
        )
        db.add(question)
        await db.flush()
        return question

    recent_question_ids = set(
        (
            await db.scalars(
                select(InterviewQuestion.question_bank_id)
                .join(
                    InterviewSession,
                    InterviewSession.id == InterviewQuestion.session_id,
                )
                .where(
                    InterviewSession.student_id == session.student_id,
                    InterviewSession.created_at >= now - RECENT_QUESTION_WINDOW,
                    InterviewQuestion.question_bank_id.is_not(None),
                )
            )
        ).all()
    )
    category = str(session.category).strip().upper()
    categories = (
        ("HR",)
        if category in {"HR", "BEHAVIORAL"}
        else ("TECHNICAL",)
        if category in {"TECHNICAL", "DATA_SCIENCE", "DATA_ANALYST"}
        else ("HR", "TECHNICAL")
    )
    base_query = select(InterviewQuestionBank).where(
        InterviewQuestionBank.active.is_(True),
        _approved_question_clause(),
        InterviewQuestionBank.category.in_(categories),
        InterviewQuestionBank.difficulty == "INTERMEDIATE",
    )
    bank_question = None
    if recent_question_ids:
        bank_question = await db.scalar(
            base_query.where(InterviewQuestionBank.id.not_in(recent_question_ids))
            .order_by(func.random())
            .limit(1)
        )
    if bank_question is None:
        bank_question = await db.scalar(base_query.order_by(func.random()).limit(1))
    if bank_question is None:
        raise InterviewStudioError(503, "question_bank_empty")

    question = InterviewQuestion(
        session_id=session.id,
        question_bank_id=bank_question.id,
        position=position,
        prompt=bank_question.prompt,
        hint=bank_question.hint,
        rubric=bank_question.rubric,
        skill_tags=[],
        is_follow_up=False,
        source_metadata={"source": "BANK"},
    )
    db.add(question)
    await db.flush()
    return question


def _question_view(
    question: InterviewQuestion,
    session: InterviewSession,
    answered_ids: set[int],
) -> InterviewQuestionView:
    return InterviewQuestionView(
        id=question.id,
        position=question.position,
        prompt=question.prompt,
        hint=question.hint if session.session_type == "PRACTICE" else None,
        is_follow_up=question.is_follow_up,
        answer_submitted=question.id in answered_ids,
    )


async def next_question(
    db: AsyncSession,
    student_id: int,
    session_id: int,
) -> InterviewNextQuestionView:
    session = await _owned_session(db, student_id, session_id, lock=True)
    await _require_in_progress(db, session, _now())
    questions = list(
        (
            await db.scalars(
                select(InterviewQuestion)
                .where(InterviewQuestion.session_id == session.id)
                .order_by(InterviewQuestion.position)
            )
        ).all()
    )
    question_ids = [question.id for question in questions]
    answered_ids = set(
        (
            await db.scalars(
                select(InterviewAnswer.question_id)
                .where(InterviewAnswer.question_id.in_(question_ids))
                .distinct()
            )
        ).all()
    ) if question_ids else set()
    current = next(
        (question for question in questions if question.id not in answered_ids),
        None,
    )
    if current is None and len(questions) < session.question_count:
        current = await _next_bank_question(db, session, len(questions) + 1, _now())
    session.current_question_position = current.position if current else None
    await db.commit()
    if current is not None:
        await db.refresh(current)

    return InterviewNextQuestionView(
        session_status=session.status,
        question=_question_view(current, session, answered_ids) if current else None,
        question_limit_reached=current is None and len(questions) >= session.question_count,
    )


async def _get_question(
    db: AsyncSession,
    session_id: int,
    question_id: int,
) -> InterviewQuestion:
    question = await db.scalar(
        select(InterviewQuestion).where(
            InterviewQuestion.id == question_id,
            InterviewQuestion.session_id == session_id,
        )
    )
    if question is None:
        raise InterviewStudioError(404, "question_not_found")
    return question


def _apply_evaluation(
    evaluation: InterviewEvaluation,
    result: InterviewLLMEvaluation,
    provider_name: str,
    model_name: str,
) -> None:
    for field in _EVALUATION_FIELDS:
        setattr(evaluation, field, getattr(result, field))
    evaluation.feedback = result.feedback
    evaluation.strengths = result.strengths
    evaluation.improvements = result.improvements
    evaluation.status = "COMPLETED"
    evaluation.failure_code = None
    evaluation.provider_name = provider_name
    evaluation.model_name = model_name
    evaluation.evaluating_at = None
    evaluation.evaluated_at = _now()


def _apply_attempt_evaluation(
    evaluation: InterviewEvaluation,
    result: InterviewAttemptAnswerEvaluation,
    provider_name: str,
    model_name: str,
) -> None:
    evaluation.relevance = None
    evaluation.technical_correctness = None
    evaluation.completeness = None
    evaluation.communication = None
    evaluation.structure = None
    evaluation.score = result.score
    evaluation.feedback = ""
    evaluation.strengths = result.strengths
    evaluation.improvements = result.improvements
    evaluation.suggested_answer = result.suggested_answer
    evaluation.status = "COMPLETED"
    evaluation.failure_code = None
    evaluation.provider_name = provider_name
    evaluation.model_name = model_name
    evaluation.evaluating_at = None
    evaluation.evaluated_at = _now()


def _add_llm_usage_event(
    db: AsyncSession,
    *,
    status: str,
    duration_ms: int,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
    retry_count: int = 0,
    error_code: str | None = None,
    provider_name: str | None = None,
    model_name: str | None = None,
    session_id: int | None = None,
    answer_id: int | None = None,
    http_status: int | None = None,
) -> None:
    db.add(
        InterviewStudioUsageEvent(
            event_type="LLM",
            status=status,
            duration_ms=max(0, duration_ms),
            prompt_tokens=max(0, prompt_tokens),
            completion_tokens=max(0, completion_tokens),
            retry_count=max(0, retry_count),
            error_code=error_code,
            provider_name=provider_name,
            model_name=model_name,
            session_id=session_id,
            answer_id=answer_id,
            http_status=http_status,
        )
    )


async def submit_answer(
    db: AsyncSession,
    student_id: int,
    session_id: int,
    question_id: int,
    answer_text: str,
    provider: InterviewLLMProvider | None = None,
    audio_duration_token: str | None = None,
) -> InterviewAnswerView:
    answer_text = answer_text.strip()
    if not answer_text:
        raise InterviewStudioError(422, "answer_empty")
    if len(answer_text) > ANSWER_MAX_LENGTH:
        raise InterviewStudioError(422, "answer_too_long")

    session = await _owned_session(db, student_id, session_id, lock=True)
    await _require_in_progress(db, session, _now())
    question = await _get_question(db, session.id, question_id)
    if (
        session.interview_mode in {"VOICE", "VIDEO"}
        and session.current_question_position != question.position
    ):
        raise InterviewStudioError(409, "question_not_current")
    duration_seconds = None
    long_pause_count = None
    if audio_duration_token is not None:
        if session.interview_mode not in {"VOICE", "VIDEO"}:
            raise InterviewStudioError(422, "audio_duration_not_allowed")
        try:
            duration_seconds, long_pause_count = verify_audio_delivery_metrics_token(
                audio_duration_token,
                student_id=student_id,
                session_id=session.id,
                question_id=question.id,
            )
        except InterviewVoiceError as error:
            raise InterviewStudioError(error.status_code, error.code) from error
    metrics = (
        count_voice_metrics(answer_text, duration_seconds)
        if session.interview_mode in {"VOICE", "VIDEO"}
        else {
            "word_count": None,
            "speaking_pace_wpm": None,
            "filler_word_count": None,
        }
    )
    session_type = session.session_type
    assessment_slot = 1 if session_type == "ASSESSMENT" else None
    answer = InterviewAnswer(
        question_id=question.id,
        answer_text=answer_text,
        assessment_slot=assessment_slot,
        duration_seconds=duration_seconds,
        word_count=metrics["word_count"],
        speaking_pace_wpm=metrics["speaking_pace_wpm"],
        filler_word_count=metrics["filler_word_count"],
        long_pause_count=long_pause_count,
        submitted_at=_now(),
    )
    pending_previous_evaluations = (
        await db.scalars(
            select(InterviewEvaluation)
            .join(InterviewAnswer, InterviewAnswer.id == InterviewEvaluation.answer_id)
            .where(
                InterviewAnswer.question_id == question.id,
                InterviewEvaluation.status.in_(("PENDING", "EVALUATING", "COMPLETED")),
            )
            .with_for_update()
        )
    ).all()
    for previous_evaluation in pending_previous_evaluations:
        previous_evaluation.status = "FAILED"
        previous_evaluation.failure_code = "answer_superseded"
        previous_evaluation.evaluating_at = None
        previous_evaluation.evaluated_at = _now()
    db.add(answer)
    try:
        await db.flush()
        evaluation = InterviewEvaluation(answer_id=answer.id, status="PENDING")
        db.add(evaluation)
        await db.commit()
    except IntegrityError:
        await db.rollback()
        if session_type == "ASSESSMENT":
            raise InterviewStudioError(409, "assessment_answer_already_submitted") from None
        raise
    await db.refresh(answer)
    return InterviewAnswerView(answer_id=answer.id, evaluation_status="PENDING")


async def transcribe_voice_answer(
    db: AsyncSession,
    student_id: int,
    session_id: int,
    question_id: int,
    audio: bytes,
    content_type: str,
) -> dict[str, object]:
    session = await _owned_session(db, student_id, session_id, lock=True)
    await _require_in_progress(db, session, _now())
    if session.interview_mode not in {"VOICE", "VIDEO"}:
        raise InterviewStudioError(409, "voice_mode_required")
    if not await interview_studio_feature_enabled(db, "voice_enabled"):
        raise InterviewStudioError(403, "voice_mode_disabled")
    if session.interview_mode == "VIDEO" and not await interview_studio_feature_enabled(
        db, "video_enabled"
    ):
        raise InterviewStudioError(403, "video_mode_disabled")
    question = await _get_question(db, session.id, question_id)
    if session.current_question_position != question.position:
        raise InterviewStudioError(409, "question_not_current")
    await db.commit()
    started = time.perf_counter()
    try:
        transcript, raw_transcript, duration_seconds, long_pause_count = await transcribe_audio_clip(
            audio,
            content_type,
            question=question.prompt,
        )
    except InterviewVoiceError as error:
        db.add(
            InterviewStudioUsageEvent(
                event_type="STT",
                status="FAILED",
                duration_ms=max(0, round((time.perf_counter() - started) * 1000)),
                error_code=error.code,
            )
        )
        await db.commit()
        raise InterviewStudioError(error.status_code, error.code) from error
    db.add(
        InterviewStudioUsageEvent(
            event_type="STT",
            status="SUCCEEDED",
            duration_ms=max(0, round((time.perf_counter() - started) * 1000)),
            audio_seconds=max(0.0, duration_seconds),
        )
    )
    await db.commit()
    session = await _owned_session(db, student_id, session_id, lock=True)
    await _require_in_progress(db, session, _now())
    question = await _get_question(db, session.id, question_id)
    if session.current_question_position != question.position:
        raise InterviewStudioError(409, "question_not_current")
    return {
        "transcript": transcript,
        "raw_transcript": raw_transcript,
        "duration_seconds": duration_seconds,
        "long_pause_count": long_pause_count,
        "duration_token": create_audio_duration_token(
            duration_seconds,
            student_id=student_id,
            session_id=session.id,
            question_id=question.id,
            long_pause_count=long_pause_count,
        ),
    }


async def _latest_answer_pairs(
    db: AsyncSession,
    session_id: int,
) -> list[tuple[InterviewAnswer, InterviewQuestion]]:
    rows = (
        await db.execute(
            select(InterviewAnswer, InterviewQuestion)
            .join(
                InterviewQuestion,
                InterviewQuestion.id == InterviewAnswer.question_id,
            )
            .where(InterviewQuestion.session_id == session_id)
            .order_by(
                InterviewQuestion.position,
                InterviewAnswer.submitted_at.desc(),
                InterviewAnswer.id.desc(),
            )
        )
    ).all()
    latest: dict[int, tuple[InterviewAnswer, InterviewQuestion]] = {}
    for answer, question in rows:
        latest.setdefault(question.id, (answer, question))
    return list(latest.values())


async def _report_view(
    db: AsyncSession,
    session: InterviewSession,
    report: InterviewReport,
) -> InterviewReportView:
    reviews = []
    latest_pairs = await _latest_answer_pairs(db, session.id)
    completed_count = 0
    failed_count = 0
    for answer, question in latest_pairs:
        evaluation = await db.scalar(
            select(InterviewEvaluation).where(
                InterviewEvaluation.answer_id == answer.id
            )
        )
        if evaluation and evaluation.status == "COMPLETED":
            completed_count += 1
        elif evaluation and evaluation.status == "FAILED":
            failed_count += 1
        reviews.append(
            InterviewAnswerReview(
                question_id=question.id,
                position=question.position,
                prompt=question.prompt,
                answer_text=answer.answer_text,
                skill_tags=question.skill_tags,
                evaluation_status=evaluation.status if evaluation else "PENDING",
                failure_code=evaluation.failure_code if evaluation else None,
                evaluation=(
                    _evaluation_view(evaluation)
                    if evaluation and report.status == "COMPLETED"
                    else None
                ),
                duration_seconds=answer.duration_seconds,
                word_count=answer.word_count,
                speaking_pace_wpm=answer.speaking_pace_wpm,
                filler_word_count=answer.filler_word_count,
                long_pause_count=answer.long_pause_count,
            )
        )
    voice_answers = (
        [answer for answer, _question in latest_pairs]
        if session.interview_mode in {"VOICE", "VIDEO"}
        else []
    )
    duration_answers = [
        answer for answer in voice_answers
        if answer.duration_seconds is not None and answer.duration_seconds > 0
    ]
    total_duration = sum(answer.duration_seconds or 0 for answer in duration_answers)
    total_word_count = sum(answer.word_count or 0 for answer in voice_answers)
    measured_word_count = sum(answer.word_count or 0 for answer in duration_answers)
    proctoring_summary = (
        await get_proctoring_summary(db, session.id)
        if session.session_type != "PRACTICE"
        else InterviewProctoringSummary(
            violation_count=0,
            types={},
            total_time_away_ms=0,
        )
    )
    practice_details = (
        report.practice_details
        if report.status == "COMPLETED" and isinstance(report.practice_details, dict)
        else {}
    )
    report_ready = report.status == "COMPLETED"
    duration_end = session.completed_at or report.completed_at
    duration_seconds = None
    if session.started_at is not None:
        duration_seconds = round(
            max(
                0.0,
                (
                    _aware(duration_end or _now())
                    - _aware(session.started_at)
                ).total_seconds(),
            ),
            2,
        )
    return InterviewReportView(
        session_id=session.id,
        session_type=session.session_type,
        interview_mode=session.interview_mode,
        practice_context=(
            InterviewPracticeContext.model_validate(session.practice_context)
            if session.practice_context
            else None
        ),
        created_at=session.created_at,
        duration_seconds=duration_seconds,
        is_legacy=(
            session.session_type == "PRACTICE"
            and not isinstance(report.practice_details, dict)
        ),
        status=report.status,
        overall_score=report.overall_score if report_ready else None,
        rubric_scores=report.rubric_scores if report_ready else None,
        answer_count=report.answer_count,
        evaluated_count=completed_count,
        not_evaluated_count=failed_count,
        summary=report.summary if report_ready else None,
        top_strengths=(report.top_strengths or []) if report_ready else [],
        top_improvements=(report.top_improvements or []) if report_ready else [],
        next_steps=(report.next_steps or []) if report_ready else [],
        failure_code=report.failure_code,
        evaluations=reviews if report_ready else [],
        skill_breakdown=report.skill_breakdown if report_ready else None,
        voice_metrics={
            "total_duration_seconds": round(total_duration, 2),
            "total_word_count": total_word_count,
            "average_speaking_pace_wpm": (
                round(measured_word_count * 60 / total_duration, 2)
                if total_duration > 0
                else None
            ),
            "total_filler_word_count": sum(
                answer.filler_word_count or 0 for answer in voice_answers
            ),
            "total_long_pause_count": (
                sum(answer.long_pause_count or 0 for answer in voice_answers)
                if any(answer.long_pause_count is not None for answer in voice_answers)
                else None
            ),
        } if report_ready and session.interview_mode in {"VOICE", "VIDEO"} else None,
        video_metrics=(
            {
                "session_duration_seconds": round(
                    max(
                        0.0,
                        (
                            _aware(
                                session.completed_at
                                or report.completed_at
                                or report.created_at
                            )
                            - _aware(session.started_at)
                        ).total_seconds(),
                    ),
                    2,
                )
            }
            if report_ready
            and session.interview_mode == "VIDEO"
            and session.started_at is not None
            else None
        ),
        technical_score=practice_details.get("technical_score"),
        communication_score=practice_details.get("communication_score"),
        problem_solving_score=practice_details.get("problem_solving_score"),
        verdict=practice_details.get("verdict"),
        weaknesses=practice_details.get("weaknesses", []),
        study_plan=practice_details.get("study_plan", []),
        next_interview_focus=practice_details.get("next_interview_focus"),
        trend=practice_details.get("trend"),
        delivery_feedback=practice_details.get("delivery_feedback", []),
        proctoring_summary=proctoring_summary,
    )


async def get_proctoring_summary(
    db: AsyncSession,
    session_id: int,
) -> InterviewProctoringSummary:
    events = list(
        (
            await db.scalars(
                select(InterviewProctoringEvent).where(
                    InterviewProctoringEvent.session_id == session_id
                )
            )
        ).all()
    )
    counts: dict[str, int] = {}
    total_time_away_ms = 0
    for event in events:
        total_time_away_ms += int(
            (event.event_metadata or {}).get("duration_away_ms") or 0
        )
        if event.event_type == "FOCUS_RETURN":
            continue
        counts[event.event_type] = counts.get(event.event_type, 0) + 1
    return InterviewProctoringSummary(
        violation_count=sum(counts.values()),
        types=counts,
        total_time_away_ms=total_time_away_ms,
    )


async def record_proctoring_event(
    db: AsyncSession,
    student_id: int,
    session_id: int,
    request: InterviewProctoringEventCreate,
) -> InterviewProctoringEventResult:
    session = await _owned_session(db, student_id, session_id, lock=True)
    if session.interview_mode not in {"TEXT", "VIDEO"}:
        raise InterviewStudioError(422, "proctoring_not_enabled_for_mode")
    if session.status != "IN_PROGRESS" and not (
        session.status == "TERMINATED" and request.event_type == "FOCUS_RETURN"
    ):
        raise InterviewStudioError(
            409,
            "proctoring_session_terminated"
            if session.status == "TERMINATED"
            else "invalid_session_transition",
        )

    event_metadata = {
        "question_index": request.question_index,
        "duration_away_ms": request.duration_away_ms,
    }
    if request.event_type == "FOCUS_RETURN":
        pending_focus_events = list(
            (
                await db.scalars(
                    select(InterviewProctoringEvent)
                    .where(
                        InterviewProctoringEvent.session_id == session.id,
                        InterviewProctoringEvent.event_type.in_(
                            ("TAB_HIDDEN", "WINDOW_BLUR")
                        ),
                    )
                    .order_by(InterviewProctoringEvent.id.desc())
                    .limit(20)
                )
            ).all()
        )
        pending_event = next(
            (
                event
                for event in pending_focus_events
                if (event.event_metadata or {}).get("duration_away_ms") is None
            ),
            None,
        )
        if pending_event is not None:
            pending_event.event_metadata = {
                **(pending_event.event_metadata or {}),
                "duration_away_ms": request.duration_away_ms,
            }
        else:
            db.add(
                InterviewProctoringEvent(
                    session_id=session.id,
                    user_id=student_id,
                    event_type=request.event_type,
                    occurred_at=_aware(request.occurred_at),
                    event_metadata=event_metadata,
                )
            )
    else:
        db.add(
            InterviewProctoringEvent(
                session_id=session.id,
                user_id=student_id,
                event_type=request.event_type,
                occurred_at=_aware(request.occurred_at),
                event_metadata=event_metadata,
            )
        )
    await db.flush()
    violation_count = int(
        await db.scalar(
            select(func.count(InterviewProctoringEvent.id)).where(
                InterviewProctoringEvent.session_id == session.id,
                InterviewProctoringEvent.event_type != "FOCUS_RETURN",
            )
        )
        or 0
    )
    terminated = session.session_type != "PRACTICE" and (
        session.status == "TERMINATED"
        or violation_count >= session.proctoring_max_violations
    )
    if terminated and session.status != "TERMINATED":
        session.status = "TERMINATED"
        session.completed_at = _now()
        report = await db.scalar(
            select(InterviewReport).where(
                InterviewReport.session_id == session.id
            )
        )
        if report is None:
            report = InterviewReport(session_id=session.id, status="FAILED")
            db.add(report)
        report.status = "FAILED"
        report.failure_code = "proctoring_violations"
        report.answer_count = len(await _latest_answer_pairs(db, session.id))
        report.summary = "Interview ended after proctoring violations."
        report.completed_at = session.completed_at
    await db.commit()
    return InterviewProctoringEventResult(
        violation_count=violation_count,
        max_violations=session.proctoring_max_violations,
        terminated=terminated,
    )


def _complete_report(
    report: InterviewReport,
    session: InterviewSession,
    evaluated: list[InterviewEvaluation],
    pairs: list[tuple[InterviewAnswer, InterviewQuestion]],
) -> None:
    report.overall_score, report.rubric_scores = deterministic_overall_score(evaluated)
    evaluation_by_answer = {evaluation.answer_id: evaluation for evaluation in evaluated}
    skill_scores: dict[str, list[float]] = {}
    for answer, question in pairs:
        evaluation = evaluation_by_answer.get(answer.id)
        if evaluation is None or not question.skill_tags:
            continue
        score = round(
            sum(getattr(evaluation, field) or 0 for field in _EVALUATION_FIELDS) * 2,
            2,
        )
        for tag in question.skill_tags:
            skill_scores.setdefault(tag, []).append(score)
    report.skill_breakdown = {
        tag: round(mean(scores), 2)
        for tag, scores in sorted(skill_scores.items())
    }
    report.answer_count = len(evaluated)
    report.summary = (
        f"Feedback is ready for {len(evaluated)} answer(s). "
        "Use the per-answer notes to choose a practice focus."
    )
    report.status = "COMPLETED"
    report.failure_code = None
    report.completed_at = _now()
    session.status = "COMPLETED"
    session.completed_at = report.completed_at


def _answer_hash(answer_text: str) -> str:
    return hashlib.sha256(answer_text.encode("utf-8")).hexdigest()


async def _claim_pending_practice_answer() -> tuple[
    int,
    int,
    InterviewAnswer,
    InterviewQuestion,
    str,
    dict[str, object],
] | None:
    from app.core.database import async_session_factory

    async with async_session_factory() as db:
        latest_answer_id = (
            select(InterviewAnswer.id)
            .where(InterviewAnswer.question_id == InterviewQuestion.id)
            .order_by(InterviewAnswer.submitted_at.desc(), InterviewAnswer.id.desc())
            .limit(1)
            .correlate(InterviewQuestion)
            .scalar_subquery()
        )
        candidate = await db.execute(
            select(InterviewSession.id)
            .join(InterviewQuestion, InterviewQuestion.session_id == InterviewSession.id)
            .join(InterviewAnswer, InterviewAnswer.question_id == InterviewQuestion.id)
            .join(InterviewEvaluation, InterviewEvaluation.answer_id == InterviewAnswer.id)
            .where(
                InterviewSession.session_type == "PRACTICE",
                InterviewSession.status.in_(
                    ("IN_PROGRESS", "EVALUATION_PENDING", "EVALUATION_FAILED")
                ),
                InterviewAnswer.id == latest_answer_id,
                InterviewEvaluation.status == "PENDING",
            )
            .order_by(InterviewEvaluation.created_at, InterviewEvaluation.id)
            .with_for_update(skip_locked=True)
            .limit(1)
        )
        selected_session = candidate.first()
        if selected_session is None:
            return None
        session_id = selected_session[0]
        row = await db.execute(
            select(InterviewEvaluation, InterviewAnswer, InterviewQuestion)
            .join(InterviewAnswer, InterviewAnswer.id == InterviewEvaluation.answer_id)
            .join(InterviewQuestion, InterviewQuestion.id == InterviewAnswer.question_id)
            .where(
                InterviewQuestion.session_id == session_id,
                InterviewAnswer.id == latest_answer_id,
                InterviewEvaluation.status == "PENDING",
            )
            .order_by(InterviewQuestion.position, InterviewAnswer.id)
            .with_for_update(skip_locked=True)
            .limit(1)
        )
        selected = row.first()
        if selected is None:
            return None
        evaluation, answer, question = selected
        session = await db.get(InterviewSession, session_id, with_for_update=True)
        if session is None:
            return None
        student = await db.get(User, session.student_id)
        if student is None:
            return None
        student_name = await db.scalar(
            select(StudentProfile.full_name).where(
                StudentProfile.user_id == student.id
            )
        ) or student.email.partition("@")[0]
        evaluation.status = "EVALUATING"
        evaluation.evaluating_at = _now()
        evaluation.answer_hash = _answer_hash(answer.answer_text)
        await db.commit()
        context = dict(session.practice_context or {})
        return (
            session_id,
            evaluation.id,
            answer,
            question,
            student_name,
            context,
        )


async def _process_practice_answer(
    provider: InterviewLLMProvider,
    claimed: tuple[
        int,
        int,
        InterviewAnswer,
        InterviewQuestion,
        str,
        dict[str, object],
    ],
) -> None:
    session_id, evaluation_id, answer, question, student_name, context = claimed
    started = time.perf_counter()
    adaptive_level = str(
        (question.source_metadata or {}).get("adaptive_difficulty", "STANDARD")
    )
    request_item = {
        "question_id": question.id,
        "question": question.prompt,
        "rubric": question.rubric,
        "answer": answer.answer_text,
        "transcript_stats": {
            "duration_seconds": answer.duration_seconds,
            "word_count": answer.word_count,
            "speaking_pace_wpm": answer.speaking_pace_wpm,
            "filler_word_count": answer.filler_word_count,
            "long_pause_count": answer.long_pause_count,
        },
    }
    try:
        evaluator = getattr(provider, "evaluate_practice_answer_with_usage", None)
        if callable(evaluator):
            outcome: InterviewPracticeAnswerLLMResult = await evaluator(
                request_item,
                practice_context=context,
                student_name=student_name,
                adaptive_level=adaptive_level,
                attempt_id=session_id,
                answer_id=answer.id,
            )
            result = outcome.evaluation
            provider_name = outcome.provider
            model_name = outcome.model
            prompt_tokens = outcome.prompt_tokens
            completion_tokens = outcome.completion_tokens
            retry_count = outcome.retry_count
        else:
            legacy_evaluator = getattr(provider, "evaluate_attempt_with_usage", None)
            if not callable(legacy_evaluator):
                raise InterviewProviderError("provider_not_configured")
            legacy_result: InterviewAttemptLLMResult = await legacy_evaluator(
                [request_item],
                attempt_id=session_id,
            )
            legacy_answer = legacy_result.answers[0]
            dimension_value = int(legacy_answer.score)
            result = InterviewPracticeAnswerEvaluation(
                dimension_scores={
                    "technical_knowledge": dimension_value,
                    "correctness": dimension_value,
                    "problem_solving": dimension_value,
                    "communication": dimension_value,
                    "practical_understanding": dimension_value,
                    "question_comprehension": dimension_value,
                },
                strengths=legacy_answer.strengths,
                gaps=legacy_answer.improvements,
                explanation="Evaluation completed.",
                suggested_answer=legacy_answer.suggested_answer,
                interviewer_response="Thank you. Let's continue.",
                next_question=None,
                next_question_is_follow_up=False,
                next_difficulty="STANDARD",
            )
            provider_name, model_name = next(
                iter(legacy_result.answer_providers.values()),
                ("custom", getattr(provider, "model_name", "unknown")),
            )
            prompt_tokens = legacy_result.prompt_tokens
            completion_tokens = legacy_result.completion_tokens
            retry_count = legacy_result.retry_count
    except InterviewProviderError as error:
        from app.core.database import async_session_factory

        async with async_session_factory() as db:
            current = await db.get(InterviewEvaluation, evaluation_id, with_for_update=True)
            if current is None or current.status != "EVALUATING":
                return
            current.status = "FAILED"
            current.failure_code = _public_provider_failure_code(error.failure_code)
            current.provider_name = error.provider
            current.model_name = error.model
            current.evaluating_at = None
            current.evaluated_at = _now()
            _add_llm_usage_event(
                db,
                status="FAILED",
                duration_ms=round((time.perf_counter() - started) * 1000),
                retry_count=error.retry_count,
                error_code=error.failure_code,
                provider_name=error.provider,
                model_name=error.model,
                session_id=session_id,
                answer_id=answer.id,
                http_status=error.http_status,
            )
            await db.commit()
        return

    from app.core.database import async_session_factory

    async with async_session_factory() as db:
        session = await db.get(InterviewSession, session_id, with_for_update=True)
        evaluation = await db.get(InterviewEvaluation, evaluation_id, with_for_update=True)
        if (
            session is None
            or evaluation is None
            or evaluation.status != "EVALUATING"
        ):
            return
        evaluation.dimension_scores = result.dimension_scores.model_dump()
        evaluation.score = round(
            mean(result.dimension_scores.model_dump().values())
        )
        evaluation.feedback = result.explanation
        evaluation.strengths = result.strengths
        evaluation.improvements = result.gaps
        evaluation.suggested_answer = result.suggested_answer
        evaluation.interviewer_response = result.interviewer_response
        evaluation.status = "COMPLETED"
        evaluation.failure_code = None
        evaluation.provider_name = provider_name
        evaluation.model_name = model_name
        evaluation.evaluating_at = None
        evaluation.evaluated_at = _now()

        next_question = await db.scalar(
            select(InterviewQuestion)
            .where(
                InterviewQuestion.session_id == session.id,
                InterviewQuestion.position == question.position + 1,
            )
            .with_for_update()
        )
        if result.next_question and question.position < session.question_count:
            if next_question is None:
                next_question = InterviewQuestion(
                    session_id=session.id,
                    question_bank_id=None,
                    position=question.position + 1,
                    prompt=result.next_question,
                    hint=None,
                    rubric=result.next_rubric or question.rubric,
                    skill_tags=(context.get("skills") or question.skill_tags or []),
                    source_metadata={
                        "source": "AI_ADAPTIVE",
                        "adaptive_difficulty": result.next_difficulty,
                    },
                    is_follow_up=result.next_question_is_follow_up,
                    follow_up_to_question_id=(
                        question.id if result.next_question_is_follow_up else None
                    ),
                    follow_up_to_answer_id=(
                        answer.id if result.next_question_is_follow_up else None
                    ),
                )
                db.add(next_question)
            else:
                next_question.prompt = result.next_question
                next_question.is_follow_up = result.next_question_is_follow_up
                next_question.follow_up_to_question_id = (
                    question.id if result.next_question_is_follow_up else None
                )
                next_question.follow_up_to_answer_id = (
                    answer.id if result.next_question_is_follow_up else None
                )
                next_question.source_metadata = {
                    **(next_question.source_metadata or {}),
                    "source": "AI_ADAPTIVE",
                    "adaptive_difficulty": result.next_difficulty,
                }
                if result.next_rubric:
                    next_question.rubric = result.next_rubric
        _add_llm_usage_event(
            db,
            status="SUCCEEDED",
            duration_ms=round((time.perf_counter() - started) * 1000),
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            retry_count=retry_count,
            provider_name=provider_name,
            model_name=model_name,
            session_id=session_id,
            answer_id=answer.id,
        )
        await db.commit()


async def recover_stuck_evaluations(db: AsyncSession) -> int:
    cutoff = _now() - timedelta(minutes=3)
    result = await db.execute(
        update(InterviewEvaluation)
        .where(
            InterviewEvaluation.status == "EVALUATING",
            InterviewEvaluation.evaluating_at < cutoff,
        )
        .values(status="PENDING", evaluating_at=None)
    )
    await db.commit()
    return result.rowcount or 0


async def _claim_pending_evaluation_batch() -> tuple[
    int,
    list[tuple[InterviewEvaluation, InterviewAnswer, InterviewQuestion]],
    list[dict[str, object]],
] | None:
    from app.core.database import async_session_factory

    async with async_session_factory() as db:
        latest_answer_id = (
            select(InterviewAnswer.id)
            .where(InterviewAnswer.question_id == InterviewQuestion.id)
            .order_by(
                InterviewAnswer.submitted_at.desc(),
                InterviewAnswer.id.desc(),
            )
            .limit(1)
            .correlate(InterviewQuestion)
            .scalar_subquery()
        )
        candidate = (
            await db.execute(
                select(InterviewSession.id)
                .join(InterviewQuestion, InterviewQuestion.session_id == InterviewSession.id)
                .join(InterviewAnswer, InterviewAnswer.question_id == InterviewQuestion.id)
                .join(InterviewEvaluation, InterviewEvaluation.answer_id == InterviewAnswer.id)
                .where(
                    InterviewSession.consent_acknowledged.is_(True),
                    InterviewSession.status.in_(
                        ("EVALUATION_PENDING", "EVALUATION_FAILED")
                    ),
                    InterviewAnswer.id == latest_answer_id,
                    InterviewEvaluation.status == "PENDING",
                )
                .order_by(InterviewEvaluation.created_at, InterviewEvaluation.id)
                .with_for_update(skip_locked=True)
                .limit(1)
            )
        ).first()
        if candidate is None:
            return None
        session_id = candidate[0]

        rows_query = (
            select(InterviewEvaluation, InterviewAnswer, InterviewQuestion)
            .join(InterviewAnswer, InterviewAnswer.id == InterviewEvaluation.answer_id)
            .join(InterviewQuestion, InterviewQuestion.id == InterviewAnswer.question_id)
            .where(
                InterviewQuestion.session_id == session_id,
                InterviewEvaluation.status == "PENDING",
            )
        )
        rows_query = rows_query.where(InterviewAnswer.id == latest_answer_id)
        rows = (
            await db.execute(
                rows_query.order_by(
                    InterviewEvaluation.created_at,
                    InterviewEvaluation.id,
                ).with_for_update(skip_locked=True)
            )
        ).all()
        selected = []
        for evaluation, answer, question in rows:
            evaluation.status = "EVALUATING"
            evaluation.evaluating_at = _now()
            evaluation.answer_hash = _answer_hash(answer.answer_text)
            selected.append((evaluation, answer, question))
        if not selected:
            return None

        pending_answer_ids = {answer.id for _evaluation, answer, _question in selected}
        prior_evaluations: list[dict[str, object]] = []
        for answer, question in await _latest_answer_pairs(db, session_id):
            if answer.id in pending_answer_ids:
                continue
            evaluation = await db.scalar(
                select(InterviewEvaluation).where(
                    InterviewEvaluation.answer_id == answer.id,
                    InterviewEvaluation.status == "COMPLETED",
                )
            )
            if evaluation is None:
                continue
            score = evaluation.score
            if score is None:
                available_scores = [
                    getattr(evaluation, field)
                    for field in _EVALUATION_FIELDS
                    if getattr(evaluation, field) is not None
                ]
                score = round(mean(available_scores)) if available_scores else 0
            prior_evaluations.append(
                {
                    "question_id": question.id,
                    "score": score,
                    "strengths": evaluation.strengths or [],
                    "improvements": evaluation.improvements or [],
                    "suggested_answer": evaluation.suggested_answer or "",
                }
            )
        await db.commit()
        return session_id, selected, prior_evaluations


async def _finish_report_if_ready(session_id: int) -> None:
    from app.core.database import async_session_factory

    async with async_session_factory() as db:
        session = await db.get(InterviewSession, session_id, with_for_update=True)
        if session is None or session.status not in {
            "EVALUATION_PENDING",
            "EVALUATION_FAILED",
        }:
            return
        report = await db.scalar(
            select(InterviewReport).where(InterviewReport.session_id == session_id)
        )
        if report is None or report.status == "COMPLETED":
            return
        pairs = await _latest_answer_pairs(db, session_id)
        evaluations = []
        for answer, _question in pairs:
            evaluation = await db.scalar(
                select(InterviewEvaluation).where(
                    InterviewEvaluation.answer_id == answer.id
                )
            )
            if evaluation is None:
                return
            evaluations.append(evaluation)
        report.answer_count = len(pairs)
        if any(item.status in {"PENDING", "EVALUATING"} for item in evaluations):
            report.status = "PENDING"
            session.status = "EVALUATION_PENDING"
            await db.commit()
            return
        failures = [item for item in evaluations if item.status == "FAILED"]
        if failures and session.session_type == "PRACTICE":
            report.status = "PENDING"
            report.failure_code = None
            report.evaluating_at = None
            session.status = "EVALUATION_PENDING"
            session.completed_at = None
        elif failures:
            report.status = "FAILED"
            report.failure_code = _public_provider_failure_code(
                failures[0].failure_code or "invalid_model_output"
            )
            report.evaluating_at = None
            report.overall_score = None
            report.rubric_scores = None
            report.skill_breakdown = None
            report.summary = None
            session.status = "EVALUATION_FAILED"
            session.completed_at = None
        elif session.session_type == "PRACTICE" and report.practice_details is None:
            report.status = "PENDING"
            report.failure_code = None
            report.evaluating_at = None
            session.status = "EVALUATION_PENDING"
            session.completed_at = None
        else:
            _complete_report(report, session, evaluations, pairs)
        await db.commit()


async def _process_attempt_evaluation_batch(
    provider: InterviewLLMProvider,
    session_id: int,
    items: list[tuple[InterviewEvaluation, InterviewAnswer, InterviewQuestion]],
    prior_evaluations: list[dict[str, object]],
) -> None:
    started = time.perf_counter()
    request_items = [
        {
            "question_id": question.id,
            "question": question.prompt,
            "rubric": question.rubric,
            "answer": answer.answer_text,
            "transcript_stats": {
                "duration_seconds": answer.duration_seconds,
                "word_count": answer.word_count,
                "speaking_pace_wpm": answer.speaking_pace_wpm,
                "filler_word_count": answer.filler_word_count,
                "long_pause_count": answer.long_pause_count,
            },
        }
        for _evaluation, answer, question in items
    ]
    try:
        evaluate_attempt = getattr(provider, "evaluate_attempt_with_usage", None)
        if not callable(evaluate_attempt):
            raise InterviewProviderError(
                "provider_not_configured",
                provider=getattr(provider, "active_provider_name", None),
                model=getattr(provider, "active_model_name", None)
                or getattr(provider, "model_name", None),
            )
        outcome: InterviewAttemptLLMResult = await evaluate_attempt(
            request_items,
            attempt_id=session_id,
            prior_evaluations=prior_evaluations,
        )
        if outcome.report is None:
            raise InterviewProviderError(
                "invalid_model_output",
                provider=getattr(provider, "active_provider_name", None),
                model=getattr(provider, "active_model_name", None),
            )
        expected_question_ids = {question.id for _evaluation, _answer, question in items}
        returned_question_ids = [result.question_id for result in outcome.answers]
        if (
            len(returned_question_ids) != len(expected_question_ids)
            or set(returned_question_ids) != expected_question_ids
        ):
            raise InterviewProviderError(
                "invalid_model_output",
                provider=getattr(provider, "active_provider_name", None),
                model=getattr(provider, "active_model_name", None),
            )
    except InterviewProviderError as error:
        duration_ms = round((time.perf_counter() - started) * 1000)
        from app.core.database import async_session_factory

        async with async_session_factory() as db:
            session = await db.get(InterviewSession, session_id, with_for_update=True)
            if session is None:
                return
            for claimed_evaluation, answer, _question in items:
                current = await db.get(
                    InterviewEvaluation,
                    claimed_evaluation.id,
                    with_for_update=True,
                )
                if current is None or current.status != "EVALUATING":
                    continue
                current.status = "FAILED"
                current.failure_code = error.failure_code
                current.provider_name = error.provider
                current.model_name = error.model
                current.evaluating_at = None
                current.evaluated_at = _now()
            report = await db.scalar(
                select(InterviewReport)
                .where(InterviewReport.session_id == session_id)
                .with_for_update()
            )
            evaluation_statuses = list(
                (
                    await db.scalars(
                        select(InterviewEvaluation.status)
                        .join(
                            InterviewAnswer,
                            InterviewAnswer.id == InterviewEvaluation.answer_id,
                        )
                        .join(
                            InterviewQuestion,
                            InterviewQuestion.id == InterviewAnswer.question_id,
                        )
                        .where(InterviewQuestion.session_id == session_id)
                    )
                ).all()
            )
            pending_work = any(
                status in {"PENDING", "EVALUATING"}
                for status in evaluation_statuses
            )
            if report is not None:
                report.answer_count = len(await _latest_answer_pairs(db, session_id))
                if pending_work:
                    report.status = "PENDING"
                    session.status = "EVALUATION_PENDING"
                else:
                    report.status = "FAILED"
                    report.failure_code = error.failure_code
                    report.overall_score = None
                    report.rubric_scores = None
                    report.skill_breakdown = None
                    report.summary = None
                    report.top_strengths = None
                    report.top_improvements = None
                    report.next_steps = None
                    session.status = "EVALUATION_FAILED"
                    session.completed_at = None
            _add_llm_usage_event(
                db,
                status="FAILED",
                duration_ms=duration_ms,
                retry_count=error.retry_count,
                error_code=error.failure_code,
                provider_name=error.provider,
                model_name=error.model,
                session_id=session_id,
                http_status=error.http_status,
            )
            await db.commit()
        return

    result_by_question_id = {
        result.question_id: result
        for result in outcome.answers
    }

    duration_ms = round((time.perf_counter() - started) * 1000)
    from app.core.database import async_session_factory

    async with async_session_factory() as db:
        session = await db.get(InterviewSession, session_id, with_for_update=True)
        if session is None:
            return
        report = await db.scalar(
            select(InterviewReport)
            .where(InterviewReport.session_id == session_id)
            .with_for_update()
        )
        if report is None:
            report = InterviewReport(
                session_id=session_id,
                status="PENDING",
                answer_count=len(await _latest_answer_pairs(db, session_id)),
            )
            db.add(report)

        for claimed_evaluation, _answer, question in items:
            evaluation = await db.get(
                InterviewEvaluation,
                claimed_evaluation.id,
                with_for_update=True,
            )
            if evaluation is None or evaluation.status != "EVALUATING":
                continue
            result = result_by_question_id[question.id]
            source = outcome.answer_providers.get(question.id)
            provider_name, model_name = source or (
                getattr(provider, "active_provider_name", None) or "custom",
                getattr(provider, "active_model_name", None)
                or getattr(provider, "model_name", "unknown"),
            )
            _apply_attempt_evaluation(
                evaluation,
                result,
                provider_name,
                model_name,
            )

        pairs = await _latest_answer_pairs(db, session_id)
        evaluations_by_answer = {
            evaluation.answer_id: evaluation
            for evaluation in (
                await db.scalars(
                    select(InterviewEvaluation)
                    .join(
                        InterviewAnswer,
                        InterviewAnswer.id == InterviewEvaluation.answer_id,
                    )
                    .join(
                        InterviewQuestion,
                        InterviewQuestion.id == InterviewAnswer.question_id,
                    )
                    .where(InterviewQuestion.session_id == session_id)
                )
            ).all()
        }
        all_evaluated = all(
            answer.id in evaluations_by_answer
            and evaluations_by_answer[answer.id].status == "COMPLETED"
            for answer, _question in pairs
        )
        report.answer_count = len(pairs)
        if all_evaluated and len(outcome.answers) == len(items):
            report.status = "COMPLETED"
            report.overall_score = outcome.report.overall_score
            report.rubric_scores = None
            report.summary = outcome.report.summary
            report.top_strengths = outcome.report.top_strengths
            report.top_improvements = outcome.report.top_improvements
            report.next_steps = outcome.report.next_steps
            report.failure_code = None
            report.completed_at = _now()
            skill_scores: dict[str, list[float]] = {}
            for answer, question in pairs:
                evaluation = evaluations_by_answer[answer.id]
                if evaluation.score is None:
                    continue
                for tag in question.skill_tags or []:
                    skill_scores.setdefault(tag, []).append(evaluation.score * 10)
            report.skill_breakdown = {
                tag: round(mean(scores), 2)
                for tag, scores in sorted(skill_scores.items())
            }
            session.status = "COMPLETED"
            session.completed_at = report.completed_at
        else:
            report.status = "PENDING"
            session.status = "EVALUATION_PENDING"
            session.completed_at = None

        provider_name, model_name = next(
            iter(outcome.answer_providers.values()),
            (
                provider.active_provider_name,
                provider.active_model_name,
            ),
        )
        _add_llm_usage_event(
            db,
            status="SUCCEEDED",
            duration_ms=duration_ms,
            prompt_tokens=outcome.prompt_tokens,
            completion_tokens=outcome.completion_tokens,
            retry_count=outcome.retry_count,
            provider_name=provider_name,
            model_name=model_name,
            session_id=session_id,
        )
        await db.commit()


async def _claim_pending_practice_report() -> tuple[
    int,
    dict[str, object],
    list[dict[str, object]],
] | None:
    from app.core.database import async_session_factory

    cutoff = _now() - timedelta(minutes=3)
    async with async_session_factory() as db:
        candidates = (
            await db.execute(
                select(InterviewSession, InterviewReport)
                .join(InterviewReport, InterviewReport.session_id == InterviewSession.id)
                .where(
                    InterviewSession.session_type == "PRACTICE",
                    InterviewSession.status == "EVALUATION_PENDING",
                    InterviewReport.status == "PENDING",
                    (
                        InterviewReport.evaluating_at.is_(None)
                        | (InterviewReport.evaluating_at < cutoff)
                    ),
                )
                .order_by(InterviewReport.created_at, InterviewReport.id)
                .with_for_update(skip_locked=True)
            )
        ).all()
        for session, report in candidates:
            pairs = await _latest_answer_pairs(db, session.id)
            results: list[dict[str, object]] = []
            ready = bool(pairs)
            for answer, question in pairs:
                evaluation = await db.scalar(
                    select(InterviewEvaluation).where(
                        InterviewEvaluation.answer_id == answer.id
                    )
                )
                if evaluation is None or evaluation.status in {"PENDING", "EVALUATING"}:
                    ready = False
                    break
                result: dict[str, object] = {
                    "question_id": question.id,
                    "question": question.prompt,
                    "answer": answer.answer_text,
                    "evaluation_status": evaluation.status,
                    "failure_code": evaluation.failure_code,
                    "duration_seconds": answer.duration_seconds,
                    "word_count": answer.word_count,
                    "speaking_pace_wpm": answer.speaking_pace_wpm,
                    "filler_word_count": answer.filler_word_count,
                    "long_pause_count": answer.long_pause_count,
                }
                if evaluation.status == "COMPLETED":
                    result.update(
                        {
                            "dimension_scores": evaluation.dimension_scores or {},
                            "strengths": evaluation.strengths or [],
                            "gaps": evaluation.improvements or [],
                            "explanation": evaluation.feedback or "",
                            "suggested_answer": evaluation.suggested_answer or "",
                        }
                    )
                results.append(result)
            if not ready:
                continue
            report.evaluating_at = _now()
            await db.commit()
            return session.id, dict(session.practice_context or {}), results
    return None


async def _process_pending_practice_report(
    provider: InterviewLLMProvider,
) -> bool:
    claimed = await _claim_pending_practice_report()
    if claimed is None:
        return False
    session_id, context, evaluations = claimed
    evaluated_answers = [
        item
        for item in evaluations
        if item.get("evaluation_status") == "COMPLETED"
    ]
    started = time.perf_counter()
    completion = None
    try:
        if evaluated_answers:
            generate_report = getattr(provider, "generate_practice_report", None)
            if not callable(generate_report):
                raise InterviewProviderError("provider_not_configured")
            written_report, completion = await generate_report(
                evaluated_answers,
                practice_context=context,
                attempt_id=session_id,
            )
        else:
            written_report = InterviewPracticeReportText(
                summary=(
                    "Your answers are saved, but none could be evaluated. "
                    "Scores are unavailable; retry evaluation from this report."
                ),
                strengths=[],
                weaknesses=[],
                study_plan=["Retry evaluation for your saved answers."],
                next_interview_focus=None,
            )
    except InterviewProviderError as error:
        from app.core.database import async_session_factory

        async with async_session_factory() as db:
            session = await db.get(InterviewSession, session_id, with_for_update=True)
            report = await db.scalar(
                select(InterviewReport)
                .where(InterviewReport.session_id == session_id)
                .with_for_update()
            )
            if session is None or report is None:
                return True
            report.status = "FAILED"
            report.failure_code = _public_provider_failure_code(error.failure_code)
            report.evaluating_at = None
            session.status = "EVALUATION_FAILED"
            session.completed_at = None
            _add_llm_usage_event(
                db,
                status="FAILED",
                duration_ms=round((time.perf_counter() - started) * 1000),
                retry_count=error.retry_count,
                error_code=error.failure_code,
                provider_name=error.provider,
                model_name=error.model,
                session_id=session_id,
                http_status=error.http_status,
            )
            await db.commit()
        return True

    from app.core.database import async_session_factory

    async with async_session_factory() as db:
        session = await db.get(InterviewSession, session_id, with_for_update=True)
        report = await db.scalar(
            select(InterviewReport)
            .where(InterviewReport.session_id == session_id)
            .with_for_update()
        )
        if session is None or report is None or report.status != "PENDING":
            return True
        pairs = await _latest_answer_pairs(db, session_id)
        evaluations_by_answer: dict[int, tuple[InterviewEvaluation, InterviewQuestion]] = {}
        for answer, question in pairs:
            evaluation = await db.scalar(
                select(InterviewEvaluation).where(
                    InterviewEvaluation.answer_id == answer.id
                )
            )
            if evaluation is None or evaluation.status in {"PENDING", "EVALUATING"}:
                report.evaluating_at = None
                await db.commit()
                return True
            if evaluation.status == "COMPLETED":
                evaluations_by_answer[answer.id] = (evaluation, question)

        per_answer_scores: list[dict[str, float]] = []
        for evaluation, _question in evaluations_by_answer.values():
            saved_scores = evaluation.dimension_scores
            if isinstance(saved_scores, dict) and all(
                isinstance(saved_scores.get(name), (int, float))
                and not isinstance(saved_scores.get(name), bool)
                for name in _PRACTICE_DIMENSIONS
            ):
                per_answer_scores.append(
                    {name: float(saved_scores[name]) for name in _PRACTICE_DIMENSIONS}
                )
            elif evaluation.score is not None:
                score = float(evaluation.score or 0)
                per_answer_scores.append(
                    {name: score for name in _PRACTICE_DIMENSIONS}
                )
        rubric_scores = (
            {
                name: round(mean(row[name] for row in per_answer_scores), 1)
                for name in _PRACTICE_DIMENSIONS
            }
            if per_answer_scores
            else None
        )
        overall_score = (
            round(mean(rubric_scores.values()) * 10, 1)
            if rubric_scores is not None
            else None
        )
        technical_score = (
            round(
                mean(
                    rubric_scores[name]
                    for name in (
                        "technical_knowledge",
                        "correctness",
                        "practical_understanding",
                        "question_comprehension",
                    )
                )
                * 10,
                1,
            )
            if rubric_scores is not None
            else None
        )
        communication_score = (
            round(rubric_scores["communication"] * 10, 1)
            if rubric_scores is not None
            else None
        )
        problem_solving_score = (
            round(rubric_scores["problem_solving"] * 10, 1)
            if rubric_scores is not None
            else None
        )
        verdict = _practice_verdict(overall_score) if overall_score is not None else None
        delivery_feedback: list[str] = []
        voice_answers = [
            answer for answer, _question in pairs
            if answer.duration_seconds is not None
        ]
        if voice_answers:
            total_duration = sum(answer.duration_seconds or 0 for answer in voice_answers)
            total_words = sum(answer.word_count or 0 for answer in voice_answers)
            pace = round(total_words * 60 / total_duration, 1) if total_duration else None
            fillers = sum(answer.filler_word_count or 0 for answer in voice_answers)
            sentence_count = sum(
                len(
                    [
                        sentence
                        for sentence in re.split(
                            r"(?<=[.!?])\s+|\n+",
                            answer.answer_text.strip(),
                        )
                        if sentence.strip()
                    ]
                )
                for answer in voice_answers
            )
            if pace is not None:
                delivery_feedback.append(
                    f"Measured speaking pace averaged {pace:g} words per minute."
                )
            delivery_feedback.append(
                f"Detected {fillers} filler word(s) across {len(voice_answers)} spoken answer(s)."
            )
            delivery_feedback.append(
                f"Spoken answers contained {total_words} words over {total_duration:.1f} seconds."
            )
            delivery_feedback.append(
                f"Transcript structure averaged {sentence_count / len(voice_answers):.1f} sentence unit(s) per spoken answer."
            )
            pause_counts = [
                answer.long_pause_count
                for answer in voice_answers
                if answer.long_pause_count is not None
            ]
            if pause_counts:
                delivery_feedback.append(
                    f"Detected {sum(pause_counts)} long pause(s) between timestamped speech segments."
                )
        not_evaluated_count = len(pairs) - len(evaluations_by_answer)
        study_plan = list(written_report.study_plan)
        if not_evaluated_count:
            study_plan.append(
                f"Retry evaluation for the {not_evaluated_count} answer(s) marked not evaluated."
            )
        next_interview_focus = written_report.next_interview_focus
        if next_interview_focus is None and rubric_scores is not None:
            weakest_dimension = min(rubric_scores, key=rubric_scores.__getitem__)
            next_interview_focus = (
                "Focus on "
                + weakest_dimension.replace("_", " ")
                + " in your next practice interview."
            )
        previous_report = await db.scalar(
            select(InterviewReport)
            .join(
                InterviewSession,
                InterviewSession.id == InterviewReport.session_id,
            )
            .where(
                InterviewSession.student_id == session.student_id,
                InterviewSession.session_type == "PRACTICE",
                InterviewReport.session_id != session_id,
                InterviewReport.status == "COMPLETED",
                InterviewReport.overall_score.is_not(None),
            )
            .order_by(
                InterviewReport.completed_at.desc(),
                InterviewReport.id.desc(),
            )
            .limit(1)
        )
        trend = None
        if previous_report is not None and overall_score is not None:
            previous_completed_at = (
                previous_report.completed_at or previous_report.created_at
            )
            trend = {
                "previous_score": float(previous_report.overall_score),
                "score_change": round(
                    overall_score - float(previous_report.overall_score), 1
                ),
                "previous_completed_at": _aware(previous_completed_at).isoformat(),
            }
        report.status = "COMPLETED"
        report.overall_score = overall_score
        report.rubric_scores = rubric_scores
        report.answer_count = len(pairs)
        report.summary = written_report.summary
        if not_evaluated_count:
            report.summary = (
                f"{report.summary} {not_evaluated_count} answer(s) could not be "
                "evaluated and are marked not evaluated."
            )[:1200]
        report.top_strengths = written_report.strengths
        report.top_improvements = written_report.weaknesses
        report.next_steps = study_plan
        report.failure_code = None
        report.completed_at = _now()
        report.evaluating_at = None
        report.skill_breakdown = {
            tag: round(
                mean(
                    float(evaluation.score or 0) * 10
                    for answer, question in pairs
                    if tag in (question.skill_tags or [])
                    and answer.id in evaluations_by_answer
                    for evaluation, _matched_question in [
                        evaluations_by_answer[answer.id]
                    ]
                ),
                2,
            )
            for tag in sorted(
                {
                    tag
                    for _answer, question in pairs
                    for tag in (question.skill_tags or [])
                    if _answer.id in evaluations_by_answer
                }
            )
        }
        report.practice_details = {
            "technical_score": technical_score,
            "communication_score": communication_score,
            "problem_solving_score": problem_solving_score,
            "verdict": verdict,
            "weaknesses": written_report.weaknesses,
            "study_plan": study_plan,
            "next_interview_focus": next_interview_focus,
            "delivery_feedback": delivery_feedback,
            "not_evaluated_count": not_evaluated_count,
            "trend": trend,
            "provider": completion.provider if completion else None,
            "model": completion.model if completion else None,
        }
        session.status = "COMPLETED"
        session.completed_at = report.completed_at
        if completion is not None:
            _add_llm_usage_event(
                db,
                status="SUCCEEDED",
                duration_ms=round((time.perf_counter() - started) * 1000),
                prompt_tokens=completion.prompt_tokens,
                completion_tokens=completion.completion_tokens,
                retry_count=completion.retry_count,
                provider_name=completion.provider,
                model_name=completion.model,
                session_id=session_id,
            )
        await db.commit()
    return True


async def process_pending_evaluation_batch(
    provider: InterviewLLMProvider | None = None,
) -> bool:
    provider = provider or get_interview_provider()
    if callable(getattr(provider, "evaluate_practice_answer_with_usage", None)):
        practice_answer = await _claim_pending_practice_answer()
        if practice_answer is not None:
            await _process_practice_answer(provider, practice_answer)
            return True
    claimed = await _claim_pending_evaluation_batch()
    if claimed is None:
        return await _process_pending_practice_report(provider)
    session_id, items, prior_evaluations = claimed
    await _process_attempt_evaluation_batch(
        provider,
        session_id,
        items,
        prior_evaluations,
    )
    return True


async def interview_evaluation_worker() -> None:
    consecutive_failures = 0
    while True:
        try:
            processed = await process_pending_evaluation_batch()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            consecutive_failures += 1
            backoff_cap = min(60.0, float(2 ** min(consecutive_failures - 1, 6)))
            retry_delay = random.uniform(backoff_cap / 2, backoff_cap)
            logger.warning(
                "Interview evaluation worker iteration failed; "
                "retrying in %.2fs (consecutive_failures=%d, error_type=%s).",
                retry_delay,
                consecutive_failures,
                type(exc).__name__,
            )
            await asyncio.sleep(retry_delay)
            continue
        consecutive_failures = 0
        if not processed:
            await asyncio.sleep(1)


async def complete_session(
    db: AsyncSession,
    student_id: int,
    session_id: int,
) -> InterviewReportView:
    session = await _owned_session(db, student_id, session_id, lock=True)
    if session.status == "IN_PROGRESS":
        await _require_in_progress(db, session, _now())
    elif session.status not in {
        "EVALUATION_PENDING",
        "EVALUATION_FAILED",
        "COMPLETED",
    }:
        raise InterviewStudioError(409, "invalid_session_transition")

    report = await db.scalar(
        select(InterviewReport).where(InterviewReport.session_id == session.id)
    )
    if report is None:
        pairs = await _latest_answer_pairs(db, session.id)
        if not pairs:
            raise InterviewStudioError(422, "no_answers_to_evaluate")
        for answer, _question in pairs:
            evaluation = await db.scalar(
                select(InterviewEvaluation).where(
                    InterviewEvaluation.answer_id == answer.id
                )
            )
            if evaluation is None:
                db.add(InterviewEvaluation(answer_id=answer.id, status="PENDING"))
            elif evaluation.status == "FAILED":
                evaluation.status = "PENDING"
                evaluation.failure_code = None
                evaluation.evaluating_at = None
                evaluation.evaluated_at = None
        session.status = "EVALUATION_PENDING"
        report = InterviewReport(
            session_id=session.id,
            status="PENDING",
            answer_count=len(pairs),
        )
        db.add(report)
        await db.commit()
        await db.refresh(report)
    await _finish_report_if_ready(session.id)
    await db.refresh(report)
    await db.refresh(session)
    return await _report_view(db, session, report)


async def get_report(
    db: AsyncSession,
    student_id: int,
    session_id: int,
) -> InterviewReportView:
    session = await _owned_session(db, student_id, session_id, lock=True)
    if _expire_if_due(session, _now()):
        await db.commit()
    report = await db.scalar(
        select(InterviewReport).where(InterviewReport.session_id == session.id)
    )
    if report is None:
        raise InterviewStudioError(404, "report_not_found")
    return await _report_view(db, session, report)


async def retry_evaluation(
    db: AsyncSession,
    student_id: int,
    session_id: int,
    retryable_failure_codes: tuple[str, ...] | None = None,
) -> InterviewEvaluationRetryView:
    session = await _owned_session(db, student_id, session_id, lock=True)
    await _require_not_expired(db, session)
    if session.status not in {
        "IN_PROGRESS",
        "EVALUATION_PENDING",
        "EVALUATION_FAILED",
        "COMPLETED",
    }:
        raise InterviewStudioError(409, "invalid_session_transition")
    pairs = await _latest_answer_pairs(db, session.id)
    if not pairs:
        raise InterviewStudioError(422, "no_answers_to_evaluate")

    queued = evaluated = failed = 0
    for answer, _question in pairs:
        evaluation = await db.scalar(
            select(InterviewEvaluation)
            .where(InterviewEvaluation.answer_id == answer.id)
            .with_for_update()
        )
        if evaluation is None:
            evaluation = InterviewEvaluation(answer_id=answer.id, status="PENDING")
            db.add(evaluation)
            queued += 1
        elif evaluation.status == "COMPLETED":
            current_hash = _answer_hash(answer.answer_text)
            if evaluation.answer_hash in {None, current_hash}:
                evaluation.answer_hash = current_hash
                evaluated += 1
            else:
                evaluation.status = "PENDING"
                evaluation.answer_hash = current_hash
                evaluation.failure_code = None
                queued += 1
        elif evaluation.status == "FAILED":
            if (
                retryable_failure_codes is None
                or evaluation.failure_code in retryable_failure_codes
            ):
                evaluation.status = "PENDING"
                evaluation.failure_code = None
                evaluation.evaluating_at = None
                queued += 1
            else:
                failed += 1
        else:
            queued += 1

    report = await db.scalar(
        select(InterviewReport).where(InterviewReport.session_id == session.id)
    )
    if report is not None and queued:
        report.status = "PENDING"
        report.failure_code = None
        report.evaluating_at = None
        report.overall_score = None
        report.rubric_scores = None
        report.skill_breakdown = None
        report.summary = None
        report.top_strengths = None
        report.top_improvements = None
        report.next_steps = None
        session.status = "EVALUATION_PENDING"
        session.completed_at = None
    elif (
        report is not None
        and report.status == "FAILED"
        and session.session_type == "PRACTICE"
        and evaluated == len(pairs)
    ):
        report.status = "PENDING"
        report.failure_code = None
        report.evaluating_at = None
        session.status = "EVALUATION_PENDING"
        session.completed_at = None
    await db.commit()
    return InterviewEvaluationRetryView(
        queued=queued,
        evaluated=evaluated,
        failed=failed,
    )


async def _require_not_expired(
    db: AsyncSession,
    session: InterviewSession,
) -> None:
    if _expire_if_due(session, _now()):
        await db.commit()
        raise InterviewStudioError(409, "session_expired")


async def delete_session(
    db: AsyncSession,
    student_id: int,
    session_id: int,
) -> None:
    session = await _owned_session(db, student_id, session_id, lock=True)
    from app.models import InterviewRecording

    recordings = list(
        await db.scalars(
            select(InterviewRecording).where(
                InterviewRecording.session_id == session.id
            )
        )
    )
    from app.services.interview_video import (
        process_recording_deletions,
        queue_recording_deletions,
    )

    await queue_recording_deletions(db, recordings)
    await db.delete(session)
    await db.commit()
    await process_recording_deletions(db)


def deterministic_overall_score(
    evaluations: list[InterviewEvaluation],
) -> tuple[float, dict[str, float]]:
    if not evaluations:
        raise ValueError("At least one completed evaluation is required.")
    if any(
        getattr(evaluation, field) is None
        for evaluation in evaluations
        for field in _EVALUATION_FIELDS
    ):
        raise ValueError("Completed evaluations must include all rubric scores.")
    rubric_scores = {
        field: round(mean(getattr(evaluation, field) for evaluation in evaluations), 1)
        for field in _EVALUATION_FIELDS
    }
    overall_score = round(
        sum(
            getattr(evaluation, field)
            for evaluation in evaluations
            for field in _EVALUATION_FIELDS
        )
        / (len(evaluations) * len(_EVALUATION_FIELDS))
        * 10,
        1,
    )
    return overall_score, rubric_scores


