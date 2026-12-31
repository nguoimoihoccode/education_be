"""Printed-question matching, ported from ``runtime/exam-match.ts``.

``examEvidence`` decides whether a reader fragment agrees with an exam version
document: ``match`` (every question reproduced), ``incomplete`` (missing or
unreadable evidence) or ``conflict`` (contradictory evidence). The distinction
is what turns into ``exam_version_confirmation_required`` versus
``exam_code_conflict``, so the normalisation below is behaviour, not cosmetics.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any

Evidence = str

_SUPERSCRIPT = re.compile(r"[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+")
_FRACTION = re.compile(r"\\frac\{([^{}]+)\}\{([^{}]+)\}")
_LATEX_SIZE = re.compile(r"\\(?:left|right)\b")
_SUBSCRIPT = re.compile(r"_(?:\{([a-z0-9]+)\}|([a-z0-9]))")
_MINUS = re.compile(r"[−–]")
_BRACED_EXPONENT = re.compile(r"\^\{([+-]?\d+)\}")
_SPACE = re.compile(r"\s+")
_MULTIPLICATION = re.compile(r"(?<=\d)[×x](?=\d)")
_TRAILING_PUNCTUATION = re.compile(r"[.?:]+$")

# Reader fragment kinds are free text from the vision model; BUG-QT-05 showed it
# answering ``true_false``/``written`` while the exam template schema uses
# ``true_false_group``/``rubric_text``. Aliases map onto the template kinds
# before comparison; unknown kinds still conflict.
_KIND_ALIASES = {
    "single_choice": "single_choice",
    "multiple_choice": "single_choice",
    "multiple_choice_question": "single_choice",
    "mcq": "single_choice",
    "choice": "single_choice",
    "true_false": "true_false_group",
    "truefalse": "true_false_group",
    "true_false_group": "true_false_group",
    "true_false_set": "true_false_group",
    "true_false_question": "true_false_group",
    "tf": "true_false_group",
    "tf_group": "true_false_group",
    "short_answer": "short_answer",
    "shortanswer": "short_answer",
    "short": "short_answer",
    "fill_blank": "short_answer",
    "fill_in_blank": "short_answer",
    "rubric_text": "rubric_text",
    "written": "rubric_text",
    "written_answer": "rubric_text",
    "essay": "rubric_text",
    "essay_text": "rubric_text",
    "text": "rubric_text",
    "free_text": "rubric_text",
    "long_answer": "rubric_text",
    "text_answer": "rubric_text",
    "rubric_table": "rubric_table",
    "table": "rubric_table",
    "table_answer": "rubric_table",
    "rubric_drawing": "rubric_drawing",
    "drawing": "rubric_drawing",
    "drawing_answer": "rubric_drawing",
    "draw": "rubric_drawing",
    "diagram": "rubric_drawing",
}


def normalize_fragment_kind(kind: Any) -> Any:
    """Map a reader ``questionFragments[].kind`` onto the template kind.

    Non-strings are returned unchanged (the caller skips the comparison);
    unknown strings are returned unchanged so they still conflict.
    """
    if not isinstance(kind, str):
        return kind
    key = re.sub(r"[\s-]+", "_", kind.strip().lower())
    return _KIND_ALIASES.get(key, kind)


def printed_text(value: str) -> str:
    text = _SUPERSCRIPT.sub(
        lambda match: "^" + unicodedata.normalize("NFKC", match.group(0)),
        value,
    )
    text = unicodedata.normalize("NFKC", text).lower()
    text = _FRACTION.sub(r"(\1)/(\2)", text)
    text = _LATEX_SIZE.sub("", text)
    text = _SUBSCRIPT.sub(
        lambda match: (match.group(1) or "") + (match.group(2) or ""), text
    )
    text = _MINUS.sub("-", text)
    text = _BRACED_EXPONENT.sub(r"^\1", text)
    text = _SPACE.sub("", text)
    text = _MULTIPLICATION.sub("*", text)
    return _TRAILING_PUNCTUATION.sub("", text)


def _entry_id(value: Any) -> str | None:
    """Case-insensitive id key: the reader returns "a"/"b" for template "A"/"B"."""
    return value.strip().casefold() if isinstance(value, str) else None


def _entries_match(expected: Any, observed: Any) -> Evidence:
    if not isinstance(expected, list):
        return "match"
    if not isinstance(observed, list):
        return "incomplete"
    previous_index = -1
    incomplete = len(observed) < len(expected)
    for entry in observed:
        if not isinstance(entry, dict):
            return "conflict"
        entry_id = _entry_id(entry.get("id"))
        if entry_id is None:
            return "conflict"
        index = next(
            (
                position
                for position, value in enumerate(expected)
                if isinstance(value, dict)
                and _entry_id(value.get("id")) == entry_id
            ),
            -1,
        )
        if index <= previous_index:
            return "conflict"
        previous_index = index
        original = expected[index]
        text = entry.get("text")
        if not isinstance(text, str) or not text.strip():
            incomplete = True
        elif printed_text(str(original.get("text") or "")) != printed_text(text):
            return "conflict"
    return "incomplete" if incomplete else "match"


def exam_evidence(
    template: dict[str, Any],
    fragments: list[dict[str, Any]],
) -> Evidence:
    questions = {
        question["questionKey"]: question
        for question in template.get("questions") or []
    }
    matched: set[str] = set()
    for fragment in fragments:
        key = fragment.get("questionKey")
        question = questions.get(key) if isinstance(key, str) else None
        if question is None:
            return "conflict"
        kind = normalize_fragment_kind(fragment.get("kind"))
        question_kind = question.get("kind")
        # The reader classifies some written explanations as short_answer even
        # when the template says rubric_text/rubric_table (BUG-QT-05); the
        # template kind stays authoritative for scoring. A short_answer
        # template question still requires short_answer.
        if kind == "short_answer" and question_kind in (
            "rubric_text",
            "rubric_table",
        ):
            kind = "rubric_text"
        if isinstance(kind, str) and kind != question_kind:
            # The approved rubric determines which response forms are allowed;
            # a reader's table/text classification is not an exam difference.
            text_table = {"rubric_text", "rubric_table"}
            form = "table" if kind == "rubric_table" else "text"
            forms = question.get("acceptedAnswerForms")
            if not (
                kind in text_table
                and question.get("kind") in text_table
                and isinstance(forms, list)
                and form in forms
            ):
                return "conflict"
        text = (
            printed_text(fragment["text"])
            if isinstance(fragment.get("text"), str)
            else ""
        )
        if text and text != printed_text(str(question.get("text") or "")):
            return "conflict"
        options = _entries_match(question.get("options"), fragment.get("options"))
        statements = _entries_match(
            question.get("statements"), fragment.get("statements")
        )
        if options == "conflict" or statements == "conflict":
            return "conflict"
        if text and options == "match" and statements == "match":
            matched.add(key)  # type: ignore[arg-type]
    return (
        "match"
        if len(matched) == len(questions) and questions
        else "incomplete"
    )
