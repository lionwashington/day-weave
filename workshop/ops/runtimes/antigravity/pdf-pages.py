"""Local optional pypdf reader. No network, passwords, shell, or external renderers."""
import json
import os
import resource
import stat
import sys

def extract(path, first, count):
    resource.setrlimit(resource.RLIMIT_CPU, (6, 7))
    resource.setrlimit(resource.RLIMIT_AS, (384 << 20, 384 << 20))
    from pypdf import PdfReader
    parts = path.split("/")
    if not 1 <= count <= 8 or first < 1 or any(not s or s.startswith(".") for s in parts):
        raise ValueError()
    directory = os.open(".", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in parts[:-1]:
            new = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = new
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    finally:
        os.close(directory)
    with os.fdopen(fd, "rb") as stream:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > 16 << 20:
            raise ValueError()
        pdf = PdfReader(stream, strict=True)
        if pdf.is_encrypted or first > len(pdf.pages):
            raise ValueError()
        pages = [p.extract_text() or "" for p in pdf.pages[first-1:first-1+count]]
        return {"first_page":first,"text":[s[:12000] for s in pages],
                "truncated":any(len(s)>12000 for s in pages),"ocr":False}

if __name__ == "__main__":
    try:
        print(json.dumps(extract(sys.argv[1], int(sys.argv[2]), int(sys.argv[3]))))
    except Exception:
        sys.exit(2)
