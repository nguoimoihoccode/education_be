"""``seal`` stage: promote a staged upload to its sealed object."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Mapping

import asyncpg

from ..db import write
from ..db.jobs import JobError
from ..storage import AssessmentStorage
from . import shared
from .queries import ASSET_SELECT


async def seal(
    pool: asyncpg.Pool,
    storage: AssessmentStorage,
    job: Mapping[str, Any],
) -> None:
    data = job["data"] or {}
    asset_id = data.get("assetId")
    if not asset_id:
        raise JobError("asset_not_found")
    async with pool.acquire() as connection:
        asset = await connection.fetchrow(
            ASSET_SELECT, asset_id, job["school_id"], job["assessment_id"]
        )
    if asset is None:
        raise JobError("asset_not_found")
    if asset["state"] == "sealed":
        return
    if not asset["staging_key"]:
        raise JobError("invalid_staging_key")
    sealed = await storage.seal(asset)
    async with pool.acquire() as connection:
        async with connection.transaction():
            await shared.runtime().fenced(connection, job)
            await write.update(
                connection,
                "school_assessment_assets",
                {
                    **sealed,
                    "state": "sealed",
                    "sealedAt": datetime.now(timezone.utc),
                },
                {"id": asset["id"], "schoolId": asset["school_id"]},
            )
