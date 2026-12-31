"""Validate a page-reader model output with the real worker validator.

`assessment_worker.extraction.validate_page_read` is the same function the
worker runs before persisting a page read, so this assertion cannot drift from
production: schema, unique regionKey and region-within-primary-polygon are all
enforced there.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _eval_common import add_worker_path, parse_json_output, result  # noqa: E402

add_worker_path()

from assessment_worker.extraction import validate_page_read  # noqa: E402


def get_assert(output, context):  # noqa: ARG001 - promptfoo contract
    try:
        page = parse_json_output(output)
    except ValueError as error:
        return result(False, str(error))
    try:
        validate_page_read(page)
    except Exception as error:  # JobError carries the worker's error code
        return result(False, f"validate_page_read rejected the output: {error}")
    roles: dict[str, int] = {}
    for region in page["regions"]:
        roles[region["role"]] = roles.get(region["role"], 0) + 1
    return result(
        True,
        f"valid page read: pageRole={page['pageRole']}, examCode={page['examCode']}, "
        f"questionFragments={len(page['questionFragments'])}, regions={roles}",
    )
