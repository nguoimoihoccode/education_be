"""Parity tests for ``provider.py`` against ``runtime/provider.spec.ts``.

The cases are the same ones the Node suite asserts, because they encode
billing and safety rules rather than implementation details: truncated output
must never be scored, an incomplete usage block must keep the reservation, and
a pre-provider refusal costs zero.
"""

from __future__ import annotations

import json
import math
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

import pytest

from assessment_worker import provider as provider_module
from assessment_worker.db.jobs import JobError, retry_decision
from assessment_worker.inference import (
    InferenceConfig,
    InferenceRejected,
    inference_config,
    read_bounded_response,
    run_inference,
)
from assessment_worker.provider import AssessmentModels, parse_provider_response

PROFILE = {
    "provider": "google",
    "model": "gemini-2.5-flash",
    "apiDialect": "google_generate_content",
    "reasoningPolicy": "disabled",
    "maxOutputTokens": 4096,
}


def _openai(text: str, usage: dict[str, Any] | None = None) -> dict[str, Any]:
    """OpenAI chat shape — what the LiteLLM Router returns for every provider."""
    body: dict[str, Any] = {
        "choices": [
            {"finish_reason": "stop", "message": {"content": text}}
        ],
        "model": "deepseek-v4.1-flash",
    }
    if usage is not None:
        body["usage"] = usage
    return body


def test_truncated_output_is_rejected() -> None:
    with pytest.raises(JobError, match="provider_output_incomplete"):
        parse_provider_response(
            PROFILE,
            {
                "choices": [
                    {
                        "finish_reason": "length",
                        "message": {"content": "{}"},
                    }
                ]
            },
        )


def test_malformed_json_is_rejected_and_usage_is_preserved() -> None:
    with pytest.raises(JobError, match="provider_json_invalid"):
        parse_provider_response(PROFILE, _openai("not json"))
    result = parse_provider_response(
        PROFILE,
        _openai(
            '{"ok":true}',
            {"prompt_tokens": 10, "completion_tokens": 2},
        ),
    )
    assert result["outputTokens"] == 2
    assert result["inputTokens"] == 10
    assert result["usageComplete"] is True
    assert result["modelReported"] == "deepseek-v4.1-flash"


def test_provider_native_google_shape_is_rejected() -> None:
    """LiteLLM normalises Google to the OpenAI chat shape; a raw candidate
    payload must not be scored as an empty answer."""
    with pytest.raises(JobError, match="provider_output_incomplete"):
        parse_provider_response(
            PROFILE,
            {
                "candidates": [
                    {"finishReason": "STOP", "content": {"parts": [{"text": "{}"}]}}
                ]
            },
        )


@pytest.mark.parametrize("completion", [None, -1, math.nan, 1.5])
def test_incomplete_completion_usage_keeps_the_reservation(
    completion: Any,
) -> None:
    usage: dict[str, Any] = {"prompt_tokens": 10}
    if completion is not None:
        usage["completion_tokens"] = completion
    result = parse_provider_response(PROFILE, _openai("{}", usage))
    assert result["usageComplete"] is False
    assert result["outputTokens"] is None


def test_provider_dialect_mismatch_fails_before_any_http() -> None:
    config = InferenceConfig(
        url="http://assessment-inference:8000", token="x" * 32
    )
    with pytest.raises(JobError, match="provider_dialect_invalid"):
        import asyncio

        asyncio.run(
            run_inference(
                config,
                {**PROFILE, "apiDialect": "openai_chat_completions"},
                "",
                {},
                [],
            )
        )


class _Chunks:
    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = chunks

    async def aiter_bytes(self) -> AsyncIterator[bytes]:
        for chunk in self._chunks:
            yield chunk


def test_oversized_response_is_rejected() -> None:
    import asyncio

    with pytest.raises(JobError, match="provider_response_limit"):
        asyncio.run(read_bounded_response(_Chunks([b"x" * (2 * 1024 * 1024 + 1)])))


def test_utf8_decodes_across_chunk_boundaries() -> None:
    import asyncio

    data = '{"message":"đúng"}'.encode()
    assert (
        asyncio.run(read_bounded_response(_Chunks([data[:13], data[13:]])))
        == '{"message":"đúng"}'
    )


def test_public_inference_destination_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ASSESSMENT_INFERENCE_URL", "https://public.example")
    monkeypatch.setenv("ASSESSMENT_INFERENCE_TOKEN", "x" * 32)
    with pytest.raises(JobError, match="inference_configuration_required"):
        inference_config()


class _NullTransaction:
    async def __aenter__(self) -> None:
        return None

    async def __aexit__(self, *exc: object) -> bool:
        return False


class _FakeConnection:
    """Dispatches on SQL text so a mis-mapped query fails loudly."""

    def __init__(
        self,
        updates: list[dict[str, Any]],
        pilot_state: str | None = "active",
        daily_total: int = 0,
        scope_calls: int = 0,
        scope_total: int = 0,
        cached_key: str | None = None,
    ) -> None:
        self.updates = updates
        self.call_id = 0
        self.pilot_state = pilot_state
        self.daily_total = daily_total
        self.scope_calls = scope_calls
        self.scope_total = scope_total
        self.cached_key = cached_key
        self.inserted: list[tuple[Any, ...]] = []

    async def fetchrow(self, sql: str, *args: Any) -> Any:
        if "response_object_key" in sql:
            return (
                None
                if self.cached_key is None
                else {"response_object_key": self.cached_key}
            )
        if "FOR UPDATE" in sql:
            return {
                "lease_token": "lease",
                "state": "running",
                "lease_until": __import__("datetime").datetime(
                    2100, 1, 1, tzinfo=__import__("datetime").timezone.utc
                ),
            }
        if "AT TIME ZONE" in sql:
            return {"total": self.daily_total}
        if "p.state <> 'not_sent'" in sql:
            return {"calls": self.scope_calls, "total": self.scope_total}
        raise AssertionError(sql)

    async def fetchval(self, sql: str, *args: Any) -> Any:
        if "school_assessment_pilot_scopes" in sql:
            assert "FOR SHARE" in sql
            return self.pilot_state
        assert "count(*)" in sql
        return 0

    async def execute(self, sql: str, *args: Any) -> None:
        if not sql.startswith("UPDATE school_assessment_provider_calls"):
            return
        head = sql.split(" SET ", 1)[1].split(" WHERE ", 1)[0]
        values: dict[str, Any] = {}
        for assignment in head.split(", "):
            column, _, source = assignment.partition("=")
            if source == "now()":
                continue
            values[column] = args[int(source[1:]) - 1]
        self.updates.append(values)

    async def fetch(self, sql: str, *args: Any) -> Any:
        assert "INSERT INTO school_assessment_provider_calls" in sql
        self.call_id += 1
        self.inserted.append(args)
        return [{"id": f"call-{self.call_id}"}]

    def transaction(self) -> _NullTransaction:
        return _NullTransaction()


class _FakePool:
    def __init__(self, connection: _FakeConnection) -> None:
        self.connection = connection

    def acquire(self) -> Any:
        @asynccontextmanager
        async def open_() -> AsyncIterator[_FakeConnection]:
            yield self.connection

        return open_()


class _FakeStorage:
    def __init__(self) -> None:
        self.objects: list[tuple[str, bytes, str]] = []

    async def put(self, key: str, data: bytes, mime: str) -> None:
        self.objects.append((key, data, mime))

    async def read(self, key: str, limit: int = 0) -> bytes:
        for stored, data, _ in self.objects:
            if stored == key:
                return data
        raise AssertionError(key)


CFG = {
    "profiles": {
        "test-google": {
            **PROFILE,
            "credentialRef": "ASSESSMENT_GOOGLE_API_KEY",
            "qualityGate": "passed",
            "capabilities": ["vision", "json"],
            "maxInputTokens": 8192,
            "allowThroughDate": None,
            "pricing": {
                "validThroughDate": "2099-01-01",
                "inputMicrosPerMillion": 1000000,
                "outputMicrosPerMillion": 1000000,
            },
        }
    },
    "agents": {"text_grader": {"mode": "model", "primaryProfileId": "test-google"}},
    "policy": {
        "tenantProviderAllowlist": ["google"],
        "dailyCostLimitMicros": 1000000,
        "maxProviderCallsPerSubmissionRevision": 24,
        "maxCostMicrosPerSubmissionRevision": 1000000,
        "maxProviderCallsPerTemplate": 24,
    },
}

JOB = {
    "id": "job",
    "school_id": "school",
    "assessment_id": "assessment",
    "submission_id": "submission",
    "lease_token": "lease",
    "data": {"inputRevision": 1},
}


@pytest.mark.asyncio
async def test_unknown_cost_when_paid_response_lacks_completion_usage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(
        "ASSESSMENT_INFERENCE_URL", "http://assessment-inference:8000"
    )
    monkeypatch.setenv("ASSESSMENT_INFERENCE_TOKEN", "x" * 32)
    outcomes: list[Any] = [
        _openai("{}", {"prompt_tokens": 10}),
        InferenceRejected("inference_busy"),
        JobError("provider_timeout"),
    ]

    async def fake_run_inference(*args: Any, **kwargs: Any) -> Any:
        outcome = outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    monkeypatch.setattr(provider_module, "run_inference", fake_run_inference)
    connection = _FakeConnection([])
    storage = _FakeStorage()
    models = AssessmentModels(
        _FakePool(connection), storage, CFG, "synthetic"  # type: ignore[arg-type]
    )

    assert await models.json(JOB, "text_grader", "", {}) == {}
    success = connection.updates[-1]
    assert success["state"] == "succeeded"
    assert success["actual_cost_micros"] is None
    assert success["output_usage"] == {}
    assert success["input_usage"] == {"tokens": 10}
    key = storage.objects[-1][0]
    assert key == "assessment/school/assessment/provider/call-1.json"
    assert json.loads(storage.objects[-1][1])["output"] == {}

    with pytest.raises(InferenceRejected, match="inference_busy"):
        await models.json(JOB, "text_grader", "", {})
    not_sent = connection.updates[-1]
    assert not_sent["state"] == "not_sent"
    assert not_sent["actual_cost_micros"] == 0

    with pytest.raises(JobError, match="provider_timeout"):
        await models.json(JOB, "text_grader", "", {})
    unknown = connection.updates[-1]
    assert unknown["state"] == "unknown"
    assert "actual_cost_micros" not in unknown


@pytest.mark.asyncio
async def test_successful_call_records_usage_and_cost(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(
        "ASSESSMENT_INFERENCE_URL", "http://assessment-inference:8000"
    )
    monkeypatch.setenv("ASSESSMENT_INFERENCE_TOKEN", "x" * 32)

    async def fake_run_inference(*args: Any, **kwargs: Any) -> Any:
        return _openai(
            '{"score":1}',
            {
                "prompt_tokens": 1000,
                "completion_tokens": 500,
            },
        )

    monkeypatch.setattr(provider_module, "run_inference", fake_run_inference)
    connection = _FakeConnection([])
    models = AssessmentModels(
        _FakePool(connection), _FakeStorage(), CFG, "synthetic"  # type: ignore[arg-type]
    )
    assert await models.json(JOB, "text_grader", "", {}) == {"score": 1}
    update = connection.updates[-1]
    # 1000 input + 500 output tokens at 1 micro per token.
    assert update["actual_cost_micros"] == 1500
    assert update["output_usage"] == {"tokens": 500}
    assert update["input_usage"] == {"tokens": 1000}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("state", "code"),
    [("paused", "pilot_paused"), ("closed", "pilot_closed"), (None, "pilot_closed")],
)
async def test_paused_or_closed_scope_reserves_nothing_and_calls_no_model(
    monkeypatch: pytest.MonkeyPatch, state: str | None, code: str
) -> None:
    monkeypatch.setenv(
        "ASSESSMENT_INFERENCE_URL", "http://assessment-inference:8000"
    )
    monkeypatch.setenv("ASSESSMENT_INFERENCE_TOKEN", "x" * 32)

    async def fake_run_inference(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("a model was called outside an active pilot scope")

    monkeypatch.setattr(provider_module, "run_inference", fake_run_inference)
    connection = _FakeConnection([], pilot_state=state)
    models = AssessmentModels(
        _FakePool(connection), _FakeStorage(), CFG, "synthetic"  # type: ignore[arg-type]
    )
    with pytest.raises(JobError, match=code):
        await models.json(JOB, "text_grader", "", {})
    assert connection.call_id == 0
    assert retry_decision(code, 1).state == "paused"


# --- BUG-QT-11: local (LiteLLM) calls share the admission/record path --------


def _set_inference_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(
        "ASSESSMENT_INFERENCE_URL", "http://assessment-inference:8000"
    )
    monkeypatch.setenv("ASSESSMENT_INFERENCE_TOKEN", "x" * 32)


@pytest.mark.asyncio
async def test_local_mode_reserves_records_and_stores_the_provider_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_inference_env(monkeypatch)

    async def fake_local(*args: Any, **kwargs: Any) -> Any:
        return _openai(
            '{"score":1}',
            {"prompt_tokens": 1000, "completion_tokens": 500},
        )

    monkeypatch.setattr(
        provider_module, "run_local_inference_response", fake_local
    )
    connection = _FakeConnection([])
    storage = _FakeStorage()
    models = AssessmentModels(
        _FakePool(connection), storage, CFG  # type: ignore[arg-type]
    )

    assert await models.json(JOB, "text_grader", "", {}) == {"score": 1}
    inserted = connection.inserted[0]
    # The provider_calls row is reserved before the model call, priced by the
    # routing profile (provider, model, purpose, state, reservation).
    assert inserted[4] == "google"
    assert inserted[5] == "gemini-2.5-flash"
    assert inserted[6] == "text_grader"
    assert inserted[8] == "reserved"
    assert inserted[9] == 4098
    update = connection.updates[-1]
    assert update["state"] == "succeeded"
    # 1000 input + 500 output tokens at 1 micro per token.
    assert update["actual_cost_micros"] == 1500
    assert update["input_usage"] == {"tokens": 1000}
    assert update["output_usage"] == {"tokens": 500}
    key = storage.objects[-1][0]
    assert key == "assessment/school/assessment/provider/call-1.json"
    assert json.loads(storage.objects[-1][1])["output"] == {"score": 1}


@pytest.mark.asyncio
async def test_local_mode_respects_the_daily_budget_cap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_inference_env(monkeypatch)

    async def fake_local(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("a local model was called past the daily budget")

    monkeypatch.setattr(
        provider_module, "run_local_inference_response", fake_local
    )
    connection = _FakeConnection([], daily_total=1000000)
    models = AssessmentModels(
        _FakePool(connection), _FakeStorage(), CFG  # type: ignore[arg-type]
    )
    with pytest.raises(JobError, match="daily_budget_exceeded"):
        await models.json(JOB, "text_grader", "", {})
    assert connection.call_id == 0
    assert connection.updates == []
    assert retry_decision("daily_budget_exceeded", 1).state == "paused"


@pytest.mark.asyncio
async def test_local_mode_respects_the_submission_budget_cap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_inference_env(monkeypatch)

    async def fake_local(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("a local model was called past the submission cap")

    monkeypatch.setattr(
        provider_module, "run_local_inference_response", fake_local
    )
    connection = _FakeConnection([], scope_total=999999)
    models = AssessmentModels(
        _FakePool(connection), _FakeStorage(), CFG  # type: ignore[arg-type]
    )
    with pytest.raises(JobError, match="submission_budget_exceeded"):
        await models.json(JOB, "text_grader", "", {})
    assert connection.call_id == 0


@pytest.mark.asyncio
async def test_local_mode_reservation_bounds_the_sent_prompt_not_the_context_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The production snapshot's per-submission cap is below what reserving
    the whole 32k context window costs; a real local call must still fit."""
    _set_inference_env(monkeypatch)

    async def fake_local(*args: Any, **kwargs: Any) -> Any:
        return _openai(
            '{"ok":true}', {"prompt_tokens": 100, "completion_tokens": 20}
        )

    monkeypatch.setattr(
        provider_module, "run_local_inference_response", fake_local
    )
    profile = {
        **CFG["profiles"]["test-google"],
        "maxInputTokens": 32768,
        "maxOutputTokens": 4096,
        "pricing": {
            "validThroughDate": "2099-01-01",
            "inputMicrosPerMillion": 300000,
            "outputMicrosPerMillion": 2500000,
        },
    }
    cfg = {
        **CFG,
        "profiles": {"test-google": profile},
        "policy": {
            **CFG["policy"],
            "maxCostMicrosPerSubmissionRevision": 15000,
        },
    }
    connection = _FakeConnection([])
    models = AssessmentModels(
        _FakePool(connection), _FakeStorage(), cfg  # type: ignore[arg-type]
    )
    assert await models.json(JOB, "text_grader", "", {}) == {"ok": True}
    # 2 prompt bytes * 0.3 + 4096 output tokens * 2.5 -> 10241 micros; a
    # 32768-token input reservation would cost 20071 and trip the 15000 cap.
    assert connection.inserted[0][9] == 10241
    assert connection.updates[-1]["actual_cost_micros"] == 80


@pytest.mark.asyncio
async def test_local_mode_invalid_output_keeps_the_local_error_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_inference_env(monkeypatch)

    async def fake_local(*args: Any, **kwargs: Any) -> Any:
        return {
            "choices": [
                {"finish_reason": "length", "message": {"content": "{}"}}
            ]
        }

    monkeypatch.setattr(
        provider_module, "run_local_inference_response", fake_local
    )
    connection = _FakeConnection([])
    models = AssessmentModels(
        _FakePool(connection), _FakeStorage(), CFG  # type: ignore[arg-type]
    )
    with pytest.raises(JobError, match="local_model_output_invalid"):
        await models.json(JOB, "text_grader", "", {})
    assert connection.updates[-1]["state"] == "unknown"
    assert "actual_cost_micros" not in connection.updates[-1]


@pytest.mark.asyncio
async def test_local_mode_reuses_a_cached_successful_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_inference_env(monkeypatch)

    async def fake_local(*args: Any, **kwargs: Any) -> Any:
        return _openai('{"ok":true}', {"prompt_tokens": 1, "completion_tokens": 1})

    monkeypatch.setattr(
        provider_module, "run_local_inference_response", fake_local
    )
    connection = _FakeConnection([])
    storage = _FakeStorage()
    models = AssessmentModels(
        _FakePool(connection), storage, CFG  # type: ignore[arg-type]
    )
    assert await models.json(JOB, "text_grader", "", {}) == {"ok": True}
    connection.cached_key = storage.objects[-1][0]

    async def no_call(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("a cached local call must not reach the model")

    monkeypatch.setattr(
        provider_module, "run_local_inference_response", no_call
    )
    assert await models.json(JOB, "text_grader", "", {}) == {"ok": True}
    assert connection.call_id == 1


def test_local_profile_maps_layout_screening_to_the_image_reader_agent() -> None:
    from assessment_worker.provider import local_profile

    cfg = {
        **CFG,
        "agents": {
            **CFG["agents"],
            "image_reader": {
                "mode": "model",
                "primaryProfileId": "test-google",
            },
        },
    }
    assert (
        local_profile(cfg, "privacy_layout", True)
        is cfg["profiles"]["test-google"]
    )


# --- BUG-QT-17: a retry after a validation failure must not replay the cache --


def _local_cfg_with_reader() -> dict[str, Any]:
    return {
        **CFG,
        "agents": {
            **CFG["agents"],
            "image_reader": {
                "mode": "model",
                "primaryProfileId": "test-google",
            },
        },
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("code", "role"),
    [
        ("privacy_layout_review_required", "privacy_layout"),
        ("reader_schema_invalid", "image_reader"),
    ],
)
async def test_retry_after_validation_failure_calls_the_model_again(
    monkeypatch: pytest.MonkeyPatch, code: str, role: str
) -> None:
    _set_inference_env(monkeypatch)
    calls: list[str] = []

    async def fake_local(*args: Any, **kwargs: Any) -> Any:
        calls.append(role)
        return _openai(
            '{"fresh": true}', {"prompt_tokens": 10, "completion_tokens": 5}
        )

    monkeypatch.setattr(
        provider_module, "run_local_inference_response", fake_local
    )
    key = "assessment/school/assessment/provider/cached.json"
    storage = _FakeStorage()
    storage.objects.append(
        (
            key,
            json.dumps({"output": {"stale": True}}).encode(),
            "application/json",
        )
    )
    connection = _FakeConnection([], cached_key=key)
    models = AssessmentModels(
        _FakePool(connection), storage, _local_cfg_with_reader()  # type: ignore[arg-type]
    )
    job = {**JOB, "last_error_code": code}
    assert await models.json(job, role, "", {}) == {"fresh": True}
    assert len(calls) == 1
    assert connection.call_id == 1


@pytest.mark.asyncio
async def test_retry_keeps_the_cache_for_other_roles_and_other_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_inference_env(monkeypatch)

    async def no_call(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("a cached response must be reused")

    monkeypatch.setattr(
        provider_module, "run_local_inference_response", no_call
    )
    key = "assessment/school/assessment/provider/cached.json"
    storage = _FakeStorage()
    storage.objects.append(
        (
            key,
            json.dumps({"output": {"cached": True}}).encode(),
            "application/json",
        )
    )
    connection = _FakeConnection([], cached_key=key)
    models = AssessmentModels(
        _FakePool(connection), storage, _local_cfg_with_reader()  # type: ignore[arg-type]
    )
    # A layout failure does not invalidate the reader's cached answer.
    assert (
        await models.json(
            {**JOB, "last_error_code": "privacy_layout_review_required"},
            "image_reader",
            "",
            {},
        )
        == {"cached": True}
    )
    # A reader failure does not invalidate the layout's cached answer.
    assert (
        await models.json(
            {**JOB, "last_error_code": "reader_schema_invalid"},
            "privacy_layout",
            "",
            {},
        )
        == {"cached": True}
    )
    assert connection.call_id == 0
