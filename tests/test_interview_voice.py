import asyncio
import io
import json
import wave

import app.services.interview_voice as voice_service
import httpx
import pytest
from app.core.config import Settings
from app.services.interview_llm import InterviewProviderError, LLMCompletion
from app.services.interview_voice import (
    InterviewSTTProvider,
    InterviewVoiceError,
    create_audio_duration_token,
    verify_audio_duration_token,
)


@pytest.mark.anyio
async def test_stt_adapter_uses_independent_key_and_whisper_endpoint():
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"text": "A clear transcript."})

    provider = InterviewSTTProvider(
        Settings(
            interview_stt_base_url="https://api.groq.com/openai/v1",
            interview_stt_model="whisper-large-v3-turbo",
            interview_stt_api_key="stt-test-key",
        ),
        transport=httpx.MockTransport(respond),
    )

    transcript = await provider.transcribe(b"audio bytes", "audio/webm")

    assert transcript == "A clear transcript."
    assert len(requests) == 1
    assert requests[0].url.path == "/openai/v1/audio/transcriptions"
    assert requests[0].headers["Authorization"] == "Bearer stt-test-key"
    assert b"whisper-large-v3-turbo" in requests[0].content
    assert b"verbose_json" in requests[0].content
    assert b'name="language"\r\n\r\nen-IN' in requests[0].content
    assert b"interview-answer.webm" in requests[0].content


@pytest.mark.anyio
async def test_stt_adapter_falls_back_to_us_english_when_language_is_empty():
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"text": "A clear transcript."})

    provider = InterviewSTTProvider(
        Settings(
            interview_stt_language="",
            interview_stt_api_key="stt-test-key",
        ),
        transport=httpx.MockTransport(respond),
    )

    assert await provider.transcribe(b"audio bytes", "audio/webm") == "A clear transcript."
    assert b'name="language"\r\n\r\nen-US' in requests[0].content


@pytest.mark.anyio
async def test_empty_stt_response_is_reported_as_an_error():
    provider = InterviewSTTProvider(
        Settings(interview_stt_api_key="stt-test-key"),
        transport=httpx.MockTransport(
            lambda _request: httpx.Response(200, json={"text": "  "})
        ),
    )

    with pytest.raises(InterviewVoiceError) as error:
        await provider.transcribe(b"audio bytes", "audio/webm")

    assert error.value.status_code == 422
    assert error.value.code == "stt_empty_transcript"


@pytest.mark.anyio
async def test_stt_pause_count_uses_timestamped_segments(monkeypatch):
    async def duration(*_args, **_kwargs):
        return 12.0

    async def convert(*_args, **_kwargs):
        return b"RIFF\x00\x00\x00\x00WAVE"

    monkeypatch.setattr(voice_service, "_audio_duration", duration)
    monkeypatch.setattr(voice_service, "_convert_audio_to_wav", convert)
    provider = InterviewSTTProvider(
        Settings(interview_stt_api_key="stt-test-key"),
        transport=httpx.MockTransport(
            lambda _request: httpx.Response(
                200,
                json={
                    "text": "A clear response.",
                    "segments": [
                        {"start": 0.0, "end": 1.0},
                        {"start": 1.8, "end": 2.5},
                        {"start": 5.0, "end": 6.0},
                    ],
                },
            )
        ),
    )

    transcript, raw_transcript, duration_seconds, pause_count = await voice_service.transcribe_audio_clip(
        b"audio bytes",
        "audio/webm",
        provider,
    )

    assert transcript == "A clear response."
    assert raw_transcript == "A clear response."
    assert duration_seconds == 12.0
    assert pause_count == 1


@pytest.mark.anyio
async def test_stt_converts_sample_audio_and_sends_language_and_vocabulary_prompt(monkeypatch):
    settings = Settings(interview_stt_api_key="stt-test-key")
    monkeypatch.setattr(voice_service, "get_settings", lambda: settings)
    monkeypatch.setattr(
        voice_service,
        "_audio_duration",
        lambda *_args, **_kwargs: asyncio.sleep(0, result=2.0),
    )
    converted_wav = b"RIFF\x00\x00\x00\x00WAVE"
    commands: list[list[str]] = []

    class FakeFFmpeg:
        returncode = 0

        async def communicate(self, audio: bytes):
            assert audio.startswith(b"sample-webm")
            return converted_wav, b""

    async def create_process(*command, **_kwargs):
        commands.append(list(command))
        return FakeFFmpeg()

    monkeypatch.setattr(asyncio, "create_subprocess_exec", create_process)
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"text": "I use FastAPI and SQL."})

    provider = InterviewSTTProvider(
        settings,
        transport=httpx.MockTransport(respond),
    )
    transcript, raw_transcript, duration_seconds, _pause_count = (
        await voice_service.transcribe_audio_clip(
            b"sample-webm audio",
            "audio/webm;codecs=opus",
            provider,
            question="How would you design a FastAPI service?",
        )
    )

    assert transcript == raw_transcript == "I use FastAPI and SQL."
    assert duration_seconds == 2.0
    assert "-ac" in commands[0] and commands[0][commands[0].index("-ac") + 1] == "1"
    assert "-ar" in commands[0] and commands[0][commands[0].index("-ar") + 1] == "16000"
    assert b"interview-answer.wav" in requests[0].content
    assert b"audio/wav" in requests[0].content
    assert b"machine learning" in requests[0].content
    assert b"How would you design a FastAPI service?" in requests[0].content
    assert b'name="language"\r\n\r\nen-IN' in requests[0].content


@pytest.mark.anyio
async def test_optional_transcript_correction_uses_question_context(monkeypatch):
    settings = Settings(interview_stt_postprocess_enabled=True)
    messages_seen: list[dict[str, str]] = []

    class FakeLLMProvider:
        def configuration_error(self):
            return None

        async def complete_json(self, *, messages, **_kwargs):
            messages_seen.extend(messages)
            return LLMCompletion(
                content=json.dumps({"transcript": "I use FastAPI and SQL."}),
                provider="test",
                model="test-model",
                prompt_tokens=0,
                completion_tokens=0,
                retry_count=0,
            )

    monkeypatch.setattr(
        "app.services.interview_llm.get_interview_provider",
        lambda: FakeLLMProvider(),
    )
    corrected = await voice_service._correct_transcript(
        "I use Fast api and S Q L.",
        question="How would you design a FastAPI service?",
        settings=settings,
    )

    assert corrected == "I use FastAPI and SQL."
    assert "How would you design a FastAPI service?" in messages_seen[-1]["content"]


@pytest.mark.anyio
async def test_optional_transcript_correction_keeps_raw_when_provider_fails(monkeypatch):
    class FailingLLMProvider:
        def configuration_error(self):
            return None

        async def complete_json(self, **_kwargs):
            raise InterviewProviderError("provider_unavailable")

    monkeypatch.setattr(
        "app.services.interview_llm.get_interview_provider",
        lambda: FailingLLMProvider(),
    )
    raw_transcript = "I use Fast api and S Q L."

    result = await voice_service._correct_transcript(
        raw_transcript,
        question="How would you design a service?",
        settings=Settings(interview_stt_postprocess_enabled=True),
    )

    assert result == raw_transcript


@pytest.mark.anyio
async def test_stt_provider_error_is_sanitized_and_429_is_retryable():
    provider = InterviewSTTProvider(
        Settings(interview_stt_api_key="stt-test-key"),
        transport=httpx.MockTransport(
            lambda _request: httpx.Response(429, text="sensitive provider response body")
        ),
    )

    with pytest.raises(InterviewVoiceError) as error:
        await provider.transcribe(b"audio bytes", "audio/webm")

    assert error.value.status_code == 503
    assert error.value.code == "stt_rate_limited"
    assert "sensitive provider response body" not in str(error.value)


def test_audio_duration_token_is_bound_to_student_session_and_question():
    settings = Settings(secret_key="test-secret")
    token = create_audio_duration_token(
        12.5,
        student_id=3,
        session_id=7,
        question_id=11,
        long_pause_count=2,
        settings=settings,
    )

    assert verify_audio_duration_token(
        token,
        student_id=3,
        session_id=7,
        question_id=11,
        settings=settings,
    ) == 12.5
    assert voice_service.verify_audio_delivery_metrics_token(
        token,
        student_id=3,
        session_id=7,
        question_id=11,
        settings=settings,
    ) == (12.5, 2)
    with pytest.raises(InterviewVoiceError) as error:
        verify_audio_duration_token(
            token,
            student_id=4,
            session_id=7,
            question_id=11,
            settings=settings,
        )
    assert error.value.code == "invalid_audio_duration_token"


@pytest.mark.anyio
async def test_audio_duration_is_probed_and_server_limit_is_enforced(monkeypatch):
    class FakeProbe:
        returncode = 0

        def __init__(self, packets):
            self.packets = packets

        async def communicate(self, _audio):
            return json.dumps({"packets": self.packets}).encode(), b""

    probes = [
        FakeProbe([{"pts_time": "0", "duration_time": "2.5"}]),
        FakeProbe([{"pts_time": "0", "duration_time": "181"}]),
    ]

    async def create_process(*_args, **_kwargs):
        return probes.pop(0)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", create_process)
    settings = Settings(interview_stt_max_duration_seconds=180)

    assert await voice_service._audio_duration(b"audio", settings=settings) == 2.5
    with pytest.raises(InterviewVoiceError) as error:
        await voice_service._audio_duration(b"audio", settings=settings)
    assert error.value.status_code == 413
    assert error.value.code == "audio_too_long"
