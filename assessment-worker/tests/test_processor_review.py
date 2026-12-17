"""Regrading another question must preserve unresolved warnings on reused scores."""

from contextlib import asynccontextmanager
from datetime import datetime, timezone

import pytest

from assessment_worker import processor as p


@pytest.mark.parametrize("case", [
    "open", "missing_flag", "teacher_unresolved", "resolved_teacher", "different_answer", "different_version",
    "different_policy", "fresh_high_confidence",
])
async def test_regrade_carries_warning_only_for_the_reused_unresolved_score(monkeypatch, tmp_path, case):
    question = {"questionKey": "II.1", "text": "Explain", "kind": "rubric_text", "maxUnits": 1000}
    choice = {"questionKey": "I.1", "text": "Choose", "kind": "single_choice", "maxUnits": 250,
              "options": [{"id": "A", "text": "Yes"}], "answerKey": "A"}
    questions = [question, choice]
    version = {"id": "v1", "exam_code": "102", "version_number": 1, "state": "approved",
               "document": {"questions": questions}, "draft_source": "official"}
    submission = {"id": "sub1", "school_id": "s1", "assessment_id": "a1", "deleted_at": None,
                  "input_revision": 1, "exam_version_id": "v1", "current_page_ids": ["page1"],
                  "current_answer_revision_ids": {"II.1": "answer1", "I.1": "answer2"},
                  "current_review_revision_id": None}
    assessment = {"id": "a1", "max_score_units": 1250, "archived_at": None}
    old_result = {"questionKey": "II.1", "earnedUnits": 1000, "maxUnits": 1000, "source": "ai",
                  "answerRevisionId": "answer1", "sourceRegionIds": ["r1"],
                  "externalTextPolicy": "pilot-v1", "criteria": [{"confidence": "low"}]}
    old_flag = p.flag("low_confidence", "II.1")
    if case in ("resolved_teacher", "teacher_unresolved"):
        old_result["source"] = "teacher"
        old_result["criteria"] = []
    if case == "resolved_teacher":
        old_flag["resolutionState"] = "resolved"
    if case == "different_answer":
        old_result["answerRevisionId"] = "older-answer"
    if case == "different_policy":
        old_result["externalTextPolicy"] = "old-policy"
    previous = {"id": "review1", "revision_number": 1,
                "exam_version_id": "old-version" if case == "different_version" else "v1",
                "effective_results": [old_result], "flags": [] if case == "missing_flag" else [old_flag]}
    page = {"id": "page1", "asset_id": "asset1", "source_page_number": 1, "analysis_revision": 1,
            "width_px": 100, "height_px": 100, "analysis_object_key": "private",
            "page_role": "mixed", "primary_polygon": [], "quality": {"privacyRevision": 1,
                "reader": {"examCode": "102", "questionFragments": [
                    {"questionKey": q["questionKey"], "text": q["text"],
                     **({"options": q["options"]} if "options" in q else {})} for q in questions]}}}
    saved_reviews = []

    class Connection:
        @asynccontextmanager
        async def transaction(self):
            yield

        async def fetchrow(self, sql, *args):
            if sql in (p.SUBMISSION, p.SUBMISSION_LOCK):
                return submission
            if sql in (p.ASSESSMENT, p.ASSESSMENT_LOCK):
                return assessment
            if sql == p.MANUAL_ONLY:
                return None
            if sql == p.VERSION:
                return version
            if sql == p.PREVIOUS_REVIEW:
                return previous
            if sql == p.PRESERVED:
                return {"id": args[0], "exam_version_id": "v1", "question_key": args[3],
                        "observation_state": "readable", "content": {"text": "Answer", "selectedOptionId": "A"},
                        "source_region_ids": ["r1"]}
            raise AssertionError(f"unexpected SQL: {sql}")

        async def fetch(self, sql, *args):
            if sql == p.ASSETS:
                return [{"id": "asset1", "state": "sealed", "sealed_key": "private",
                         "verified_mime": "image/jpeg"}]
            if sql == p.PAGES:
                return [page]
            if sql == p.REGIONS:
                return []
            raise AssertionError(f"unexpected SQL: {sql}")

    class Pool:
        @asynccontextmanager
        async def acquire(self):
            yield Connection()

    async def insert(conn, table, values, **kwargs):
        if table == "school_assessment_review_revisions":
            saved_reviews.append(values)
        return [{"id": "new-id"}]

    async def noop(*args, **kwargs):
        pass

    async def grade(*args):
        if case == "fresh_high_confidence":
            return [{"criterionId": "c1", "pointsUnits": 1000, "reason": "Correct",
                     "evidenceRegionIds": ["r1"], "confidence": "high"}]
        return None

    cfg = {"agents": {"image_reader": {"primaryProfileId": "reader"}},
           "profiles": {"reader": {}}, "execution": {"pauseBelowFreeDiskGiB": 0}}
    monkeypatch.setattr(p, "_routing", lambda job: cfg)
    monkeypatch.setattr(p, "check_workspace_admission", lambda *args: None)
    monkeypatch.setattr(p, "fenced", noop)
    monkeypatch.setattr(p, "external_text_policy", lambda _: "pilot-v1")
    monkeypatch.setattr(p, "grade_released_text", grade)
    monkeypatch.setattr(p.write, "insert", insert)
    monkeypatch.setattr(p.write, "update", noop)
    job = {"id": "j1", "school_id": "s1", "assessment_id": "a1", "submission_id": "sub1",
           "stage": "grade", "data": {"inputRevision": 1}, "routing_policy_hash": "hash",
           "created_at": datetime.now(timezone.utc)}
    await p.extract_or_grade(Pool(), None, tmp_path, job)
    review, = saved_reviews
    result = next(r for r in review["effectiveResults"] if r["questionKey"] == "II.1")
    warnings = [f for f in review["flags"] if f["questionKey"] == "II.1"]
    if case in ("open", "missing_flag", "teacher_unresolved"):
        assert result == old_result
        assert warnings == [old_flag]
    elif case in ("resolved_teacher", "fresh_high_confidence"):
        assert result["earnedUnits"] == 1000
        assert not any(f["code"] == "low_confidence" and f["resolutionState"] == "open" for f in warnings)
    else:
        assert result["earnedUnits"] is None
        assert [f["code"] for f in warnings] == ["insufficient_evidence"]
    assert review["effectiveResults"][1]["earnedUnits"] == 250
