"""Shared helpers for the assessment eval assertions.

Only the standard library and the repository's own dependencies are used, so
the assertions run with the same Python that runs the worker tests.
"""

from __future__ import annotations

import json
import re
import sys
import unicodedata
from pathlib import Path
from typing import Any

EVALS_DIR = Path(__file__).resolve().parents[1]
EDUCATION_BE = EVALS_DIR.parent


def add_worker_path() -> None:
    src = EDUCATION_BE / "assessment-worker" / "src"
    if str(src) not in sys.path:
        sys.path.insert(0, str(src))


def add_inference_path() -> None:
    src = EDUCATION_BE / "assessment-inference"
    if str(src) not in sys.path:
        sys.path.insert(0, str(src))


def contracts_dir() -> Path:
    return EDUCATION_BE / "docs" / "assessment" / "contracts"


def parse_json_output(output: Any) -> Any:
    """Parse a model output that must be one JSON document (code fences tolerated)."""
    if isinstance(output, (dict, list)):
        return output
    if not isinstance(output, str):
        raise ValueError(f"model output is not text: {type(output).__name__}")
    text = output.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        if text.endswith("```"):
            text = text[:-3].strip()
    try:
        return json.loads(text)
    except ValueError as error:
        raise ValueError(
            f"model output is not valid JSON: {error}; first 200 chars: {text[:200]!r}"
        ) from None


def result(passed: bool, reason: str, score: float | None = None) -> dict[str, Any]:
    return {
        "pass": bool(passed),
        "score": float(score if score is not None else (1.0 if passed else 0.0)),
        "reason": reason,
    }


def fold(text: str) -> str:
    normalized = unicodedata.normalize("NFKD", text).casefold().replace("đ", "d")
    return "".join(char for char in normalized if not unicodedata.combining(char))


def parse_vars_json(context: Any, key: str) -> Any:
    vars_ = (context or {}).get("vars") or {}
    value = vars_.get(key)
    if value is None or value == "":
        return None
    if isinstance(value, (dict, list)):
        return value
    return json.loads(value)
