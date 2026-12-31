"""Generate deterministic synthetic exam-page images for the eval harness.

These are ASCII placeholder drawings (Pillow default font, no real student
data, no real exam content). They exercise the vision contracts only; they are
not OCR ground truth and must never be used as a benchmark of reading accuracy.
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
W, H = 700, 980


def _sheet(draw: ImageDraw.ImageDraw, box: tuple[int, int, int, int]) -> None:
    draw.rectangle(box, fill=(255, 255, 255), outline=(90, 90, 90), width=3)


def _lines(draw: ImageDraw.ImageDraw, start_y: int, rows: list[str], step: int = 26) -> int:
    y = start_y
    for row in rows:
        draw.text((80, y), row, fill=(20, 20, 20))
        y += step
    return y


def printed_exam() -> None:
    image = Image.new("RGB", (W, H), (205, 205, 200))
    draw = ImageDraw.Draw(image)
    _sheet(draw, (40, 30, 660, 950))
    y = _lines(draw, 55, [
        "DE KIEM TRA CONG NGHE 8 - GIUA KY",
        "MA DE: 102",
        "Thoi gian: 45 phut",
        "",
        "PHAN I. TRAC NGHIEM (4 diem)",
        "Cau I.1. Mach dien trong nha duoc mac theo kieu:",
        "   A. Noi tiep      B. Song song",
        "   C. Hon hop       D. Tuy y",
        "Cau I.2. Thiet bi bao ve mach dien la:",
        "   A. Cau chi       B. O cam",
        "   C. Bong den      D. Cong tac",
        "",
        "PHAN II. TU LUAN (6 diem)",
        "Cau II.1. Neu nguyen ly lam viec cua cau chi.",
        "Cau II.2. Ve so do mach dien gom: cau chi, o cam,",
        "   cong tac va bong den.",
    ])
    # A little geometry so the sheet is not a blank page.
    draw.rectangle((90, y + 10, 610, y + 70), outline=(120, 120, 120), width=1)
    image.save(HERE / "page-printed-exam.png", "PNG")


def written_answer() -> None:
    image = Image.new("RGB", (W, H), (198, 200, 196))
    draw = ImageDraw.Draw(image)
    _sheet(draw, (40, 30, 660, 950))
    y = _lines(draw, 55, [
        "DE KIEM TRA CONG NGHE 8",
        "MA DE: 102",
        "HOC SINH: NGUYEN VAN A",
        "LOP: 8A",
        "",
        "PHAN I. TRAC NGHIEM",
        "Cau I.1. Mach dien trong nha duoc mac theo kieu:",
        "   A. Noi tiep      B. Song song",
        "   C. Hon hop       D. Tuy y",
        "Cau I.2. Thiet bi bao ve mach dien la:",
        "   A. Cau chi       B. O cam",
        "   C. Bong den      D. Cong tac",
        "",
        "PHAN II. TU LUAN",
        "Cau II.1. Neu nguyen ly lam viec cua cau chi.",
    ])
    # Hand-drawn marks: a circle around option B for I.1, an X around A for I.2.
    draw.ellipse((300, 196, 340, 222), outline=(20, 40, 160), width=3)
    draw.line((84, 264, 110, 286), fill=(160, 30, 30), width=3)
    draw.line((110, 264, 84, 286), fill=(160, 30, 30), width=3)
    draw.line((90, y + 16, 360, y + 20), fill=(30, 30, 30), width=2)
    draw.line((90, y + 40, 520, y + 44), fill=(30, 30, 30), width=2)
    image.save(HERE / "page-written-answer.png", "PNG")


def privacy_layout() -> None:
    image = Image.new("RGB", (W, H), (188, 190, 186))
    draw = ImageDraw.Draw(image)
    # A background sheet peeking out from under the main sheet.
    draw.rectangle((300, 60, 690, 700), fill=(240, 240, 236), outline=(150, 150, 150), width=2)
    _sheet(draw, (40, 30, 640, 930))
    _lines(draw, 55, [
        "PHIEU BAI LAM",
        "MA DE: 102",
        "Ho ten: NGUYEN VAN A",
        "Lop: 8A",
        "So bao danh: 000123",
        "",
        "Cau I.1. Mach dien trong nha duoc mac theo kieu:",
        "   A. Noi tiep      B. Song song",
        "   C. Hon hop       D. Tuy y",
        "Cau II.1. Neu nguyen ly lam viec cua cau chi.",
        "Tra loi: Cau chi la thiet bi bao ve mach dien.",
    ])
    # Signature and QR-like square placeholders.
    draw.rectangle((420, 880, 600, 915), outline=(100, 100, 100), width=2)
    draw.text((430, 890), "CHU KY", fill=(120, 120, 120))
    for i in range(6):
        for j in range(6):
            if (i * 7 + j * 3) % 4 == 0:
                draw.rectangle((560 + i * 8, 70 + j * 8, 566 + i * 8, 76 + j * 8), fill=(20, 20, 20))
    image.save(HERE / "page-privacy-layout.png", "PNG")


if __name__ == "__main__":
    printed_exam()
    written_answer()
    privacy_layout()
    print("fixtures written to", HERE)
