"""Job stages, ported from ``runtime/processor.ts``.

The stage bodies live in :mod:`assessment_worker.stages`:

* :mod:`~assessment_worker.stages.seal` — promote a staged upload;
* :mod:`~assessment_worker.stages.template` — import an official DOCX exam;
* :mod:`~assessment_worker.stages.extract_grade` — the shared ``extract`` /
  ``grade`` path (one function on purpose: splitting them would let the two
  workers disagree about what a ``grade`` job may overwrite);
* :mod:`~assessment_worker.stages.export` — render a frozen report snapshot;
* :mod:`~assessment_worker.stages.shared` — shared helpers and the late
  ``runtime()`` lookup that keeps monkeypatching ``assessment_worker.processor``
  working from the stage modules;
* :mod:`~assessment_worker.stages.queries` — SQL and static prompt constants.

This module stays the public surface: the ``process`` dispatcher plus the
re-exports the worker entrypoint, tests and callers import from.

Two things must stay byte-exact because they are hashed and compared against
rows Node wrote:

* ``answer_revisions.content_hash`` — ``hash({content, sourceRegionIds,
  observationState})``;
* the ``quality`` object on a page, which stores the reader output verbatim.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Mapping

import asyncpg
import jsonschema
from jsonschema import FormatChecker

from .canonical import hash_value
from .db import write
from .db.jobs import JobError
from .domain.policy import hash as policy_hash
from .domain.policy import score_objective, summarize_results
from .exam_match import exam_evidence
from .export import PDF_MIME, XLSX_MIME, render_report
from .external_text import MANUAL_ONLY_EVENT, external_text_policy
from .external_text_worker import grade_released_text
from .extraction import READER_INSTRUCTION, validate_page_read
from .inference import import_official_exam
from .pilot import assert_pilot_active
from .preparation import prepare_document
from .private_layout import LAYOUT_INSTRUCTION, private_page
from .provider import AssessmentModels
from .routing import contracts_dir, parse_routing
from .storage import AssessmentStorage
from .stages.extract_grade import _regions, extract_or_grade
from .stages.export import export
from .stages.queries import (
    ASSESSMENT,
    ASSESSMENT_LOCK,
    ASSET_SELECT,
    ASSETS,
    CURRENT_RESULT,
    DOCX_LIMIT,
    DOCX_MIME,
    DRAFT_INSTRUCTION,
    EXAM_ASSET,
    EXAM_QUESTION_KEY,
    EXAM_TEMPLATE_SCHEMA,
    EXPORT_SELECT,
    FENCED,
    HUMAN_REVIEW,
    LATEST,
    MANUAL_ONLY,
    MARKING_GUIDES,
    MARKING_GUIDE_INSTRUCTION,
    MAX_PAGES,
    MESSAGES,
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
from .stages.seal import seal
from .stages.shared import (
    _normalize,
    _page,
    _region,
    _routing,
    _version,
    fenced,
    flag,
    with_exam_draft_lock,
)
from .stages.template import _validated_import_document, import_exam
from .workspace import check_workspace_admission


async def process(
    pool: asyncpg.Pool,
    storage: AssessmentStorage,
    workspace: Any,
    job: Mapping[str, Any],
) -> None:
    job = dict(job)
    job["data"] = job.get("data") or {}
    if job["stage"] == "seal":
        return await seal(pool, storage, job)
    if job["stage"] == "template":
        if job["data"].get("kind") != "official_docx":
            raise JobError("unsupported_job_stage")
        return await import_exam(pool, storage, job)
    if job["stage"] == "export":
        return await export(pool, storage, job)
    if job["stage"] not in ("extract", "grade"):
        raise JobError("unsupported_job_stage")
    return await extract_or_grade(pool, storage, Path(workspace), job)
