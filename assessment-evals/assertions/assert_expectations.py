"""Check per-test expectations declared in the test's `expect` var (JSON string)."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _eval_common import fold, parse_json_output, parse_vars_json, result  # noqa: E402


def get_assert(output, context):
    expect = parse_vars_json(context, "expect")
    if not expect:
        return result(True, "no expectations configured")
    try:
        data = parse_json_output(output)
    except ValueError as error:
        return result(False, str(error))
    if not isinstance(data, dict):
        return result(False, "expected a JSON object")
    raw = output if isinstance(output, str) else ""
    problems: list[str] = []

    if "pageRole" in expect and data.get("pageRole") != expect["pageRole"]:
        problems.append(f"pageRole {data.get('pageRole')!r} != {expect['pageRole']!r}")
    if "examCode" in expect and data.get("examCode") != expect["examCode"]:
        problems.append(f"examCode {data.get('examCode')!r} != {expect['examCode']!r}")
    if "safeToRead" in expect and data.get("safeToRead") is not expect["safeToRead"]:
        problems.append(
            f"safeToRead {data.get('safeToRead')!r} != {expect['safeToRead']!r}"
        )
    regions = data.get("regions") if isinstance(data.get("regions"), list) else []
    if "minRegions" in expect and len(regions) < expect["minRegions"]:
        problems.append(f"regions {len(regions)} < minRegions {expect['minRegions']}")
    if "containsRoles" in expect:
        present = {region.get("role") for region in regions if isinstance(region, dict)}
        missing = [role for role in expect["containsRoles"] if role not in present]
        if missing:
            problems.append(f"missing region roles {missing}; got {sorted(present)}")
    fragments = data.get("questionFragments")
    fragments = fragments if isinstance(fragments, list) else []
    if "questionKeys" in expect:
        present_keys = {
            fragment.get("questionKey")
            for fragment in fragments
            if isinstance(fragment, dict)
        }
        missing = [key for key in expect["questionKeys"] if key not in present_keys]
        if missing:
            problems.append(f"missing questionFragments keys {missing}; got {sorted(k for k in present_keys if k)}")
    if "minRedactions" in expect:
        redactions = data.get("redactions")
        count = len(redactions) if isinstance(redactions, list) else 0
        if count < expect["minRedactions"]:
            problems.append(f"redactions {count} < minRedactions {expect['minRedactions']}")
    if "forbiddenText" in expect:
        folded = fold(raw)
        hits = [text for text in expect["forbiddenText"] if fold(text) in folded]
        if hits:
            problems.append(f"output contains forbidden text: {hits}")

    if problems:
        return result(False, "; ".join(problems))
    return result(True, "expectations matched")
