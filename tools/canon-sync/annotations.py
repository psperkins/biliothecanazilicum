#!/usr/bin/env python3
"""Edit the site's scholarly annotations in batches, one Markdown file per song.

  python3 annotations.py score                 score every annotation on the site
  python3 annotations.py export "Song title"   write a song's annotations to source/drafts/
  python3 annotations.py export --all          write every song
  python3 annotations.py rewrite FILE [N ...]  draft rewrites (only annotations with 2+ tells,
                                               or the numbered ones; --redo to replace a rewrite)
  python3 annotations.py csv [FILE ...]        write approved annotations to source/ledger/annotations.csv

Nothing here changes the site. The CSV holds only annotations ticked "Approved"
whose text differs from the site's, ready for a Feeds update matched on UUID.

Settings come from .env, as for canon_sync.py. Rewrites use the AnythingLLM
workspace named in ANNOTATION_WORKSPACE (default: the-editor).
Only the Python standard library is used.
"""

from __future__ import annotations

import argparse
import csv
import html
import json
import os
import re
import sys
import time
import unicodedata

from canon_sync import HERE, SOURCE, http_json, ledger, load_env

DRAFTS = SOURCE / "drafts"
STATE = SOURCE / "ledger" / "annotations.json"
CSV_FILE = SOURCE / "ledger" / "annotations.csv"
PROMPT = HERE / "prompts" / "annotation-rewrite-prompt.txt"
LONG_SENTENCE = 23
THRESHOLD = 2

# What gives the annotations away is their sentence patterns, more than their words.
TELLS = {
    "hedged consensus": r"\b(?:generally|frequently|often|widely|commonly|traditionally|typically|usually|almost universally)\b"
                        r"|\b(?:has|have) (?:long |always )?been (?:regarded|interpreted|understood|considered|viewed|described|cited)\b",
    "contrast for effect": r"\bnot\b[^.!?]{2,110}?\bbut\b|\bneither\b[^.!?]{2,80}\bnor\b|\brather than\b|\bRather,|; rather,"
                           r"|\bUnlike\b|\bBy contrast\b|\bless [^.!?]{2,40} than\b",
    "unnamed authority": r"\b(?:[Ss]cholars|[Cc]ommentators|[Aa]rchivists|[Hh]istorians|[Pp]hilosophers|[Pp]hilologists|[Aa]uthorities|[Cc]ritics|[Ee]xperts|[Mm]odern scholarship)\b",
    "announced logic": r"\b(?:therefore|[Tt]hus|wherein|whereby|[Ff]or this reason|[Ii]mportantly|[Mm]oreover|[Ff]urthermore|[Uu]ltimately)\b",
    "announced importance": r"\b[Pp]erhaps (?:the|no)\b|\b[Pp]articular (?:attention|significance|interest|importance)\b|\bone of the (?:most|oldest|earliest)\b",
    "grand verbs": r"\b(?:serves?|functions?|stands?|acts?) as\b|\b(?:signif(?:y|ies)|symboli[sz]es?|represents?|underscores?|embod(?:y|ies))\b",
    "stock AI words": r"\b(?:tapestry|testament|liminal|intricate|interplay|delves?|profound(?:ly)?|transcends?|pivotal|multifaceted|nuanced|timeless)\b",
}

QUOTES = re.compile(r'["“]([^"“”]{12,}?)["”]')
ORIGINAL = re.compile(r"\n*^> \[!quote\]- Original[^\n]*(?:\n>[^\n]*)*", re.M)
REMARKS = re.compile(r"\n*^> \[!editor[^\n]*(?:\n>[^\n]*)*", re.M)
MARKER = re.compile(r"^%% annotation ([0-9a-f-]{36})[^\n]*%%\s*$", re.M)
CHECKBOX = re.compile(r"^- \[([ xX])\] Approved[^\n]*$", re.M)


# --------------------------------------------------------------------------
# The site
# --------------------------------------------------------------------------

def fetch_songs(cfg: dict) -> list[dict]:
    data = http_json(cfg["DRUPAL_BASE_URL"].rstrip("/") + "/izizop/songs")
    songs = data if isinstance(data, list) else data.get("data", [])
    if not songs:
        raise SystemExit("The site returned no songs.")
    for song in songs:
        song["title"] = html.unescape(song["title"])
        song["notes"] = sorted(song.get("notes") or [], key=lambda n: n["title"])
        for note in song["notes"]:
            note["title"] = html.unescape(note["title"])
            note["note"] = (note.get("note") or "").strip()
    return songs


# --------------------------------------------------------------------------
# Scoring
# --------------------------------------------------------------------------

def plain(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[*_>]|\\(?=\W)", "", text)).strip()


def without_quotes(text: str) -> str:
    """Quotations are kept word for word, so they are not scored."""
    return QUOTES.sub("“…”", plain(text))


def tells(text: str) -> dict[str, int]:
    prose = without_quotes(text)
    found = {name: len(re.findall(pattern, prose)) for name, pattern in TELLS.items()}
    return {name: n for name, n in found.items() if n}


def score(text: str) -> int:
    return sum(tells(text).values())


def level(points: int) -> str:
    return "light" if points < THRESHOLD else "medium" if points < 4 else "heavy"


def ends_on_quote(text: str) -> bool:
    return plain(text).endswith(('"', "”"))


def describe(text: str) -> str:
    return ", ".join(f"{name} {n}" for name, n in tells(text).items()) or "none found"


# --------------------------------------------------------------------------
# Files
# --------------------------------------------------------------------------

def slug(title: str) -> str:
    base = unicodedata.normalize("NFKD", title).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", base).strip("-")[:80] or "untitled"


def load_state() -> dict:
    return json.loads(STATE.read_text("utf-8")) if STATE.exists() else {}


def save_text(path, text: str):
    """Write through a temporary file, so an interruption can't leave half a file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(text, "utf-8")
    os.replace(temp, path)


def section_text(title: str, uuid: str, body: str, original: str | None, approved: bool = False) -> str:
    out = [f"## {title}", f"%% annotation {uuid} %%", f"- [{'x' if approved else ' '}] Approved", body.strip()]
    if original is not None:
        quoted = "\n".join(f"> {line}".rstrip() for line in original.splitlines())
        out.append(f"> [!quote]- Original ({score(original)} tells: {describe(original)})\n{quoted}")
    return "\n\n".join(out) + "\n"


def parse_file(text: str) -> tuple[str, list[dict]]:
    """Split a song file into its heading and its annotations."""
    head, *parts = re.split(r"^(?=## )", text, flags=re.M)
    sections = []
    for part in parts:
        title, _, rest = part.partition("\n")
        marker, box = MARKER.search(rest), CHECKBOX.search(rest)
        if not marker or not box:
            raise SystemExit(f"'{title[3:]}' has lost its %% annotation … %% line or its Approved checkbox. "
                             "Restore it (export again elsewhere to see the form) and retry.")
        body = CHECKBOX.sub("", MARKER.sub("", REMARKS.sub("", ORIGINAL.sub("", rest)), count=1), count=1)
        sections.append({"title": title[3:].strip(), "uuid": marker[1], "approved": box[1] in "xX",
                         "body": body.strip(), "rewritten": bool(ORIGINAL.search(rest)), "raw": part})
    return head, sections


def find_file(name: str):
    for path in (DRAFTS / name, DRAFTS / f"{name}.md", DRAFTS / f"{slug(name)}.md"):
        if path.is_file():
            return path
    raise SystemExit(f"No file {name} in source/drafts.")


# --------------------------------------------------------------------------
# Markdown to HTML, for the CSV
# --------------------------------------------------------------------------

def inline_html(text: str) -> str:
    text = html.escape(text, quote=False)
    held: list[str] = []
    text = re.sub(r"\\([\\*_`#>\[\]().!+-])", lambda m: held.append(m[1]) or f"\0{len(held) - 1}\0", text)
    text = re.sub(r"\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*", r"<strong><em>\1</em></strong>", text, flags=re.S)
    text = re.sub(r"\*\*(?=\S)(.+?)(?<=\S)\*\*", r"<strong>\1</strong>", text, flags=re.S)
    text = re.sub(r"(?<!\*)\*(?=\S)(.+?)(?<=\S)\*(?!\*)", r"<em>\1</em>", text, flags=re.S)
    text = re.sub(r"(?<!\w)_(?=\S)(.+?)(?<=\S)_(?!\w)", r"<em>\1</em>", text, flags=re.S)
    # The site's API and Obsidian both treat a single newline as a line break.
    text = re.sub(r"(?: +|\\)?\n", "<br>", text)
    return re.sub("\0(\\d+)\0", lambda m: held[int(m[1])], text)


def to_html(markdown: str) -> str:
    out = []
    for block in re.split(r"\n[ \t]*\n", markdown.strip()):
        lines = block.split("\n")
        if not block.strip():
            continue
        if all(line.lstrip().startswith(">") for line in lines):
            inner = "\n".join(re.sub(r"^\s*> ?", "", line) for line in lines)
            piece = "<blockquote>" + to_html(inner) + "</blockquote>"
            # Quoted paragraphs separated by a blank line belong to one quotation.
            if out and out[-1].endswith("</blockquote>"):
                out[-1] = out[-1][:-len("</blockquote>")] + piece[len("<blockquote>"):]
            else:
                out.append(piece)
        elif all(re.match(r"\s*[-*+] ", line) for line in lines):
            out.append("<ul>" + "".join("<li>" + inline_html(re.sub(r"^\s*[-*+] ", "", line)) + "</li>" for line in lines) + "</ul>")
        elif heading := re.fullmatch(r"(#{2,6}) (.+)", block.strip()):
            out.append(f"<h{len(heading[1])}>{inline_html(heading[2])}</h{len(heading[1])}>")
        else:
            out.append("<p>" + inline_html(block.strip()) + "</p>")
    return "".join(out)


# --------------------------------------------------------------------------
# Rewriting
# --------------------------------------------------------------------------

def norm_quote(text: str) -> str:
    text = plain(text).translate(str.maketrans("“”‘’", "\"\"''"))
    return re.sub(r"\s+", " ", text).lower()


def names(text: str) -> set[str]:
    """Capitalized words that aren't just starting a sentence, and numbers."""
    found = set(re.findall(r"(?<![.!?:\"“”] )(?<!^)\b(?:[A-Z][\w'’-]*[a-z]|[A-Z]+-\d+|\d+)\b", plain(text)))
    return {re.sub(r"['’]s$", "", name) for name in found}


def problems(original: str, rewrite: str) -> list[str]:
    """Things to look at in a rewrite. An empty list means the automatic checks passed."""
    out = []
    new = norm_quote(rewrite)
    # Compare quotations a line at a time: some run over several paragraphs.
    for line in re.findall(r"(?<!\*)\*(?!\*)([^*]{12,}?)\*(?!\*)", original) + QUOTES.findall(original):
        wanted = norm_quote(line).strip('" ')
        if wanted and wanted not in new:
            out.append(f'quotation changed or missing: "{plain(line)[:70]}"')
    if len(re.findall(r'^\*+["“]', rewrite, re.M)) < len(re.findall(r'^\*+["“]', original, re.M)):
        out.append("a quotation has lost its italics")
    before, after = (len(re.split(r"\n\s*\n", text.strip())) for text in (original, rewrite))
    if after < before:
        out.append(f"{before} paragraphs became {after}: keep the original paragraphs")
    everywhere = lambda text: set(re.findall(r"[\w'’-]+", re.sub(r"['’]s\b", "", plain(text)).lower()))
    lost = sorted(n for n in names(original) if n.lower() not in everywhere(rewrite))
    added = sorted(n for n in names(rewrite) if n.lower() not in everywhere(original))
    if lost:
        out.append("names or terms missing: " + ", ".join(lost))
    if added:
        out.append("names or terms not in the original: " + ", ".join(added))
    for term in re.findall(r"\*\*(.+?)\*\*", original):
        if f"**{term.strip()}" not in rewrite:
            out.append(f"no longer bold: {plain(term)}")
    ratio = len(plain(rewrite).split()) / max(1, len(plain(original).split()))
    if ratio < 0.5 or ratio > 1.15:
        out.append(f"length is {ratio:.0%} of the original")
    if score(rewrite) >= THRESHOLD:
        out.append("tells remaining: " + describe(rewrite))
    long = [s for s in re.split(r"(?<=[.!?]) ", without_quotes(rewrite)) if len(s.split()) > LONG_SENTENCE + 5]
    if len(long) > 1:
        out.append(f"{len(long)} long sentences")
    return list(dict.fromkeys(out))


def ask(cfg: dict, messages: list[dict]) -> str:
    workspace = os.environ.get("ANNOTATION_WORKSPACE") or cfg.get("ANNOTATION_WORKSPACE") or "the-editor"
    data = http_json(cfg["ANYTHINGLLM_URL"].rstrip("/") + "/api/v1/openai/chat/completions", "POST",
                     {"model": workspace, "stream": False, "temperature": 0.4, "messages": messages},
                     {"Authorization": f"Bearer {cfg['ANYTHINGLLM_API_KEY']}"}, timeout=900)
    reply = (data.get("choices") or [{}])[0].get("message", {}).get("content") or ""
    return re.sub(r"^.*</think>", "", reply, flags=re.S).strip()


def extract(reply: str, original: str) -> str | None:
    found = re.search(r"^\W*REWRITE\W*$\n(.+)", reply, re.S | re.M)
    if not found or "<think>" in reply:
        return None
    text = re.sub(r"\n[ \t]+\n", "\n\n", found[1].strip().strip("`").strip())
    if not re.search(r"[^\n]\n[^\n]", original):
        # The original only has whole paragraphs; the model sometimes drops the blank line.
        text = re.sub(r"\n+", "\n\n", text)
    return text or None


def draft_rewrite(cfg: dict, original: str) -> tuple[str | None, list[str]]:
    """Ask for a rewrite, and once more if the checks find something. Keeps the better one."""
    messages = [{"role": "system", "content": PROMPT.read_text("utf-8")}, {"role": "user", "content": original}]
    best, best_issues = None, ["the model gave no usable reply"]
    for _ in range(2):
        text = extract(ask(cfg, messages), original)
        if text is None:
            continue
        issues = problems(original, text)
        if best is None or len(issues) < len(best_issues):
            best, best_issues = text, issues
        if not issues:
            break
        messages = messages[:2] + [
            {"role": "assistant", "content": f"REWRITE:\n{text}"},
            {"role": "user", "content": "Correct these points and reply again in the same form, CLAIMS then REWRITE:\n- " + "\n- ".join(issues)},
        ]
    return best, best_issues


# --------------------------------------------------------------------------
# Commands
# --------------------------------------------------------------------------

def cmd_score(cfg: dict):
    notes = [(song["title"], note) for song in fetch_songs(cfg) for note in song["notes"]]
    by_level = {"heavy": 0, "medium": 0, "light": 0}
    songs: dict[str, list[int]] = {}
    for song, note in notes:
        points = score(note["note"])
        by_level[level(points)] += 1
        songs.setdefault(song, []).append(points)
    print(f"{len(notes)} annotations on {len(songs)} songs: " + ", ".join(f"{n} {name}" for name, n in by_level.items()))
    print(f"{sum(ends_on_quote(n['note']) for _, n in notes)} end on a quotation\n")
    totals = {name: sum(1 for _, n in notes if name in tells(n["note"])) for name in TELLS}
    for name, count in sorted(totals.items(), key=lambda item: -item[1]):
        print(f"  {name:22} in {count:3} annotations")
    print("\nSongs, most tells first:")
    for song, points in sorted(songs.items(), key=lambda item: -sum(item[1])):
        print(f"  {sum(points):3} tells in {len(points)} annotations  {song}")


def cmd_export(cfg: dict, title: str | None, everything: bool, force: bool):
    if not title and not everything:
        raise SystemExit("Give a song title, or --all.")
    songs = [s for s in fetch_songs(cfg) if s["notes"]]
    if not everything:
        wanted = slug(title)
        songs = [s for s in songs if slug(s["title"]) == wanted] or [s for s in songs if wanted in slug(s["title"])]
        if len(songs) != 1:
            raise SystemExit("No song matches." if not songs else "Several songs match: " + "; ".join(s["title"] for s in songs))
    state = load_state()
    for song in songs:
        path = DRAFTS / f"{slug(song['title'])}.md"
        if path.exists() and not force:
            print(f"kept     {path.name} (already there; --force replaces it)")
            continue
        parts = [f"# {song['title']}\n"]
        for note in song["notes"]:
            state[note["uuid"]] = {"nid": note["nid"], "title": note["title"], "song": song["title"],
                                   "changed": note["changed"], "original": note["note"]}
            parts.append(section_text(note["title"], note["uuid"], note["note"], None))
        save_text(path, "\n".join(parts))
        # Saved after each file, so the originals are always on record for what was written.
        save_text(STATE, json.dumps(state, ensure_ascii=False, indent=1))
        ledger("exported", f"drafts/{path.name}", f"({len(song['notes'])} annotations)")
        print(f"exported {path.name}")
        for i, note in enumerate(song["notes"], 1):
            points = score(note["note"])
            print(f"  {i:2}. {points:2} {level(points):6} {note['title']}")


def cmd_rewrite(cfg: dict, name: str, numbers: list[int], redo: bool):
    path = find_file(name)
    state = load_state()
    count = len(parse_file(path.read_text("utf-8"))[1])
    if bad := [n for n in numbers if not 1 <= n <= count]:
        raise SystemExit(f"{path.name} has {count} annotations; no number {bad[0]}.")
    for index in range(count):
        section = parse_file(path.read_text("utf-8"))[1][index]
        label = f"{index + 1:2}. {section['title']}"
        original = state.get(section["uuid"], {}).get("original")
        if original is None:
            print(f"{label}: skipped, not exported by this tool")
        elif numbers and index + 1 not in numbers:
            continue
        elif section["approved"]:
            print(f"{label}: skipped, already approved")
        elif section["body"] != original and not (redo and section["rewritten"]):
            print(f"{label}: skipped, already changed" + ("; --redo replaces the rewrite" if section["rewritten"] else " by hand"))
        elif not numbers and score(original) < THRESHOLD:
            print(f"{label}: skipped, light ({score(original)})")
        else:
            start = time.time()
            text, issues = draft_rewrite(cfg, original)
            if text is None:
                print(f"{label}: no usable reply, left as it was", flush=True)
                continue
            # Read again: the file may have been edited in Obsidian while the model worked.
            head, sections = parse_file(path.read_text("utf-8"))
            now = next((s for s in sections if s["uuid"] == section["uuid"]), None)
            if now is None or now["raw"] != section["raw"]:
                print(f"{label}: you changed this one meanwhile, so the rewrite was dropped", flush=True)
                continue
            now["raw"] = section_text(section["title"], section["uuid"], text, original) + "\n"
            save_text(path, (head + "".join(s["raw"] for s in sections)).rstrip("\n") + "\n")
            print(f"{label}: {score(original)} -> {score(text)} tells, {time.time() - start:.0f}s"
                  + ("".join(f"\n      check: {issue}" for issue in issues)), flush=True)
    ledger("rewrote", f"drafts/{path.name}")


def cmd_csv(cfg: dict, files: list[str]):
    paths = [find_file(f) for f in files] or sorted(p for p in DRAFTS.glob("*.md") if MARKER.search(p.read_text("utf-8")))
    state = load_state()
    live = {note["uuid"]: note for song in fetch_songs(cfg) for note in song["notes"]}
    rows, waiting = [], 0
    for path in paths:
        for section in parse_file(path.read_text("utf-8"))[1]:
            original = state.get(section["uuid"], {}).get("original")
            if not section["approved"]:
                waiting += 1
            elif section["uuid"] not in live:
                print(f"left out: {section['title']} is no longer on the site")
            elif live[section["uuid"]]["note"] != original:
                print(f"left out: {section['title']} was edited on the site after the export")
            elif not section["body"]:
                print(f"left out: {section['title']} is empty")
            elif section["body"] != original:
                rows.append({"uuid": section["uuid"], "title": section["title"], "field_notes": to_html(section["body"])})
    CSV_FILE.parent.mkdir(parents=True, exist_ok=True)
    with CSV_FILE.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, ["uuid", "title", "field_notes"])
        writer.writeheader()
        writer.writerows(rows)
    print(f"{len(rows)} approved annotations written to source/ledger/{CSV_FILE.name}; {waiting} not approved yet")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("score", help="score every annotation on the site")
    export = commands.add_parser("export", help="write a song's annotations to source/drafts")
    export.add_argument("title", nargs="?")
    export.add_argument("--all", action="store_true", help="every song")
    export.add_argument("--force", action="store_true", help="replace files that are already there")
    rewrite = commands.add_parser("rewrite", help="draft rewrites in a file")
    rewrite.add_argument("file")
    rewrite.add_argument("numbers", nargs="*", type=int, help="only these annotations, whatever their score")
    rewrite.add_argument("--redo", action="store_true", help="replace rewrites that aren't approved")
    to_csv = commands.add_parser("csv", help="write approved annotations for the import")
    to_csv.add_argument("files", nargs="*")
    args = parser.parse_args()
    cfg = load_env()
    if args.command == "score":
        cmd_score(cfg)
    elif args.command == "export":
        cmd_export(cfg, args.title, args.all, args.force)
    elif args.command == "rewrite":
        cmd_rewrite(cfg, args.file, args.numbers, args.redo)
    else:
        cmd_csv(cfg, args.files)


if __name__ == "__main__":
    sys.exit(main())
