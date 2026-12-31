"""Regressions for the extract path after the worker split.

* BUG-QT-05 — the reader model answers ``questionFragments[].kind`` with its
  own vocabulary (``written``, ``true_false``) while the exam template uses
  ``rubric_text`` / ``true_false_group``; a teacher who confirms an approved
  exam version through «Xác nhận phiên bản đề» (``manualExamVersionId``) must
  also override a remaining evidence conflict.
* BUG-QT-06 — asyncpg returns uuid columns as ``uuid.UUID`` objects; jsonb
  payloads and ``policy_hash`` inputs must receive strings.
"""

import json
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone

import pytest

from assessment_worker import processor as p

ALIAS_FRAGMENTS = [
    {"questionKey": "II.1", "kind": "written", "text": "Explain"},
    {
        "questionKey": "I.1",
        "kind": "single_choice",
        "text": "Choose",
        "options": [{"id": "A", "text": "Yes"}],
    },
]
CONFLICT_FRAGMENTS = [
    {"questionKey": "II.1", "kind": "written", "text": "Different question text"},
    {
        "questionKey": "I.1",
        "kind": "single_choice",
        "text": "Choose",
        "options": [{"id": "A", "text": "Yes"}],
    },
]


async def _run(
    monkeypatch,
    tmp_path,
    *,
    reader_exam_code: str,
    reader_fragments: list,
    manual: bool,
    uuid_ids: bool = False,
    uuid_version: bool = False,
):
    question = {
        "questionKey": "II.1",
        "text": "Explain",
        "kind": "rubric_text",
        "maxUnits": 1000,
    }
    choice = {
        "questionKey": "I.1",
        "text": "Choose",
        "kind": "single_choice",
        "maxUnits": 250,
        "options": [{"id": "A", "text": "Yes"}],
        "answerKey": "A",
    }
    # asyncpg returns uuid columns as uuid.UUID while the job's JSON payload
    # carries the same id as a string (BUG-QT-14).
    version_id = uuid.uuid4() if uuid_version else "v1"
    version = {
        "id": version_id,
        "exam_code": "102",
        "version_number": 1,
        "state": "approved",
        "document": {"questions": [question, choice]},
        "draft_source": "official",
    }
    submission = {
        "id": "sub1",
        "school_id": "s1",
        "assessment_id": "a1",
        "deleted_at": None,
        "input_revision": 1,
        "exam_version_id": version_id,
        "current_page_ids": ["page1"],
        "current_answer_revision_ids": {}
        if uuid_ids
        else {"II.1": "answer1", "I.1": "answer2"},
        "current_review_revision_id": None,
    }
    assessment = {"id": "a1", "max_score_units": 1250, "archived_at": None}
    previous = {
        "id": "review1",
        "revision_number": 1,
        "exam_version_id": version_id,
        "effective_results": [
            {
                "questionKey": "II.1",
                "earnedUnits": 1000,
                "maxUnits": 1000,
                "source": "ai",
                "answerRevisionId": "answer1",
                "sourceRegionIds": ["r1"],
                "externalTextPolicy": "pilot-v1",
                "criteria": [{"confidence": "high"}],
            },
            {
                "questionKey": "I.1",
                "earnedUnits": 250,
                "maxUnits": 250,
                "source": "ai",
                "answerRevisionId": "answer2",
                "sourceRegionIds": ["r2"],
                "externalTextPolicy": "pilot-v1",
            },
        ],
        "flags": [],
    }
    page = {
        "id": "page1",
        "asset_id": "asset1",
        "source_page_number": 1,
        "analysis_revision": 1,
        "width_px": 100,
        "height_px": 100,
        "analysis_object_key": "private",
        "page_role": "mixed",
        "primary_polygon": [],
        "quality": {
            "privacyRevision": 1,
            "routingHash": "hash",
            "reader": {
                "examCode": reader_exam_code,
                "primaryPolygon": [[0, 0], [1, 0], [1, 1], [0, 1]],
                "pageRole": "mixed",
                "questionFragments": reader_fragments,
                "regions": [],
            },
        },
    }
    uuid_regions = [
        {
            "id": uuid.uuid4(),
            "page_id": "page1",
            "region_key": "r1",
            "role": "student_choice",
            "polygon": [[0.1, 0.1], [0.4, 0.1], [0.4, 0.4]],
            "text": "A",
            "structured_content": {
                "questionKey": "I.1",
                "observationState": "readable",
                "selectedOptionId": "A",
            },
        },
        {
            "id": uuid.uuid4(),
            "page_id": "page1",
            "region_key": "r2",
            "role": "student_text",
            "polygon": [[0.1, 0.5], [0.9, 0.5], [0.9, 0.8]],
            "text": "Explain answer",
            "structured_content": {
                "questionKey": "II.1",
                "observationState": "readable",
            },
        },
    ]
    saved_reviews: list[dict] = []
    inserted: list[tuple[str, dict]] = []
    updated: list[tuple[str, dict]] = []

    class Connection:
        @asynccontextmanager
        async def transaction(self):
            yield

        async def fetchrow(self, sql, *args):
            if sql in (p.SUBMISSION, p.SUBMISSION_LOCK):
                return submission
            if sql in (p.ASSESSMENT, p.ASSESSMENT_LOCK):
                return assessment
            if sql == p.MANUAL_ONLY:
                return None
            if sql == p.VERSION:
                return version
            if sql == p.PRIOR_ANSWER:
                return None
            if sql == p.PREVIOUS_REVIEW:
                return None if uuid_ids else previous
            if sql == p.PRESERVED:
                return {
                    "id": args[0],
                    "exam_version_id": version_id,
                    "question_key": args[3],
                    "observation_state": "readable",
                    "content": {"text": "Answer", "selectedOptionId": "A"},
                    "source_region_ids": ["r1"],
                }
            raise AssertionError(f"unexpected SQL: {sql[:80]}")

        async def fetch(self, sql, *args):
            if sql == p.ASSETS:
                return [
                    {
                        "id": "asset1",
                        "state": "sealed",
                        "sealed_key": "private",
                        "verified_mime": "image/jpeg",
                    }
                ]
            if sql == p.PAGES:
                return [page]
            if sql == p.REGIONS:
                return uuid_regions if uuid_ids else []
            raise AssertionError(f"unexpected SQL: {sql[:80]}")

    class Pool:
        @asynccontextmanager
        async def acquire(self):
            yield Connection()

    async def insert(conn, table, values, **kwargs):
        inserted.append((table, values))
        if table == "school_assessment_review_revisions":
            saved_reviews.append(values)
        return [{"id": uuid.uuid4() if uuid_ids else "new-id"}]

    async def update(conn, table, values, criteria, **kwargs):
        updated.append((table, values))

    async def noop(*args, **kwargs):
        return None

    async def grade(*args):
        return None

    cfg = {
        "agents": {"image_reader": {"primaryProfileId": "reader"}},
        "profiles": {"reader": {}},
        "execution": {"pauseBelowFreeDiskGiB": 0},
    }
    monkeypatch.setattr(p, "_routing", lambda job: cfg)
    monkeypatch.setattr(p, "check_workspace_admission", lambda *args: None)
    monkeypatch.setattr(p, "fenced", noop)
    monkeypatch.setattr(p, "external_text_policy", lambda _: "pilot-v1")
    monkeypatch.setattr(p, "grade_released_text", grade)
    monkeypatch.setattr(p.write, "insert", insert)
    monkeypatch.setattr(p.write, "update", update)
    data: dict = {"inputRevision": 1}
    if manual:
        data["manualExamVersionId"] = str(version_id)
    job = {
        "id": "j1",
        "school_id": "s1",
        "assessment_id": "a1",
        "submission_id": "sub1",
        "stage": "extract" if uuid_ids else "grade",
        "data": data,
        "routing_policy_hash": "hash",
        "created_at": datetime.now(timezone.utc),
    }
    await p.extract_or_grade(Pool(), None, tmp_path, job)
    return saved_reviews, inserted, updated


async def test_reader_kind_aliases_match_an_official_version(monkeypatch, tmp_path):
    saved, _, _ = await _run(
        monkeypatch,
        tmp_path,
        reader_exam_code="102",
        reader_fragments=ALIAS_FRAGMENTS,
        manual=False,
    )
    assert len(saved) == 1
    results = {
        item["questionKey"]: item["earnedUnits"]
        for item in saved[0]["effectiveResults"]
    }
    assert results == {"II.1": 1000, "I.1": 250}


async def test_conflicting_evidence_without_manual_confirmation_pauses(
    monkeypatch, tmp_path
):
    with pytest.raises(p.JobError) as error:
        await _run(
            monkeypatch,
            tmp_path,
            reader_exam_code="102",
            reader_fragments=CONFLICT_FRAGMENTS,
            manual=False,
        )
    assert str(error.value) == "exam_code_conflict"


async def test_manual_confirmation_overrides_conflicting_evidence(monkeypatch, tmp_path):
    saved, _, _ = await _run(
        monkeypatch,
        tmp_path,
        reader_exam_code="102",
        reader_fragments=CONFLICT_FRAGMENTS,
        manual=True,
    )
    assert len(saved) == 1


async def test_manual_confirmation_overrides_a_different_reader_exam_code(
    monkeypatch, tmp_path
):
    saved, _, _ = await _run(
        monkeypatch,
        tmp_path,
        reader_exam_code="999",
        reader_fragments=ALIAS_FRAGMENTS,
        manual=True,
    )
    assert len(saved) == 1
    with pytest.raises(p.JobError) as error:
        await _run(
            monkeypatch,
            tmp_path,
            reader_exam_code="999",
            reader_fragments=ALIAS_FRAGMENTS,
            manual=False,
        )
    assert str(error.value) == "exam_code_conflict"


async def test_uuid_ids_from_asyncpg_are_serialised_in_jsonb_and_hashes(
    monkeypatch, tmp_path
):
    saved, inserted, updated = await _run(
        monkeypatch,
        tmp_path,
        reader_exam_code="102",
        reader_fragments=ALIAS_FRAGMENTS,
        manual=False,
        uuid_ids=True,
    )
    assert len(saved) == 1
    revision = saved[0]
    manifest = revision["inputManifest"]
    # jsonb payloads must be plain JSON (asyncpg's json codec rejects UUIDs).
    assert json.dumps(manifest)
    assert all(
        isinstance(value, str) for value in manifest["answerRevisionIds"].values()
    )
    assert json.dumps(revision["effectiveResults"])
    assert all(
        isinstance(item["answerRevisionId"], str)
        for item in revision["effectiveResults"]
    )
    assert all(
        isinstance(region_id, str)
        for item in revision["effectiveResults"]
        for region_id in item["sourceRegionIds"]
    )
    by_table: dict[str, list[dict]] = {}
    for table, values in inserted:
        by_table.setdefault(table, []).append(values)
    for answer in by_table["school_assessment_answer_revisions"]:
        assert json.dumps(answer["sourceRegionIds"])
        assert all(isinstance(region_id, str) for region_id in answer["sourceRegionIds"])
    run = by_table["school_assessment_grading_runs"][0]
    assert json.dumps(run["answerRevisionManifest"])
    assert json.dumps(run["output"])
    result_refs = [
        values["resultRef"]
        for _, values in updated
        if isinstance(values, dict) and "resultRef" in values
    ]
    assert result_refs
    for reference in result_refs:
        assert json.dumps(reference)
        assert all(isinstance(value, str) for value in reference.values())


async def test_manual_confirmation_compares_uuid_version_ids_as_strings(
    monkeypatch, tmp_path
):
    """BUG-QT-14: asyncpg returns ``version.id`` as ``uuid.UUID`` while the
    job's JSON ``manualExamVersionId`` is a string; the teacher's confirmed
    version must still override conflicting evidence."""
    saved, _, _ = await _run(
        monkeypatch,
        tmp_path,
        reader_exam_code="102",
        reader_fragments=CONFLICT_FRAGMENTS,
        manual=True,
        uuid_version=True,
    )
    assert len(saved) == 1


async def test_uuid_version_without_manual_confirmation_still_pauses(
    monkeypatch, tmp_path
):
    with pytest.raises(p.JobError) as error:
        await _run(
            monkeypatch,
            tmp_path,
            reader_exam_code="102",
            reader_fragments=CONFLICT_FRAGMENTS,
            manual=False,
            uuid_version=True,
        )
    assert str(error.value) == "exam_code_conflict"


async def test_uuid_version_manual_confirmation_overrides_a_different_reader_code(
    monkeypatch, tmp_path
):
    """BUG-QT-14: the first override check (different reader exam code) also
    compares the JSON string against asyncpg's ``uuid.UUID``."""
    saved, _, _ = await _run(
        monkeypatch,
        tmp_path,
        reader_exam_code="999",
        reader_fragments=ALIAS_FRAGMENTS,
        manual=True,
        uuid_version=True,
    )
    assert len(saved) == 1
