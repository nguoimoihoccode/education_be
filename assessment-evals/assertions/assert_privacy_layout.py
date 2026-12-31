"""Validate a privacy-layout model output with the worker's polygon rule."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _eval_common import add_worker_path, parse_json_output, result  # noqa: E402

add_worker_path()

from assessment_worker.private_layout import polygon  # noqa: E402

ALLOWED_KEYS = {"safeToRead", "primaryPolygon", "redactions"}


def get_assert(output, context):  # noqa: ARG001 - promptfoo contract
    try:
        data = parse_json_output(output)
    except ValueError as error:
        return result(False, str(error))
    if not isinstance(data, dict):
        return result(False, "privacy layout must be a JSON object")
    problems: list[str] = []
    if not isinstance(data.get("safeToRead"), bool):
        problems.append("safeToRead must be a boolean")
    if not polygon(data.get("primaryPolygon")):
        problems.append("primaryPolygon must be 3-8 normalized [x,y] vertices")
    redactions = data.get("redactions")
    if not isinstance(redactions, list):
        problems.append("redactions must be an array")
    elif len(redactions) > 30:
        problems.append(f"redactions has {len(redactions)} polygons (max 30)")
    elif not all(polygon(shape) for shape in redactions):
        problems.append("every redaction must be 3-8 normalized [x,y] vertices")
    extra = sorted(set(data) - ALLOWED_KEYS)
    if problems:
        return result(False, "; ".join(problems))
    note = f"valid privacy layout: safeToRead={data['safeToRead']}, redactions={len(redactions)}"
    if extra:
        note += f" (extra keys ignored by the worker: {extra})"
    return result(True, note)
