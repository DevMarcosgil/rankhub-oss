#!/usr/bin/env python3
"""Build the RankHub Agent Playbook workbook and its Markdown twin from data/playbook.json.

    python3 scripts/build-playbook.py

Writes docs/project/RankHub-Agent-Playbook.xlsx (sheets: Start Here, Loop, Tool Catalog, Recon Template,
SWOT Template, Cadence, Rules, Decision Rules, Gates, Baseline, SWOT (live), Competitor Recon) and docs/project/RankHub-Agent-Playbook.md (same content, compact, for a CLI
agent). Run scripts/check-playbook.mjs --write first when ia.js or the playbook changed.
"""
import json
import re
from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

ROOT = Path(__file__).resolve().parent.parent
PB = json.loads((ROOT / "data" / "playbook.json").read_text(encoding="utf-8"))
OUT_X = ROOT / "docs" / "project" / "RankHub-Agent-Playbook.xlsx"
OUT_M = ROOT / "docs" / "project" / "RankHub-Agent-Playbook.md"
LIVE = "https://ops.example.com"

HEAD_FONT = Font(bold=True, color="FFFFFF")
HEAD_FILL = PatternFill("solid", fgColor="2F4F3A")
PHASE_FILL = PatternFill("solid", fgColor="E8EFE9")
WRAP = Alignment(wrap_text=True, vertical="top")

PHASE = {p["phase"]: p["title"] for p in PB["loop"]}
STEPS = [dict(s, phase=p["phase"], phase_title=p["title"]) for p in PB["loop"] for s in p["steps"]]
CAT = PB["tools"]

CADENCE_BUCKETS = [
    ("Daily", re.compile(r"daily|every session", re.I)),
    ("Weekly", re.compile(r"weekly|monday|tuesday|wednesday|friday|after each", re.I)),
    ("Monthly", re.compile(r"monthly|1st", re.I)),
    ("Quarterly / once", re.compile(r"quarter|once", re.I)),
]


def sheet(wb, title, headers, rows, widths, first=False):
    ws = wb.active if first else wb.create_sheet()
    ws.title = title
    ws.append(headers)
    for c in ws[1]:
        c.font = HEAD_FONT
        c.fill = HEAD_FILL
        c.alignment = WRAP
    for r in rows:
        ws.append(["" if v is None else v for v in r])
    for i, w in enumerate(widths, start=1):
        ws.column_dimensions[get_column_letter(i)].width = w
    for row in ws.iter_rows(min_row=2):
        for c in row:
            c.alignment = WRAP
    ws.freeze_panes = "A2"
    return ws


def j(v, sep=", "):
    if v is None:
        return ""
    if isinstance(v, list):
        return sep.join(str(x) for x in v)
    return str(v)


def phases_of(e):
    return j([f"{n} {PHASE.get(n, '')}".strip() for n in e.get("phases", [])])


def read_fields(e):
    rf = (e.get("agent") or {}).get("read_fields") or {}
    parts = []
    if rf.get("kpis"):
        parts.append("kpis: " + "; ".join(rf["kpis"]))
    if rf.get("tables"):
        parts.append("tables: " + "; ".join(rf["tables"]))
    if rf.get("columns"):
        parts.append("columns: " + ", ".join(rf["columns"]))
    if rf.get("view"):
        parts.append("custom view: " + rf["view"])
    if rf.get("note"):
        parts.append(rf["note"])
    return "\n".join(parts)


def build_xlsx():
    wb = Workbook()

    # Start Here: how to use the workbook + the loop as rows.
    rows = [["Goal", PB["goal"], ""], ["Who it is for", PB["audience"], ""], ["", "", ""]]
    for i, s in enumerate(PB["start_here"], start=1):
        rows.append([f"Start {i}", s, ""])
    rows.append(["", "", ""])
    rows.append(["How to use this workbook", "Loop = the ordered steps, numbered 1..N; do them top to bottom. Tool Catalog = every RankHub page and how to read it. Recon / SWOT Template = the fields to fill per competitor and per business. Cadence = what runs daily, weekly, monthly. Rules = never break these.", ""])
    rows.append(["Live site", LIVE, "Tool paths below are relative to it."])
    rows.append(["", "", ""])
    rows.append(["THE LOOP", "Phase goal", "Steps"])
    ws = sheet(wb, "Start Here", ["Item", "Detail", "Notes"], rows, [26, 100, 40], first=True)
    for p in PB["loop"]:
        ws.append([f"Phase {p['phase']}: {p['title']}", p["goal"], f"steps {p['steps'][0]['n']}-{p['steps'][-1]['n']}"])
        for c in ws[ws.max_row]:
            c.fill = PHASE_FILL
            c.alignment = WRAP
        ws.cell(ws.max_row, 1).font = Font(bold=True)
    ws.append(["Then", "Repeat from phase 1 (step 1.1) each month; phase 0, Execute and Measure steps run on their cadence.", ""])
    ws.append(["", "", ""])
    ws.append(["Agent API", "", ""])
    for ep in PB["api"]["endpoints"]:
        ws.append([f"{ep['method']} {ep['path']}", ep["returns"], ""])
    ws.append(["Auth", PB["api"]["auth"], ""])
    for k, v in PB["api"]["states"].items():
        ws.append([f"state: {k}", v, ""])
    ws.append(["", "", ""])
    for k, v in PB["cost_classes"].items():
        ws.append([f"cost: {k}", v, ""])
    for row in ws.iter_rows(min_row=2):
        for c in row:
            c.alignment = WRAP

    # Loop: one row per step.
    sheet(wb, "Loop",
          ["#", "Step", "Phase", "Do this", "RankHub tools", "Inputs", "Look at", "Decision it drives", "Rule of thumb / threshold", "Output", "Who acts", "Cadence", "Cost"],
          [[s["n"], s["id"], f"{s['phase']} {s['phase_title']}", s["title"], j(s["tools"], "\n"), s["inputs"], s["look_at"], s["decision"], s["rule"], s["output"], s["actor"], s["cadence"], s["cost"]] for s in STEPS],
          [5, 6, 18, 26, 30, 26, 34, 32, 44, 26, 12, 16, 12])

    # Tool Catalog.
    sheet(wb, "Tool Catalog",
          ["Key", "Tool", "Path", "Toolkit", "Purpose", "Question it answers", "Decision it informs", "How a human uses it", "How an agent uses it", "Agent JSON URL", "Fields to read (from the handler)", "Loop phases", "Cadence", "Cost class", "Cost note", "Dependencies", "Blocker", "Data source", "Handler file"],
          [[k, e["title"], LIVE + e["path"], e["toolkit"], e["purpose"], e["question"], e["decision"], e["human"], (e.get("agent") or {}).get("how", "") + ("\n" + e["agent"]["fields_note"] if e.get("agent", {}).get("fields_note") else ""), (e.get("agent") or {}).get("json_url", ""), read_fields(e), phases_of(e), e["cadence"], e["cost_class"], e["cost_note"], j(e.get("dependencies"), "\n"), e.get("blocker"), e.get("source"), e.get("handler_file")] for k, e in CAT.items()],
          [24, 22, 34, 9, 40, 34, 34, 34, 48, 40, 48, 18, 16, 12, 40, 40, 34, 24, 22])

    rt = PB["recon_template"]
    sheet(wb, "Recon Template",
          ["Field", "Tool that supplies it", "Where to read it", "Competitor 1", "Competitor 2", "Competitor 3"],
          [[f["field"], f["tool"], f["how"], "", "", ""] for f in rt["fields"]],
          [28, 30, 50, 22, 22, 22])
    wb["Recon Template"].append([])
    wb["Recon Template"].append([f"One sheet per {rt['per']}. Empty value = 'not available (reason)', never a guess. Every value carries its fetched-at."])

    sw = PB["swot_template"]
    rows = [["Item field", f["field"], "", f["how"]] for f in sw["item_fields"]]
    names = {"S": "Strength", "W": "Weakness", "O": "Opportunity", "T": "Threat"}
    for q, items in sw["prompts"].items():
        for f in items:
            rows.append([names[q], f["field"], f["tool"], f["how"]])
    sheet(wb, "SWOT Template", ["Quadrant", "Look for", "Tool", "Evidence / what goes in it"], rows, [16, 34, 32, 60])
    wb["SWOT Template"].append([])
    wb["SWOT Template"].append([f"One SWOT per {sw['per']}. Score each item impact 1-5 x confidence 1-5; keep the top 3 per quadrant."])

    rows = []
    for label, rx in CADENCE_BUCKETS:
        for s in STEPS:
            if rx.search(s["cadence"]):
                rows.append([label, s["n"], s["id"], s["title"], j(s["tools"], "\n"), s["cadence"], s["actor"], s["cost"]])
    sheet(wb, "Cadence", ["Bucket", "#", "Step", "Do this", "Tools", "When exactly", "Who", "Cost"], rows, [16, 5, 6, 34, 34, 24, 14, 12])

    if PB.get("cadence_plan"):
        ws = wb["Cadence"]
        ws.append([])
        ws.append(["Summary", "", "", "What runs"])
        for c in PB["cadence_plan"]:
            ws.append([c["when"], "", "", c["what"]])

    sheet(wb, "Rules", ["Id", "Rule"], [[r["id"], r["rule"]] for r in PB["rules"]], [6, 120])

    if PB.get("decision_rules"):
        sheet(wb, "Decision Rules", ["Id", "Rule", "Trigger", "Action", "Tool"],
              [[r["id"], r["rule"], r["trigger"], r["action"], r.get("tool", "")] for r in PB["decision_rules"]], [6, 20, 44, 70, 26])
    if PB.get("gates"):
        sheet(wb, "Gates", ["Action", "Who approves"], [[g["action"], g["approver"]] for g in PB["gates"]], [50, 90])

    mi = PB.get("market_intel")
    if mi:
        rows = []
        for b in mi["businesses"]:
            for m in b["baseline"]:
                rows.append([b["business"], m["metric"], m["value"], m["tool"]])
            if b.get("note") and not b["baseline"]:
                rows.append([b["business"], "(none yet)", b["note"], ""])
        sheet(wb, "Baseline", ["Business", "Metric", f"Value ({mi['as_of']})", "Re-measure with"], rows, [22, 40, 50, 28])
        names = {"S": "Strength", "W": "Weakness", "O": "Opportunity", "T": "Threat"}
        sheet(wb, "SWOT (live)", ["Business", "Quadrant", "Finding", "Evidence"],
              [[b["business"], names[x["q"]], x["finding"], x["evidence"]] for b in mi["businesses"] for x in b["swot"]], [22, 14, 90, 30])
        sheet(wb, "Competitor Recon", ["Business", "Competitor", "Where they compete", f"Numbers ({mi['as_of']})", "Our response"],
              [[b["business"], c["name"], c["where"], c["numbers"], c["response"]] for b in mi["businesses"] for c in b["competitors"]], [22, 34, 22, 60, 50])
        for t in ("Baseline", "SWOT (live)", "Competitor Recon"):
            wb[t].append([])
            wb[t].append([f"Source: {mi['source']}. {mi['note']}"])

    OUT_X.parent.mkdir(parents=True, exist_ok=True)
    wb.save(OUT_X)


def md_cell(v):
    return j(v).replace("|", "/").replace("\n", " ")


def build_md():
    L = [f"# {PB['title']}", "", f"Generated from `data/playbook.json` by `scripts/build-playbook.py` ({PB.get('generated_at', '')}). Do not edit by hand. Live: {LIVE}", "",
         f"**Goal.** {PB['goal']}", "", f"**For.** {PB['audience']}", "", "## Start here", ""]
    L += [f"{i}. {s}" for i, s in enumerate(PB["start_here"], start=1)]
    L += ["", "## Agent API", "", f"Auth: {PB['api']['auth']}", ""]
    L += [f"- `{ep['method']} {ep['path']}`: {ep['returns']}" for ep in PB["api"]["endpoints"]]
    L += ["", "View-model states: " + "; ".join(f"`{k}` {v}" for k, v in PB["api"]["states"].items()), "",
          "Cost classes: " + "; ".join(f"`{k}` {v}" for k, v in PB["cost_classes"].items()), "", "## Rules", ""]
    L += [f"- **{r['id']}** {r['rule']}" for r in PB["rules"]]
    if PB.get("decision_rules"):
        L += ["", "## Decision rules", "", "| Id | Rule | Trigger | Action | Tool |", "|---|---|---|---|---|"]
        L += [f"| {r['id']} | {md_cell(r['rule'])} | {md_cell(r['trigger'])} | {md_cell(r['action'])} | `{r.get('tool', '')}` |" for r in PB["decision_rules"]]
    if PB.get("gates"):
        L += ["", "## Gates", ""] + [f"- **{g['action']}**: {g['approver']}" for g in PB["gates"]]
    L += ["", f"## The loop ({len(STEPS)} steps)", ""]
    for p in PB["loop"]:
        L += [f"### Phase {p['phase']}: {p['title']}", "", p["goal"], ""]
        for s in p["steps"]:
            L.append(f"**{s['n']}. [{s['id']}] {s['title']}** ({s['actor']}, {s['cadence']}, cost {s['cost']}). Tools: {', '.join('`' + t + '`' for t in s['tools'])}. Inputs: {s['inputs']}. Look at: {s['look_at']}. Decision: {s['decision']} Rule: {s['rule']} Output: {s['output']}.")
            L.append("")
    L += ["Then repeat from step 1.1 each month.", "", "## Cadence", ""]
    for label, rx in CADENCE_BUCKETS:
        hits = [s for s in STEPS if rx.search(s["cadence"])]
        L.append(f"- **{label}**: " + "; ".join(f"{s['n']} {s['title']} ({s['cadence']})" for s in hits))
    for c in PB.get("cadence_plan", []):
        L.append(f"- *{c['when']} summary*: {c['what']}")
    mi = PB.get("market_intel")
    if mi:
        L += ["", f"## Market intel ({mi['as_of']})", "", f"Source: {mi['source']}. {mi['note']}", ""]
        for b in mi["businesses"]:
            L += [f"### {b['business']} ({b['domain']})", ""]
            if b.get("note"):
                L += [b["note"], ""]
            L += [f"- {m['metric']}: {m['value']} (`{m['tool']}`)" for m in b["baseline"]]
            if b["swot"]:
                L += ["", "SWOT:"] + [f"- **{x['q']}** {x['finding']} ({x['evidence']})" for x in b["swot"]]
            if b["competitors"]:
                L += ["", "| Competitor | Where | Numbers | Our response |", "|---|---|---|---|"]
                L += [f"| {c['name']} | {c['where']} | {md_cell(c['numbers'])} | {md_cell(c['response'])} |" for c in b["competitors"]]
            L.append("")
    L += ["", "## Recon template (per competitor)", "", "| Field | Tool | Where to read it |", "|---|---|---|"]
    L += [f"| {f['field']} | {md_cell(f['tool'])} | {md_cell(f['how'])} |" for f in PB["recon_template"]["fields"]]
    sw = PB["swot_template"]
    L += ["", f"## SWOT template (per {sw['per']})", "", "Item fields: " + "; ".join(f"`{f['field']}` {f['how']}" for f in sw["item_fields"]), ""]
    for q, items in sw["prompts"].items():
        L.append(f"- **{q}**: " + "; ".join(f"{f['field']} ({f['tool']}: {f['how']})" for f in items))
    L += ["", f"## Tool catalog ({len(CAT)})", "", "| Tool | JSON | Question | Decision | Phases | Cadence | Cost | Blocker |", "|---|---|---|---|---|---|---|---|"]
    for k, e in CAT.items():
        L.append(f"| {e['title']} | `{md_cell((e.get('agent') or {}).get('json_url', ''))}` | {md_cell(e['question'])} | {md_cell(e['decision'])} | {md_cell(e.get('phases'))} | {md_cell(e['cadence'])} | {e['cost_class']} | {md_cell(e.get('blocker'))} |")
    L += ["", "### How an agent reads each tool", ""]
    for k, e in CAT.items():
        L.append(f"- **{k}**: {md_cell((e.get('agent') or {}).get('how', ''))}")
    L.append("")
    OUT_M.write_text("\n".join(L), encoding="utf-8")


if __name__ == "__main__":
    build_xlsx()
    build_md()
    print(f"wrote {OUT_X.relative_to(ROOT)} and {OUT_M.relative_to(ROOT)}: {len(STEPS)} loop steps, {len(CAT)} tools")
