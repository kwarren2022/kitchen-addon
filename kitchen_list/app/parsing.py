"""Ingredient-line parsing, item-name keys, quantity merging and aisle guessing."""
from __future__ import annotations

import re
from fractions import Fraction

# Store sections, in the order a typical shopping trip walks them.
CATEGORIES = [
    "Produce",
    "Bakery",
    "Meat & Seafood",
    "Deli",
    "Dairy & Eggs",
    "Frozen",
    "Pantry",
    "Baking & Spices",
    "Snacks",
    "Drinks",
    "Household",
    "Personal Care",
    "Other",
]

_KEYWORDS: dict[str, list[str]] = {
    "Produce": [
        "apple", "banana", "orange", "lemon", "lime", "grape", "berry", "berries", "strawberr",
        "blueberr", "raspberr", "avocado", "tomato", "potato", "onion", "shallot", "garlic",
        "ginger", "carrot", "celery", "lettuce", "spinach", "kale", "arugula", "cabbage",
        "broccoli", "cauliflower", "pepper", "jalapeno", "jalapeño", "cucumber", "zucchini",
        "squash", "mushroom", "corn on", "green bean", "asparagus", "cilantro", "parsley",
        "basil", "mint", "dill", "thyme fresh", "rosemary fresh", "scallion", "green onion",
        "leek", "pear", "peach", "plum", "mango", "pineapple", "melon", "watermelon", "cherry",
        "cherries", "salad", "herbs", "sweet potato", "radish", "beet", "fruit", "veggie",
        "vegetable", "eggplant", "kiwi", "bok choy", "romaine", "chive",
    ],
    "Bakery": ["bread", "bun", "roll", "bagel", "tortilla", "pita", "croissant", "muffin",
               "naan", "baguette", "english muffin", "donut", "cake"],
    "Meat & Seafood": [
        "chicken", "beef", "steak", "pork", "bacon", "sausage", "ham", "turkey", "lamb",
        "salmon", "tuna steak", "shrimp", "fish", "cod", "tilapia", "brisket",
        "ribs", "chorizo", "meatball", "hot dog", "bratwurst", "scallop", "crab",
    ],
    "Deli": ["salami", "pepperoni", "prosciutto", "deli", "lunch meat", "hummus", "rotisserie"],
    "Dairy & Eggs": [
        "milk", "butter", "cheese", "cheddar", "mozzarella", "parmesan", "yogurt", "yoghurt",
        "cream", "sour cream", "egg", "half and half", "half-and-half", "cottage", "ricotta",
        "feta", "creamer", "kefir", "ghee",
    ],
    "Frozen": ["frozen", "ice cream", "popsicle", "pizza", "waffle", "ice"],
    "Pantry": [
        "rice", "pasta", "spaghetti", "noodle", "macaroni", "penne", "quinoa", "oat", "cereal",
        "bean", "lentil", "chickpea", "broth", "stock", "soup", "canned", "tomato sauce",
        "tomato paste", "salsa", "peanut butter", "jam", "jelly", "honey", "syrup", "oil",
        "olive oil", "vinegar", "soy sauce", "ketchup", "mustard", "mayo", "mayonnaise",
        "dressing", "hot sauce", "sriracha", "worcestershire", "tuna", "coconut milk",
        "breadcrumb", "panko", "nut", "almond", "walnut", "pecan", "raisin", "taco",
    ],
    "Baking & Spices": [
        "flour", "sugar", "baking soda", "baking powder", "yeast", "vanilla", "cocoa",
        "chocolate chip", "salt", "black pepper", "cinnamon", "cumin", "paprika", "oregano",
        "chili powder", "nutmeg", "spice", "seasoning", "cornstarch", "powdered sugar",
        "brown sugar", "extract", "bay leaf", "bay leaves", "dried", "ground cinnamon",
        "red pepper flakes", "garlic powder", "onion powder", "thyme", "rosemary", "sprinkles",
    ],
    "Snacks": ["chip", "cracker", "pretzel", "popcorn", "cookie", "granola", "bar", "candy",
               "chocolate", "trail mix", "jerky"],
    "Drinks": ["water", "juice", "soda", "coffee", "tea", "beer", "wine", "seltzer",
               "sparkling", "kombucha", "lemonade", "gatorade", "pop"],
    "Household": [
        "paper towel", "toilet paper", "napkin", "trash bag", "garbage bag", "foil", "plastic wrap",
        "ziploc", "zip bag", "dish soap", "detergent", "dishwasher", "sponge", "cleaner", "bleach",
        "battery", "batteries", "light bulb", "lightbulb", "parchment", "wax paper", "dog food",
        "cat food", "litter",
    ],
    "Personal Care": [
        "shampoo", "conditioner", "soap", "body wash", "toothpaste", "toothbrush", "floss",
        "deodorant", "lotion", "razor", "sunscreen", "tissue", "kleenex", "medicine", "vitamin",
        "band-aid", "bandage", "diaper", "wipes", "tampon", "pad",
    ],
}

# Longest keywords first so "sweet potato" beats "potato" and "peanut butter" beats "butter".
_KEYWORD_INDEX = sorted(
    ((kw, cat) for cat, kws in _KEYWORDS.items() for kw in kws),
    key=lambda pair: -len(pair[0]),
)


def guess_category(name: str) -> str:
    text = f" {name.lower()} "
    for kw, cat in _KEYWORD_INDEX:
        if re.search(r"(?<![a-z])" + re.escape(kw), text):
            return cat
    return "Other"


_UNICODE_FRACTIONS = {
    "½": "1/2", "⅓": "1/3", "⅔": "2/3", "¼": "1/4", "¾": "3/4", "⅕": "1/5", "⅖": "2/5",
    "⅗": "3/5", "⅘": "4/5", "⅙": "1/6", "⅚": "5/6", "⅛": "1/8", "⅜": "3/8", "⅝": "5/8",
    "⅞": "7/8",
}

_UNITS = [
    "cups", "cup", "c", "tablespoons", "tablespoon", "tbsp", "tbs", "tbl", "teaspoons",
    "teaspoon", "tsp", "ounces", "ounce", "oz", "fl oz", "pounds", "pound", "lbs", "lb",
    "grams", "gram", "g", "kilograms", "kilogram", "kg", "milliliters", "millilitres",
    "milliliter", "ml", "liters", "litres", "liter", "l", "quarts", "quart", "qt", "pints",
    "pint", "pt", "gallons", "gallon", "gal", "pinch", "pinches", "dash", "dashes", "cloves",
    "clove", "cans", "can", "packages", "package", "pkg", "packets", "packet", "sticks",
    "stick", "slices", "slice", "bunches", "bunch", "heads", "head", "jars", "jar", "bottles",
    "bottle", "bags", "bag", "boxes", "box", "sprigs", "sprig", "stalks", "stalk", "pieces",
    "piece", "containers", "container", "dozen", "handful", "handfuls",
]
_SIZES = ["large", "medium", "small", "big", "extra large", "extra-large", "heaping", "scant"]

_NUM = r"(?:\d+\s+\d+/\d+|\d+/\d+|\d+(?:\.\d+)?)"
_QTY_RE = re.compile(
    r"^\s*(?P<qty>" + _NUM + r"(?:\s*(?:-|–|to)\s*" + _NUM + r")?)"
    r"(?:\s*(?P<paren>\([^)]*\)))?"
    r"(?:\s*(?P<unit>(?:" + "|".join(re.escape(u) for u in sorted(_UNITS + _SIZES, key=len, reverse=True)) + r")\.?)(?![a-z]))?",
    re.IGNORECASE,
)
_TRAILING_X_RE = re.compile(r"^(?P<name>.+?)\s*(?:x|×)\s*(?P<n>\d+)\s*$", re.IGNORECASE)


def normalize_fractions(text: str) -> str:
    for uf, ascii_frac in _UNICODE_FRACTIONS.items():
        text = re.sub(r"(\d)" + uf, r"\1 " + ascii_frac, text)
        text = text.replace(uf, ascii_frac)
    text = text.replace("⁄", "/")
    return re.sub(r"\s+", " ", text).strip()


def parse_item(text: str) -> dict:
    """Split an ingredient line or a typed item into name, qty and note.

    "2 (14 oz) cans diced tomatoes, drained" ->
        {"name": "Diced tomatoes", "qty": "2 (14 oz) cans", "note": "drained"}
    """
    raw = normalize_fractions(text)
    qty = ""
    rest = raw
    m = _QTY_RE.match(raw)
    if m and m.group("qty"):
        parts = [m.group("qty"), m.group("paren") or "", m.group("unit") or ""]
        qty = " ".join(p.strip() for p in parts if p).strip()
        rest = raw[m.end():].strip()
        rest = re.sub(r"^of\s+", "", rest, flags=re.IGNORECASE)
        # "2 large eggs": size words read better next to the number.
        size = re.match(r"^(" + "|".join(_SIZES) + r")\s+", rest, re.IGNORECASE)
        if size and not m.group("unit"):
            qty = f"{qty} {size.group(1)}"
            rest = rest[size.end():]
    else:
        tm = _TRAILING_X_RE.match(raw)
        if tm:
            rest, qty = tm.group("name"), tm.group("n")

    note = ""
    paren = re.search(r"\s*\(([^)]*)\)\s*$", rest)
    if paren:
        note = paren.group(1).strip()
        rest = rest[: paren.start()].strip()
    if "," in rest:
        rest, extra = rest.split(",", 1)
        extra = extra.strip()
        note = f"{extra}; {note}" if note and extra else (extra or note)
    name = rest.strip(" -–;:.") or raw
    name = name[0].upper() + name[1:] if name else name
    return {"name": name, "qty": qty, "note": note}


def name_key(name: str) -> str:
    """Loose key so "Tomatoes" and "tomato" land on the same list row."""
    words = re.sub(r"[^a-z0-9 ]+", " ", name.lower()).split()
    out = []
    for w in words:
        if len(w) > 3 and w.endswith("ies"):
            w = w[:-3] + "y"
        elif len(w) > 3 and w.endswith("oes"):
            w = w[:-2]
        elif len(w) > 3 and w.endswith("s") and not w.endswith("ss"):
            w = w[:-1]
        out.append(w)
    return " ".join(out)


_SIMPLE_QTY_RE = re.compile(r"^(?P<n>" + _NUM + r")\s*(?P<unit>[a-zA-Z .]*)$")


def _to_fraction(num: str) -> Fraction:
    num = num.strip()
    if " " in num:
        whole, frac = num.split()
        return Fraction(int(whole)) + Fraction(frac)
    return Fraction(num)


def _fmt_fraction(f: Fraction) -> str:
    if f.denominator == 1:
        return str(f.numerator)
    whole, rem = divmod(f.numerator, f.denominator)
    rem_s = f"{rem}/{f.denominator}"
    return f"{whole} {rem_s}" if whole else rem_s


def _unit_key(unit: str) -> str:
    u = unit.strip().rstrip(".").lower()
    return u[:-1] if len(u) > 2 and u.endswith("s") else u


def merge_qty(a: str, b: str) -> str:
    """Combine two quantities for the same item: "1 cup" + "1/2 cup" -> "1 1/2 cup"."""
    a, b = a.strip(), b.strip()
    if not a:
        return b or ""
    if not b:
        return a
    ma, mb = _SIMPLE_QTY_RE.match(a), _SIMPLE_QTY_RE.match(b)
    if ma and mb and _unit_key(ma.group("unit")) == _unit_key(mb.group("unit")):
        try:
            total = _to_fraction(ma.group("n")) + _to_fraction(mb.group("n"))
            unit = ma.group("unit").strip() or mb.group("unit").strip()
            return f"{_fmt_fraction(total)} {unit}".strip()
        except (ValueError, ZeroDivisionError):
            pass
    return f"{a} + {b}"


def parse_minutes(value) -> int | None:
    """'PT1H30M', '1 hr 30 mins', '45 minutes', '1:30', 90 -> minutes."""
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        return int(value) if value > 0 else None
    s = str(value).strip().lower()
    iso = re.fullmatch(r"p(?:\d+d)?t?(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:\d+(?:\.\d+)?s)?", s)
    if iso and (iso.group(1) or iso.group(2)):
        return int(float(iso.group(1) or 0) * 60 + float(iso.group(2) or 0)) or None
    m = re.fullmatch(r"(\d+):(\d{1,2})", s)
    if m:
        return int(m.group(1)) * 60 + int(m.group(2)) or None
    hours = re.search(r"(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b", s)
    mins = re.search(r"(\d+)\s*(?:m|min|mins|minute|minutes)\b", s)
    if hours or mins:
        total = (float(hours.group(1)) * 60 if hours else 0) + (int(mins.group(1)) if mins else 0)
        return int(total) or None
    if re.fullmatch(r"\d+", s):
        return int(s) or None
    return None
