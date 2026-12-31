"""``export`` stage: render a frozen report snapshot and mark the export done."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any, Mapping

import asyncpg

from ..db import write
from ..db.jobs import JobError
from ..export import PDF_MIME, XLSX_MIME, render_report
from ..storage import AssessmentStorage
from . import shared
from .queries import EXPORT_SELECT


async def export(
    pool: asyncpg.Pool,
    storage: AssessmentStorage,
    job: Mapping[str, Any],
) -> None:
    """processor.ts:911 — render the frozen snapshot, then mark the row done."""
    export_id = (job["data"] or {}).get("exportId")
    if not export_id:
        raise JobError("export_not_found")
    async with pool.acquire() as connection:
        output = await connection.fetchrow(
            EXPORT_SELECT, export_id, job["school_id"], job["assessment_id"]
        )
    if output is None:
        raise JobError("export_not_found")
    if output["expires_at"] < datetime.now(timezone.utc):
        raise JobError("export_expired")
    # reportlab and openpyxl are synchronous: keep the loop free so the
    # heartbeat task can still renew the lease during a large report.
    data = await asyncio.to_thread(
        render_report, output["format"], output["snapshot_manifest"]
    )
    key = (
        f"assessment/{job['school_id']}/{job['assessment_id']}/exports/"
        f"{output['id']}.{output['format']}"
    )
    await storage.put(
        key, data, PDF_MIME if output["format"] == "pdf" else XLSX_MIME
    )
    async with pool.acquire() as connection:
        async with connection.transaction():
            await shared.runtime().fenced(connection, job)
            await write.update(
                connection,
                "school_assessment_exports",
                {"state": "completed", "outputObjectKey": key},
                {"id": output["id"], "schoolId": job["school_id"]},
            )
