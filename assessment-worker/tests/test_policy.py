"""Port of ``domain/assessment.policy.spec.ts`` (worker-used rules only).

``assertExamDocument``/``assertReviewPublishable``/``assertRevision`` stay on the
API side: ``processor.ts`` imports only ``hash``, ``scoreObjective`` and
``summarizeResults``.

Note the key casing: ``question`` is the camelCase template document, while
``answer`` is the snake_case revision dict the worker builds and reads — the same
shape ``external_text_worker`` consumes.
"""

from __future__ import annotations

import pytest

from assessment_worker.db.jobs import JobError
from assessment_worker.domain.policy import (
    normalize_score,
    score_objective,
    summarize_results,
)


def test_half_up_integer_scoring_without_per_criterion_rounding():
    assert normalize_score(7250, 10000) == 73
    assert normalize_score(250, 1000) == 25


@pytest.mark.parametrize(
    "earned,maximum", [(-1, 1), (2, 1), (0, 0), (1.5, 10), (1, 1000001)]
)
def test_normalize_score_rejects_invalid_units(earned, maximum):
    with pytest.raises(JobError) as error:
        normalize_score(earned, maximum)
    assert str(error.value) == "assessment_invalid_input"


def _answer(observation_state="readable", **content):
    return {"observation_state": observation_state, "content": content}


SINGLE_CHOICE = {
    "questionKey": "I.1",
    "kind": "single_choice",
    "text": "Tính 5 − 2?",
    "maxUnits": 250,
    "options": [{"id": "A", "text": "3"}, {"id": "B", "text": "7"}],
    "answerKey": "A",
}


def test_unrecognized_choice_is_ungraded_not_zero():
    assert score_objective(SINGLE_CHOICE, _answer(selectedOptionId="Z")) is None
    assert score_objective(SINGLE_CHOICE, _answer(selectedOptionId="A")) == 250
    assert score_objective(SINGLE_CHOICE, _answer(selectedOptionId="B")) == 0
    assert (
        score_objective(
            SINGLE_CHOICE,
            _answer(selectedOptionId="A", ambiguityCodes=["multiple_choices"]),
        )
        is None
    )


def test_unknown_observations_stay_ungraded():
    assert score_objective(SINGLE_CHOICE, _answer("not_found")) is None
    assert score_objective(SINGLE_CHOICE, _answer("unreadable")) is None
    assert score_objective(SINGLE_CHOICE, _answer("confirmed_blank")) == 0


TRUE_FALSE = {
    "questionKey": "I.13",
    "kind": "true_false_group",
    "text": "Đúng hay sai?",
    "maxUnits": 250,
    "statements": [{"id": "a", "text": "1"}, {"id": "b", "text": "2"}],
    "answerKey": {"a": True, "b": False},
    "scoringPolicy": {"kind": "units_per_correct", "unitsPerCorrect": 125},
}


def test_true_false_group_counts_units_per_correct():
    assert (
        score_objective(TRUE_FALSE, _answer(statements={"a": True, "b": False}))
        == 250
    )
    assert (
        score_objective(TRUE_FALSE, _answer(statements={"a": True, "b": True}))
        == 125
    )


def test_true_false_group_prefers_statement_values_then_the_content_itself():
    assert score_objective(TRUE_FALSE, _answer(values={"a": True, "b": False})) == 250
    assert score_objective(TRUE_FALSE, _answer(a=True, b=False)) == 250
    # A non-boolean observation is unreadable evidence, never a wrong answer.
    assert score_objective(TRUE_FALSE, _answer(statements={"a": True})) is None


def test_true_false_group_reads_the_count_map_policy():
    counted = {
        **TRUE_FALSE,
        "scoringPolicy": {
            "kind": "count_map",
            "unitsByCorrectCount": [0, 125, 250],
        },
    }
    assert (
        score_objective(counted, _answer(statements={"a": True, "b": False}))
        == 250
    )


def test_true_false_count_map_indexes_the_units_array_by_the_integer_count():
    # BUG-QT-08: exam 102 I.2 uses [0, 250, 1000] for 0/1/2 correct statements.
    three = {
        **TRUE_FALSE,
        "maxUnits": 375,
        "statements": [
            {"id": "a", "text": "1"},
            {"id": "b", "text": "2"},
            {"id": "c", "text": "3"},
        ],
        "answerKey": {"a": True, "b": False, "c": True},
        "scoringPolicy": {
            "kind": "count_map",
            "unitsByCorrectCount": [0, 125, 250, 375],
        },
    }
    zero = _answer(statements={"a": False, "b": True, "c": False})
    one = _answer(statements={"a": True, "b": True, "c": False})
    two = _answer(statements={"a": True, "b": False, "c": False})
    three_correct = _answer(statements={"a": True, "b": False, "c": True})
    assert score_objective(three, zero) == 0
    assert score_objective(three, one) == 125
    assert score_objective(three, two) == 250
    assert score_objective(three, three_correct) == 375

    exam_102 = {
        **TRUE_FALSE,
        "maxUnits": 1000,
        "scoringPolicy": {
            "kind": "count_map",
            "unitsByCorrectCount": [0, 250, 1000],
        },
    }
    assert score_objective(exam_102, zero) == 0
    assert score_objective(exam_102, one) == 250
    assert score_objective(exam_102, two) == 1000


def test_true_false_count_map_rejects_a_malformed_units_array():
    broken = {
        **TRUE_FALSE,
        "scoringPolicy": {"kind": "count_map", "unitsByCorrectCount": "nope"},
    }
    with pytest.raises(JobError):
        score_objective(broken, _answer(statements={"a": True, "b": False}))


def test_summarize_results_separates_ungraded_max_units():
    results = [
        {"earnedUnits": 250, "maxUnits": 250},
        {"earnedUnits": None, "maxUnits": 500},
        {"earnedUnits": 0, "maxUnits": 250},
    ]
    assert summarize_results(results, 1000) == {
        "earnedUnits": 250,
        "ungradedMaxUnits": 500,
    }


def test_summarize_results_requires_the_exact_maximum():
    with pytest.raises(JobError) as error:
        summarize_results([{"earnedUnits": 0, "maxUnits": 250}], 1000)
    assert str(error.value) == "assessment_invalid_input"


def test_summarize_results_validates_each_earned_value():
    with pytest.raises(JobError):
        summarize_results([{"earnedUnits": 300, "maxUnits": 250}], 250)


from assessment_worker.domain.policy import score_objective as _score  # noqa: E402

_TEXT = {"kind": "short_answer", "maxUnits": 1000, "acceptedAnswers": ["Hình chiếu đứng"], "matching": {"mode": "text"}}
_NUMBER = {"kind": "short_answer", "maxUnits": 1000, "acceptedAnswers": ["2,5"], "matching": {"mode": "number", "tolerance": 0.05}}


def _read(text, state="readable"):
    return {"observation_state": state, "content": {"text": text}}


def test_short_text_answer_ignores_case_spacing_and_full_stop_not_accents():
    assert _score(_TEXT, _read("  hình CHIẾU   đứng. ")) == 1000
    assert _score(_TEXT, _read("Hình chiếu bằng")) == 0


def test_short_text_misread_stays_ungraded_like_the_api():
    assert _score(_TEXT, _read("hinh chieu dung")) is None
    assert _score(_TEXT, _read("Hình chiếu đúng")) is None
    assert _score(_TEXT, _read("Hình chiêu đứng")) is None
    assert _score(_TEXT, _read("Hình chiếu đứngg")) is None
    short = {**_TEXT, "acceptedAnswers": ["ab"]}
    assert _score(short, _read("ac")) == 0


def test_short_number_ignores_non_ascii_digits():
    assert _score(_NUMBER, _read("٢,٥")) is None


def test_short_number_answer_matches_the_api_rules():
    assert _score(_NUMBER, _read("x = 2,52 cm")) == 1000
    assert _score(_NUMBER, _read("2.5")) == 1000
    assert _score(_NUMBER, _read("2,6")) == 0
    assert _score(_NUMBER, _read("")) is None
    assert _score(_NUMBER, _read("2,5 hoặc 3")) is None
    thousand = {**_NUMBER, "acceptedAnswers": ["1000"], "matching": {"mode": "number", "tolerance": 0}}
    assert _score(thousand, _read("1.000")) is None
    assert _score(_NUMBER, _read("", "unreadable")) is None
    assert _score(_NUMBER, _read("", "confirmed_blank")) == 0
