# OCR / layout feasibility on the current VPS

## Measured host limits (2026-12-31)

- VPS: 1.9 GiB RAM total, ~1.3 GiB used (~600 MiB available), ~720 MiB of 1.9 GiB swap in use, 2 vCPU, 15 GiB disk free.
- `assessment-inference`: `mem_limit 512m`, `cpus 0.50`, image `python:3.11-slim` with fastapi/httpx/uvicorn + LiteLLM in-process Router (the sidecar notes the LiteLLM import alone costs ~230 MB RSS); currently ~44 MiB idle before model calls.
- `assessment-worker`: `mem_limit 2g`, `cpus 1.0`, image ~394 MB (Pillow, reportlab, openpyxl, poppler-utils); currently ~49 MiB idle.
- `assessment-inference` is the only container with internet egress (`assessment-inference-egress`); the worker is internal-only.

## What the pipeline does today

1. `preparation.py` (Pillow + poppler): EXIF rotate, flatten onto white, resize into a 2048 px box, JPEG q85; ≤30 pages, ≤40 MP, 30 s subprocess kill.
2. Per page: model call `privacy_layout` with the **full unmasked page image** (`LAYOUT_INSTRUCTION`) → `private_page()` whites out everything outside the confirmed `primaryPolygon` and every redaction polygon → model call `image_reader` on the masked JPEG (`READER_INSTRUCTION`) → `validate_page_read()`.

There is no local OCR or computer-vision step beyond rendering/masking.

## Can PaddleOCR / Surya / OMRChecker run here?

| Candidate | Footprint | Verdict on this VPS |
|---|---|---|
| **PaddleOCR** (Apache-2.0) | paddlepaddle CPU wheel ≈ 500 MB+, model weights tens–hundreds of MB, typical page inference RSS ≈ 0.7–1.5 GB, 3–10 s/page on 2 vCPU | **No** — does not fit the 512m inference container; would blow the 2g worker budget and add ~1 GB to the image; worker has no egress so weights must be baked in at build time. Only viable as a separate service on a larger host (≥4 GB RAM) or GPU. |
| **Surya** (Apache-2.0) | PyTorch dependency ≈ 0.8–2 GB, weights hundreds of MB–1 GB, CPU inference 10–30 s/page | **No** — far beyond RAM/CPU/image budget. |
| **OMRChecker** (MIT) | OpenCV-based, ~50 MB deps, ~100–200 MB RSS | **Technically yes, but only for standardized bubble answer sheets** (fixed template JSON + perspective warp + threshold). The current input is mixed printed + handwritten free-form pages; not a drop-in for `image_reader`. Useful later if the school adopts a standard answer sheet for objective sections. |
| **Tesseract** (Apache-2.0) | ~20 MB + language data, ~50–100 MB RSS | Light but weak on Vietnamese handwriting/diagrams and returns no layout polygons; not a replacement for the vision reader. |

## Recommendation

1. **Keep layout + reading on the LiteLLM `assessment-vision` alias** for now (already the gateway refactor's shape). Do not add PaddleOCR/Surya to this VPS.
2. **Cheap local pre-checks with Pillow only** (already installed in the worker): blur/exposure/blank-page heuristics and contrast normalization before any model call — avoids paying for unreadable photos and can raise `unreadable_evidence` earlier. Low risk, no new dependency.
3. **Optional spike: deterministic sheet-boundary detection** with Pillow/numpy or `opencv-python-headless` (~50 MB wheel, ~150 MB RSS) in the worker: threshold + largest bright quadrilateral; auto-use only when confidence is high (4 corners, plausible area, no second sheet), otherwise fall back to the model's `privacy_layout` call. This is the only change that removes the current privacy gap (the unmasked page image is sent to the provider for layout) for clean scans.
4. **Privacy note:** with an external provider (opencode-api) the full page image currently leaves the VPS in the `privacy_layout` call before masking. If that is not acceptable for student data, prioritize item 3 or route layout to an approved provider/region.
5. **Standardized answer sheets:** if the school can adopt a fixed OMR sheet for objective parts, evaluate OMRChecker (MIT) for those sections only; keep the vision model for rubric text and drawings.
6. **Real local OCR** (PaddleOCR with Vietnamese models) is a separate-host / GPU decision, not a container tweak on this VPS; the `image_reader` contract would need an OCR adapter that produces the same region JSON, which is a larger project.
