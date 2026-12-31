"""Port of ``runtime/exam-match.spec.ts``.

The rule this pins: printed wording and option order decide whether a version
matches a page, so a reordered option list is a conflict even when the wording
and exam code are identical.
"""

from __future__ import annotations

import pytest

from assessment_worker.exam_match import exam_evidence

TEMPLATE = {
    "examCode": "102",
    "maxScoreUnits": 250,
    "questions": [
        {
            "questionKey": "I.1",
            "kind": "single_choice",
            "text": "Tính 5 − 2?",
            "maxUnits": 250,
            "options": [{"id": "A", "text": "3"}, {"id": "B", "text": "7"}],
        }
    ],
}

FULL = {
    "questionKey": "I.1",
    "text": "Tính 5 - 2",
    "options": TEMPLATE["questions"][0]["options"],
}


def test_matches_printed_questions_and_options_while_retaining_math_signs():
    assert exam_evidence(TEMPLATE, [FULL]) == "match"
    assert exam_evidence(TEMPLATE, [{**FULL, "text": "Tính 5 + 2?"}]) == "conflict"
    assert (
        exam_evidence(TEMPLATE, [{**FULL, "text": "Khổ giấy A4 là bao nhiêu?"}])
        == "conflict"
    )


def test_distinguishes_superscripts_from_an_ordinary_digit():
    exponential = {
        **TEMPLATE,
        "questions": [{**TEMPLATE["questions"][0], "text": "Tính 2²"}],
    }
    assert (
        exam_evidence(exponential, [{**FULL, "text": "Tính 2^{2}"}]) == "match"
    )
    assert exam_evidence(exponential, [{**FULL, "text": "Tính 22"}]) == "conflict"


def test_rejects_reordered_options():
    assert (
        exam_evidence(
            TEMPLATE,
            [
                {
                    **FULL,
                    "options": [{"id": "A", "text": "7"}, {"id": "B", "text": "3"}],
                }
            ],
        )
        == "conflict"
    )


def test_distinguishes_missing_evidence_from_contradictory_evidence():
    assert exam_evidence(TEMPLATE, []) == "incomplete"
    assert (
        exam_evidence(TEMPLATE, [{"questionKey": "I.1", "text": FULL["text"]}])
        == "incomplete"
    )
    assert (
        exam_evidence(TEMPLATE, [{**FULL, "options": [{"id": "A", "text": "7"}]}])
        == "conflict"
    )


@pytest.mark.parametrize("kind,observed,forms", [
    ("rubric_text", "rubric_table", ["text", "table"]),
    ("rubric_table", "rubric_text", ["text", "table"]),
])
def test_matches_allowed_text_and_table_forms_without_relaxing_printed_text(kind, observed, forms):
    question = {"questionKey": "II.1", "kind": kind,
                "text": "So sánh kim loại đen và kim loại màu?",
                "acceptedAnswerForms": forms}
    template = {"questions": [question]}
    fragment = {"questionKey": "II.1", "kind": observed, "text": question["text"]}
    assert exam_evidence(template, [fragment]) == "match"
    assert exam_evidence(template, [{**fragment, "text": "So sánh nhựa và cao su?"}]) == "conflict"
    assert exam_evidence(template, [{"questionKey": "II.1", "kind": observed}]) == "incomplete"


@pytest.mark.parametrize("kind,forms", [
    ("rubric_text", ["text"]), ("rubric_text", None),
    ("rubric_drawing", ["text", "table", "drawing"]),
    ("single_choice", ["text", "table"]),
])
def test_does_not_treat_other_question_types_or_disallowed_forms_as_equivalent(kind, forms):
    question = {"questionKey": "II.1", "kind": kind, "text": "Q"}
    if forms is not None:
        question["acceptedAnswerForms"] = forms
    assert exam_evidence({"questions": [question]}, [
        {"questionKey": "II.1", "kind": "rubric_table", "text": "Q"}
    ]) == "conflict"


@pytest.mark.parametrize("alias", [
    "true_false", "truefalse", "TF", "true-false", "true_false_question",
])
def test_reader_true_false_aliases_match_a_true_false_group(alias):
    template = {
        "questions": [
            {
                "questionKey": "I.2",
                "kind": "true_false_group",
                "text": "Nhận xét các ý sau",
                "statements": [
                    {"id": "a", "text": "A đúng."},
                    {"id": "b", "text": "B đúng."},
                ],
            }
        ]
    }
    fragment = {
        "questionKey": "I.2",
        "kind": alias,
        "text": "Nhận xét các ý sau",
        "statements": [
            {"id": "a", "text": "A đúng."},
            {"id": "b", "text": "B đúng."},
        ],
    }
    assert exam_evidence(template, [fragment]) == "match"


@pytest.mark.parametrize("alias", ["written", "written_answer", "essay", "text", "long_answer"])
def test_reader_written_aliases_match_a_rubric_text_question(alias):
    template = {
        "questions": [
            {
                "questionKey": "II.1",
                "kind": "rubric_text",
                "text": "Nêu công dụng của bộ truyền động đai.",
            }
        ]
    }
    fragment = {
        "questionKey": "II.1",
        "kind": alias,
        "text": "Nêu công dụng của bộ truyền động đai.",
    }
    assert exam_evidence(template, [fragment]) == "match"


def test_an_unknown_reader_kind_still_conflicts():
    template = {
        "questions": [
            {"questionKey": "I.1", "kind": "single_choice", "text": "Chọn đáp án"}
        ]
    }
    fragment = {"questionKey": "I.1", "kind": "banana", "text": "Chọn đáp án"}
    assert exam_evidence(template, [fragment]) == "conflict"


def test_written_alias_does_not_match_a_drawing_question():
    template = {
        "questions": [
            {"questionKey": "II.2", "kind": "rubric_drawing", "text": "Vẽ sơ đồ"}
        ]
    }
    fragment = {"questionKey": "II.2", "kind": "written", "text": "Vẽ sơ đồ"}
    assert exam_evidence(template, [fragment]) == "conflict"


def test_matches_a_real_reader_fragment_set_with_case_and_kind_aliases():
    """Exact reader output from the live production run 4b71452c (BUG-QT-05)."""
    template = {
        "examCode": "102",
        "maxScoreUnits": 2250,
        "questions": [
            {
                "questionKey": "I.1",
                "kind": "single_choice",
                "text": "Tỉ số truyền được kí hiệu là:",
                "maxUnits": 250,
                "options": [
                    {"id": "A", "text": "i = n1/n2"},
                    {"id": "B", "text": "i = 2"},
                ],
            },
            {
                "questionKey": "I.2",
                "kind": "true_false_group",
                "text": "Nhận xét các ý sau:",
                "maxUnits": 1000,
                "statements": [
                    {"id": "a", "text": "A đúng."},
                    {"id": "b", "text": "B đúng."},
                ],
            },
            {
                "questionKey": "II.1",
                "kind": "rubric_text",
                "text": "Nêu công dụng.",
                "maxUnits": 1000,
            },
        ],
    }
    fragments = [
        {
            "questionKey": "I.1",
            "kind": "multiple_choice",
            "text": "Tỉ số truyền được kí hiệu là:",
            "options": [
                {"id": "a", "text": "i = n1/n2"},
                {"id": "b", "text": "i = 2"},
            ],
        },
        {
            "questionKey": "I.2",
            "kind": "true_false",
            "text": "Nhận xét các ý sau:",
            "statements": [
                {"id": "A", "text": "A đúng."},
                {"id": "B", "text": "B đúng."},
            ],
        },
        {
            "questionKey": "II.1",
            "kind": "short_answer",
            "text": "Nêu công dụng.",
        },
    ]
    assert exam_evidence(template, fragments) == "match"


def test_short_answer_template_still_requires_short_answer():
    template = {
        "questions": [
            {"questionKey": "I.3", "kind": "short_answer", "text": "Số 5"}
        ]
    }
    assert (
        exam_evidence(
            template,
            [{"questionKey": "I.3", "kind": "short_answer", "text": "Số 5"}],
        )
        == "match"
    )
    assert (
        exam_evidence(
            template, [{"questionKey": "I.3", "kind": "written", "text": "Số 5"}]
        )
        == "conflict"
    )
