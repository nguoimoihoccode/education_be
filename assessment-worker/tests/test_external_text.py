"""Port of ``runtime/external-text.spec.ts``.

This is the only path that lets student text leave the VPS, so the tests pin
the payload shape (no identifiers, no source fields), the award allow-list, the
identity scan and the refusal to open a connection when the policy is off.
"""

from __future__ import annotations

import pytest

from assessment_worker import external_text
from assessment_worker.db.jobs import JobError
from assessment_worker.external_text import (
    contains_roster_identity,
    request_external_text_grade,
    text_payload,
    validate_external_grades,
)

QUESTION = {
    "kind": "rubric_text",
    "questionKey": "II.1",
    "text": "Private prompt",
    "maxUnits": 1000,
    "criteria": [
        {
            "id": "real-id",
            "description": "Correct reasoning",
            "maxUnits": 1000,
            "levels": [
                {"pointsUnits": 0, "description": "No reason"},
                {"pointsUnits": 1000, "description": "Correct"},
            ],
        }
    ],
}

ROSTER = [
    {
        "display_name_snapshot": "Trần Văn Nam",
        "student_code_snapshot": "HSCN1234",
    }
]


def test_builds_one_text_only_payload_without_identifiers_or_source_fields():
    assert text_payload(
        QUESTION, {"text": "Answer", "studentId": 4, "image": "private"}
    ) == {
        "answer": "Answer",
        "criteria": [
            {
                "id": "c1",
                "description": (
                    "Câu hỏi: Private prompt\n"
                    "Correct reasoning\n"
                    "0: No reason\n"
                    "1000: Correct"
                ),
                "allowedUnits": [0, 1000],
            }
        ],
    }
    assert text_payload({**QUESTION, "kind": "rubric_drawing"}, {"text": "A"}) is None


@pytest.mark.parametrize(
    "text",
    ["", "   ", "x" * 2501],
)
def test_refuses_answers_that_are_empty_or_too_long(text):
    assert text_payload(QUESTION, {"text": text}) is None


def test_rejects_an_unapproved_award_and_restores_evidence_from_the_local_manifest():
    payload = text_payload(QUESTION, {"text": "Answer"})
    row = {
        "id": "c1",
        "earnedUnits": 1000,
        "reason": "Correct",
        "evidenceRegionIds": ["fake"],
    }
    assert validate_external_grades(
        {"criteria": [row]}, payload, QUESTION, ["local"]
    ) == [
        {
            "criterionId": "real-id",
            "pointsUnits": 1000,
            "reason": "Correct",
            "evidenceRegionIds": ["local"],
        }
    ]
    with pytest.raises(JobError) as error:
        validate_external_grades(
            {"criteria": [{**row, "earnedUnits": 500}]},
            payload,
            QUESTION,
            ["local"],
        )
    assert str(error.value) == "external_grading_response_invalid"


def test_accepts_an_integral_float_award_but_not_a_boolean():
    payload = text_payload(QUESTION, {"text": "Answer"})
    row = {"id": "c1", "earnedUnits": 1000.0, "reason": "Correct"}
    assert validate_external_grades({"criteria": [row]}, payload, QUESTION, ["r"])[0][
        "pointsUnits"
    ] == 1000
    with pytest.raises(JobError):
        validate_external_grades(
            {"criteria": [{**row, "earnedUnits": True}]}, payload, QUESTION, ["r"]
        )


def test_detects_roster_names_without_accents_and_codes_in_outgoing_fields():
    assert contains_roster_identity(
        text_payload(QUESTION, {"text": "Tran  Van-Nam viết."}), ROSTER
    )
    assert contains_roster_identity(
        text_payload(QUESTION, {"text": "Mã HSCN1234."}), ROSTER
    )
    assert not contains_roster_identity(
        text_payload(QUESTION, {"text": "Đáp án đã chọn."}), ROSTER
    )


async def test_does_not_open_a_connection_when_the_policy_is_disabled(monkeypatch):
    monkeypatch.setenv("ASSESSMENT_EXTERNAL_GRADING_ENABLED", "false")

    class Forbidden:
        def __init__(self, *args, **kwargs):
            raise AssertionError("client must not be created")

    monkeypatch.setattr(external_text.httpx, "AsyncClient", Forbidden)
    with pytest.raises(JobError) as error:
        await request_external_text_grade(
            text_payload(QUESTION, {"text": "Answer"}), "pilot-v1"
        )
    assert str(error.value) == "external_grading_unavailable"


def test_keeps_a_valid_confidence_and_rejects_an_unknown_one():
    payload = text_payload(QUESTION, {"text": "Answer"})
    row = {"id": "c1", "earnedUnits": 1000, "reason": "Correct"}
    grades = validate_external_grades(
        {"criteria": [{**row, "confidence": "low"}]}, payload, QUESTION, ["r"]
    )
    assert grades[0]["confidence"] == "low"
    assert "confidence" not in validate_external_grades(
        {"criteria": [row]}, payload, QUESTION, ["r"]
    )[0]
    with pytest.raises(JobError):
        validate_external_grades(
            {"criteria": [{**row, "confidence": "certain"}]},
            payload,
            QUESTION,
            ["r"],
        )


async def test_pause_between_reservation_and_send_marks_not_sent_and_raises(
    monkeypatch,
):
    from contextlib import asynccontextmanager
    from assessment_worker import external_text_worker

    monkeypatch.setenv("ASSESSMENT_EXTERNAL_GRADING_ENABLED", "true")
    monkeypatch.setenv("ASSESSMENT_EXTERNAL_GRADING_ASSESSMENT_IDS", "a1")
    monkeypatch.setenv("ASSESSMENT_EXTERNAL_GRADING_POLICY", "pilot-v1")

    class FakeConn:
        async def execute(self, *args):
            return None

        async def fetchrow(self, *args):
            return None

        @asynccontextmanager
        async def transaction(self):
            yield

    class FakePool:
        @asynccontextmanager
        async def acquire(self):
            yield FakeConn()

    pilot_checks = 0
    updates = []

    async def fake_pilot(conn, job):
        nonlocal pilot_checks
        pilot_checks += 1
        if pilot_checks == 2:
            raise JobError("pilot_paused")

    async def fake_permission(*args, **kwargs):
        return True

    async def fake_reserve(*args, **kwargs):
        return {"callId": "call-1"}

    async def fake_update(conn, table, values, where):
        updates.append((table, values, where))

    async def forbidden_request(*args, **kwargs):
        raise AssertionError("external HTTP call must not fire after pause")

    monkeypatch.setattr(external_text_worker, "assert_pilot_active", fake_pilot)
    monkeypatch.setattr(external_text_worker, "_has_permission", fake_permission)
    monkeypatch.setattr(external_text_worker, "_reserve", fake_reserve)
    monkeypatch.setattr(external_text_worker.write, "update", fake_update)
    monkeypatch.setattr(external_text_worker, "_guarded_request", forbidden_request)

    job = {
        "id": "j1",
        "school_id": "s1",
        "assessment_id": "a1",
        "submission_id": "sub1",
        "data": {"inputRevision": 1, "externalReleaseId": "rel-1"},
    }
    answer = {
        "id": "ans1",
        "content": {"text": "Answer"},
        "source_region_ids": ["r1"],
    }
    with pytest.raises(JobError, match="pilot_paused"):
        await external_text_worker.grade_released_text(
            FakePool(), None, job, answer, QUESTION
        )
    assert pilot_checks == 2
    assert updates == [
        (
            "school_assessment_provider_calls",
            {
                "state": "not_sent",
                "actualCostMicros": 0,
                "errorCode": "pilot_paused",
            },
            {"id": "call-1", "schoolId": "s1"},
        )
    ]


@pytest.mark.parametrize("confidence", ["low", "medium", "high", None])
async def test_cached_grade_keeps_confidence_and_legacy_cache_requires_review(
    monkeypatch, confidence,
):
    import json
    from contextlib import asynccontextmanager
    from assessment_worker import external_text_worker as worker

    monkeypatch.setenv("ASSESSMENT_EXTERNAL_GRADING_ENABLED", "true")
    monkeypatch.setenv("ASSESSMENT_EXTERNAL_GRADING_ASSESSMENT_IDS", "a1")
    monkeypatch.setenv("ASSESSMENT_EXTERNAL_GRADING_POLICY", "pilot-v1")
    previous = None
    objects = {}
    requests = []

    class Conn:
        async def execute(self, *args):
            pass

        async def fetchrow(self, *args):
            return previous

        @asynccontextmanager
        async def transaction(self):
            yield

    class Pool:
        @asynccontextmanager
        async def acquire(self):
            yield Conn()

    class Storage:
        async def put(self, key, data, mime):
            objects[key] = data

        async def read(self, key, limit):
            return objects[key]

    async def permitted(*args):
        return True

    async def active(*args):
        pass

    async def reserve(*args):
        return {"callId": "call1"}

    async def update(conn, table, values, where):
        nonlocal previous
        previous = {"state": values["state"],
                    "response_object_key": values.get("responseObjectKey")}

    async def request(payload, policy):
        requests.append(payload)
        row = {"id": "c1", "earnedUnits": 1000, "reason": "Correct"}
        if confidence is not None:
            row["confidence"] = confidence
        return {"criteria": [row]}

    monkeypatch.setattr(worker, "_has_permission", permitted)
    monkeypatch.setattr(worker, "assert_pilot_active", active)
    monkeypatch.setattr(worker, "_reserve", reserve)
    monkeypatch.setattr(worker.write, "update", update)
    monkeypatch.setattr(worker, "_guarded_request", request)
    job = {"id": "j1", "school_id": "s1", "assessment_id": "a1",
           "submission_id": "sub1", "data": {"externalReleaseId": "rel1"}}
    answer = {"id": "ans1", "content": {"text": "Answer"},
              "source_region_ids": ["r1"]}
    first = await worker.grade_released_text(Pool(), Storage(), job, answer, QUESTION)
    if confidence is not None:
        saved = json.loads(next(iter(objects.values())))
        assert saved["criteria"][0].get("confidence") == confidence
    cached = await worker.grade_released_text(Pool(), Storage(), job, answer, QUESTION)
    assert len(requests) == 1
    assert cached[0].get("confidence") == (confidence or "low")
    if confidence is not None:
        assert cached == first
