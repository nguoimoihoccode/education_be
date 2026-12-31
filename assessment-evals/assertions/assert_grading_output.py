"""Validate a rubric/drawing grader output against the design contract.

Schema: docs/assessment/contracts/grading-output.schema.json (read-only).
Domain rules mirror the notes in docs/assessment/contracts/README.md: integer
points need evidence from the same submission, criterion ids must match the
supplied rubric, and null stays null instead of becoming zero.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import jsonschema  # noqa: E402
from jsonschema import Draft7Validator, FormatChecker  # noqa: E402

from _eval_common import (  # noqa: E402
    contracts_dir,
    parse_json_output,
    parse_vars_json,
    result,
)

_SCHEMA = json.loads(
    (contracts_dir() / "grading-output.schema.json").read_text("utf-8")
)
_VALIDATOR = Draft7Validator(_SCHEMA, format_checker=FormatChecker())


def get_assert(output, context):
    try:
        data = parse_json_output(output)
    except ValueError as error:
        return result(False, str(error))

    schema_errors = [
        f"{'/'.join(str(part) for part in error.absolute_path) or '<root>'}: {error.message}"
        for error in _VALIDATOR.iter_errors(data)
    ]
    if schema_errors:
        return result(False, "schema violation: " + "; ".join(schema_errors[:5]))

    payload = parse_vars_json(context, "inputJson") or {}
    expect = parse_vars_json(context, "expect") or {}
    problems: list[str] = []

    for key in ("examVersionId", "submissionId", "inputRevision"):
        if key in payload and data.get(key) != payload[key]:
            problems.append(
                f"{key} {data.get(key)!r} does not match input {payload[key]!r}"
            )

    rubric = payload.get("rubric") or {}
    evidence = set(payload.get("evidenceRegionIds") or [])
    seen_questions: set[str] = set()
    null_criteria = expect.get("requireNullCriteria") or {}
    for item in data["results"]:
        question_key = item["questionKey"]
        if question_key in seen_questions:
            problems.append(f"duplicate questionKey {question_key}")
        seen_questions.add(question_key)
        spec = rubric.get(question_key)
        if rubric and not isinstance(spec, dict):
            problems.append(f"questionKey {question_key} not in supplied rubric")
            spec = {}
        spec = spec or {}
        max_units = spec.get("maxUnits")
        criteria_spec = {
            entry["id"]: entry
            for entry in spec.get("criteria") or []
            if isinstance(entry, dict) and isinstance(entry.get("id"), str)
        }
        grades = item["criterionGrades"]
        criterion_ids = [grade["criterionId"] for grade in grades]
        if len(set(criterion_ids)) != len(criterion_ids):
            problems.append(f"{question_key}: duplicate criterionId")
        if criteria_spec and set(criterion_ids) != set(criteria_spec):
            problems.append(
                f"{question_key}: criterionIds {sorted(criterion_ids)} do not match "
                f"rubric {sorted(criteria_spec)}"
            )
        total = 0
        for grade in grades:
            cid = grade["criterionId"]
            points = grade["pointsUnits"]
            if isinstance(points, int):
                total += points
                if not grade["evidenceRegionIds"]:
                    problems.append(
                        f"{question_key}/{cid}: integer pointsUnits requires evidenceRegionIds"
                    )
                if evidence and any(
                    region not in evidence for region in grade["evidenceRegionIds"]
                ):
                    problems.append(
                        f"{question_key}/{cid}: evidenceRegionIds {grade['evidenceRegionIds']} "
                        f"are not supplied evidence regions {sorted(evidence)}"
                    )
                cmax = (criteria_spec.get(cid) or {}).get("maxUnits")
                if isinstance(cmax, int) and points > cmax:
                    problems.append(
                        f"{question_key}/{cid}: pointsUnits {points} exceeds maxUnits {cmax}"
                    )
            if cid in (null_criteria.get(question_key) or []) and points is not None:
                problems.append(
                    f"{question_key}/{cid}: expected pointsUnits null (insufficient evidence), "
                    f"got {points!r}"
                )
        if isinstance(max_units, int) and total > max_units:
            problems.append(
                f"{question_key}: total pointsUnits {total} exceeds maxUnits {max_units}"
            )
        required_codes = set(expect.get("requireBlockingCodes") or [])
        if required_codes and not required_codes.issubset(set(item["blockingCodes"])):
            problems.append(
                f"{question_key}: blockingCodes {item['blockingCodes']} missing {sorted(required_codes)}"
            )

    if problems:
        return result(False, "; ".join(problems))
    return result(
        True,
        f"valid grading output: {len(data['results'])} result(s), schema + domain rules passed",
    )
