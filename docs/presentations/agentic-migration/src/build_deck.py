"""Build the standalone GENIE.AI agentic-migration briefing.

The deck ships in English (the language the sources carry today); the
generator keeps the walkthrough's slot machinery, so a translation is a
slides/<lang>.txt + i18n/<lang>.json pair away. Two source trees feed it:

  slides/<lang>.txt   the slide prose, one file per language. Every file
                       must reproduce the English structure exactly (same
                       slides, same layouts, same fields) — the build
                       rejects a file that drifted.
  i18n/<lang>.json     the interface strings — button labels, link names,
                       chapter titles — one file per language.

The build is the completeness gate. A language that is missing a string
fails the build, rather than leaving an English sentence in the middle of
a translated slide.

The deck also comes in two lengths. A slide names the variants that show
it on its own line (`@layout|Title|+light`), so a slide keeps its place
in the file whichever length is built.

Usage: python3 src/build_deck.py [--variant full|light|all] [--output PATH]
"""

from argparse import ArgumentParser
from base64 import b64encode
from dataclasses import dataclass, field
from html import escape
from json import dumps, loads
from pathlib import Path
from re import IGNORECASE, findall, match, sub

from fetch_fonts import FACES, characters

WORK = Path(__file__).parent
ASSETS = WORK / "assets"
REVEAL = WORK.parent / "node_modules" / "reveal.js"
SLIDES = WORK / "slides"
I18N = WORK / "i18n"
# Every variant has a published path of its own, so the two decks live
# side by side.
DEFAULT_OUTPUT = {
    "full": WORK.parents[3] / "site/static/presentations/agentic-migration/index.html",
    "light": WORK.parents[3] / "site/static/presentations/agentic-migration-30/index.html",
}
DOC = "https://genie-ai-7e342b.opensource.unicc.org"
REPO = "https://gitlab.com/international-telecommunications-union/genie-ai"

LOCALES = loads((WORK / "languages.json").read_text(encoding="utf-8"))
CODES = [locale["code"] for locale in LOCALES]
# The variants of the deck, by name. A slide names the variants that show
# it; a variant declares the chapter timings it runs with. The slide files
# are the same for every variant.
VARIANTS = loads((WORK / "variants.json").read_text(encoding="utf-8"))
DIRECTION = {locale["code"]: locale["dir"] for locale in LOCALES}
# The slide title shrinks as it grows: a title that runs past a length
# takes the next smaller size, so the content below it keeps its place.
# The steps are in characters of the translated title, which is what the
# runtime measures.
COMPACT_TITLE = 56
TIGHT_TITLE = 64
SQUEEZE_TITLE = 72
# The takeaway sits above the footer. A translation that runs long takes
# the smaller size, so it stays on the lines the slide was drawn for.
COMPACT_TAKEAWAY = 96

# The source links a slide can cite, and where each one points.
SOURCES = {
    "repo": REPO,
    "completion": REPO + "/-/blob/main/_bmad-output/implementation-artifacts/agentic-completion-plan.md",
    "s4exit": REPO + "/-/blob/main/docs/baselines/s4-exit-checklist.md",
    "contract": REPO + "/-/blob/main/docs/baselines/v02-opea-query-path-contract.md",
    "issue2359": REPO + "/-/issues/2359",
    "issue2360": REPO + "/-/issues/2360",
    "issue2361": REPO + "/-/issues/2361",
    "issue2365": REPO + "/-/issues/2365",
    "acceptance": REPO
    + "/-/blob/main/_bmad-output/implementation-artifacts/agentic-acceptance-2026-12-04/REPORT.md",
    "adr004": REPO + "/-/blob/main/docs/adr/agentic-004-runtime-port-governance-by-construction.md",
    "adr006": REPO + "/-/blob/main/docs/adr/agentic-006-pipelines-and-pause-as-run-outcome.md",
    "adr011": REPO + "/-/blob/main/docs/adr/agentic-011-the-agent-memory-store.md",
    "adr015": REPO + "/-/blob/main/docs/adr/agentic-015-pause-data-ownership.md",
    "archdiagram": REPO
    + "/-/blob/main/docs/presentations/agentic-migration/src/assets/archify/agentic-runtime-architecture.html",
    "budgetpairs": REPO + "/-/blob/main/docs/agent-budget-deadline-pairs.md",
    "parity": DOC + "/docs/operate/agent-runtime/",
    "compose": DOC + "/docs/deploy/docker-compose-setup/",
    "env": REPO + "/-/blob/main/env",
    "e2e": REPO + "/-/blob/main/tests/e2e/run/run-local-e2e.sh",
    "tracing": DOC + "/docs/operate/tracing-howto/",
    "observe": DOC + "/docs/observe/",
}
# Colour identifies the project mark, while role labels remain normal slide text.
MARKS = {
    "keycloak": ("Keycloak", None),
    "arango": ("ArangoDB", "#466C14"),
    "hf": ("Hugging Face TEI", "#956613"),
    "docker": ("Docker", "#176cb4"),
    "vllm": ("vLLM", None),
}
SLIDE_MARKS = {
    6: ((), (), ("arango", "hf", "vllm")),
    7: (("arango",), ("hf", "vllm")),
    16: (("docker",), ("keycloak",), ()),
}
DIAGRAMS = loads((WORK / "diagrams.json").read_text(encoding="utf-8"))

# The text of every language, keyed by the slot it fills. Filled while the
# deck is rendered once per language; the runtime swaps the slots.
TRANSLATION = {code: {} for code in CODES}


def load_chrome(code):
    """Read one language's interface strings, or an empty set if absent.

    A language under translation has no file yet. The build reports it as
    incomplete rather than failing on a missing file, so a translator can
    work on one language while the others are still being written.
    """
    path = I18N / f"{code}.json"
    if not path.exists():
        return {}
    return loads(path.read_text(encoding="utf-8"))


CHROME = {code: load_chrome(code) for code in CODES}
ACTIVE = CODES[0]


@dataclass
class Slide:
    layout: str
    title: str
    chapter: str
    timing: str
    chapter_number: int
    items: list[list[str]] = field(default_factory=list)
    eyebrow: str = ""
    takeaway: str = ""
    notes: str = ""
    sources: list[str] = field(default_factory=list)
    # The variants that show this slide. Every slide is in the full deck;
    # a slide that names another variant is in that one as well.
    variants: set[str] = field(default_factory=set)
    # The documentation the resource menu lists. The build sets it on the
    # menu slide alone: the pages the deck cites, in the menu's order.
    menu: list[str] = field(default_factory=list)


def parse(code):
    """Read one language's slide file into its slides.

    A row is split on every pipe: the first field is the heading, the rest
    are the body cells. A row with no pipe is a body on its own, so it keeps
    an empty heading.

    The slide line may end with the variants that also show it, the
    field introduced by `+`: `@layout|Title|+light`. The field is machine
    data, so every language must carry the same one. Everything between
    the layout and that field is the title, so a title may carry a pipe.
    """
    slides = []
    chapter = timing = ""
    chapter_number = 0
    path = SLIDES / f"{code}.txt"
    if not path.exists():
        return slides
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line:
            continue
        if line.startswith("# "):
            chapter, timing = line[2:].split("|", 1)
            chapter_number += 1
        elif line.startswith("@"):
            fields = line[1:].split("|")
            layout, title, variants = fields[0], "|".join(fields[1:]), {"full"}
            first = fields[1].strip() if len(fields) > 1 else ""
            if not first or first.startswith("+") or first in VARIANTS:
                raise SystemExit(
                    f"{code}.txt: slide {len(slides) + 1} names no title before its variants field"
                )
            if any(
                field.strip().startswith("+") or field.strip() in VARIANTS
                for field in fields[1:-1]
            ):
                raise SystemExit(
                    f'{code}.txt: slide "{title}": the variants field comes last'
                )
            if len(fields) > 2:
                last = fields[-1].strip()
                if last.startswith("+"):
                    if not last[1:].strip():
                        raise SystemExit(
                            f'{code}.txt: slide "{title}": the variants field names no variant'
                        )
                    title = "|".join(fields[1:-1])
                    names = last[1:].split(",")
                    if any(not name.strip() for name in names):
                        raise SystemExit(
                            f'{code}.txt: slide "{title}": the variants field names no variant'
                        )
                    variants.update(name.strip() for name in names)
                elif last in VARIANTS:
                    # The mark lost its `+`: without this it would be
                    # swallowed by the title, in silence.
                    raise SystemExit(
                        f'{code}.txt: slide "{title}": the variants field starts with +'
                    )
            unknown = variants - set(VARIANTS)
            if unknown:
                raise SystemExit(
                    f'{code}.txt: slide "{title}" names unknown variants: {sorted(unknown)}'
                )
            slides.append(
                Slide(layout, title, chapter, timing, chapter_number, variants=variants)
            )
        elif line.startswith("? "):
            slides[-1].eyebrow = line[2:]
        elif line.startswith("= "):
            slides[-1].takeaway = line[2:]
        elif line.startswith("! "):
            slides[-1].notes = line[2:]
        elif line.startswith("~ "):
            slides[-1].sources = line[2:].split("|")
        else:
            fields = line.split("|")
            slides[-1].items.append(fields if len(fields) > 1 else ["", fields[0]])
    return slides


def structure(slides):
    """The shape of a slide file — what every language must reproduce."""
    return [
        (
            slide.layout,
            slide.chapter_number,
            slide.timing,
            len(slide.items),
            [len(item) for item in slide.items],
            bool(slide.eyebrow),
            bool(slide.takeaway),
            bool(slide.notes),
            tuple(slide.sources),
            tuple(sorted(slide.variants)),
        )
        for slide in slides
    ]


def first_drift(mine, theirs):
    """Name the first slide whose shape differs between two structures.

    The structures come from `structure`. A language file that drifted is
    diagnosed slide by slide, so the message names the line to look at
    rather than a count that matches.
    """
    for index, (candidate, english) in enumerate(zip(mine, theirs), 1):
        if candidate != english:
            return f"slide {index}: {candidate} does not match the English structure {english}"
    return f"the file has {len(mine)} slides against {len(theirs)} in English"


# French shows the infinitive. The imperative is the voice of the speaker
# notes and of what the deck quotes; `-ez` marks its second person plural,
# and `faites` and `dites` are its two irregular forms.
IMPERATIVE = r"\b(?:[a-zà-öø-ÿ]+ez|faites|dites)\b"
QUOTED = r"«[^»]*»"
# The glossary sets a narrow no-break space before each of these. An ordinary
# word that ends like an imperative, or a clock time, would be refused too:
# the deck has none, and the message names what it refused.
SPACED = ":;?!"
NARROW = "\u202f"
# The text a chapter divider shows.
DIVIDER_TEXT = r"chapter\.\d+\.(title|summary|steps(\.\d+)?)$"
def register_problems(code, slides):
    """The French text a slide shows that breaks a rule of the glossary."""
    if code != "fr":
        return []
    shown = []
    for number, slide in enumerate(slides, 1):
        texts = [
            (field, getattr(slide, field)) for field in ("title", "eyebrow", "takeaway")
        ]
        texts += [
            (f"row {index}", "|".join(row))
            for index, row in enumerate(slide.items, 1)
        ]
        shown += [(f"slide {number} {field}", text) for field, text in texts]
    shown += [
        (key, CHROME[code][key]) for key in CHROME[code] if match(DIVIDER_TEXT, key)
    ]
    found = []
    for where, text in shown:
        found += [
            (where, f'the imperative "{word}"')
            for word in findall(IMPERATIVE, sub(QUOTED, "", text), IGNORECASE)
        ]
        found += [
            (where, f'"{mark}" without a narrow no-break space before it')
            for index, mark in enumerate(text)
            if mark in SPACED and (index == 0 or text[index - 1] != NARROW)
        ]
    if not found:
        return []
    return [
        (
            "fr: the text a slide shows breaks the glossary rules, the infinitive and the "
            "spacing before : ; ? !:"
        )
    ] + [f"  {where}: {problem}" for where, problem in found]


def e(value):
    return escape(value, quote=True)


def t(key, value):
    """Record a slide-prose translation and return the value unchanged."""
    TRANSLATION[ACTIVE][key] = value
    return value


def runtime_keys():
    """The chrome keys the RUNTIME reads (deck.js's slots[...]), which the
    build's own render path never touches — the completeness gate covers
    them here, at the build, or the first blocked-speaker-view alert says
    undefined instead of the message."""
    return sorted(set(findall(r'slots(?:\[[a-z]+\])?\["([a-zA-Z0-9._-]+)"\]', (WORK / "deck.js").read_text(encoding="utf-8"))))


def T(key):
    """Record an interface translation and return it."""
    if key not in CHROME[ACTIVE]:
        raise SystemExit(f"i18n/{ACTIVE}.json is missing {key}")
    value = CHROME[ACTIVE][key]
    TRANSLATION[ACTIVE][key] = value
    return value


def A(key):
    """The attribute that lets the runtime find this slot again."""
    return f' data-i18n="{key}"'


def asset(name):
    mime = "font/woff2" if name.endswith(".woff2") else "image/webp"
    return (
        "data:"
        + mime
        + ";base64,"
        + b64encode((ASSETS / name).read_bytes()).decode("ascii")
    )


def language_fonts():
    """The faces the languages other than English need, embedded.

    Each language that uses a script the Latin face does not cover ships
    its own subset, generated by fetch_fonts.py from the characters the
    translation actually prints. A face is added only once — the browser
    picks the face that holds the character, so the rules can coexist.

    The browser hides a face that fell behind its translation: a missing
    character is drawn by another font and nothing reports it. So the
    characters the language prints are checked against the list the face
    was cut for. A face that fell behind, a missing note or a missing face
    fails the build.
    """
    faces = ""
    directory = ASSETS / "fonts"
    if not directory.exists():
        return faces
    rerun = "Rerun: python3 src/fetch_fonts.py --code {code}"
    for code in sorted(FACES):
        coverage_path = directory / f"{code}.json"
        if not coverage_path.exists():
            raise SystemExit(
                f"assets/fonts/{coverage_path.name} is missing. "
                + rerun.format(code=code)
            )
        coverage = loads(coverage_path.read_text(encoding="utf-8"))
        uncut = sorted(set(characters(code)) - set(coverage.get("characters", "")))
        if uncut:
            raise SystemExit(
                f"assets/fonts/{coverage_path.name}: the {code} face was cut before the translation "
                f"printed {len(uncut)} of its characters ({''.join(uncut[:12])}). "
                + rerun.format(code=code)
            )
        family = coverage["family"]
        for name in coverage["files"]:
            path = directory / name
            if not path.exists():
                raise SystemExit(
                    f"assets/fonts/{name}: the face the coverage note lists is missing. "
                    + rerun.format(code=code)
                )
            weight = findall(r"-(\d+)\.woff2$", name)
            faces += (
                '@font-face{font-family:"%s";font-style:normal;font-weight:%s;'
                'font-display:swap;src:url("%s") format("woff2")}'
                % (family, weight[0] if weight else "400", asset(f"fonts/{name}"))
            )
    return faces


def links(keys):
    return [
        f'<a href="{e(SOURCES[key])}" target="_blank" rel="noopener"{A(f"src.{key}")}>{e(T(f"src.{key}"))}</a>'
        for key in keys
    ]


def stages(count):
    return "".join(
        f'<span class="fragment stage-fragment" data-fragment-index="{i}" aria-hidden="true"></span>'
        for i in range(count)
    )


def brand_strip(keys):
    if not keys:
        return ""
    images = []
    for key in keys:
        name, colour = MARKS[key]
        if key in ("opea", "vllm"):
            src = asset(f"stack-logos/{key}.webp")
        else:
            xml = (ASSETS / "stack-logos" / f"{key}.svg").read_text(encoding="utf-8")
            if colour:
                xml = sub(r"<svg(?=\s)", f'<svg fill="{colour}"', xml, count=1)
            src = "data:image/svg+xml;base64," + b64encode(xml.encode()).decode("ascii")
        images.append(f'<img src="{src}" alt="{e(name)}" title="{e(name)}">')
    return '<div class="brand-strip">' + "".join(images) + "</div>"


def blocks(prefix, items, css="blocks", guided=False, marks=()):
    return (
        '<div class="'
        + css
        + '">'
        + "".join(
            f'<article class="readout"{f" data-light={i}" if guided else ""}>'
            f'<div class="readout-heading">{brand_strip(marks[i]) if i < len(marks) else ""}'
            f"<h2{A(f'{prefix}.items.{i}.f0')}>{e(t(f'{prefix}.items.{i}.f0', item[0]))}</h2></div>"
            f"<p{A(f'{prefix}.items.{i}.f1')}>{e(t(f'{prefix}.items.{i}.f1', item[1]))}</p></article>"
            for i, item in enumerate(items)
        )
        + "</div>"
    )


def cover(prefix, slide):
    return (
        f'<img class="itu" src="{asset("epfl-itu.webp")}" alt="{e(T("chrome.itu.alt"))}" data-i18n-alt="chrome.itu.alt">'
        '<div class="cover-content">'
        f'<p class="eyebrow title-tag"{A(f"{prefix}.eyebrow")}>{e(t(f"{prefix}.eyebrow", slide.eyebrow))}</p>'
        f"<h1{A(f'{prefix}.title')}>{e(t(f'{prefix}.title', slide.title))}</h1>"
        f'<p class="cover-intro"{A(f"{prefix}.items.0.f1")}>{e(t(f"{prefix}.items.0.f1", slide.items[0][1]))}</p>'
        "</div>"
    )


def diagram_figure(n):
    """The diagram, with its label ready to be translated.

    The drawing itself stays in English — the labels inside a diagram
    are part of the picture. The alternative text that describes it is
    prose, so it is a slot the runtime fills.
    """
    svg = (WORK / "mermaid-svg" / f"{n:02}.svg").read_text(encoding="utf-8")
    key = f"diagram.{n:02}.description"
    # ONE description source: the build bakes the i18n slot into BOTH the
    # aria-label and the <desc> (replacing what the renderer baked from
    # diagrams.json), and the runtime's language switch rewrites both from
    # the same slot — the two never drift apart on a published figure.
    text = e(T(key))
    # The figure must carry exactly one aria-label and one <desc> for the
    # substitution to own — a stale SVG missing either is a build error,
    # not a silent no-op. (For English the text already equals what the
    # renderer baked from the same slot; equality is not a defect.)
    label_count = len(findall(r'aria-label="[^"]*"', svg))
    desc_count = len(findall(r"<desc>[^<]*</desc>", svg))
    if (label_count, desc_count) != (1, 1):
        raise SystemExit(
            f"{key}: mermaid-svg/{n:02}.svg must carry exactly one aria-label and one <desc>, "
            f"found {label_count}/{desc_count}"
        )
    described = sub(r"<desc>[^<]*</desc>", f"<desc>{text}</desc>", svg, count=1)
    labelled = sub(
        r'aria-label="[^"]*"', f'aria-label="{text}" data-i18n-aria="{key}"', described, count=1
    )
    return f'<figure class="diagram-paper">{labelled}</figure>'


def documented_diagram(prefix, slide, n):
    spec = DIAGRAMS[f"{n:02}"]
    explanation = blocks(
        prefix,
        slide.items,
        f"diagram-notes count-{len(slide.items)}",
        True,
        SLIDE_MARKS.get(n, ()),
    )
    return (
        f'<div class="scene mermaid-stage mermaid-{spec["layout"]}" data-scene>'
        f"{diagram_figure(n)}{explanation}{stages(len(slide.items))}</div>"
    )


def chapter_opening(prefix, slide):
    """The divider slide that opens a chapter.

    It carries its own slot keys: the slide it precedes reuses the same
    slide number, so the chapter's notes cannot live under that number.
    """
    number = slide.chapter_number
    title = T(f"chapter.{number}.title")
    summary = T(f"chapter.{number}.summary")
    notes = T(f"chapter.{number}.notes")
    track = "".join(
        f'<li style="--beat:{i}"{A(f"chapter.{number}.steps.{i}")}>{e(T(f"chapter.{number}.steps.{i}"))}</li>'
        for i in range(3)
    )
    return (
        Slide(
            "chapter-divider",
            title,
            slide.chapter,
            slide.timing,
            number,
            items=[],
            notes=notes,
        ),
        (
            '<div class="chapter-body">'
            f'<div class="chapter-intro"><h1{A(f"chapter.{number}.title")}>{e(title)}</h1>'
            f"<p{A(f'chapter.{number}.summary')}>{e(summary)}</p></div>"
            f'<div class="chapter-visual"><ol class="chapter-track">{track}</ol></div></div>'
        ),
        f"chapter.{number}.notes",
    )


MENU = (
    "completion",
    "s4exit",
    "adr015",
    "parity",
    "contract",
    "compose",
    "tracing",
    "archdiagram",
    "repo",
)


def resources(prefix, slide, n):
    # The menu lists the documentation this deck cites. A deck that leaves
    # a subject out therefore has no link to it: the short deck never
    # presents the OKF tooling, and its menu does not offer it.
    return '<div class="resources">' + "".join(links(slide.menu)) + "</div>"


def editorial(prefix, slide, n):
    if slide.layout == "finale":
        return f'<div class="scene finale-scene" data-scene>{blocks(prefix, slide.items, "finale-blocks", True)}{stages(len(slide.items))}</div>'
    return blocks(prefix, slide.items, slide.layout, marks=SLIDE_MARKS.get(n, ()))


def render(slide, n, position, total, chapters, opening=False):
    theme = "night" if not opening and slide.layout in {"cover", "finale"} else "day"
    num = f"{n:02}"
    display = f"{position:02}"
    identifier = f"chapter-{slide.chapter_number:02}" if opening else f"slide-{num}"
    prefix = f"s{n:02}"
    notes_key = f"{prefix}.notes"
    if opening:
        slide, opening_content, notes_key = chapter_opening(prefix, slide)
    header = (
        '<header class="slide-header"><div class="wordmark">GENIE<span>.AI</span></div>'
        '<span class="header-rule"></span>'
        f'<span class="chapter"{A(f"{prefix}.chapter")}>{e(t(f"{prefix}.chapter", slide.chapter))}</span></header>'
    )
    references = links(slide.sources)
    refs = " · ".join(references)
    footer = (
        '<footer class="slide-footer">'
        f'<div class="chapter-progress" aria-label="Chapter {slide.chapter_number} of {chapters}" data-i18n-aria="chrome.ui.chapterOf">'
        + "".join(
            f'<span class="{("current" if i == slide.chapter_number else "")}"></span>'
            for i in range(1, chapters + 1)
        )
        + f'</div><div class="source-links">{refs}</div><div class="slide-numbering">{display} / {total}</div></footer>'
    )
    if opening:
        content = opening_content
    elif slide.layout == "cover":
        content = cover(prefix, slide)
    else:
        eyebrow = (
            f'<p class="eyebrow"{A(f"{prefix}.eyebrow")}>{e(t(f"{prefix}.eyebrow", slide.eyebrow))}</p>'
            if slide.eyebrow
            else ""
        )
        takeaway = (
            f'<p class="slide-takeaway"{A(f"{prefix}.takeaway")}>{e(t(f"{prefix}.takeaway", slide.takeaway))}</p>'
            if slide.takeaway
            else ""
        )
        renderer = (
            documented_diagram
            if num in DIAGRAMS
            else (resources if slide.layout == "resources" else editorial)
        )
        content = (
            f'<div class="heading"><h1 class="slide-title"{A(f"{prefix}.title")}>{e(t(f"{prefix}.title", slide.title))}</h1>{eyebrow}</div>'
            f'<div class="slide-content">{renderer(prefix, slide, n)}{takeaway}</div>'
        )
    return (
        f'<section class="deck-slide layout-{slide.layout}" data-slide-theme="{theme}" id="{identifier}" '
        f'data-position="{display}" data-total="{total}" data-chapter="{e(slide.chapter)}" data-unit="{slide.chapter_number}" data-timing="{e(slide.timing)}">'
        f'<div class="slide-frame">{header}{content}{footer}</div>'
        f'<aside class="notes" hidden{A(notes_key)}>{e(t(notes_key, slide.notes))}</aside></section>'
    )


def build_slides(slides, numbers):
    """Render the slides, and the chapter openers that precede them.

    `numbers` is the set of slide numbers a variant shows. A slide keeps
    the number it holds in the slide file, so a variant that leaves slides
    out does not renumber the ones it keeps: the brand marks, the diagrams
    and the translation slots all keep their keys.
    """
    shown = [slide for i, slide in enumerate(slides, 1) if i in numbers]
    cited = {key for slide in shown for key in slide.sources}
    for slide in shown:
        if slide.layout == "resources":
            slide.menu = [key for key in MENU if key == "repo" or key in cited]
    sequence = []
    last_chapter = 1
    for i, slide in enumerate(slides, 1):
        if i not in numbers:
            continue
        if slide.chapter_number != last_chapter:
            sequence.append((slide, i, True))
            last_chapter = slide.chapter_number
        sequence.append((slide, i, False))
    total = len(sequence)
    # The footer's progress bar counts the chapters of the slide file, not
    # only the ones a variant shows.
    chapters = max(slide.chapter_number for slide in slides)
    return "\n".join(
        render(slide, i, position, total, chapters, opening)
        for position, (slide, i, opening) in enumerate(sequence, 1)
    )


def check_complete():
    """Fail the build when a language is missing a string.

    The runtime swaps translated text into the slots this build produced. A
    slot with no translation would keep its English text, so a gap here is
    an English sentence in the middle of a translated slide.
    """
    problems = []
    reference = set(TRANSLATION[CODES[0]])
    for code in CODES[1:]:
        missing = reference - set(TRANSLATION[code])
        extra = set(TRANSLATION[code]) - reference
        if missing:
            problems.append(
                f"{code}: missing {len(missing)} string(s): {', '.join(sorted(missing)[:8])}"
            )
        if extra:
            problems.append(
                f"{code}: {len(extra)} string(s) with no English counterpart: {', '.join(sorted(extra)[:8])}"
            )
    # Every interface file must carry the same keys, so a mistyped key in
    # one language cannot silently fall back to English.
    chrome_reference = set(CHROME[CODES[0]])
    for code in CODES[1:]:
        difference = chrome_reference ^ set(CHROME[code])
        if difference:
            problems.append(
                f"{code}.json: key set differs from English: {', '.join(sorted(difference)[:8])}"
            )
    if problems:
        raise SystemExit("Incomplete translation:\n  " + "\n  ".join(problems))


def ready_languages():
    """The languages that can be built: the English one and its translations.

    A language whose files are not there yet is not built — it simply does
    not appear in the selector. A language whose files ARE there but do not
    agree with English is a defect, and the build refuses it.
    """
    ready = [CODES[0]]
    for code in CODES[1:]:
        if (SLIDES / f"{code}.txt").exists() and (I18N / f"{code}.json").exists():
            ready.append(code)
    return ready


def keep(slides, variant):
    """The slide numbers a variant shows.

    A slide names the variants that show it, so the numbers follow the
    slide file rather than a list of its own: inserting a slide does not
    change what the other variants show.
    """
    numbers = {i for i, slide in enumerate(slides, 1) if variant in slide.variants}
    if not numbers:
        raise SystemExit(f"The {variant} variant shows no slide.")
    return numbers


def retime(slides, variant):
    """Apply the variant's chapter timings to the parsed slides.

    The timing a slide carries comes from the chapter it opens in the
    slide file. A variant that runs in another length declares its own
    timings, so the two decks do not carry the same clock. Every chapter
    the variant shows must have one, and it must not time a chapter it
    leaves out: a gap or a hole in the clock is a defect nothing on the
    page would show.
    """
    timings = VARIANTS[variant].get("timings")
    if not timings:
        return
    shown = {str(slide.chapter_number) for slide in slides if variant in slide.variants}
    missing = sorted(shown - set(timings))
    extra = sorted(set(timings) - shown)
    if missing:
        raise SystemExit(
            f"The {variant} variant has no timing for chapter(s) {', '.join(missing)}."
        )
    if extra:
        raise SystemExit(
            f"The {variant} variant times chapter(s) {', '.join(extra)} it does not show."
        )
    for slide in slides:
        slide.timing = timings[str(slide.chapter_number)]


def collect(variant):
    """Read every language, check they agree, and record the translations.

    The translations are recorded for the slides the variant shows: the
    runtime fills those slots, and a slot no language translated would keep
    its English text. Each language is rendered once, in its own language,
    and the first one is the content the page carries.
    """
    global ACTIVE, CODES
    codes = ready_languages()
    if len(codes) < len(CODES):
        missing = [code for code in CODES if code not in codes]
        print(f"Languages not built yet: {', '.join(missing)}")
    CODES = codes
    for code in CODES:
        TRANSLATION[code].clear()
    content = None
    reference = None
    for code in CODES:
        ACTIVE = code
        slides = parse(code)
        retime(slides, variant)
        if reference is None:
            reference = structure(slides)
        elif structure(slides) != reference:
            raise SystemExit(
                f"{code}.txt does not match the English structure: "
                f"{first_drift(structure(slides), reference)}"
            )
        problems = register_problems(code, slides)
        if problems:
            raise SystemExit("\n".join(problems))
        rendered = build_slides(slides, keep(slides, variant))
        if code == CODES[0]:
            content = rendered
    # The interface strings are not part of a slide: the buttons and the
    # controls live outside the deck. Each language's own file holds
    # them, so they are registered here and travel with the deck.
    for code in CODES:
        ACTIVE = code
        for key in CHROME[code]:
            T(key)
    check_complete()
    return content


def build(variant):
    """Render the deck once per language and merge them into one file."""
    global ACTIVE
    # The page itself is written in the first language; its interface must
    # carry every key the runtime reads, before anything renders.
    ACTIVE = CODES[0]
    missing = [key for key in runtime_keys() if key not in CHROME[ACTIVE]]
    if missing:
        raise SystemExit(f"i18n/{ACTIVE}.json is missing key(s) deck.js reads: {', '.join(missing)}")
    content = collect(variant)
    # The page itself is written in the first language.
    ACTIVE = CODES[0]
    artwork = {
        "globe": "epfl-globe",
        "wave": "epfl-wave",
        "footer": "epfl-footer",
        "waves-dark": "waves-dark",
    }
    art = (
        ":root{"
        + "".join(
            f'--art-{key}:url("{asset(name + ".webp")}");'
            for key, name in artwork.items()
        )
        + "}"
    )
    font = ""
    for subset, block in findall(
        r"/\* (latin(?:-ext)?|cyrillic) \*/\s*(@font-face[^}]+})",
        (ASSETS / "carlito-google.css").read_text(encoding="utf-8"),
    ):
        weight = findall(r"font-weight: (\d+)", block)[0]
        font += sub(
            r"url\([^)]+\)",
            f'url("{asset(f"carlito-{subset}-{weight}.woff2")}")',
            block,
        )
    font += language_fonts()
    reveal_css = (
        (REVEAL / "dist" / "reveal.css")
        .read_text(encoding="utf-8")
        .split("@media print{", 1)[0]
    )
    deck_css = "\n".join(
        (WORK / file).read_text(encoding="utf-8")
        for file in ("deck.css", "deck-motion.css")
    )
    css = reveal_css + font + art + deck_css
    js = (
        (REVEAL / "dist" / "reveal.js")
        .read_text(encoding="utf-8")
        .split("//# sourceMappingURL=")[0]
    )
    # The notes plugin is Reveal's own speaker view: the current slide,
    # the next one, the notes and the clock. It is bundled, so the deck
    # stays one file.
    notes_plugin = (REVEAL / "plugin" / "notes" / "notes.js").read_text(
        encoding="utf-8"
    )
    runtime = (WORK / "deck.js").read_text(encoding="utf-8")
    licence_paths = [REVEAL / "LICENSE", ASSETS / "carlito-LICENSE"]
    # The Arabic and Chinese faces travel with the deck, so their
    # licences travel with it too.
    licence_paths += sorted(ASSETS.glob("noto-*-LICENSE*"))
    license_notice = "\n\n".join(
        path.read_text(encoding="utf-8") for path in licence_paths
    )
    options = "".join(
        f'<option value="{locale["code"]}"{" selected" if locale["code"] == CODES[0] else ""}>'
        f"{e(locale['label'])}</option>"
        for locale in LOCALES
        if locale["code"] in CODES
    )
    controls = (
        '<nav id="deck-ui" aria-label="Presentation controls" data-i18n-aria="chrome.ui.controls">'
        '<button id="go-back" type="button" aria-label="Previous" data-i18n-aria="chrome.ui.previous">‹</button>'
        '<button id="go-forward" type="button" aria-label="Next" data-i18n-aria="chrome.ui.next">›</button>'
        f'<button id="deck-motion" type="button" title="Pause or resume animations (M)" aria-keyshortcuts="M"{A("chrome.ui.pause")}>{e(T("chrome.ui.pause"))}</button>'
        f'<button id="deck-notes" type="button"{A("chrome.ui.notes")}>{e(T("chrome.ui.notes"))}</button>'
        f'<button id="go-full" type="button"{A("chrome.ui.fullScreen")}>{e(T("chrome.ui.fullScreen"))}</button>'
        f'<label class="deck-language"><span class="visually-hidden"{A("chrome.ui.language")}>{e(T("chrome.ui.language"))}</span>'
        f'<select id="deck-language">{options}</select></label></nav>'
    )
    # The translations travel as one JSON blob; the runtime fills the slots.
    bundle = {
        "languages": [locale for locale in LOCALES if locale["code"] in CODES],
        "compactTitle": COMPACT_TITLE,
        "tightTitle": TIGHT_TITLE,
        "squeezeTitle": SQUEEZE_TITLE,
        "compactTakeaway": COMPACT_TAKEAWAY,
        "slots": {code: TRANSLATION[code] for code in CODES},
    }
    html = (
        f'<!doctype html><html lang="{CODES[0]}" dir="{DIRECTION[CODES[0]]}"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f'<meta name="description" content="{e(T("chrome.deck.description"))}" data-i18n-content="chrome.deck.description">'
        f'<title data-i18n="chrome.deck.title">{e(T("chrome.deck.title"))}</title>'
        f"<style>{css}</style></head><body>{controls}"
        f'<main class="reveal"><div class="slides">\n{content}\n</div></main>'
        f"<!-- Embedded component licences\n{license_notice}\n-->"
        f'<script id="deck-i18n" type="application/json">{dumps(bundle, ensure_ascii=False).replace("<", "\\u003c")}</script>'
        f"<script>{js}</script><script>{notes_plugin}</script><script>{runtime}</script></body></html>"
    )
    assert "</script" not in js.lower() and "</script" not in runtime.lower()
    assert "</script" not in notes_plugin.lower()
    return html


if __name__ == "__main__":
    parser = ArgumentParser(description="Build the standalone GENIE.AI presentation.")
    parser.add_argument(
        "--variant",
        choices=sorted(VARIANTS) + ["all"],
        default="all",
        help='The variant to build. "all" builds every one of them.',
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Where to write a single variant. Defaults to its published path.",
    )
    args = parser.parse_args()
    variants = sorted(VARIANTS) if args.variant == "all" else [args.variant]
    if args.output and len(variants) > 1:
        parser.error("--output writes one variant: name it with --variant")
    if args.output is None:
        unpublished = [variant for variant in variants if variant not in DEFAULT_OUTPUT]
        if unpublished:
            parser.error(f"no published path for: {', '.join(unpublished)}")
    # Every variant is rendered before the first one is written, so a
    # failure leaves no pair half-updated.
    pages = {variant: build(variant) for variant in variants}
    for variant, content in pages.items():
        target = args.output or DEFAULT_OUTPUT[variant]
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        print(target)
