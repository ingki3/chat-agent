#!/usr/bin/env python3
"""Builds the zip fixtures (#372) in this folder, with Python's standard library only:

    python3 -I fixtures/zip/make-fixtures.py

The outputs are committed; tests never run this. The ordinary zips are written by `zipfile` (the standard tool — it
sets the UTF-8 flag for names that are not ASCII), and `c7.sha256` lists each entry's bytes as `zipfile` reads them
back. The hostile ones (a path out of the archive, a header that lies about its size) are written byte by byte.
`cp949.json` holds names as Python's `cp949` codec writes them, and a digest of that codec's whole two-byte table.
The documents inside come from the extraction fixtures (`../extract`).
"""
import hashlib
import io
import json
import os
import random
import struct
import zipfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
EXTRACT = os.path.join(HERE, "..", "extract")
WHEN = (2026, 12, 18, 9, 0, 0)
MB = 1024 * 1024
OLE = bytes([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) + bytes(504)
APPLE_DOUBLE = bytes([0x00, 0x05, 0x16, 0x07]) + bytes(28)


def read(name):
    with open(os.path.join(EXTRACT, name), "rb") as f:
        return f.read()


def out(name, data):
    with open(os.path.join(HERE, name), "wb") as f:
        f.write(data)


def standard(entries):
    """A zip by `zipfile`: (name, data) in this order, deflated; a name ending in / is a folder entry."""
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w") as z:
        for name, data in entries:
            info = zipfile.ZipInfo(name, date_time=WHEN)
            if name.endswith("/"):
                info.external_attr = (0o40755 << 16) | 0x10
            else:
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o100644 << 16
            z.writestr(info, data)
    return b.getvalue()


def by_hand(entries):
    """A zip written byte by byte: (name, data, declared size or None), deflated, UTF-8 flag on; sizes may lie."""
    b = io.BytesIO()
    central = []
    for name, data, declared in entries:
        n = name.encode()
        comp = zlib.compressobj(9, zlib.DEFLATED, -15)
        c = comp.compress(data) + comp.flush()
        crc = zlib.crc32(data) & 0xFFFFFFFF
        size = len(data) if declared is None else declared
        off = b.tell()
        b.write(struct.pack("<IHHHHHIIIHH", 0x04034B50, 20, 0x800, 8, 0, 0, crc, len(c), size, len(n), 0) + n + c)
        central.append(
            struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, 20, 20, 0x800, 8, 0, 0, crc, len(c), size, len(n), 0, 0, 0, 0, 0, off)
            + n
        )
    cd = b.tell()
    for c in central:
        b.write(c)
    size = b.tell() - cd
    b.write(struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, len(central), len(central), size, cd, 0))
    return b.getvalue()


def text_over_50mb():
    """50 MB + 1 byte of text that deflates about 270:1 — over the file limit, under the zip's ratio limit (400)."""
    rnd = random.Random(372)
    letters = b"abcdefghijklmnopqrstuvwxyz"
    blocks, size = [], 0
    while size <= 50 * MB:
        block = bytes(rnd.choice(letters) for _ in range(10)) + b" " * 4085 + b"\n"
        blocks.append(block)
        size += len(block)
    return b"".join(blocks)[: 50 * MB + 1]


def cp949_table():
    """Every two-byte sequence Python's `cp949` reads as one character, as `LLTT=CCCC` lines: their count and digest."""
    lines = []
    for lead in range(0x81, 0xFF):
        for trail in range(0x41, 0xFF):
            try:
                s = bytes([lead, trail]).decode("cp949")
            except UnicodeDecodeError:
                continue
            if len(s) == 1:
                lines.append("%02X%02X=%04X\n" % (lead, trail, ord(s)))
    return {"pairs": len(lines), "sha256": hashlib.sha256("".join(lines).encode()).hexdigest()}


def main():
    # C7: six documents, two of them under the same name in different folders.
    c7 = standard(
        [
            ("자료/보고서.pdf", read("report.pdf")),
            ("자료/표.xlsx", read("sample.xlsx")),
            ("메모.txt", read("sample.txt")),
            ("사진.png", read("photo.png")),
            ("a/같은이름.txt", "첫째 폴더의 같은 이름 메모\n".encode()),
            ("b/같은이름.txt", "둘째 폴더의 같은 이름 메모\n".encode()),
        ]
    )
    out("c7.zip", c7)
    with zipfile.ZipFile(io.BytesIO(c7)) as z:
        out("c7.sha256", "".join("%s  %s\n" % (hashlib.sha256(z.read(n)).hexdigest(), n) for n in z.namelist()).encode())

    # C8: three taken, seven (eight with k.txt) left out with a reason, five left out without a word.
    taken = [("a.pdf", read("report.pdf")), ("b.docx", read("sample.docx")), ("c.csv", read("sample.csv"))]
    left = [
        ("d.exe", b"MZ" + bytes(62)),
        ("e.svg", b'<svg xmlns="http://www.w3.org/2000/svg"/>\n'),
        ("f.gif", b"GIF89a" + bytes(16)),
        ("g.doc", OLE),
        ("h.txt", b""),
        ("i.pdf", read("photo.png")),
        ("j.zip", standard([("안.txt", "안에 든 메모\n".encode())])),
    ]
    quiet = [
        ("__MACOSX/._a.pdf", APPLE_DOUBLE),
        ("._b.docx", APPLE_DOUBLE),
        (".DS_Store", b"\x00\x00\x00\x01Bud1" + bytes(24)),
        ("Thumbs.db", OLE),
        ("x/", b""),
    ]
    out("c8.zip", standard(taken + left + quiet))
    k = text_over_50mb()
    c8k = standard(taken + left + [("k.txt", k)] + quiet)
    with zipfile.ZipFile(io.BytesIO(c8k)) as z:
        info = z.getinfo("k.txt")
        ratio = info.file_size / info.compress_size
        assert info.file_size == 50 * MB + 1 and 1 < ratio <= 400, ratio
    out("c8-k.zip", c8k)

    # C9 (e2e): a name out of the archive; a header that claims 1 KB of what inflates to 10 MB.
    memo = ("메모.txt", "메모\n".encode(), None)
    out("path.zip", by_hand([memo, ("../x.txt", b"x\n", None)]))
    out("bomb.zip", by_hand([memo, ("bomb.txt", b" " * (10 * MB), 1024)]))

    # ZIP64 (#372 review 1): a small file the standard tool writes with its ZIP64 extensions forced — the marks are in
    # its local header only (sizes 0xFFFFFFFF and the ZIP64 extra field); its central entry and end record look plain.
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w") as z:
        info = zipfile.ZipInfo("메모.txt", date_time=WHEN)
        info.compress_type = zipfile.ZIP_DEFLATED
        with z.open(info, "w", force_zip64=True) as f:
            f.write("ZIP64로 쓴 메모\n".encode())
    out("zip64.zip", b.getvalue())

    # C11: two and four files to take.
    notes = [(n, ("%s 메모\n" % n).encode()) for n in ("가.txt", "나.txt", "다.txt", "라.txt")]
    out("c11-two.zip", standard(notes[:2]))
    out("c11-four.zip", standard(notes))

    # C10: names as the cp949 codec writes them, and its whole two-byte table.
    names = {n: n.encode("cp949").hex() for n in ("보고서.pdf", "똠얌꿍.txt", "가")}
    out("cp949.json", (json.dumps({"table": cp949_table(), "names": names}, ensure_ascii=False, indent=2) + "\n").encode())


if __name__ == "__main__":
    main()
