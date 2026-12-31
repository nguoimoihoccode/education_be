"""``template`` stage: import an official DOCX exam into a draft ExamVersion."""

from __future__ import annotations

import hashlib
import json
from typing import Any, Mapping

import asyncpg
import jsonschema
from jsonschema import FormatChecker

from ..canonical import hash_value
from ..db import write
from ..db.jobs import JobError
from ..routing import contracts_dir
from ..storage import AssessmentStorage
from . import shared
from .queries import (
    ASSESSMENT_LOCK,
    CURRENT_RESULT,
    DOCX_LIMIT,
    DOCX_MIME,
    EXAM_ASSET,
    EXAM_QUESTION_KEY,
    EXAM_TEMPLATE_SCHEMA,
    LATEST,
)


def _validated_import_document(
    document: Any, exam_code: str, max_units: int
) -> dict[str, Any]:
    """``assertExamDocument(document, max, false)`` + the examCode check."""
    schema = json.loads((contracts_dir() / EXAM_TEMPLATE_SCHEMA).read_text("utf-8"))
    try:
        jsonschema.Draft7Validator(
            schema, format_checker=FormatChecker()
        ).validate(document)
    except jsonschema.ValidationError:
        raise JobError("exam_import_response_invalid") from None
    if not isinstance(document, dict):
        raise JobError("exam_import_response_invalid")
    questions = document.get("questions")
    if (
        document.get("schemaVersion") != 1
        or document.get("examCode") != exam_code
        or document.get("maxScoreUnits") != max_units
        or not isinstance(questions, list)
        or not questions
        or not isinstance(max_units, int)
        or isinstance(max_units, bool)
        or not 1 <= max_units <= 1_000_000
    ):
        raise JobError("exam_import_response_invalid")
    keys: set[str] = set()
    total = 0
    for question in questions:
        if not isinstance(question, dict):
            raise JobError("exam_import_response_invalid")
        key = question.get("questionKey")
        units = question.get("maxUnits")
        if (
            not isinstance(key, str)
            or not EXAM_QUESTION_KEY.fullmatch(key)
            or key in keys
            or isinstance(units, bool)
            or not isinstance(units, int)
            or units <= 0
        ):
            raise JobError("exam_import_response_invalid")
        keys.add(key)
        total += units
    if total != max_units:
        raise JobError("exam_import_response_invalid")
    return document


async def import_exam(
    pool: asyncpg.Pool,
    storage: AssessmentStorage,
    job: Mapping[str, Any],
) -> None:
    """Import an official DOCX exam into a draft ExamVersion."""
    if (job.get("result_ref") or {}).get("versionId"):
        return
    data = job.get("data") or {}
    asset_id = data.get("assetId")
    exam_code = data.get("examCode")
    source_sha256 = data.get("sourceSha256")
    max_score_units = data.get("maxScoreUnits")
    if (
        not isinstance(asset_id, str)
        or not isinstance(exam_code, str)
        or not isinstance(source_sha256, str)
        or isinstance(max_score_units, bool)
        or not isinstance(max_score_units, int)
    ):
        raise JobError("exam_import_source_invalid")
    async with pool.acquire() as connection:
        asset = await connection.fetchrow(
            EXAM_ASSET,
            asset_id,
            job["school_id"],
            job["assessment_id"],
        )
    if (
        asset is None
        or asset["state"] != "sealed"
        or asset["purpose"] != "marking_guide"
        or asset["verified_mime"] != DOCX_MIME
        or not asset["sealed_key"]
        or asset["sha256"] != source_sha256
    ):
        raise JobError("exam_import_source_invalid")
    raw = await storage.read(asset["sealed_key"], DOCX_LIMIT)
    if hashlib.sha256(raw).hexdigest() != source_sha256:
        raise JobError("exam_import_source_invalid")
    imported = await shared.runtime().import_official_exam(
        raw, exam_code, max_score_units
    )
    document = _validated_import_document(
        imported["document"], exam_code, max_score_units
    )
    questions = document["questions"]
    question_content_hash = hash_value(
        [
            {
                "questionKey": question.get("questionKey"),
                "kind": question.get("kind"),
                "text": question.get("text"),
                "options": question.get("options"),
                "statements": question.get("statements"),
            }
            for question in questions
        ]
    )
    grading_spec_hash = hash_value(document)
    source_region_ids = list(imported["source"].keys())
    async with pool.acquire() as connection:
        async with connection.transaction():
            assessment = await connection.fetchrow(
                ASSESSMENT_LOCK, job["assessment_id"], job["school_id"]
            )
            if (
                assessment is None
                or assessment["archived_at"] is not None
                or assessment["max_score_units"] != max_score_units
            ):
                raise JobError("job_stale")
            await shared.runtime().fenced(connection, job)
            current = await connection.fetchrow(
                CURRENT_RESULT, job["id"], job["school_id"]
            )
            if (current and current["result_ref"] or {}).get("versionId"):
                return
            latest = await connection.fetchrow(
                LATEST, job["school_id"], job["assessment_id"], exam_code
            )
            version_number = (latest["version_number"] if latest else 0) + 1
            version_rows = await write.insert(
                connection,
                "school_assessment_exam_versions",
                {
                    "schoolId": job["school_id"],
                    "assessmentId": job["assessment_id"],
                    "examCode": exam_code,
                    "versionNumber": version_number,
                    "state": "draft",
                    "draftSource": "official",
                    "document": document,
                    "questionContentHash": question_content_hash,
                    "gradingSpecHash": grading_spec_hash,
                    "sourceRegionIds": source_region_ids,
                },
                returning=("id",),
            )
            version_id = str(version_rows[0]["id"])
            await write.update(
                connection,
                "school_assessment_jobs",
                {
                    "resultRef": {
                        "versionId": version_id,
                        "warnings": imported["warnings"],
                        "source": imported["source"],
                    }
                },
                {"id": job["id"], "schoolId": job["school_id"]},
            )
