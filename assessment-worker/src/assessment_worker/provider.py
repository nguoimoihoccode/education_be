"""Model gateway, ported from ``runtime/provider.ts``.

Three things here are money or correctness, not convenience:

* ``digest`` keeps dict insertion order — ``request_hash`` is the cache key the
  API and this worker must agree on, so the objects below are written with the
  exact key order of the Node literals;
* the admission transaction takes the tenant budget advisory lock before the
  job row, the same lock order as the Node worker, so the two cannot deadlock;
* a pre-provider refusal is recorded ``not_sent`` with zero cost, while an
  unknown outcome stays ``unknown`` and keeps the reservation.
"""

from __future__ import annotations

import base64
import json
import time
from datetime import datetime, timezone
from typing import Any, Mapping, Sequence

import asyncpg

from .canonical import digest, stringify
from .db import write
from .db.jobs import JobError
from .inference import (
    InferenceConfig,
    InferenceRejected,
    inference_config,
    run_inference,
    run_local_inference_response,
)
from .pilot import assert_pilot_active
from .routing import SAFE_INTEGER, reserve_cost_micros, select_profile
from .storage import AssessmentStorage

CACHE = """
SELECT response_object_key
  FROM school_assessment_provider_calls
 WHERE job_id=$1 AND request_hash=$2 AND state='succeeded'
 ORDER BY created_at DESC
 LIMIT 1
"""

# A retry after one of these errors must not replay the cached model answer
# for the role that produced it: the cached answer is exactly what failed
# validation, so replaying it would fail identically (BUG-QT-17).
_RETRY_SKIPS_CACHE = {
    "privacy_layout_review_required": "privacy_layout",
    "reader_schema_invalid": "image_reader",
    "reader_duplicate_region": "image_reader",
    "reader_background_evidence": "image_reader",
    "marking_guide_invalid": "key_builder",
    "template_schema_invalid": "key_builder",
    "template_score_invalid": "key_builder",
}


def skip_cached_response(job: Mapping[str, Any], role: str) -> bool:
    """Whether a retried job must ask the model again instead of the cache."""
    return _RETRY_SKIPS_CACHE.get(job.get("last_error_code") or "") == role


JOB_LOCK = """
SELECT lease_token,state,lease_until
  FROM school_assessment_jobs
 WHERE id=$1 AND school_id=$2
 FOR UPDATE
"""

# provider.ts:161 — budget windows follow the school's local day, not UTC.
DAILY = """
SELECT COALESCE(SUM(COALESCE(actual_cost_micros,reserved_cost_micros)),0) AS total
  FROM school_assessment_provider_calls
 WHERE school_id=$1
   AND (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date=(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
"""

SCOPE = """
SELECT count(*) AS calls,
       COALESCE(SUM(COALESCE(p.actual_cost_micros,p.reserved_cost_micros)),0) AS total
  FROM school_assessment_provider_calls p
  JOIN school_assessment_jobs j ON j.id=p.job_id AND j.school_id=p.school_id
 WHERE j.school_id=$1
   AND j.submission_id IS NOT DISTINCT FROM $2
   AND j.assessment_id=$3
   AND j.data->>'inputRevision' IS NOT DISTINCT FROM $4
   AND p.state <> 'not_sent'
"""

ATTEMPTS = """
SELECT count(*) FROM school_assessment_provider_calls WHERE job_id=$1
"""


def _valid_usage(value: Any) -> int | None:
    """``Number.isSafeInteger(value) && value >= 0``."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not value.is_integer():
        return None
    number = int(value)
    return number if 0 <= number <= SAFE_INTEGER else None


def parse_provider_response(
    profile: Mapping[str, Any], raw: Any
) -> dict[str, Any]:
    """Parse the OpenAI chat shape returned by the inference sidecar.

    Every model call goes through the LiteLLM Router, which normalises all
    providers (including Google) to OpenAI ``choices[0].message`` and
    ``usage.prompt_tokens/completion_tokens``. ``profile`` is kept for callers
    that pass the routing profile, but the response dialect no longer varies.
    """
    del profile
    text: str | None
    body = raw if isinstance(raw, dict) else {}
    choices = body.get("choices") or []
    choice = choices[0] if choices else None
    message = (choice or {}).get("message") or {}
    if (
        not choice
        or choice.get("finish_reason") != "stop"
        or message.get("refusal")
    ):
        raise JobError("provider_output_incomplete")
    text = message.get("content")
    usage = body.get("usage") or {}
    input_tokens = _valid_usage(usage.get("prompt_tokens"))
    output_tokens = _valid_usage(usage.get("completion_tokens"))
    model_reported = body.get("model") or None
    if not text or len(text) > 200000:
        raise JobError("provider_json_invalid")
    try:
        output = json.loads(text)
    except ValueError:
        raise JobError("provider_json_invalid") from None
    return {
        "output": output,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "modelReported": model_reported,
        "usageComplete": input_tokens is not None and output_tokens is not None,
    }


# Roles only the local (LiteLLM) path calls that have no agent entry of their
# own in the routing snapshot; they borrow the profile of the agent they guard.
_LOCAL_ROLE_AGENTS = {"privacy_layout": "image_reader"}


def local_profile(
    cfg: Mapping[str, Any], role: str, vision: bool
) -> dict[str, Any]:
    """Routing profile that prices and reserves a local (LiteLLM) call."""
    _, profile = select_profile(cfg, _LOCAL_ROLE_AGENTS.get(role, role), vision)
    return profile


def local_reservation_micros(
    profile: Mapping[str, Any], estimated_input: int
) -> int:
    """Upper bound for a local call: the prompt actually sent plus the
    profile's output cap.

    Reserving the profile's whole context window (``maxInputTokens``) would
    reject valid local calls on the production routing snapshot, whose
    per-submission cap is smaller than that window costs.
    """
    return reserve_cost_micros(
        min(estimated_input, profile["maxInputTokens"]),
        profile["maxOutputTokens"],
        profile["pricing"]["inputMicrosPerMillion"],
        profile["pricing"]["outputMicrosPerMillion"],
    )


def parse_local_response(raw: Any) -> dict[str, Any]:
    """Parse a local (LiteLLM) envelope; failures keep the local error code."""
    try:
        return parse_provider_response({}, raw)
    except JobError:
        raise JobError("local_model_output_invalid") from None


class AssessmentModels:
    def __init__(
        self,
        pool: asyncpg.Pool,
        storage: AssessmentStorage,
        cfg: Mapping[str, Any],
        mode: str = "local",
    ) -> None:
        self.pool = pool
        self.storage = storage
        self.cfg = cfg
        self.mode = mode

    async def json(
        self,
        job: Mapping[str, Any],
        role: str,
        instruction: str,
        input: Any,
        images: Sequence[Mapping[str, Any]] = (),
    ) -> Any:
        local = self.mode == "local"
        if local:
            profile = local_profile(self.cfg, role, len(images) > 0)
        else:
            _, profile = select_profile(self.cfg, role, len(images) > 0)
        config: InferenceConfig = inference_config()
        # Conservative text bound (bytes >= tokens) plus an image allowance;
        # split page jobs rather than silently truncating.
        estimated_input = len((instruction + stringify(input)).encode()) + (
            len(images) * 8192
        )
        if estimated_input > profile["maxInputTokens"]:
            raise JobError("provider_input_limit")
        profile_hash = digest(profile)
        request_hash = digest(
            {
                "role": role,
                "instruction": instruction,
                "input": input,
                "images": [
                    digest(
                        base64.b64encode(image["bytes"]).decode("ascii")
                    )
                    for image in images
                ],
                "profileHash": profile_hash,
            }
        )
        if not skip_cached_response(job, role):
            async with self.pool.acquire() as connection:
                prior = await connection.fetchrow(CACHE, job["id"], request_hash)
            if prior is not None and prior["response_object_key"]:
                payload = await self.storage.read(
                    prior["response_object_key"], 2 * 1024 * 1024
                )
                return json.loads(payload.decode("utf-8"))["output"]
        reservation = (
            local_reservation_micros(profile, estimated_input)
            if local
            else reserve_cost_micros(
                profile["maxInputTokens"],
                profile["maxOutputTokens"],
                profile["pricing"]["inputMicrosPerMillion"],
                profile["pricing"]["outputMicrosPerMillion"],
            )
        )
        call_id = await self._reserve(
            job, role, profile, profile_hash, request_hash, reservation
        )
        start = time.monotonic()
        try:
            if local:
                raw = await run_local_inference_response(
                    instruction, input, images
                )
                result = parse_local_response(raw)
            else:
                raw = await run_inference(
                    config, profile, instruction, input, images
                )
                result = parse_provider_response(profile, raw)
            response_key = (
                f"assessment/{job['school_id']}/{job['assessment_id']}"
                f"/provider/{call_id}.json"
            )
            await self.storage.put(
                response_key, stringify(result).encode(), "application/json"
            )
            complete = result["usageComplete"]
            update: dict[str, Any] = {
                "state": "succeeded",
                "responseObjectKey": response_key,
                "modelReported": result["modelReported"],
                "inputUsage": {}
                if result["inputTokens"] is None
                else {"tokens": result["inputTokens"]},
                "outputUsage": {}
                if result["outputTokens"] is None
                else {"tokens": result["outputTokens"]},
                "actualCostMicros": reserve_cost_micros(
                    result["inputTokens"],
                    result["outputTokens"],
                    profile["pricing"]["inputMicrosPerMillion"],
                    profile["pricing"]["outputMicrosPerMillion"],
                )
                if complete
                else None,
                "latencyMs": _elapsed(start),
            }
            async with self.pool.acquire() as connection:
                await write.update(
                    connection,
                    "school_assessment_provider_calls",
                    update,
                    {"id": call_id},
                )
            return result["output"]
        except Exception as error:
            not_sent = isinstance(error, InferenceRejected)
            failure: dict[str, Any] = {
                "state": "not_sent" if not_sent else "unknown",
                "errorCode": str(error)[:100],
                "latencyMs": _elapsed(start),
            }
            if not_sent:
                failure["actualCostMicros"] = 0
            async with self.pool.acquire() as connection:
                await write.update(
                    connection,
                    "school_assessment_provider_calls",
                    failure,
                    {"id": call_id},
                )
            raise

    async def _reserve(
        self,
        job: Mapping[str, Any],
        role: str,
        profile: Mapping[str, Any],
        profile_hash: str,
        request_hash: str,
        reservation: int,
    ) -> Any:
        policy = self.cfg["policy"]
        async with self.pool.acquire() as connection:
            async with connection.transaction():
                # A tenant lock serializes every worker's reservation, including
                # across different jobs.
                await connection.execute(
                    "SELECT pg_advisory_xact_lock(hashtext($1))",
                    f"assessment-budget:{job['school_id']}",
                )
                current = await connection.fetchrow(
                    JOB_LOCK, job["id"], job["school_id"]
                )
                if (
                    current is None
                    or current["lease_token"] != job["lease_token"]
                    or current["state"] != "running"
                    or current["lease_until"] is None
                    or current["lease_until"] < datetime.now(timezone.utc)
                ):
                    raise JobError("job_lease_lost")
                # No new model call once the class × subject is paused.
                await assert_pilot_active(connection, job)
                daily = await connection.fetchrow(DAILY, job["school_id"])
                if int(daily["total"]) + reservation > policy[
                    "dailyCostLimitMicros"
                ]:
                    raise JobError("daily_budget_exceeded")
                input_revision = str((job["data"] or {}).get("inputRevision") or 1)
                scope = await connection.fetchrow(
                    SCOPE,
                    job["school_id"],
                    job["submission_id"],
                    job["assessment_id"],
                    input_revision,
                )
                cap = (
                    policy["maxProviderCallsPerSubmissionRevision"]
                    if job["submission_id"]
                    else policy["maxProviderCallsPerTemplate"]
                )
                if (
                    int(scope["calls"]) >= cap
                    or int(scope["total"]) + reservation
                    > policy["maxCostMicrosPerSubmissionRevision"]
                ):
                    raise JobError("submission_budget_exceeded")
                attempts = await connection.fetchval(ATTEMPTS, job["id"])
                rows = await write.insert(
                    connection,
                    "school_assessment_provider_calls",
                    {
                        "schoolId": job["school_id"],
                        "jobId": job["id"],
                        "attemptNumber": int(attempts) + 1,
                        "profileHash": profile_hash,
                        "provider": profile["provider"],
                        "modelRequested": profile["model"],
                        "purpose": role,
                        "requestHash": request_hash,
                        "state": "reserved",
                        "reservedCostMicros": reservation,
                        "inputUsage": {},
                        "outputUsage": {},
                    },
                    returning=("id",),
                )
                return rows[0]["id"]


def _elapsed(start: float) -> int:
    return int((time.monotonic() - start) * 1000)
