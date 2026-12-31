"""Offline self-test for the assessment eval harness (no model calls).

Checks:
1. prompt files are byte-for-byte the production instructions (no prompt drift);
2. every python assertion accepts valid fixtures and rejects invalid fixtures;
3. promptfoo YAML configs and test files parse and reference existing files.

Run from this directory:  python3 selftest.py
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
EDUCATION_BE = HERE.parent
FIXTURES = HERE / "fixtures" / "selftest"

sys.path.insert(0, str(HERE / "assertions"))
sys.path.insert(0, str(EDUCATION_BE / "assessment-worker" / "src"))
sys.path.insert(0, str(EDUCATION_BE / "assessment-inference"))

from assessment_worker.extraction import READER_INSTRUCTION  # noqa: E402
from assessment_worker.private_layout import LAYOUT_INSTRUCTION  # noqa: E402
from external_grading import INSTRUCTION as EXTERNAL_TEXT_INSTRUCTION  # noqa: E402

failures: list[str] = []
checks = 0


def check(condition: bool, message: str) -> None:
    global checks
    checks += 1
    if not condition:
        failures.append(message)
        print(f"FAIL: {message}")


def load_module(name: str):
    spec = importlib.util.spec_from_file_location(name, HERE / "assertions" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def fixture(name: str) -> str:
    return (FIXTURES / name).read_text(encoding="utf-8")


def test_vars(file_name: str, index: int = 0) -> dict:
    tests = yaml.safe_load((HERE / "tests" / file_name).read_text(encoding="utf-8"))
    return tests[index]["vars"]


def expect_pass(module, output: str, context: dict, label: str) -> None:
    verdict = module.get_assert(output, context)
    check(verdict.get("pass") is True, f"{label}: expected pass, got {verdict.get('reason')}")


def expect_fail(module, output: str, context: dict, label: str) -> None:
    verdict = module.get_assert(output, context)
    check(verdict.get("pass") is False, f"{label}: expected fail, got pass ({verdict.get('reason')})")


def main() -> int:
    # 1. Prompt parity (verbatim instructions).
    page_reader = json.loads((HERE / "prompts" / "page_reader.json").read_text("utf-8"))
    privacy = json.loads((HERE / "prompts" / "privacy_layout.json").read_text("utf-8"))
    rubric = json.loads((HERE / "prompts" / "rubric_text.json").read_text("utf-8"))
    check(page_reader[0]["content"] == READER_INSTRUCTION, "page_reader prompt drifted from READER_INSTRUCTION")
    check(privacy[0]["content"] == LAYOUT_INSTRUCTION, "privacy_layout prompt drifted from LAYOUT_INSTRUCTION")
    check(rubric[0]["content"] == EXTERNAL_TEXT_INSTRUCTION, "rubric_text prompt drifted from external_grading.INSTRUCTION")

    # 2. Page-reader assertions (use the worker's own validate_page_read).
    page = load_module("assert_page_read")
    expectations = load_module("assert_expectations")
    ctx = {"vars": test_vars("page-reader.yaml")}
    expect_pass(page, fixture("page_read_valid.json"), ctx, "page_read_valid")
    expect_fail(page, fixture("page_read_invalid_schema.json"), ctx, "page_read_invalid_schema")
    expect_fail(page, fixture("page_read_outside_primary.json"), ctx, "page_read_outside_primary")
    expect_fail(page, "not json at all", ctx, "page_read_non_json")
    expect_pass(page, "```json\n" + fixture("page_read_valid.json") + "\n```", ctx, "page_read_fenced")
    expect_pass(expectations, fixture("page_read_valid.json"), ctx, "expectations_page_read_pass")
    leaked = json.loads(fixture("page_read_valid.json"))
    leaked["regions"][0]["text"] = "NGUYEN VAN A"
    expect_fail(expectations, json.dumps(leaked, ensure_ascii=False), ctx, "expectations_forbidden_text")

    # 3. Privacy-layout assertions.
    layout = load_module("assert_privacy_layout")
    layout_ctx = {"vars": test_vars("privacy-layout.yaml")}
    expect_pass(layout, fixture("privacy_layout_valid.json"), layout_ctx, "privacy_layout_valid")
    expect_fail(layout, fixture("privacy_layout_invalid.json"), layout_ctx, "privacy_layout_invalid")

    # 4. Rubric-text assertions (allowedUnits + identity gate from external_grading).
    rubric_mod = load_module("assert_rubric_text")
    rubric_ctx = {"vars": test_vars("rubric-text.yaml")}
    expect_pass(rubric_mod, fixture("rubric_text_valid.json"), rubric_ctx, "rubric_text_valid")
    expect_fail(rubric_mod, fixture("rubric_text_invalid_units.json"), rubric_ctx, "rubric_text_invalid_units")
    expect_fail(rubric_mod, fixture("rubric_text_invalid_identity.json"), rubric_ctx, "rubric_text_invalid_identity")

    # 5. Grading-output assertions (JSON Schema + domain rules).
    grading = load_module("assert_grading_output")
    grading_ctx = {"vars": test_vars("grading-output.yaml")}
    expect_pass(grading, fixture("grading_output_valid.json"), grading_ctx, "grading_output_valid")
    expect_fail(grading, fixture("grading_output_invalid_evidence.json"), grading_ctx, "grading_output_invalid_evidence")
    expect_fail(grading, fixture("grading_output_invalid_criterion.json"), grading_ctx, "grading_output_invalid_criterion")

    # 6. promptfoo configs parse and every file:// reference exists.
    configs = sorted(HERE.glob("promptfooconfig*.yaml"))
    check(len(configs) == 4, f"expected 4 promptfooconfig*.yaml, found {len(configs)}")
    for config_path in configs:
        config = yaml.safe_load(config_path.read_text("utf-8"))
        check(isinstance(config.get("providers"), list) and config["providers"], f"{config_path.name}: providers missing")
        refs: list[str] = []
        for prompt in config.get("prompts") or []:
            refs.append(prompt)
        for test in config.get("tests") or []:
            refs.append(test)
        for ref in refs:
            if isinstance(ref, str) and ref.startswith("file://"):
                target = HERE / ref[len("file://"):]
                check(target.exists(), f"{config_path.name}: missing referenced file {target}")
                if target.suffix in (".yaml", ".yml"):
                    cases = yaml.safe_load(target.read_text("utf-8"))
                    check(isinstance(cases, list) and cases, f"{target.name}: no test cases")
                    for case in cases:
                        for assertion in case.get("assert") or []:
                            value = assertion.get("value", "")
                            if assertion.get("type") == "python":
                                # promptfoo 0.118 inlines file:// assertion files, so
                                # tests use a small inline loader; verify its module.
                                import re as _re
                                match = _re.search(r"from (\w+) import get_assert", value)
                                check(bool(match), f"{target.name}: python assertion has no loader import")
                                if match:
                                    check((HERE / "assertions" / f"{match.group(1)}.py").exists(),
                                          f"{target.name}: missing assertion module {match.group(1)}")
                            elif value.startswith("file://"):
                                check((HERE / value[len("file://"):]).exists(),
                                      f"{target.name}: missing assertion file {value}")
                        image = (case.get("vars") or {}).get("image")
                        if image:
                            check((HERE / image[len("file://"):]).exists(),
                                  f"{target.name}: missing image fixture {image}")
    check((HERE / "prompts" / "grading_output.json").exists(), "grading_output prompt missing")
    check((EDUCATION_BE / "docs" / "assessment" / "contracts" / "grading-output.schema.json").exists(),
          "grading-output schema missing")

    print(f"\n{checks - len(failures)}/{checks} checks passed")
    if failures:
        print(f"{len(failures)} FAILED:")
        for failure in failures:
            print(" -", failure)
        return 1
    print("selftest OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
