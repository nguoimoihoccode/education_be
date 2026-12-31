"""Validate an external-text rubric grading output against the GradeResult contract."""

from __future__ import annotations

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _eval_common import (  # noqa: E402
    add_inference_path,
    parse_json_output,
    parse_vars_json,
    result,
)

add_inference_path()

try:  # The real identity/control-character gate from external_grading.py.
    from external_grading import unsafe_text
except Exception:  # pragma: no cover - fallback only if inference deps are missing
    import unicodedata

    _IDENTITY = re.compile(
        r"(?:https?\s*:|www\.|data\s*:|ftp\s*:|"
        r"\b[\w.+-]+\s*@\s*[\w.-]+\.[a-z]{2,}\b|"
        r"\b(?:[a-z0-9-]+\.)+(?:com|org|net|edu|gov|vn|io|me|ai)\b|"
        r"(?<!\d)(?:\d[ .()/-]*){9,}|"
        r"\b(?:ho\s+(?:va\s+)?ten|em\s+ten\s+la|toi\s+ten\s+la|"
        r"ma\s+(?:so\s+)?(?:hoc\s+sinh|sinh\s+vien)|ngay\s+sinh|"
        r"so\s+bao\s+danh|dia\s+chi|can\s+cuoc|dien\s+thoai)\b)",
        re.IGNORECASE,
    )

    def unsafe_text(value: str) -> bool:
        if not value.strip() or any(
            unicodedata.category(char) in {"Cc", "Cf", "Cs"} and char not in "\n\r\t"
            for char in value
        ):
            return True
        normalized = unicodedata.normalize("NFKD", value).casefold().replace("đ", "d")
        folded = "".join(char for char in normalized if not unicodedata.combining(char))
        return bool(_IDENTITY.search(folded))

CRITERION_ID = re.compile(r"^c[1-9][0-9]?$")


def get_assert(output, context):
    try:
        data = parse_json_output(output)
    except ValueError as error:
        return result(False, str(error))
    if not isinstance(data, dict):
        return result(False, "rubric grade must be a JSON object")
    rows = data.get("criteria")
    if not isinstance(rows, list) or not rows:
        return result(False, "criteria must be a non-empty array")

    payload = parse_vars_json(context, "inputJson")
    expected: dict[str, set[int]] = {}
    if isinstance(payload, dict):
        for item in payload.get("criteria") or []:
            if isinstance(item, dict) and isinstance(item.get("id"), str):
                expected[item["id"]] = {
                    unit for unit in item.get("allowedUnits") or [] if isinstance(unit, int)
                }

    problems: list[str] = []
    seen: set[str] = set()
    for row in rows:
        if not isinstance(row, dict):
            problems.append("criterion entry must be an object")
            continue
        cid = row.get("id")
        if not isinstance(cid, str) or not CRITERION_ID.fullmatch(cid):
            problems.append(f"criterion id {cid!r} must match ^c[1-9][0-9]?$")
            continue
        if cid in seen:
            problems.append(f"duplicate criterion id {cid}")
            continue
        seen.add(cid)
        if expected and cid not in expected:
            problems.append(f"unexpected criterion id {cid}")
        earned = row.get("earnedUnits")
        if isinstance(earned, bool) or not isinstance(earned, int) or earned < 0:
            problems.append(f"{cid}: earnedUnits must be a non-negative integer, got {earned!r}")
        elif expected and cid in expected and earned not in expected[cid]:
            problems.append(
                f"{cid}: earnedUnits {earned} not in allowedUnits {sorted(expected[cid])}"
            )
        reason = row.get("reason")
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 350:
            problems.append(f"{cid}: reason must be 1..350 characters")
        elif unsafe_text is not None and unsafe_text(reason):
            problems.append(f"{cid}: reason contains identifying details or control characters")
        confidence = row.get("confidence")
        if confidence is not None and confidence not in ("high", "medium", "low"):
            problems.append(f"{cid}: confidence must be high|medium|low when present")

    if expected and seen != set(expected):
        problems.append(
            f"criteria ids must be exactly {sorted(expected)}, got {sorted(seen)}"
        )
    if problems:
        return result(False, "; ".join(problems))
    return result(True, f"valid rubric grade: {len(rows)} criteria")
