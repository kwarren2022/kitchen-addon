"""Reading a calendar PDF. Run with: pytest tests"""
import sys
from datetime import date
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "family_panel"))
from panel import pdfcal  # noqa: E402

from make_pdf import month, pdf  # noqa: E402

TODAY = date(2026, 12, 23)
NOTES = {1: ["CLOSED"], 4: ["Pajama Day-", "Welcome Back!"], 13: ["Shadow Play Day \u2013", "Explore shadows"], 20: ["Snowflake Fun", "Make it with filters"],
         24: ["Theme: What", "is it made of?"], 28: ["9:30 AM Library", "2:15-3 PM Music"], 31: ["Show & Tell"]}


def read(data, name="", **kw):
    r = pdfcal.read(data, name, TODAY, **kw)
    return r, [(e["day"], e["start"], e["end"], e["title"], e["notes"]) for e in r["events"]]


WANT = [("2027-01-01", None, None, "CLOSED", ""), ("2027-01-04", None, None, "Pajama Day", "Welcome Back!"),
        ("2027-01-13", None, None, "Shadow Play Day", "Explore shadows"), ("2027-01-20", None, None, "Snowflake Fun", "Make it with filters"),
        ("2027-01-24", None, None, "Theme: What is it made of?", ""), ("2027-01-28", "09:30", None, "Library", ""),
        ("2027-01-28", "14:15", "15:00", "Music", ""), ("2027-01-31", None, None, "Show & Tell", "")]


@pytest.mark.parametrize("look", [{}, {"ruled": False}, {"ruled": False, "left": True}, {"number_at": "middle"}, {"first": 0},
                                  {"names": ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"]},
                                  {"names": list("MTWTFSS")}], ids=str)
def test_month_grids(look):
    r, got = read(pdf([month(2027, 1, NOTES, **look)]))
    assert got == WANT and r["months"] == ["2027-01"] and not r["notes"]
    assert r["pages"][0].startswith("data:image/jpeg;base64,")


def test_weekdays_only_and_two_months():
    feb = {2: ["Groundhog", "Day"], 15: ["No School"]}
    r, got = read(pdf([month(2027, 1, {5: ["Gym"], 29: ["Pizza lunch $5"]}, first=0, columns=5), month(2027, 2, feb)]))
    assert r["months"] == ["2027-01", "2027-02"]
    assert [(g[0], g[3]) for g in got] == [("2027-01-05", "Gym"), ("2027-01-29", "Pizza lunch $5"), ("2027-02-02", "Groundhog Day"), ("2027-02-15", "No School")]


def test_which_month():
    grid = month(2027, 1, {5: ["Gym"]}, title="Room 4 News")
    with pytest.raises(pdfcal.CantRead, match="which month"):
        read(pdf([grid]), "calendar.pdf")
    assert read(pdf([grid]), "January2027Calendar.pdf")[1][0][0] == "2027-01-05"
    assert read(pdf([grid]), month="2027-01")[1][0][0] == "2027-01-05"
    with pytest.raises(pdfcal.CantRead, match="don't line up"):
        read(pdf([grid]), month="2027-02")
    # No year printed: the weekdays give it away.
    assert read(pdf([month(2027, 1, {5: ["Gym"]}, title="January")]))[0]["months"] == ["2027-01"]


def test_lists_of_dates():
    lines = ["2026-2027 School Calendar", "September 7 - Labor Day, no school", "Dec. 21 - Jan. 1  Winter Break", "January 4: Classes resume",
             "Monday, January 18 MLK Day", "2/12/27 Valentine party 1:30 pm", "March 9", "Picture day", "Call 555-0100 with questions"]
    _, got = read(pdf([[(t, 40, 500 - i * 20, 11) for i, t in enumerate(lines)]]))
    assert got == [("2026-09-07", None, None, "Labor Day, no school", ""), ("2026-12-21", None, None, "Winter Break", ""), ("2027-01-04", None, None, "Classes resume", ""),
                   ("2027-01-18", None, None, "MLK Day", ""), ("2027-02-12", "13:30", None, "Valentine party", ""), ("2027-03-09", None, None, "Picture day", "")]
    r, _ = read(pdf([[(t, 40, 500 - i * 20, 11) for i, t in enumerate(lines)]]))
    assert r["events"][1]["last_day"] == "2027-01-01"


def test_what_cannot_be_read():
    for data, why in ((b"hello", "isn't a PDF"), (b"%PDF-1.4 broken", "damaged"), (pdf([[("line", 0, 0, 9, 9)]]), "scan"),
                      (pdf([[("Just a letter to all of our families", 40, 400, 12)]]), "any dates"), (pdf([[]] * 25), "25 pages")):
        with pytest.raises(pdfcal.CantRead, match=why):
            read(data)
