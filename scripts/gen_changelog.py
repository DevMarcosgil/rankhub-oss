#!/usr/bin/env python3
"""Generate CHANGELOG.md and docs/project/VERSIONS.md from `git log --first-parent origin/main`.

Author tag precedence for each entry (first rule that decides wins):
  1. head branch of the PR: cursor/ -> Cursor, claude/ -> Claude, codex|copilot|gemini|... -> Other LLM.
     The PR number comes from a "(#N)" suffix or "Merge pull request #N"; the head branch comes from
     docs/project/pr-branches.json first, then `gh pr view N --json headRefName` (cached back into that
     file), else from the merge subject.
  2. author names of the branch commits, when origin/<branch> still exists
     ("Cursor Agent" -> Cursor, "Claude*" -> Claude, other LLM names -> Other LLM).
  3. Co-authored-by / Claude-Session trailers (own body and merged second-parent commits),
     then the commit author / committer name. Claude-Session always means Claude.
  4. otherwise Human.

A hand-written `## [Unreleased]` section in CHANGELOG.md is preserved on regeneration.
Live commit and migration count come from docs/project/live.json.
Set GEN_NO_GH=1 to never call gh.
"""
import json, os, re, shutil, subprocess, sys, collections

REF = "origin/main"
PLACEHOLDER = "- Nothing yet."
OLD_PLACEHOLDERS = {PLACEHOLDER, "- Nothing merged to `main` yet beyond the latest version below."}
LLM_OTHER = re.compile(r"copilot|codex|gemini|gpt|openai|aider|devin|grok|llama|deepseek", re.I)
BRANCH_OTHER = re.compile(r"^(codex|copilot|gemini|gpt|openai|aider|devin|grok|llama|deepseek)[/-]", re.I)
SEP = "\x1e"; F = "\x1f"
EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbbc4904"


def git(*a, check=True):
    r = subprocess.run(["git", *a], capture_output=True, text=True, encoding="utf-8")
    if check and r.returncode != 0:
        raise RuntimeError("git %s failed: %s" % (" ".join(a), r.stderr.strip()))
    return r.stdout


def trailers(text):
    return "\n".join(l for l in text.splitlines() if re.match(r"(?i)co-authored-by|claude-session|generated with", l))


def tag_from_branch(branch):
    b = (branch or "").lower()
    if b.startswith("cursor/"): return "Cursor"
    if b.startswith("claude/"): return "Claude"
    if BRANCH_OTHER.match(b): return "Other LLM"
    return None


def tag_from_names(names):
    """names: iterable of commit author names."""
    found = set()
    for n in names:
        nl = (n or "").lower()
        if "cursor" in nl: found.add("Cursor")
        elif nl.startswith("claude"): found.add("Claude")
        elif LLM_OTHER.search(nl): found.add("Other LLM")
    for t in ("Cursor", "Claude", "Other LLM"):
        if t in found: return t
    return None


def tag_from_trailers(tr):
    low = (tr or "").lower()
    if "claude-session" in low: return "Claude"
    if "cursor" in low: return "Cursor"
    if "claude" in low: return "Claude"
    if LLM_OTHER.search(low): return "Other LLM"
    return None


def classify(branch="", branch_authors=(), tr="", an="", cn=""):
    """Pure tag precedence; returns Claude / Cursor / Human / Other LLM."""
    return (tag_from_branch(branch)
            or tag_from_names(branch_authors)
            or tag_from_trailers(tr)
            or tag_from_names([an, cn])
            or "Human")


def load_json(path, default):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def save_pr_cache(path, cache):
    cache = dict(sorted(cache.items(), key=lambda kv: int(kv[0]) if kv[0].isdigit() else 0))
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(cache, indent=1) + "\n")


def resolve_pr_branch(pr, cache, use_gh=True):
    """Cache first, then gh (adds to cache), else ''. Mutates cache."""
    if not pr: return ""
    if pr in cache: return cache[pr]
    if use_gh and shutil.which("gh") and not os.environ.get("GEN_NO_GH"):
        try:
            r = subprocess.run(["gh", "pr", "view", pr, "--json", "headRefName", "-q", ".headRefName"],
                               capture_output=True, text=True, encoding="utf-8", timeout=20)
            name = r.stdout.strip()
            if r.returncode == 0 and name:
                cache[pr] = name
                return name
        except (OSError, subprocess.SubprocessError):
            pass
    return ""


def split_unreleased(text):
    """Return the list of body lines under `## [Unreleased]` (blank edges trimmed), or [] if none."""
    lines = text.splitlines()
    try:
        i = next(k for k, l in enumerate(lines) if l.strip().lower().startswith("## [unreleased]"))
    except StopIteration:
        return []
    body = []
    for l in lines[i + 1:]:
        if l.startswith("## ["): break
        body.append(l)
    while body and not body[0].strip(): body.pop(0)
    while body and not body[-1].strip(): body.pop()
    return body


def unreleased_block(existing_text):
    body = split_unreleased(existing_text or "")
    real = [l for l in body if l.strip() and l.strip() not in OLD_PLACEHOLDERS]
    return body if real else [PLACEHOLDER]


def branch_exists(branch):
    return bool(branch) and git("rev-parse", "--verify", "-q", "refs/remotes/origin/" + branch, check=False).strip() != ""


def cat(e):
    s = e["summary"].lower()
    if re.search(r"\bfix|bug|repair|hotfix|regress|patch|correct", s): return "Fixed"
    if re.search(r"\badd|new\b|phase|build|launch|introduc|create|implement|\bRF\d|lane", s): return "Added"
    return "Changed"


def build_entries(cache):
    raw = git("log", "--first-parent", REF, f"--format=%H{F}%h{F}%P{F}%an{F}%cn{F}%cs{F}%s{F}%b{SEP}")
    entries = []
    for rec in raw.split(SEP):
        rec = rec.strip("\n")
        if not rec: continue
        full, sha, parents, an, cn, date, subj, body = rec.split(F, 7)
        parents = parents.split()
        branch = ""; pr = None
        m = re.match(r"Merge pull request #(\d+) from [^/]+/(\S+)", subj)
        if m:
            pr, branch = m.group(1), m.group(2)
        else:
            m2 = re.search(r"\(#(\d+)\)\s*$", subj)
            if m2: pr = m2.group(1)
        if pr and pr in cache:
            branch = cache[pr]
        elif pr and not branch:
            branch = resolve_pr_branch(pr, cache)
        tr = trailers(body)
        authors = []
        if len(parents) > 1:
            rng = f"{parents[0]}..{parents[1]}"
            tr += "\n" + trailers(git("log", rng, "--format=%B"))
            authors += git("log", rng, "--format=%an").splitlines()
        elif branch_exists(branch):
            authors += git("log", "--format=%an", f"{REF}..origin/{branch}", check=False).splitlines()
        if m:
            first = next((l.strip() for l in body.splitlines() if l.strip()), "")
            summary = first if first and not first.lower().startswith(("co-authored", "claude-session")) else branch.replace("-", " ").replace("/", ": ")
        else:
            summary = re.sub(r"\s*\(#\d+\)\s*$", "", subj)
        tag = classify(branch, authors, tr, an, cn)
        base = parents[0] if parents else EMPTY_TREE
        if parents:
            dt = git("diff", "--name-status", "--diff-filter=A", base, full, "--", "migrations")
        else:
            dt = git("diff-tree", "--root", "-r", "--name-status", "--diff-filter=A", "--no-commit-id", full, "--", "migrations")
        mig = [l.split("\t")[1] for l in dt.splitlines()]
        mig_total = len(git("ls-tree", "-r", "--name-only", full, "--", "migrations").splitlines())
        entries.append(dict(sha=sha, full=full, pr=pr, date=date, summary=summary, tag=tag,
                            mig=[x.split("/")[-1] for x in mig], mig_total=mig_total, branch=branch))
    return entries


def line(e):
    ref = f"#{e['pr']} " if e["pr"] else ""
    mg = f" Migrations: {', '.join(e['mig'])}." if e["mig"] else ""
    return f"- {e['summary']} ({ref}`{e['sha']}`) [{e['tag']}]{mg}"


def main():
    os.chdir(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    live = load_json("docs/project/live.json", {"sha": "", "migrations": None})
    live_sha = str(live.get("sha") or "")
    cache_path = "docs/project/pr-branches.json"
    cache = load_json(cache_path, {})
    before = dict(cache)
    entries = build_entries(cache)
    if cache != before: save_pr_cache(cache_path, cache)
    existing = ""
    if os.path.exists("CHANGELOG.md"):
        with open("CHANGELOG.md", encoding="utf-8") as fh: existing = fh.read()
    days = collections.OrderedDict()
    for e in entries: days.setdefault(e["date"], []).append(e)
    out = ["# Changelog", "",
           "All notable changes to RankHub (ops.example.com). Format: Keep a Changelog. Versions are calendar versions, one per day of merge to `main` (`YYYY.MM.DD`, a later release the same day is `YYYY.MM.DD.2`), newest first.",
           "Dated sections are generated by `scripts/gen_changelog.py` from `git log --first-parent origin/main`; do not hand-edit them. `## [Unreleased]` is hand-written (one line per change, tagged) and is preserved on regeneration; `npm run release` moves it into a dated section. Tags [Claude] [Cursor] [Human] [Other LLM]: PR head branch (`docs/project/pr-branches.json`), then branch commit authors, then Co-Authored-By / Claude-Session trailers, else [Human].",
           "", "## [Unreleased]", ""] + unreleased_block(existing) + [""]
    for d, es in days.items():
        v = d.replace("-", ".")
        out += [f"## [{v}] - {d}", ""]
        if len(es) >= 4:
            for c in ("Added", "Changed", "Fixed"):
                sub = [e for e in es if cat(e) == c]
                if sub: out += [f"### {c}", ""] + [line(e) for e in sub] + [""]
        else:
            out += [line(e) for e in es] + [""]
    with open("CHANGELOG.md", "w", encoding="utf-8", newline="\n") as fh: fh.write("\n".join(out))
    v = ["# Versions", "", "Calendar versions, one per day of merge to `main`. Migrations count is the total `migrations/` files at that version's last commit. Generated by `scripts/gen_changelog.py`; `npm run release` adds a row when a commit is deployed. Live commit: `docs/project/live.json`.", "", "| Version | Date | Last commit | Migrations | Live? |", "|---|---|---|---|---|"]
    for d, es in days.items():
        last = es[0]
        live_mark = "LIVE (ops.example.com/healthz)" if live_sha and last["sha"].startswith(live_sha) else ""
        v.append(f"| {d.replace('-', '.')} | {d} | `{last['sha']}` | {last['mig_total']} | {live_mark} |")
    v.append("")
    with open("docs/project/VERSIONS.md", "w", encoding="utf-8", newline="\n") as fh: fh.write("\n".join(v))
    c = collections.Counter(e["tag"] for e in entries)
    live_entry = next((e for e in entries if live_sha and e["sha"].startswith(live_sha)), None)
    if live_entry and live.get("migrations") is not None and live_entry["mig_total"] != live["migrations"]:
        print("WARNING: live.json says %s migrations but %s has %s" % (live["migrations"], live_sha, live_entry["mig_total"]))
    print(len(days), len(entries), dict(c), "live_mig_check", live_entry["mig_total"] if live_entry else None)


if __name__ == "__main__":
    main()
