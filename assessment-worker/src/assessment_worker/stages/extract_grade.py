"""``extract`` / ``grade`` stage: read pages, build answers and grade them.

``extract`` and ``grade`` are one code path upstream — the page pass, the exam
version gate, the answer revisions, the grading loop, the previous-review merge
and the final persist transaction all run for both — so they are one function
here too. Splitting them would let the two workers disagree about what a
``grade`` job may overwrite.

Two things must stay byte-exact because they are hashed and compared against
rows Node wrote:

* ``answer_revisions.content_hash`` — ``hash({content, sourceRegionIds,
  observationState})``;
* the ``quality`` object on a page, which stores the reader output verbatim.
"""

from __future__ import annotations

import json
import os
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

import asyncpg
import jsonschema
from jsonschema import FormatChecker

from ..canonical import json_safe
from ..db import write
from ..db.jobs import JobError
from ..domain.policy import hash as policy_hash
from ..domain.policy import score_objective, summarize_results
from ..exam_match import exam_evidence
from ..external_text import MANUAL_ONLY_EVENT
from ..extraction import READER_INSTRUCTION, validate_page_read
from ..preparation import prepare_document
from ..private_layout import LAYOUT_INSTRUCTION, private_page
from ..provider import AssessmentModels
from ..routing import contracts_dir
from ..storage import AssessmentStorage
from . import shared
from .queries import (
    ASSESSMENT,
    ASSESSMENT_LOCK,
    ASSETS,
    DOCX_MIME,
    DRAFT_INSTRUCTION,
    EXAM_TEMPLATE_SCHEMA,
    HUMAN_REVIEW,
    LATEST,
    MANUAL_ONLY,
    MARKING_GUIDES,
    MARKING_GUIDE_INSTRUCTION,
    MAX_PAGES,
    OFFICIAL_ALL,
    OFFICIAL_CODE,
    PAGES,
    PRESERVED,
    PREVIOUS_REVIEW,
    PRIOR_ANSWER,
    REGIONS,
    SUBMISSION,
    SUBMISSION_LOCK,
    TEMPLATE_JOBS,
    VERSION,
)
from .shared import (
    _normalize,
    _page,
    _region,
    _version,
    flag,
    with_exam_draft_lock,
)


def _manual_version_confirmed(
    data: Mapping[str, Any], version: Mapping[str, Any]
) -> bool:
    """Teacher-confirmed exam version from ``manualExamVersionId``.

    The job payload is JSON (string id) while asyncpg returns the version row
    id as ``uuid.UUID`` — compare both as strings (BUG-QT-14).
    """
    requested = data.get("manualExamVersionId")
    return bool(requested) and str(requested) == str(version["id"])


async def _regions(
    pool: asyncpg.Pool, job: Mapping[str, Any], page_id: str
) -> list[dict[str, Any]]:
    async with pool.acquire() as connection:
        rows = await connection.fetch(REGIONS, job["school_id"], page_id)
    return [_region(row) for row in rows]


async def extract_or_grade(
    pool: asyncpg.Pool,
    storage: AssessmentStorage,
    workspace: Path,
    job: Mapping[str, Any],
) -> None:
    cfg = shared.runtime()._routing(job)
    data = job["data"]
    if not job["submission_id"]:
        raise JobError("invalid_job_scope")

    async with pool.acquire() as connection:
        submission = await connection.fetchrow(
            SUBMISSION,
            job["submission_id"],
            job["school_id"],
            job["assessment_id"],
        )
        manual_only = await connection.fetchrow(
            MANUAL_ONLY,
            job["school_id"],
            job["assessment_id"],
            job["submission_id"],
            MANUAL_ONLY_EVENT,
        )
        assessment = await connection.fetchrow(
            ASSESSMENT, job["assessment_id"], job["school_id"]
        )
    if submission is None:
        raise JobError("job_stale")
    if (
        submission["input_revision"] != data.get("inputRevision")
        or submission["deleted_at"] is not None
    ):
        raise JobError("job_stale")
    if manual_only is not None:
        raise JobError("job_stale")
    if assessment is None or assessment["archived_at"] is not None:
        raise JobError("job_stale")

    models = AssessmentModels(pool, storage, cfg)
    async with pool.acquire() as connection:
        assets = await connection.fetch(
            ASSETS, job["school_id"], job["assessment_id"], submission["id"]
        )
    if not assets or any(
        asset["state"] != "sealed" or not asset["sealed_key"]
        for asset in assets
    ):
        raise JobError("assets_not_ready")

    reader_profile_hash = policy_hash(
        cfg["profiles"][cfg["agents"]["image_reader"]["primaryProfileId"]]
    )
    pages: list[dict[str, Any]] = []
    for asset in assets:
        shared.runtime().check_workspace_admission(
            workspace, cfg["execution"]["pauseBelowFreeDiskGiB"]
        )
        async with pool.acquire() as connection:
            previous_rows = await connection.fetch(
                PAGES, job["school_id"], asset["id"]
            )
        all_previous = [_page(row) for row in previous_rows]
        selected_ids = submission["current_page_ids"] or []
        # processor.ts:166 — reverse first, then let later entries overwrite
        # the value while the key keeps its first insertion position, exactly
        # like ``new Map(entries.reverse())``. The surviving value is the
        # highest ``analysisRevision`` per page; the order is the reversed
        # order of first appearance.
        order: list[int] = []
        by_page: dict[int, dict[str, Any]] = {}
        for page in reversed(
            [
                page
                for page in all_previous
                if not selected_ids or page["id"] in selected_ids
            ]
        ):
            number = page["source_page_number"]
            if number not in by_page:
                order.append(number)
            by_page[number] = page
        previous = [by_page[number] for number in order]

        def reusable_page(page: Mapping[str, Any]) -> bool:
            quality = page["quality"]
            return (
                quality.get("privacyRevision") == 1
                and bool(quality.get("reader"))
                and (
                    job["stage"] == "grade"
                    or quality.get("routingHash") == job["routing_policy_hash"]
                )
            )

        reusable = [page for page in previous if reusable_page(page)]
        # A prior attempt may have persisted only the first pages of a PDF.
        # Render its page manifest again before using per-page cached reads.
        if (
            asset["verified_mime"] != "application/pdf"
            and len(reusable) == len(previous)
            and reusable
        ):
            for page in reusable:
                pages.append(
                    {
                        "page": page,
                        "regions": await _regions(pool, job, page["id"]),
                        "read": page["quality"]["reader"],
                    }
                )
            continue
        prepared = await prepare_document(
            await storage.read(asset["sealed_key"]),
            asset["verified_mime"],
            workspace,
        )
        if len(pages) + len(prepared) > MAX_PAGES:
            raise JobError("submission_page_limit")
        for image in prepared:
            cached = next(
                (
                    page
                    for page in reusable
                    if page["source_page_number"] == image["pageNumber"]
                ),
                None,
            )
            if cached is not None:
                pages.append(
                    {
                        "page": cached,
                        "regions": await _regions(pool, job, cached["id"]),
                        "read": cached["quality"]["reader"],
                    }
                )
                continue
            manual = next(
                (
                    page
                    for page in previous
                    if page["source_page_number"] == image["pageNumber"]
                    and page["quality"].get("manualPrimaryPolygon")
                ),
                None,
            )
            layout = await models.json(
                job, "privacy_layout", LAYOUT_INSTRUCTION, {}, [image]
            )
            # private_page() is synchronous (PIL masking); awaiting its dict
            # result was BUG-EXTRACT-01 ("object dict can't be used in 'await'").
            private = private_page(
                image,
                layout,
                manual["quality"].get("primaryPolygon") if manual else None,
            )
            raw = await models.json(
                job,
                "image_reader",
                READER_INSTRUCTION,
                {"pageNumber": image["pageNumber"]},
                [{**image, "mime": "image/jpeg", "bytes": private["bytes"]}],
            )
            read = validate_page_read(
                {
                    **(raw if isinstance(raw, dict) else {}),
                    "primaryPolygon": private["primary"],
                }
            )
            if read["pageRole"] == "unknown":
                raise JobError("privacy_layout_review_required")
            read["regions"] = [
                region
                for region in read["regions"]
                if region["role"] not in ("identity", "background")
            ]
            page_id = str(uuid.uuid4())
            analysis_key = (
                f"assessment/{job['school_id']}/{job['assessment_id']}"
                f"/analysis/{page_id}.jpg"
            )
            await storage.put(analysis_key, private["bytes"], "image/jpeg")
            original_key = (
                f"assessment/{job['school_id']}/{job['assessment_id']}"
                f"/analysis-source/{page_id}.jpg"
            )
            await storage.put(original_key, image["bytes"], "image/jpeg")
            analysis_revision = (
                max(
                    (page["analysis_revision"] for page in all_previous),
                    default=0,
                )
                or 0
            ) + 1
            regions: list[dict[str, Any]] = []
            async with pool.acquire() as connection:
                async with connection.transaction():
                    await shared.runtime().fenced(connection, job)
                    await write.insert(
                        connection,
                        "school_assessment_pages",
                        {
                            "id": page_id,
                            "schoolId": job["school_id"],
                            "assessmentId": job["assessment_id"],
                            "submissionId": submission["id"],
                            "assetId": asset["id"],
                            "sourcePageNumber": image["pageNumber"],
                            "analysisRevision": analysis_revision,
                            "widthPx": image["width"],
                            "heightPx": image["height"],
                            "analysisObjectKey": analysis_key,
                            "pageRole": read["pageRole"],
                            "primaryPolygon": read["primaryPolygon"],
                            "transformToOriginal": {
                                "normalized": True,
                                "orientation": "auto",
                            },
                            "quality": {
                                "originalAnalysisKey": original_key,
                                "reader": read,
                                "routingHash": job["routing_policy_hash"],
                                "backgroundMasked": True,
                                "privacyRevision": 1,
                            },
                        },
                    )
                    for region in read["regions"]:
                        if region["role"] == "background":
                            continue
                        # processor.ts:312 — an absent ``questionKey`` stays
                        # absent; ``undefined`` never reaches jsonb upstream.
                        structured = dict(region.get("content") or {})
                        if region.get("questionKey") is not None:
                            structured["questionKey"] = region["questionKey"]
                        structured["observationState"] = region.get(
                            "observationState"
                        )
                        rows = await write.insert(
                            connection,
                            "school_assessment_regions",
                            {
                                "schoolId": job["school_id"],
                                "assessmentId": job["assessment_id"],
                                "pageId": page_id,
                                "regionKey": region["regionKey"],
                                "role": region["role"],
                                "polygon": region["polygon"],
                                "text": region.get("text"),
                                "structuredContent": structured,
                                "sourceTokenRefs": [],
                                "readerProfileHash": reader_profile_hash,
                            },
                            returning=("id",),
                        )
                        regions.append(
                            {
                                "id": rows[0]["id"],
                                "role": region["role"],
                                "text": region.get("text"),
                                "structured_content": structured,
                            }
                        )
            pages.append(
                {
                    "page": {
                        "id": page_id,
                        "asset_id": asset["id"],
                        "source_page_number": image["pageNumber"],
                        "analysis_revision": analysis_revision,
                        "width_px": image["width"],
                        "height_px": image["height"],
                        "analysis_object_key": analysis_key,
                        "page_role": read["pageRole"],
                        "primary_polygon": read["primaryPolygon"],
                        "quality": {},
                    },
                    "regions": regions,
                    "read": read,
                }
            )

    codes = list(
        dict.fromkeys(
            page["read"]["examCode"]
            for page in pages
            if page["read"].get("examCode")
        )
    )
    fragments = [
        fragment
        for page in pages
        for fragment in page["read"]["questionFragments"]
    ]

    async def stop_with_evidence(
        reason: str, awaiting_exam_code: str | None = None
    ) -> None:
        async with pool.acquire() as connection:
            async with connection.transaction():
                current = await connection.fetchrow(
                    SUBMISSION_LOCK,
                    submission["id"],
                    submission["school_id"],
                    submission["assessment_id"],
                )
                await shared.runtime().fenced(connection, job)
                if awaiting_exam_code:
                    await write.update(
                        connection,
                        "school_assessment_jobs",
                        {
                            "resultRef": {
                                "awaitingExamCode": awaiting_exam_code
                            }
                        },
                        {"id": job["id"], "schoolId": job["school_id"]},
                    )
                if (
                    current is None
                    or current["deleted_at"] is not None
                    or current["input_revision"]
                    != submission["input_revision"]
                ):
                    raise JobError("job_stale")
                await write.update(
                    connection,
                    "school_assessment_submissions",
                    {
                        "currentPageIds": [
                            page["page"]["id"] for page in pages
                        ]
                    },
                    {"id": current["id"], "schoolId": current["school_id"]},
                )
        raise JobError(reason)

    if len(codes) > 1:
        return await stop_with_evidence("exam_code_conflict")
    version: dict[str, Any] | None = None
    if submission["exam_version_id"]:
        async with pool.acquire() as connection:
            row = await connection.fetchrow(
                VERSION,
                submission["exam_version_id"],
                submission["school_id"],
                submission["assessment_id"],
            )
        version = _version(row) if row is not None else None
    # A teacher-confirmed version (assignExamVersion records an audited
    # exam_version_assigned event) is authoritative even when the reader saw a
    # different code (BUG-QT-05).
    manual_confirmed = bool(
        version and _manual_version_confirmed(data, version)
    )
    if (
        version
        and codes
        and version["exam_code"] != codes[0]
        and not manual_confirmed
    ):
        return await stop_with_evidence("exam_code_conflict")
    exam_code = (codes[0] if codes else None) or (
        version["exam_code"] if version else None
    )
    if not version:
        async with pool.acquire() as connection:
            if exam_code:
                rows = await connection.fetch(
                    OFFICIAL_CODE,
                    submission["school_id"],
                    submission["assessment_id"],
                    exam_code,
                )
            else:
                rows = await connection.fetch(
                    OFFICIAL_ALL,
                    submission["school_id"],
                    submission["assessment_id"],
                )
        official = [_version(row) for row in rows]
        matching = [
            candidate
            for candidate in official
            if candidate["state"] != "superseded"
            and exam_evidence(candidate["document"], fragments) == "match"
        ]
        approved = [
            candidate
            for candidate in matching
            if candidate["state"] == "approved"
        ]
        if not exam_code and (
            len(approved) > 1
            or len({candidate["exam_code"] for candidate in matching}) > 1
        ):
            return await stop_with_evidence(
                "exam_version_confirmation_required"
            )
        version = approved[0] if approved else (matching[0] if matching else None)
        if not version and official:
            incomplete = any(
                exam_evidence(candidate["document"], fragments) == "incomplete"
                for candidate in official
            )
            return await stop_with_evidence(
                "exam_version_confirmation_required"
                if incomplete
                else "exam_code_conflict"
            )
    if not exam_code and not version:
        return await stop_with_evidence("exam_version_confirmation_required")

    async def find_latest(
        connection: asyncpg.Connection,
    ) -> dict[str, Any] | None:
        row = await connection.fetchrow(
            LATEST,
            submission["school_id"],
            submission["assessment_id"],
            exam_code,
        )
        return _version(row) if row is not None else None

    if not version and exam_code:
        async with pool.acquire() as connection:
            version = await find_latest(connection)
    if not version:
        lock_scope = (
            f"assessment-template:{submission['school_id']}:"
            f"{submission['assessment_id']}:{exam_code}"
        )

        async def build(connection: asyncpg.Connection) -> dict[str, Any]:
            # Another worker may have finished while this job waited.
            ready = await find_latest(connection)
            if ready:
                return ready
            imports = await connection.fetch(
                TEMPLATE_JOBS,
                submission["school_id"],
                submission["assessment_id"],
            )
            if any(
                (entry["data"] or {}).get("kind") == "official_docx"
                and (entry["data"] or {}).get("examCode") == exam_code
                and entry["state"] not in ("cancelled", "superseded")
                for entry in imports
            ):
                return await stop_with_evidence(
                    "exam_import_pending", exam_code
                )
            if not fragments:
                raise JobError("exam_questions_not_found")
            template_schema = json.loads(
                (contracts_dir() / EXAM_TEMPLATE_SCHEMA).read_text("utf-8")
            )
            guides = await connection.fetch(
                MARKING_GUIDES,
                submission["school_id"],
                submission["assessment_id"],
            )
            guide_text: list[str] = []
            for guide in guides:
                # Official Word guides have their own version-scoped import and
                # are never sent to the image model.
                if guide["declared_mime"] == DOCX_MIME:
                    continue
                if guide["state"] != "sealed" or not guide["sealed_key"]:
                    raise JobError("assets_not_ready")
                guide_pages = await prepare_document(
                    await storage.read(guide["sealed_key"]),
                    guide["verified_mime"],
                    workspace,
                )
                for image in guide_pages:
                    transcript = await models.json(
                        job,
                        "key_builder",
                        MARKING_GUIDE_INSTRUCTION,
                        {"task": "transcribe_marking_guide"},
                        [image],
                    )
                    if (
                        not isinstance(transcript, Mapping)
                        or not isinstance(transcript.get("text"), str)
                    ):
                        raise JobError("marking_guide_invalid")
                    guide_text.append(transcript["text"])
            raw = await models.json(
                job,
                "key_builder",
                DRAFT_INSTRUCTION,
                {
                    "schema": template_schema,
                    "examCode": exam_code,
                    "maxScoreUnits": assessment["max_score_units"],
                    "questionFragments": fragments,
                    "officialMarkingGuideText": guide_text,
                },
            )
            try:
                jsonschema.Draft7Validator(
                    template_schema, format_checker=FormatChecker()
                ).validate(raw)
            except jsonschema.ValidationError:
                raise JobError("template_schema_invalid") from None
            document = raw
            if (
                document.get("examCode") != exam_code
                or document.get("maxScoreUnits")
                != assessment["max_score_units"]
                or sum(
                    question["maxUnits"]
                    for question in document["questions"]
                )
                != assessment["max_score_units"]
            ):
                raise JobError("template_score_invalid")
            async with pool.acquire() as draft_connection:
                async with draft_connection.transaction():
                    await shared.runtime().fenced(draft_connection, job)
                    # A teacher may have entered a version during the call.
                    existing = await find_latest(draft_connection)
                    if existing:
                        return existing
                    values = {
                        "schoolId": submission["school_id"],
                        "assessmentId": submission["assessment_id"],
                        "examCode": exam_code,
                        "versionNumber": 1,
                        "state": "draft",
                        "document": document,
                        "questionContentHash": policy_hash(
                            [
                                {
                                    "questionKey": question["questionKey"],
                                    "text": question["text"],
                                    "kind": question["kind"],
                                }
                                for question in document["questions"]
                            ]
                        ),
                        "gradingSpecHash": policy_hash(document),
                        "sourceRegionIds": json_safe(
                            [
                                region["id"]
                                for page in pages
                                for region in page["regions"]
                                if region["role"] == "exam_question"
                            ]
                        ),
                        "draftSource": "ai",
                    }
                    rows = await write.insert(
                        draft_connection,
                        "school_assessment_exam_versions",
                        values,
                        returning=("id",),
                    )
                    return {
                        "id": rows[0]["id"],
                        "exam_code": exam_code,
                        "version_number": 1,
                        "state": "draft",
                        "document": document,
                        "draft_source": "ai",
                    }

        version = await with_exam_draft_lock(pool, lock_scope, build)

    template = version["document"]
    manual = _manual_version_confirmed(data, version)
    if version["draft_source"] == "official" or manual:
        evidence = exam_evidence(template, fragments)
        # The FE shows the «Xác nhận phiên bản đề» form for exam_code_conflict
        # as well as exam_version_confirmation_required, so a manual
        # confirmation must override both conflict and incomplete evidence
        # (BUG-QT-05). The confirmation is audited by assignExamVersion.
        if not manual and evidence in ("conflict", "incomplete"):
            return await stop_with_evidence(
                "exam_code_conflict"
                if evidence == "conflict"
                else "exam_version_confirmation_required"
            )
    else:
        mismatched = False
        for fragment in fragments:
            question = next(
                (
                    candidate
                    for candidate in template["questions"]
                    if candidate["questionKey"] == fragment["questionKey"]
                ),
                None,
            )
            if (
                question is None
                or not isinstance(fragment.get("text"), str)
                or _normalize(question["text"]) != _normalize(fragment["text"])
            ):
                mismatched = True
                break
        if not fragments or mismatched:
            return await stop_with_evidence("exam_code_conflict")

    flags: list[dict[str, Any]] = []
    if version["state"] != "approved":
        flags.append(flag("answer_key_unapproved"))
    answers: list[dict[str, Any]] = []
    for question in template["questions"]:
        preserved_id = (submission["current_answer_revision_ids"] or {}).get(
            question["questionKey"]
        )
        preserved = None
        if job["stage"] == "grade" and preserved_id:
            async with pool.acquire() as connection:
                row = await connection.fetchrow(
                    PRESERVED,
                    preserved_id,
                    submission["school_id"],
                    submission["id"],
                    question["questionKey"],
                )
            if row is not None:
                preserved = {
                    "id": row["id"],
                    "exam_version_id": row["exam_version_id"],
                    "question_key": row["question_key"],
                    "observation_state": row["observation_state"],
                    "content": row["content"] or {},
                    "source_region_ids": row["source_region_ids"] or [],
                }
        if preserved is not None:
            answers.append(preserved)
            continue
        regions = [
            region
            for page in pages
            for region in page["regions"]
            if region["structured_content"].get("questionKey")
            == question["questionKey"]
            and region["role"].startswith("student_")
        ]
        contents = [region["structured_content"] for region in regions]
        states = [content.get("observationState") for content in contents]
        selected = list(
            dict.fromkeys(
                content.get("selectedOptionId")
                for content in contents
                if content.get("selectedOptionId")
            )
        )
        text = "\n".join(region["text"] or "" for region in regions)
        if not regions:
            observation_state = "not_found"
        elif "unreadable" in states:
            observation_state = "unreadable"
        elif all(state == "confirmed_blank" for state in states):
            observation_state = "confirmed_blank"
        else:
            observation_state = "readable"
        statements: dict[str, Any] = {}
        for content in contents:
            statements.update(content.get("statements") or {})
        content = {
            "text": text,
            "parts": contents,
            "selectedOptionId": selected[0] if len(selected) == 1 else None,
            "ambiguityCodes": (
                ["multiple_choices"]
                if len(selected) > 1
                else [
                    code
                    for entry in contents
                    for code in (
                        entry.get("ambiguityCodes")
                        if isinstance(entry.get("ambiguityCodes"), list)
                        else []
                    )
                ]
            ),
            "statements": statements,
        }
        region_ids = json_safe([region["id"] for region in regions])
        content_hash = policy_hash(
            {
                "content": content,
                "sourceRegionIds": region_ids,
                "observationState": observation_state,
            }
        )
        answer: dict[str, Any] | None = None
        async with pool.acquire() as connection:
            async with connection.transaction():
                await shared.runtime().fenced(connection, job)
                prior = await connection.fetchrow(
                    PRIOR_ANSWER,
                    submission["school_id"],
                    submission["id"],
                    question["questionKey"],
                )
                if (
                    prior is not None
                    and prior["content_hash"] == content_hash
                    and prior["exam_version_id"] == version["id"]
                ):
                    answer = {
                        "id": prior["id"],
                        "exam_version_id": prior["exam_version_id"],
                        "question_key": question["questionKey"],
                        "observation_state": observation_state,
                        "content": content,
                        "source_region_ids": region_ids,
                    }
                else:
                    rows = await write.insert(
                        connection,
                        "school_assessment_answer_revisions",
                        {
                            "schoolId": submission["school_id"],
                            "assessmentId": submission["assessment_id"],
                            "submissionId": submission["id"],
                            "examVersionId": version["id"],
                            "questionKey": question["questionKey"],
                            "revisionNumber": (
                                prior["revision_number"] if prior else 0
                            )
                            + 1,
                            "observationState": observation_state,
                            "content": content,
                            "sourceRegionIds": region_ids,
                            "origin": "reader",
                            "contentHash": content_hash,
                            "supersedesId": prior["id"] if prior else None,
                        },
                        returning=("id",),
                    )
                    answer = {
                        "id": rows[0]["id"],
                        "exam_version_id": version["id"],
                        "question_key": question["questionKey"],
                        "observation_state": observation_state,
                        "content": content,
                        "source_region_ids": region_ids,
                    }
        answers.append(answer)
        if observation_state == "not_found":
            flags.append(flag("answer_not_found", question["questionKey"]))
        if observation_state == "unreadable":
            flags.append(flag("answer_unreadable", question["questionKey"]))

    async with pool.acquire() as connection:
        previous_review = await connection.fetchrow(
            PREVIOUS_REVIEW, submission["school_id"], submission["id"]
        )
    results: list[dict[str, Any]] = []
    current_policy = shared.runtime().external_text_policy(
        submission["assessment_id"]
    )
    for question in template["questions"]:
        answer = next(
            candidate
            for candidate in answers
            if candidate["question_key"] == question["questionKey"]
        )
        region_ids = list(answer["source_region_ids"])
        if version["state"] != "approved" or answer["observation_state"] not in (
            "readable",
            "confirmed_blank",
        ):
            results.append(
                {
                    "questionKey": question["questionKey"],
                    "earnedUnits": None,
                    "maxUnits": question["maxUnits"],
                    "source": "ai",
                    "answerRevisionId": answer["id"],
                    "sourceRegionIds": region_ids,
                }
            )
            continue
        if question["kind"] in ("single_choice", "true_false_group", "short_answer"):
            earned = score_objective(question, answer)
            results.append(
                {
                    "questionKey": question["questionKey"],
                    "earnedUnits": earned,
                    "maxUnits": question["maxUnits"],
                    "source": "rule",
                    "answerRevisionId": answer["id"],
                    "sourceRegionIds": region_ids,
                }
            )
            if earned is None:
                flags.append(
                    flag(
                        "short_answer_unclear"
                        if question["kind"] == "short_answer"
                        else "choice_ambiguous",
                        question["questionKey"],
                    )
                )
            continue
        if answer["observation_state"] == "confirmed_blank":
            results.append(
                {
                    "questionKey": question["questionKey"],
                    "earnedUnits": 0,
                    "maxUnits": question["maxUnits"],
                    "source": "rule",
                    "answerRevisionId": answer["id"],
                    "sourceRegionIds": region_ids,
                }
            )
            continue
        criteria = (
            await shared.runtime().grade_released_text(
                pool, storage, job, answer, question
            )
            if question["kind"] == "rubric_text"
            else None
        )
        earned = (
            sum(
                criterion.get("pointsUnits") or 0 for criterion in criteria
            )
            if criteria is not None
            else None
        )
        if earned is not None and earned <= question["maxUnits"]:
            value: dict[str, Any] = {
                "questionKey": question["questionKey"],
                "earnedUnits": earned,
                "maxUnits": question["maxUnits"],
                "source": "ai",
            }
            if current_policy is not None:
                value["externalTextPolicy"] = current_policy
            value["answerRevisionId"] = answer["id"]
            value["sourceRegionIds"] = region_ids
            value["criteria"] = criteria
            results.append(value)
            if any(item.get("confidence") == "low" for item in criteria):
                flags.append(flag("low_confidence", question["questionKey"]))
        else:
            results.append(
                {
                    "questionKey": question["questionKey"],
                    "earnedUnits": None,
                    "maxUnits": question["maxUnits"],
                    "source": "ai",
                    "answerRevisionId": answer["id"],
                    "sourceRegionIds": region_ids,
                }
            )
            flags.append(
                flag(
                    "drawing_review_required"
                    if question["kind"] == "rubric_drawing"
                    else "insufficient_evidence",
                    question["questionKey"],
                )
            )

    if (
        previous_review is not None
        and previous_review["exam_version_id"] == version["id"]
    ):
        old_results = previous_review["effective_results"] or []
        old_flags = previous_review["flags"] or []
        for index, result in enumerate(results):
            old = next(
                (
                    candidate
                    for candidate in old_results
                    if candidate.get("questionKey") == result["questionKey"]
                    and candidate.get("answerRevisionId")
                    == result["answerRevisionId"]
                    and (
                        candidate.get("source") == "teacher"
                        or (
                            result.get("earnedUnits") is None
                            and current_policy is not None
                            and candidate.get("externalTextPolicy")
                            == current_policy
                            and candidate.get("earnedUnits") is not None
                        )
                    )
                ),
                None,
            )
            if old is None:
                continue
            results[index] = old
            for position in range(len(flags) - 1, -1, -1):
                entry = flags[position]
                if entry.get("questionKey") != old.get("questionKey"):
                    continue
                if (
                    old.get("externalTextPolicy")
                    and entry["code"] == "insufficient_evidence"
                ) or any(
                    resolved.get("questionKey") == old.get("questionKey")
                    and resolved.get("code") == entry["code"]
                    and resolved.get("resolutionState") == "resolved"
                    for resolved in old_flags
                ):
                    del flags[position]
            # Reusing a score also reuses its unresolved confidence warning.
            # Reconstruct it from criteria too, repairing reviews produced by
            # older workers that retained the score but dropped the flag.
            unresolved_confidence = any(
                entry.get("questionKey") == old.get("questionKey")
                and entry.get("code") == "low_confidence"
                and entry.get("resolutionState") != "resolved"
                for entry in old_flags
            )
            if unresolved_confidence or (
                old.get("source") == "ai"
                and any(
                    item.get("confidence") == "low"
                    for item in old.get("criteria") or []
                )
            ):
                if not any(
                    entry.get("questionKey") == old.get("questionKey")
                    and entry.get("code") == "low_confidence"
                    for entry in flags
                ):
                    flags.append(flag("low_confidence", old["questionKey"]))

    # asyncpg hands back uuid.UUID objects for ids; jsonb parameters and
    # policy_hash accept JSON types only (BUG-QT-06: "cannot serialise UUID").
    results = json_safe(results)
    manifest = json_safe(
        {
            "inputRevision": submission["input_revision"],
            "examVersionId": version["id"],
            "answerRevisionIds": {
                answer["question_key"]: answer["id"] for answer in answers
            },
        }
    )
    summary = summarize_results(results, assessment["max_score_units"])
    # Follow publication lock order: context -> submission -> job.
    async with pool.acquire() as connection:
        async with connection.transaction():
            current_assessment = await connection.fetchrow(
                ASSESSMENT_LOCK,
                submission["assessment_id"],
                submission["school_id"],
            )
            if (
                current_assessment is None
                or current_assessment["archived_at"] is not None
            ):
                raise JobError("job_stale")
            current = await connection.fetchrow(
                SUBMISSION_LOCK,
                submission["id"],
                submission["school_id"],
                submission["assessment_id"],
            )
            await shared.runtime().fenced(connection, job)
            if (
                current is None
                or current["input_revision"] != submission["input_revision"]
                or current["deleted_at"] is not None
            ):
                raise JobError("job_stale")
            run_rows = await write.insert(
                connection,
                "school_assessment_grading_runs",
                {
                    "schoolId": submission["school_id"],
                    "assessmentId": submission["assessment_id"],
                    "submissionId": submission["id"],
                    "examVersionId": version["id"],
                    "inputRevision": submission["input_revision"],
                    "scopeQuestionKeys": [
                        question["questionKey"]
                        for question in template["questions"]
                    ],
                    "answerRevisionManifest": manifest,
                    "questionFingerprints": {},
                    "profileSnapshot": cfg,
                    "promptSnapshotKey": "assessment-runtime-v1",
                    "codeRevision": os.environ.get("IMAGE_TAG")
                    or "working-tree",
                    "status": "succeeded",
                    "output": results,
                    "reusedFromRunIds": [],
                    "usageSummary": {},
                    "startedAt": job["created_at"],
                    "finishedAt": datetime.now(timezone.utc),
                },
                returning=("id",),
            )
            prior_review = await connection.fetchrow(
                PREVIOUS_REVIEW, submission["school_id"], submission["id"]
            )
            review_rows = await write.insert(
                connection,
                "school_assessment_review_revisions",
                {
                    "schoolId": submission["school_id"],
                    "assessmentId": submission["assessment_id"],
                    "submissionId": submission["id"],
                    "revisionNumber": (
                        prior_review["revision_number"] if prior_review else 0
                    )
                    + 1,
                    "examVersionId": version["id"],
                    "inputManifest": manifest,
                    "effectiveResults": results,
                    "flags": flags,
                    "earnedUnits": summary["earnedUnits"],
                    "ungradedMaxUnits": summary["ungradedMaxUnits"],
                    "contentHash": policy_hash(
                        {
                            "manifest": manifest,
                            "results": results,
                            "flags": flags,
                        }
                    ),
                    "createdBy": None,
                },
                returning=("id",),
            )
            review_id = review_rows[0]["id"]
            # An in-flight run must never replace a teacher's review of the
            # same input.
            human = None
            if current["current_review_revision_id"]:
                human = await connection.fetchrow(
                    HUMAN_REVIEW,
                    current["current_review_revision_id"],
                    submission["school_id"],
                )
            if human is None or human["created_by"] is None:
                await write.update(
                    connection,
                    "school_assessment_submissions",
                    {
                        "examVersionId": version["id"],
                        "currentPageIds": [
                            page["page"]["id"] for page in pages
                        ],
                        "currentAnswerRevisionIds": manifest[
                            "answerRevisionIds"
                        ],
                        "currentReviewRevisionId": review_id,
                        "processingState": "ready",
                    },
                    {"id": current["id"], "schoolId": current["school_id"]},
                )
            await write.update(
                connection,
                "school_assessment_jobs",
                {
                    "resultRef": json_safe(
                        {
                            "runId": run_rows[0]["id"],
                            "reviewRevisionId": review_id,
                        }
                    )
                },
                {"id": job["id"], "schoolId": job["school_id"]},
            )
