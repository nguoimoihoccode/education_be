"""Port of ``runtime/private-layout.spec.ts``.

The page that reaches the model must have the background and every redaction
whited out, and an unreadable layout must stop the job instead of guessing.
"""

from __future__ import annotations

import io

import pytest
from PIL import Image

from assessment_worker.db.jobs import JobError
from assessment_worker.private_layout import (
    LAYOUT_INSTRUCTION,
    normalize_polygon,
    normalize_polygons,
    private_page,
)

SIZE = 80

LAYOUT = {
    "safeToRead": True,
    "primaryPolygon": [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]],
    "redactions": [[[0.3, 0.3], [0.5, 0.3], [0.5, 0.5], [0.3, 0.5]]],
}


def black_page() -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (SIZE, SIZE), "black").save(buffer, "JPEG")
    return buffer.getvalue()


def test_masks_background_and_redactions_before_the_reader_receives_the_page():
    result = private_page(
        {"bytes": black_page(), "width": SIZE, "height": SIZE}, LAYOUT
    )
    assert result["primary"] == LAYOUT["primaryPolygon"]
    with Image.open(io.BytesIO(result["bytes"])) as masked:
        assert masked.format == "JPEG"
        pixels = masked.convert("RGB").load()

    def value(x: int, y: int) -> int:
        return pixels[x, y][0]

    assert value(5, 5) > 230  # outside the main sheet
    assert value(32, 32) > 230  # inside a redaction
    assert value(50, 50) < 25  # the answer area survives


def test_refuses_an_unreadable_layout():
    with pytest.raises(JobError) as error:
        private_page(
            {"bytes": black_page(), "width": SIZE, "height": SIZE},
            {"safeToRead": False},
        )
    assert str(error.value) == "privacy_layout_review_required"


def test_a_confirmed_primary_polygon_overrides_the_model_layout():
    custom = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]
    result = private_page(
        {"bytes": black_page(), "width": SIZE, "height": SIZE}, LAYOUT, custom
    )
    assert result["primary"] == custom


def test_layout_prompt_requires_fraction_coordinates():
    assert "decimal fraction" in LAYOUT_INSTRUCTION
    assert "0-1000" in LAYOUT_INSTRUCTION


def test_normalized_polygons_pass_through_unchanged():
    shape = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]
    assert normalize_polygon(shape) == shape


def test_zero_to_thousand_layout_is_scaled_down_for_a_whole_layout():
    layout = {
        "safeToRead": True,
        "primaryPolygon": [[200, 200], [800, 200], [800, 800], [200, 800]],
        "redactions": [[[300, 300], [500, 300], [500, 500], [300, 500]]],
    }
    result = private_page(
        {"bytes": black_page(), "width": SIZE, "height": SIZE}, layout
    )
    assert result["primary"] == [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]
    with Image.open(io.BytesIO(result["bytes"])) as masked:
        pixels = masked.convert("RGB").load()
    assert pixels[5, 5][0] > 230  # outside the main sheet
    assert pixels[32, 32][0] > 230  # inside a redaction
    assert pixels[50, 50][0] < 25  # the answer area survives


def test_zero_to_hundred_percent_layout_is_scaled_by_100():
    shape = [[20, 20], [80, 20], [80, 80], [20, 80]]
    assert normalize_polygon(shape) == [
        [0.2, 0.2],
        [0.8, 0.2],
        [0.8, 0.8],
        [0.2, 0.8],
    ]


def test_layout_scale_applies_to_every_polygon_together():
    primary = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]]
    redaction = [[100, 100], [500, 100], [500, 500], [100, 500]]
    assert normalize_polygons([primary, redaction]) == [
        [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
        [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5], [0.1, 0.5]],
    ]


@pytest.mark.parametrize(
    "shape",
    [
        [[0, 0], [1, 0], [1, 1001]],
        [[0, 0], [-1, 0], [1, 1]],
        [[0, 0], [float("nan"), 0], [1, 1]],
        [[0, 0], [1, 0]],
        "not a polygon",
    ],
)
def test_rejects_polygons_that_cannot_be_normalized(shape):
    assert normalize_polygon(shape) is None


def test_rejects_a_layout_with_an_out_of_range_redaction():
    layout = {
        "safeToRead": True,
        "primaryPolygon": [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]],
        "redactions": [[[0, 0], [2000, 0], [2000, 2000]]],
    }
    with pytest.raises(JobError) as error:
        private_page(
            {"bytes": black_page(), "width": SIZE, "height": SIZE}, layout
        )
    assert str(error.value) == "privacy_layout_review_required"
