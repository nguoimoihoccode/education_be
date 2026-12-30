"""Official DOCX template jobs create one draft ExamVersion and reuse it on retry."""

from __future__ import annotations

import base64
import copy
import hashlib
import json
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from assessment_worker import inference
from assessment_worker import processor as p
from assessment_worker.canonical import hash_value
from assessment_worker.db.jobs import JobError

EXAMPLE = (
    Path(__file__).resolve().parents[2]
    / "docs"
    / "assessment"
    / "contracts"
    / "technology-8-template.example.json"
)
DOCX = b"PK\x03\x04synthetic-docx-bytes"
SHA = hashlib.sha256(DOCX).hexdigest()


def document() -> dict:
    return json.loads(EXAMPLE.read_text("utf-8"))


def job(**overrides) -> dict:
    value = {
        "id": "j1",
        "school_id": "s1",
        "assessment_id": "a1",
        "submission_id": None,
        "stage": "template",
        "data": {
            "kind": "official_docx",
            "assetId": "asset1",
            "examCode": "102",
            "sourceSha256": SHA,
            "maxScoreUnits": 10000,
        },
        "result_ref": {},
    }
    value.update(overrides)
    return value


def asset(**overrides) -> dict:
    value = {
        "id": "asset1",
        "state": "sealed",
        "purpose": "marking_guide",
        "verified_mime": p.DOCX_MIME,
        "sealed_key": "sealed/key",
        "sha256": SHA,
    }
    value.update(overrides)
    return value


class Connection:
    def __init__(self, **overrides) -> None:
        self.asset = overrides.get("asset", asset())
        self.assessment = overrides.get(
            "assessment",
            {"id": "a1", "max_score_units": 10000, "archived_at": None},
        )
        self.latest = overrides.get(
            "latest", {"id": "v2", "version_number": 2}
        )
        self.current = overrides.get("current", {})

    @asynccontextmanager
    async def transaction(self):
        yield

    async def fetchrow(self, sql, *args):
        if sql == p.EXAM_ASSET:
            return self.asset
        if sql == p.ASSESSMENT_LOCK:
            return self.assessment
        if sql == p.CURRENT_RESULT:
            return {"result_ref": self.current}
        if sql == p.LATEST:
            return self.latest
        raise AssertionError(f"unexpected SQL: {sql}")


class Pool:
    def __init__(self, connection: Connection) -> None:
        self.connection = connection
        self.acquired = 0

    @asynccontextmanager
    async def acquire(self):
        self.acquired += 1
        yield self.connection


class Storage:
    def __init__(self, raw: bytes = DOCX) -> None:
        self.raw = raw
        self.reads: list[tuple[str, int]] = []

    async def read(self, key: str, limit: int) -> bytes:
        self.reads.append((key, limit))
        return self.raw


@pytest.fixture
def writes(monkeypatch):
    inserted: list[tuple] = []
    updated: list[tuple] = []
    fenced: list[str] = []

    async def insert(connection, table, values, **kwargs):
        inserted.append((table, values, kwargs))
        return [{"id": "00000000-0000-4000-8000-000000000001"}]

    async def update(connection, table, values, criteria, **kwargs):
        updated.append((table, values, criteria))
        return []

    async def fence(connection, current_job):
        fenced.append(current_job["id"])

    monkeypatch.setattr(p.write, "insert", insert)
    monkeypatch.setattr(p.write, "update", update)
    monkeypatch.setattr(p, "fenced", fence)
    return inserted, updated, fenced


async def test_template_job_creates_an_official_draft_version(monkeypatch, writes):
    doc = document()
    source = {"docx-I.1": "printed question 1", "docx-I.2": "printed question 2"}
    imported = {"document": doc, "warnings": ["check pages"], "source": source}
    calls: list[tuple] = []

    async def fake_import(raw, exam_code, max_units):
        calls.append((raw, exam_code, max_units))
        return imported

    monkeypatch.setattr(p, "import_official_exam", fake_import)
    inserted, updated, fenced = writes
    pool, storage = Pool(Connection()), Storage()

    await p.import_exam(pool, storage, job())

    assert calls == [(DOCX, "102", 10000)]
    assert storage.reads == [("sealed/key", p.DOCX_LIMIT)]
    assert fenced == ["j1"]
    table, values, _ = inserted[0]
    assert table == "school_assessment_exam_versions"
    assert values["versionNumber"] == 3
    assert values["state"] == "draft"
    assert values["draftSource"] == "official"
    assert values["document"] == doc
    assert values["sourceRegionIds"] == ["docx-I.1", "docx-I.2"]
    assert values["questionContentHash"] == hash_value(
        [
            {
                "questionKey": question.get("questionKey"),
                "kind": question.get("kind"),
                "text": question.get("text"),
                "options": question.get("options"),
                "statements": question.get("statements"),
            }
            for question in doc["questions"]
        ]
    )
    assert values["gradingSpecHash"] == hash_value(doc)
    assert updated == [
        (
            "school_assessment_jobs",
            {
                "resultRef": {
                    "versionId": "00000000-0000-4000-8000-000000000001",
                    "warnings": ["check pages"],
                    "source": source,
                }
            },
            {"id": "j1", "schoolId": "s1"},
        )
    ]


async def test_import_is_a_noop_when_the_job_already_has_a_version(monkeypatch):
    async def forbidden(*args, **kwargs):
        raise AssertionError("must not run")

    class UnusedPool:
        @asynccontextmanager
        async def acquire(self):
            raise AssertionError("must not touch the database")
            yield  # pragma: no cover

    monkeypatch.setattr(p, "import_official_exam", forbidden)
    await p.import_exam(
        UnusedPool(), Storage(), job(result_ref={"versionId": "already"})
    )


async def test_rejects_a_source_whose_sha_does_not_match_the_job(monkeypatch):
    async def forbidden(*args, **kwargs):
        raise AssertionError("must not parse")

    monkeypatch.setattr(p, "import_official_exam", forbidden)
    pool = Pool(Connection(asset=asset(sha256="f" * 64)))
    with pytest.raises(JobError, match="exam_import_source_invalid"):
        await p.import_exam(pool, Storage(), job())
    with pytest.raises(JobError, match="exam_import_source_invalid"):
        await p.import_exam(Pool(Connection()), Storage(raw=b"tampered"), job())


@pytest.mark.parametrize(
    "mutate",
    [
        lambda doc: doc.update(examCode="103"),
        lambda doc: doc.update(maxScoreUnits=9000),
        lambda doc: doc["questions"][1].update(questionKey="I.1"),
        lambda doc: doc.pop("gradingDefaults"),
        lambda doc: doc["questions"][0].update(maxUnits=0),
    ],
)
async def test_rejects_invalid_import_payload_without_writing(monkeypatch, writes, mutate):
    doc = copy.deepcopy(document())
    mutate(doc)

    async def fake_import(raw, exam_code, max_units):
        return {"document": doc, "warnings": [], "source": {}}

    monkeypatch.setattr(p, "import_official_exam", fake_import)
    inserted, updated, _ = writes
    with pytest.raises(JobError, match="exam_import_response_invalid"):
        await p.import_exam(Pool(Connection()), Storage(), job())
    assert inserted == [] and updated == []


async def test_process_dispatches_official_docx_template_jobs(monkeypatch):
    seen = []

    async def fake_import(pool, storage, current):
        seen.append(current)

    monkeypatch.setattr(p, "import_exam", fake_import)
    await p.process(None, None, None, job())
    assert [item["data"]["examCode"] for item in seen] == ["102"]
    with pytest.raises(JobError, match="unsupported_job_stage"):
        await p.process(
            None, None, None, job(data={"kind": "teacher_draft"})
        )


async def test_inference_client_posts_base64_and_checks_response(monkeypatch):
    doc = document()
    captured = {}

    async def fake_post(config, path, body, timeout):
        captured.update(path=path, body=body, timeout=timeout)
        return json.dumps({"document": doc, "warnings": [], "source": {}})

    monkeypatch.setattr(inference, "_post", fake_post)
    monkeypatch.setattr(inference, "inference_config", lambda: "config")
    result = await inference.import_official_exam(DOCX, "102", 10000)
    assert result["document"] == doc
    assert captured == {
        "path": "/v1/import-exam",
        "body": {
            "data": base64.b64encode(DOCX).decode("ascii"),
            "examCode": "102",
            "maxScoreUnits": 10000,
        },
        "timeout": 30000,
    }

    async def bad_post(config, path, body, timeout):
        return json.dumps({"document": {}, "warnings": "nope", "source": {}})

    monkeypatch.setattr(inference, "_post", bad_post)
    with pytest.raises(JobError, match="exam_import_response_invalid"):
        await inference.import_official_exam(DOCX, "102", 10000)
