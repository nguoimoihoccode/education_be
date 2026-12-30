"""Local filesystem storage driver: no boto3 or network required."""

from __future__ import annotations

import hashlib

import pytest

from assessment_worker.db.jobs import JobError
from assessment_worker.storage import AssessmentStorage, storage_key

SCHOOL = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa"
ASSESSMENT = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb"
ASSET = "cccccccc-cccc-4ccc-cccc-cccccccccccc"


async def test_local_driver_writes_ready_reads_and_seals(tmp_path, monkeypatch):
    monkeypatch.setenv("ASSESSMENT_STORAGE_DRIVER", "local")
    monkeypatch.setenv("ASSESSMENT_LOCAL_STORAGE_DIR", str(tmp_path))
    storage = AssessmentStorage()
    assert storage.driver == "local"
    await storage.ready()
    payload = b"%PDF-1.7\nlocal bytes"
    staging = storage_key(SCHOOL, ASSESSMENT, ASSET, "staging")
    await storage.put(staging, payload, "application/pdf")
    assert await storage.read(staging) == payload
    sealed = await storage.seal(
        {
            "id": ASSET,
            "school_id": SCHOOL,
            "assessment_id": ASSESSMENT,
            "staging_key": staging,
            "byte_size": len(payload),
            "declared_mime": "application/pdf",
            "purpose": "student_work",
        }
    )
    assert sealed["verifiedMime"] == "application/pdf"
    assert sealed["sha256"] == hashlib.sha256(payload).hexdigest()
    assert sealed["storageVersionId"] is None
    sealed_path = tmp_path / sealed["sealedKey"]
    assert sealed_path.read_bytes() == payload
    assert (sealed_path.stat().st_mode & 0o777) == 0o600


async def test_local_driver_rejects_traversal_and_missing_objects(tmp_path):
    storage = AssessmentStorage(driver="local", root=str(tmp_path))
    with pytest.raises(JobError, match="invalid_object_key"):
        await storage.read("assessment/../../etc/passwd")
    with pytest.raises(JobError, match="document_not_found"):
        await storage.read("assessment/missing/file.pdf")
    await storage.put("assessment/small.txt", b"12345", "text/plain")
    with pytest.raises(JobError, match="document_size_invalid"):
        await storage.read("assessment/small.txt", 2)


async def test_explicit_s3_client_keeps_s3_driver(monkeypatch):
    monkeypatch.setenv("ASSESSMENT_STORAGE_DRIVER", "local")
    storage = AssessmentStorage(client=object(), bucket="bucket")
    assert storage.driver == "s3"
