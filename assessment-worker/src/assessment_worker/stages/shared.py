"""Helpers shared by the job stages.

Stage modules resolve the patchable dependencies (``fenced``, ``_routing``,
``import_official_exam``, ``write``, ...) through :func:`runtime`, which
returns the public ``assessment_worker.processor`` module. That keeps the
historical monkeypatching surface working: tests patch attributes on
``assessment_worker.processor`` and the stage code picks the patch up.
"""

from __future__ import annotations

import json
import unicodedata
from datetime import datetime, timezone
from importlib import import_module
from typing import Any, Mapping

import asyncpg

from ..canonical import hash_value
from ..db.jobs import JobError
from ..pilot import assert_pilot_active
from ..routing import parse_routing
from .queries import FENCED, MESSAGES


def runtime():
    """Return the ``assessment_worker.processor`` module (late lookup)."""
    return import_module(f"{__package__.rsplit('.', 1)[0]}.processor")


def flag(code: str, question_key: str | None = None) -> dict[str, Any]:
    """processor.ts:37 — ``questionKey`` is dropped when absent, not nulled."""
    value: dict[str, Any] = {"code": code, "severity": "blocking"}
    if question_key is not None:
        value["questionKey"] = question_key
    value["message"] = MESSAGES.get(
        code, "Cần kiểm tra bằng chứng của câu trả lời."
    )
    value["resolutionState"] = "open"
    return value


def _page(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "asset_id": row["asset_id"],
        "source_page_number": row["source_page_number"],
        "analysis_revision": row["analysis_revision"],
        "width_px": row["width_px"],
        "height_px": row["height_px"],
        "analysis_object_key": row["analysis_object_key"],
        "page_role": row["page_role"],
        "primary_polygon": row["primary_polygon"],
        "quality": row["quality"] or {},
    }


def _region(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "role": row["role"],
        "text": row["text"],
        "structured_content": row["structured_content"] or {},
    }


def _version(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "exam_code": row["exam_code"],
        "version_number": row["version_number"],
        "state": row["state"],
        "document": row["document"] or {},
        "draft_source": row["draft_source"],
    }


def _normalize(text: str) -> str:
    """processor.ts:556 — NFC, lower, then drop whitespace/punctuation/symbols."""
    value = unicodedata.normalize("NFC", text).lower()
    return "".join(
        character
        for character in value
        if not (
            character.isspace()
            or unicodedata.category(character)[0] in ("P", "S")
        )
    )


async def fenced(connection: asyncpg.Connection, job: Mapping[str, Any]) -> None:
    """processor.ts:66 — the lease must still be ours, and the pilot scope still
    active, inside the transaction that writes the result."""
    current = await connection.fetchrow(
        FENCED, job["id"], job["school_id"]
    )
    if (
        current is None
        or current["lease_token"] != job["lease_token"]
        or current["state"] != "running"
        or current["lease_until"] is None
        or current["lease_until"] < datetime.now(timezone.utc)
    ):
        raise JobError("job_lease_lost")
    # A pause after the claim must not let this result land in a review.
    await assert_pilot_active(connection, job)


def _routing(job: Mapping[str, Any]) -> dict[str, Any]:
    """engine.ts:237 — the snapshot must hash to the value the API stored."""
    snapshot = (job["data"] or {}).get("routingSnapshot")
    if not snapshot:
        raise JobError("routing_snapshot_required")
    cfg = parse_routing(
        json.loads(snapshot) if isinstance(snapshot, str) else snapshot
    )
    if hash_value(cfg) != job["routing_policy_hash"]:
        raise JobError("routing_snapshot_mismatch")
    if cfg.get("routingVersion") != job["routing_version"]:
        raise JobError("routing_snapshot_mismatch")
    return cfg


async def with_exam_draft_lock(
    pool: asyncpg.Pool, scope: str, build: Any
) -> Any:
    """processor.ts:86 — a dedicated session, never a transaction around models."""
    async with pool.acquire() as connection:
        await connection.execute(
            "SELECT pg_advisory_lock(hashtextextended($1, 0))", scope
        )
        try:
            return await build(connection)
        finally:
            await connection.execute(
                "SELECT pg_advisory_unlock(hashtextextended($1, 0))", scope
            )
