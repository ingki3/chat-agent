#!/usr/bin/env python3
"""Builds the zip fixtures (#372) in this folder — Python's standard library, and Info-ZIP `zip` for the split
archive (macOS has it at /usr/bin/zip):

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
import shutil
import struct
import subprocess
import tempfile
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


# The signature of a ZIP64 end of central directory locator (and of the end record), as bytes in a comment.
LOCATOR_SIG = b"PK\x06\x07"
END_SIG = b"PK\x05\x06"


def with_last_comment(data):
    """The same zip rewritten by `zipfile` — entries, names, contents and methods kept — its last entry's comment
    ending in the bytes of a ZIP64 locator's signature, so they lie 20 bytes before the end record (#372 review 2)."""
    b = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(data)) as src, zipfile.ZipFile(b, "w") as z:
        infos = src.infolist()
        for k, info in enumerate(infos):
            copy = zipfile.ZipInfo(info.filename, date_time=info.date_time)
            copy.compress_type = info.compress_type
            copy.external_attr = info.external_attr
            if k == len(infos) - 1:
                copy.comment = b"note " + LOCATOR_SIG + bytes(16)
            z.writestr(copy, src.read(info.filename))
    return b.getvalue()


def info_zip_split():
    """A real split archive by Info-ZIP (`zip -s 64k`): its first volume, its last (`.zip`), and an archive made in
    split mode that fits one volume (it starts with the split signature, its disks are 0)."""
    zip_tool = shutil.which("zip") or "/usr/bin/zip"
    rnd = random.Random(372)
    with tempfile.TemporaryDirectory() as work:
        files = {"memo.txt": b"split zip memo\n", "data.bin": bytes(rnd.getrandbits(8) for _ in range(150 * 1024))}
        for name, data in files.items():
            with open(os.path.join(work, name), "wb") as f:
                f.write(data)
            os.utime(os.path.join(work, name), (1797465600, 1797465600))
        run = lambda *args: subprocess.run([zip_tool, "-q", "-X", *args], cwd=work, check=True)
        run("-s", "64k", "split.zip", "memo.txt", "data.bin")
        run("-s", "1m", "one.zip", "memo.txt")
        read_out = lambda n: open(os.path.join(work, n), "rb").read()
        return read_out("split.z01"), read_out("split.zip"), read_out("one.zip")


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

    # Review 2: a ZIP64 locator's signature that is a comment's bytes, not a locator — the C7 zip, a document, a
    # workbook (all taken). And an archive comment holding both end signatures (refused since review 3: the end record
    # is the last signature, as Python's zipfile reads it).
    out("comment-locator.zip", with_last_comment(c7))
    out("comment-locator.docx", with_last_comment(read("sample.docx")))
    with open(os.path.join(HERE, "..", "xlsx", "fill-form.xlsx"), "rb") as f:
        out("comment-locator.xlsx", with_last_comment(f.read()))
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w") as z:
        info = zipfile.ZipInfo("메모.txt", date_time=WHEN)
        info.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(info, "주석에 서명이 든 zip\n".encode())
        z.comment = b"see " + END_SIG + b" and " + LOCATOR_SIG + b" in the comment"
    out("comment-signatures.zip", b.getvalue())

    # Review 2: a real split archive (Info-ZIP): its last volume, its first, and a one-volume "split mode" archive.
    first, last, one = info_zip_split()
    out("split.z01", first)
    out("split.zip", last)
    out("split-one.zip", one)

    # C11: two and four files to take.
    notes = [(n, ("%s 메모\n" % n).encode()) for n in ("가.txt", "나.txt", "다.txt", "라.txt")]
    out("c11-two.zip", standard(notes[:2]))
    out("c11-four.zip", standard(notes))

    # C10: names as the cp949 codec writes them, and its whole two-byte table.
    names = {n: n.encode("cp949").hex() for n in ("보고서.pdf", "똠얌꿍.txt", "가")}
    out("cp949.json", (json.dumps({"table": cp949_table(), "names": names}, ensure_ascii=False, indent=2) + "\n").encode())


if __name__ == "__main__":
    main()
