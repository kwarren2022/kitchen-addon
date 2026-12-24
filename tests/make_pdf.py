"""Writes small PDFs for the import tests: words and ruled lines at given places."""


def pdf(pages, size=(720, 540)):
    """pages: lists of ("text", x, y, font size) and ("line", x0, y0, x1, y1)."""
    objects = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"]
    kids = []
    for page in pages:
        out = []
        for item in page:
            if item[0] == "line":
                out.append("{} {} m {} {} l S".format(*item[1:]))
            else:
                text, x, y, points = item
                text = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
                out.append(f"BT /F1 {points} Tf {x} {y} Td ({text}) Tj ET")
        body = "\n".join(out)
        objects.append(f"<< /Length {len(body.encode('cp1252'))} >>\nstream\n{body}\nendstream")
        objects.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {size[0]} {size[1]}] /Contents {len(objects)} 0 R "
                       "/Resources << /Font << /F1 3 0 R >> >> >>")
        kids.append(f"{len(objects)} 0 R")
    objects[1] = f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {len(kids)} >>"
    data, at = b"%PDF-1.4\n", []
    for i, o in enumerate(objects, 1):
        at.append(len(data))
        data += f"{i} 0 obj\n{o}\nendobj\n".encode("cp1252")
    start = len(data)
    data += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode() + b"".join(f"{x:010} 00000 n \n".encode() for x in at)
    return data + f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n".encode()


def month(year, mon, notes, *, title=None, first=6, names=None, ruled=True, number_at="top", left=False, columns=7):
    """A month grid. notes: {day: ["line", ...]}. first: the weekday of the first column (6 = Sunday)."""
    import calendar
    from datetime import date
    names = names or ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    x0, wide, top, tall = 10, 700 / columns, 450, 70
    page = [(title or f"{calendar.month_name[mon]} {year}", 250, 500, 26)]
    page += [(names[(first + c) % 7], x0 + c * wide + (4 if left else wide / 2 - 10), top + 6, 10) for c in range(columns)]
    lead = (date(year, mon, 1).weekday() - first) % 7
    for d in range(1, calendar.monthrange(year, mon)[1] + 1):
        col, row = (d - 1 + lead) % 7, (d - 1 + lead) // 7
        if col >= columns:
            continue
        x, y = x0 + col * wide, top - row * tall
        page.append((str(d), x + 4, y - (16 if number_at == "top" else 42), 14))
        for i, line in enumerate(notes.get(d, [])):
            if line:
                page.append((line, x + (4 if number_at == "top" else 26), y - (28 if number_at == "top" else 14) - i * 11, 8))
    if ruled:
        page += [("line", x0, top - r * tall, x0 + columns * wide, top - r * tall) for r in range(7)]
        page += [("line", x0 + c * wide, top + 18, x0 + c * wide, top - 6 * tall) for c in range(columns + 1)]
    return page
