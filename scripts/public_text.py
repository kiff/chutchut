"""This repository is public, the whole of it: its code, docs and tests say each rule as itself, never where it came from.

So nothing names a planning thread, its project manager, a dated decision, a coding session's link, or a team's own name
for its working lanes and reviewers.
Those names are matched by the first 16 hex digits of their SHA-256, so this file doesn't spell them out either. To add
one: printf %s NAME | sha256sum | cut -c1-16. GitHub logins stay only where they do something: the files in KEEP, with this check and its test.

Run from the repository's root: `python3 scripts/public_text.py`. It prints each line it finds and exits 1, else "clean".
It reads every file's path too, changes/ and KEEP's included: a file named for a branch carries the branch's words, and a
branch can carry a name (`changes/<branch>.md`), so a name in a path is found as a run of the path's words.
`--text` checks what's on stdin instead: a pull request's title, body or review (.github/workflows/public-text-pr.yml).
`--text FILE` checks that file's text. Anything more after `--text` is refused, so a text is never passed over by being
taken for a path.
"""

import hashlib
import re
import subprocess
import sys

# The one list every public repo shares (sorted; sha256sum of it, one a line, starts 0a2516b678766769).
NAMES = set("""
018a7f9527b114ab 0344d07edb285217 20cca48ece26c362 21f4f8f2bc86bc89 2ad06b22b301f873 3726111e555e250c
3c00d0a9d4c2eb08 3c32e58c6fc3cf62 4a25962615e31ac6 50077b782480811e 53dd1be914bd441c 6ce2da740ecd217f
94c6cdf43ac3f929 a74b534355e685fc ab63a9b276c86bec afb42e3f1a4bce7e b19bcb7210dc28b5 bd184cdc7aea9ef8
be896ac583d76627 cb722454717333e5 cc08ee574c0c12ff d184eb5cf606a3eb d1cac6ef5a9ddbd1 d419916f176e52d3 ea0edce134693c74
f5068c4b858ead38 f66e74c6b8883a1f f7e70b38b6f58885 fd4341df4c430ac6 fe9c6bd7a66301f4
""".split())
MONTH = r"(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*"
SAID = re.compile(
    r"kiff/work\b|\bthe P[M]\b|\bP[M]'s\b|\(P[M][ ,)]|\bP[M] [0-9]{1,2}(:[0-9]{2}| " + MONTH + r")"
    r"|\b(review|probe|ask|point|negatives|read) (on|of)( [A-Za-z0-9/_.-]*#[0-9]+)?\)"
    rf"|\bowner(?:'s|,) [0-9]{{1,2}} {MONTH}\b"
    # A status line's own words: a hand-off ("READY" with an arrow) or a board's line ("BOARD:").
    r"|\bREADY\s*(?:→|->)|\bBOARD:"
    # A coding session's own link: private, and it names the session that wrote the change.
    r"|claude\.ai/code/session_"
)
WORD = re.compile(r"(?<![\w-])[a-z0-9]+(?:-[a-z0-9]+)*(?![\w-])")
# Where a login does something: who reviews what, who may merge, and their tests and docs.
KEEP = {
    ".github/CODEOWNERS", ".github/automerge.json", "scripts/test_automerge.py", "scripts/test_codeowners.py",
    "docs/maintaining.md", "scripts/public_text.py", "scripts/test_public_text.py",
}
# Another pull request's changelog fragment can't be changed (scripts/changelog.py check): its wording is fixed when a
# release folds it into CHANGELOG.md, which this check reads.
SKIP_DIRS = ("changes/",)


# Names a pull request's text must not carry, though the code may: a service's name that is also an infrastructure id here.
TEXT_NAMES = {"6661e32e60209123"}
# A private planning item named by its bare number, without its owner ("work#12"): a pull request's text can't carry it.
# The code isn't read for it yet, since older comments still cite one; the full form (owner/work#12) is caught everywhere.
TEXT_SAID = re.compile(r"\bwork#[0-9]+")


# The most parts a name may have: every name on the list has two or fewer; this leaves room to spare.
RUN_PARTS = 8


def named(line, in_text=False):
    """What in a line names a thread, a lane, its manager or a dated rule; None when nothing does."""
    said = SAID.search(line) or (in_text and TEXT_SAID.search(line))
    if said:
        return said.group()
    # Any run of a word's parts joined by "-", as `path_named` reads a path's: a name inside a longer hyphenated word
    # ("<name>-like", "pre-<name>") is still that name, as the merge's own check reads it. A run is at most RUN_PARTS
    # parts, so a word of many parts, which anyone can write in a review, costs a few hashes a part, never its square.
    for w in WORD.finditer(line.lower()):
        parts = w.group().split("-")
        for i in range(len(parts)):
            for j in range(i + 1, min(len(parts), i + RUN_PARTS) + 1):
                run = "-".join(parts[i:j])
                h = hashlib.sha256(run.encode()).hexdigest()[:16]
                if h in NAMES or (in_text and h in TEXT_NAMES):
                    return run
    return None


def path_named(path):
    """What in a file's path names a thread, a lane or a login: any run of a part's words (letters and digits), joined by
    "-" as a branch's are when it names a file; None when nothing does."""
    for part in path.lower().split("/"):
        words = re.findall(r"[a-z0-9]+", part)
        for i in range(len(words)):
            for j in range(i + 1, len(words) + 1):
                run = "-".join(words[i:j])
                if hashlib.sha256(run.encode()).hexdigest()[:16] in NAMES:
                    return run
    return None


def in_text(lines):
    """What a pull request's title, body or review says (read from stdin by --text): each line that names us, numbered."""
    return [f"line {n}: {line.strip()[:160]}" for n, line in enumerate(lines, 1) if named(line, in_text=True)]


def main():
    if sys.argv[1:2] == ["--text"]:
        # UTF-8 whatever the platform's default (Windows reads stdin as cp1252), so an emoji can't fail the check.
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8")
        if len(sys.argv) > 3:
            print("--text takes stdin or one file, nothing more")
            return 1
        if len(sys.argv) == 3:
            with open(sys.argv[2], encoding="utf-8") as f:
                text = f.read()
        else:
            text = sys.stdin.read()
        found = in_text(text.splitlines())
        if found:
            print("This pull request's text names a thread, a lane, its manager, a dated rule or a coding session's link; say what changed and why:")
            print("\n".join(found))
            return 1
        print("clean")
        return 0
    files = subprocess.run(["git", "ls-files", "-z"], capture_output=True, check=True).stdout.decode().split("\0")
    found = []
    for path in files:
        if path and (said := path_named(path)):
            found.append(f"{path}: its name says '{said}'")
    for path in files:
        if not path or path in KEEP or path.startswith(SKIP_DIRS):
            continue
        try:
            with open(path, encoding="utf-8") as f:
                text = f.read()
        except (UnicodeDecodeError, IsADirectoryError, FileNotFoundError):
            continue  # binary, a submodule or gone: no words to read
        for n, line in enumerate(text.splitlines(), 1):
            if named(line):
                found.append(f"{path}:{n}: {line.strip()[:160]}")
    if found:
        print("Public text names a thread, a lane, its manager, a dated rule or a coding session's link; say the rule itself:")
        print("\n".join(found))
        return 1
    print("clean")
    return 0


if __name__ == "__main__":
    sys.exit(main())
