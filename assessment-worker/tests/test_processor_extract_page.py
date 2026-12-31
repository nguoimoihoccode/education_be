"""Regression test for BUG-EXTRACT-01 (P0).

Every live ``extract`` job failed with ``object dict can't be used in 'await'
expression`` because the extract path awaited ``private_page()``, which is a
synchronous PIL function. Existing processor tests only cover the cached-page
branch, so this test drives the real page-reading branch end to end with the
real ``private_page`` (no AsyncMock) and asserts the page is masked, read and
persisted.
"""

from __future__ import annotations

import io
from contextlib import asynccontextmanager
from datetime import datetime, timezone

import pytest
from PIL import Image

from assessment_worker import processor as p
from assessment_worker.provider import AssessmentModels

SIZE = 80
LAYOUT = {
    "safeToRead": True,
    "primaryPolygon": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]],
    "redactions": [[[0.15, 0.15], [0.25, 0.15], [0.25, 0.25], [0.15, 0.25]]],
}
PAGE_READ = {
    "pageRole": "written_answer",
    "primaryPolygon": LAYOUT["primaryPolygon"],
    "examCode": "102",
    "questionFragments": [],
    "regions": [
        {
            "regionKey": "r1",
            "role": "student_choice",
            "questionKey": "I.1",
            "polygon": [[0.3, 0.3], [0.5, 0.3], [0.5, 0.5], [0.3, 0.5]],
            "text": "A",
            "content": {"selectedOptionId": "A"},
            "observationState": "readable",
        }
    ],
}


def black_jpeg() -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (SIZE, SIZE), "black").save(buffer, "JPEG")
    return buffer.getvalue()


async def test_extract_runs_sync_private_page_and_persists_the_page(
    monkeypatch, tmp_path
):
    jpeg = black_jpeg()
    submission = {
        "id": "sub1",
        "school_id": "s1",
        "assessment_id": "a1",
        "deleted_at": None,
        "identity_state": "confirmed",
        "input_revision": 1,
        "exam_version_id": None,
        "current_page_ids": None,
        "current_answer_revision_ids": {},
        "current_review_revision_id": None,
    }
    assessment = {"id": "a1", "max_score_units": 1000, "archived_at": None}

    class Connection:
        @asynccontextmanager
        async def transaction(self):
            yield

        async def execute(self, sql, *args):
            return "OK"

        async def fetchrow(self, sql, *args):
            if sql in (p.SUBMISSION, p.SUBMISSION_LOCK):
                return submission
            if sql in (p.ASSESSMENT, p.ASSESSMENT_LOCK):
                return assessment
            if sql == p.MANUAL_ONLY:
                return None
            if sql == p.LATEST:
                return None
            raise AssertionError(f"unexpected fetchrow: {sql[:80]}")

        async def fetch(self, sql, *args):
            if sql == p.ASSETS:
                return [
                    {
                        "id": "asset1",
                        "state": "sealed",
                        "sealed_key": "sealed-key",
                        "verified_mime": "image/jpeg",
                    }
                ]
            if sql == p.PAGES:
                return []
            if sql == p.OFFICIAL_CODE:
                return []
            if sql == p.TEMPLATE_JOBS:
                return []
            raise AssertionError(f"unexpected fetch: {sql[:80]}")

    class Pool:
        @asynccontextmanager
        async def acquire(self):
            yield Connection()

    class Storage:
        def __init__(self):
            self.objects: dict[str, tuple[bytes, str]] = {}

        async def read(self, key, limit=50 * 1024 * 1024):
            return jpeg

        async def put(self, key, data, mime):
            self.objects[key] = (data, mime)
            return key

    roles: list[str] = []

    async def fake_json(self, job, role, instruction, input, images=()):
        roles.append(role)
        if role == "privacy_layout":
            return LAYOUT
        if role == "image_reader":
            return PAGE_READ
        raise AssertionError(f"unexpected model role: {role}")

    inserted: list[tuple[str, dict]] = []

    async def insert(conn, table, values, **kwargs):
        inserted.append((table, values))
        return [{"id": f"id-{len(inserted)}"}]

    async def noop(*args, **kwargs):
        pass

    cfg = {
        "agents": {"image_reader": {"primaryProfileId": "reader"}},
        "profiles": {"reader": {}},
        "execution": {"pauseBelowFreeDiskGiB": 0},
    }
    monkeypatch.setattr(p, "_routing", lambda job: cfg)
    monkeypatch.setattr(p, "check_workspace_admission", lambda *args: None)
    monkeypatch.setattr(p, "fenced", noop)
    monkeypatch.setattr(p.write, "insert", insert)
    monkeypatch.setattr(p.write, "update", noop)
    monkeypatch.setattr(AssessmentModels, "json", fake_json)
    job = {
        "id": "j1",
        "school_id": "s1",
        "assessment_id": "a1",
        "submission_id": "sub1",
        "stage": "extract",
        "data": {"inputRevision": 1},
        "routing_policy_hash": "hash",
        "created_at": datetime.now(timezone.utc),
    }
    storage = Storage()

    # No available exam version and no printed question fragments: the run
    # stops after persisting the page. Before the fix it died earlier with
    # "object dict can't be used in 'await' expression" (TypeError).
    with pytest.raises(p.JobError) as error:
        await p.extract_or_grade(Pool(), storage, tmp_path, job)
    assert str(error.value) == "exam_questions_not_found"

    assert roles == ["privacy_layout", "image_reader"]
    assert [table for table, _ in inserted] == [
        "school_assessment_pages",
        "school_assessment_regions",
    ]
    page = inserted[0][1]
    assert page["pageRole"] == "written_answer"
    assert page["quality"]["privacyRevision"] == 1
    assert page["quality"]["backgroundMasked"] is True
    assert page["quality"]["reader"]["regions"][0]["text"] == "A"

    analysis_keys = [key for key in storage.objects if "/analysis/" in key]
    source_keys = [key for key in storage.objects if "/analysis-source/" in key]
    assert len(analysis_keys) == 1
    assert len(source_keys) == 1
    # The real synchronous private_page() masked the background to white and
    # kept the primary sheet region.
    with Image.open(io.BytesIO(storage.objects[analysis_keys[0]][0])) as masked:
        assert masked.convert("RGB").getpixel((1, 1))[0] > 200
        assert masked.convert("RGB").getpixel((SIZE // 2, SIZE // 2))[0] < 60
