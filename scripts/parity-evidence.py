"""Reconcile the December registers offline against an immutable Git tree.

Run from the repository root. The exports stay outside the repository. The
snapshot pins the export bytes so no unreviewed strings enter the report.
"""
import argparse
import csv
import hashlib
import io
import json
import posixpath
import re
import subprocess
from collections import Counter, defaultdict
from pathlib import Path

BASE = '8aecec9b68f412e651e599ce8e43d439578966e4'
OUTPUT = 'docs/parity/evidence-2026-12-12'
EXPORTS = {
    'missing': ('missing-features-register.json', 407, 'a5a31b24161b3426e3860329c1a5225b5fd5d2bc56150d6533cad9a421fca40f'),
    'future': ('future-needs-register.json', 512, '2da812269fe5ea3d7ea58cd04b30c107eed231818195ba3c30bb091b061ca5cf'),
    'ai': ('ai-seo-idea-bank.json', 191, '187c715f81a16217913200a65a00b7070a25d3dc7962adbed461e4ee5d4f5a97'),
}
MASTER = 'docs/re/gohighlevel/parity-2026-11-01/MASTER-LIST.tsv'
SEM = 'docs/api-parity/semrush-recheck-2026-11-29.csv'
CAM = 'docs/teardown/companycam-recheck-2026-11-29.csv'
AI = 'docs/AISEO-101-200.md'
ROS = 'docs/ros-v11/ROS-10-APP-FEATURE-MATRIX-2026-12-11.md'
TABLES = {
    'docs/BLUEBEAM-GAP-AUDIT.md': (r'BB-[A-Z]\d+', 2),
    'docs/JOBNIMBUS-GAP-AUDIT.md': (r'JN-\d+', 3),
    'docs/re/roofr/PARITY-MASTER.md': (r'R[A-Z]-[\w-]+', 3),
}
BUCKETS = ['implementation', 'test', 'docs', 'migration', 'other']
# A test importing application wiring says too little about a specific feature.
GENERIC = {'src/app.js', 'src/config.js', 'src/security.js', 'src/ia.js',
           'src/tools/index.js', 'src/crm/store.js', 'src/field/store.js', 'src/db.js'}
# Existing modules to inspect for custom keys. A candidate never contributes
# to direct match counts. A matching filename alone cannot establish behavior.
REVIEW = {
    'JOBBER-BOOKING': 'src/field/booking-link.js',
    'JOBBER-HUB': 'src/field/portal-client-hub.js',
    'JOBBER-FOLLOWUP': 'src/field/quote-followup-policy.js',
    'PLAT-TWILIO': 'src/crm/phone/twilio.js',
    'PLAT-GOODLEAP': 'src/field/goodleap.js',
    'PLAT-SUPPLIERS': 'src/field/suppliers.js',
    'GBP-API': 'src/social/gbp.js',
    'GBP-CAL': 'src/crm/calendar-connections.js',
    'GBP-ADS': 'src/ads/google.js',
    'GBP-MAPS': 'src/engines/gbp-monitor.js',
    'GBP-FIRECRAWL': 'src/backlinks/firecrawl.js',
    'GBP-GA4ENV': 'src/engines/ga4-health.js',
    'CE-PRICE': 'src/field/estimating.js',
    'CE-DEPTH': 'src/field/estimating-math.js',
    'CE-XACTEXPORT': 'src/field/estimating-xml.js',
    'CE-VENDORLIST': 'src/field/estimating.js',
    'Estimating': 'src/field/estimate-pdf.js',
    'Estimate editor': 'src/tools/field-estimating.js',
    'Proposals': 'src/field/proposal-preview.js',
    'Sketch editor': 'src/field/sketch-pro-store.js',
    'Firecrawl': 'src/future/pack-b-engine.js',
    'ROS / Grow': 'src/tools/seo-audit.js',
    'RC-H': 'src/field/proposal-sections.js',
}


# Manual reading of the workbench imports and the grouped 101–200 ledger.
# Many of these are draft worksheets with a narrower scope than the original idea.
AI_ADJACENT = {
    'local-data': [101,114,159,165],
    'source-report': [102,*range(108,113),161,170],
    'first-party': [*range(103,108),162],
    'outreach-packet': [113,*range(115,128)],
    'crawl-funnel': [138],
    'reputation-review': range(145,158),
    'evidence-guides': [160,163,168,169],
    'faq-bank': [166],
    'citation-review': [167,189,197,200],
    'discovery-review': range(173,186),
    'owned-evidence': [191,192,193,198,199],
}
for module, numbers in AI_ADJACENT.items():
    for number in numbers:
        REVIEW[f'AISEO-{number:03d}'] = f'src/seo/aiseo-{module}.js'
REVIEW['AISEO-172'] = 'src/content/aiseo-format-packet.js'


def check(value, message):
    if not value:
        raise ValueError(message)


def load_exports(directory):
    rows = []
    for register, (filename, expected, digest) in EXPORTS.items():
        matches = list(directory.rglob(filename))
        check(len(matches) == 1, f'Expected one {filename}')
        payload = matches[0].read_bytes()
        check(hashlib.sha256(payload).hexdigest() == digest, 'Unexpected export revision for ' + filename)
        records = json.loads(payload)['records']
        check(len(records) == expected, 'Unexpected record count')
        for index, record in enumerate(records, 1):
            source = record.get('source_id') or record.get('aiseo_id') or ''
            # The camera export uses area + feature text as a join key. The
            # corresponding CSV line identifies it without reproducing copy.
            public_id = source if re.fullmatch(r'[A-Za-z0-9/][A-Za-z0-9_./:{}*-]*', source) else ''
            state = record['status'].split()[0].lower()
            state = {"can't": 'excluded', 'not': 'future'}.get(state, state)
            check(state in ('partial','missing','blocked','unverified','future','logged','done','built','excluded','idea'), 'New status')
            rows.append(dict(row=f'{register}-{index:03d}', register=register,
                             register_id=record.get('id') or record.get('aiseo_id') or '',
                             lane=record.get('lane') or 'AI SEO', source_id=public_id,
                             source_state=state, section=record.get('section') or '', rank=record.get('top_rank') or '', join=source))
    check(len({r['register_id'] for r in rows if r['register_id']}) == 1102, 'Register ID collision')
    return rows


def bucket(path):
    folder = path.split('/')[0]
    if folder == 'test' and path.endswith(('.test.js', '.test.mjs')):
        return 'test'
    if folder in ('src', 'public', 'views', 'mobile') and path.endswith(('.js','.mjs','.swift','.ejs','.css')):
        if not path.startswith('public/vendor/'):
            return 'implementation'
    if folder == 'migrations' and path.endswith('.sql'):
        return 'migration'
    if folder == 'docs' or path.endswith('.md'):
        return 'docs'
    return 'other'


def scan(tree, keys):
    hits = defaultdict(lambda: defaultdict(dict))
    inventory, ledgers, paths = Counter(), {}, set()
    test_imports = defaultdict(dict)
    import_path = re.compile(r'''(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}/[^'"\s]+\.m?js)['"]''')
    # Group by prefix so ordinary prose can be skipped without comparing
    # each word against all 1,000+ identifiers. A bare "rank" is generic.
    groups = defaultdict(list)
    for key in keys - {'rank'}:
        groups[key[:3]].append(key[3:])
    branches = [re.escape(k) + '(?:' + '|'.join(re.escape(t) for t in sorted(v,key=lambda t:(-len(t),t))) + ')'
                for k,v in sorted(groups.items())]
    pattern = re.compile(r'(?<![A-Za-z0-9_-])(?:' + '|'.join(branches) + r')(?![A-Za-z0-9_-])')
    listing = subprocess.check_output(['git','ls-tree','-rz','--full-tree',tree])
    with subprocess.Popen(['git','cat-file','--batch'], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as git:
        for entry in listing.split(b'\0'):
            if not entry:
                continue
            metadata, rawpath = entry.split(b'\t', 1)
            path = rawpath.decode()
            paths.add(path)
            mode, kind, oid = metadata.split()
            if (path == 'scripts/gates/baseline.json' or path.startswith('docs/parity/evidence-') or
                    path in ('scripts/parity-evidence.py', 'test/parity.evidence.test.js') or
                    mode == b'120000' or kind != b'blob' or
                    re.search(r'(^|/)\.env($|\.)|\.(pem|key|p12|pfx)$', path)):
                inventory['excluded'] += 1
                continue
            git.stdin.write(oid + b'\n')
            git.stdin.flush()
            size = int(git.stdout.readline().split()[2])
            data = git.stdout.read(size)
            check(git.stdout.read(1) == b'\n', 'Git stream ended unexpectedly')
            try:
                text = data.decode('utf-8-sig')
                if '\0' in text:
                    raise UnicodeError
            except UnicodeError:
                inventory['binary'] += 1
                continue
            group = bucket(path)
            inventory[group] += 1
            if group == 'test':
                for match in import_path.finditer(text):
                    source = posixpath.normpath(posixpath.join(posixpath.dirname(path), match[1]))
                    test_imports[source].setdefault(path, 1 + text.count('\n', 0, match.start()))
            if path.startswith('docs/') and (path.endswith(('.tsv','.csv')) or path in TABLES or path in (AI, ROS)):
                ledgers[path] = text
            # Match whole case-sensitive IDs. Do not expand numeric ranges,
            # count bare register numbers, or use the names of features.
            previous = 0
            line = 1
            for match in pattern.finditer(text):
                # A slash after an API path means another endpoint. For compact
                # lists like AISEO-037/038 only the full first ID is literal.
                if match[0].startswith('/') and text.startswith('/',match.end()):
                    continue
                line += text.count('\n', previous, match.start())
                previous = match.start()
                hits[match.group()][group].setdefault(path, line)
        git.stdin.close()
        check(git.wait() == 0, 'Unable to read snapshot')
    check(sum(inventory.values()) == len(paths), 'Uncounted tracked files')
    return hits, inventory, ledgers, paths, test_imports


def tabular(path, text):
    reader = csv.reader(io.StringIO(text), delimiter='\t' if path.endswith('.tsv') else ',')
    fields = next(reader)
    while True:
        line = reader.line_num + 1
        row = next(reader, None)
        if row is None:
            return
        if row:
            yield line, dict(zip(fields, row))


def ledger_index(rows, ledgers, paths):
    index, totals = {}, {}
    for path, text in sorted(ledgers.items()):
        if path in TABLES:
            regex, column = TABLES[path]
            counts = Counter()
            for line, raw in enumerate(text.splitlines(), 1):
                columns = [s.strip() for s in re.split(r'(?<!\\)\|', raw.strip(' |'))]
                key = columns[0]
                if re.fullmatch(regex, key) and (len(columns) > column):
                    if key == 'BB-H07' and columns[column] == 'See H.':
                        continue
                    check(key not in index, 'Duplicate ledger key ' + key)
                    status = 'skip' if key.startswith('BB-S') else columns[column].split()[0].lower().strip(',.')
                    if status == 'needs':
                        status = 'needs-vendor'
                    if columns[column] == 'Built, not clicked':
                        status = 'built-unclicked'
                    index[key] = (f'{path}:{line}', status, raw)
                    counts[status] += 1
            totals[path] = counts
        elif path == ROS:
            names = Counter(posixpath.basename(p) for p in paths if bucket(p)=='implementation')
            refs = [name for raw in text.splitlines() if raw.startswith('| **')
                    for name in re.findall(r'`([^`]+\.(?:js|ejs|css))`', raw.split('|')[2])]
            totals[path] = Counter('unique basename' if names[n] == 1 else 'ambiguous' if names[n] else 'absent' for n in refs)
        elif path == AI:
            for line, raw in enumerate(text.splitlines(), 1):
                key = raw.strip(' |').split('|')[0].strip()
                if re.fullmatch(r'[0-9, –-]+', key) and key[:1].isdigit():
                    for part in key.split(','):
                        endpoints = re.split('[–-]', part)
                        for num in range(int(endpoints[0]), int(endpoints[-1]) + 1):
                            ident = f'AISEO-{num:03d}'
                            check(ident not in index, 'Duplicate AI ledger ID')
                            index[ident] = (f'{path}:{line}', 'disposition', raw)
            totals[path] = Counter({'listed':sum(k.startswith('AISEO-') for k in index)})
        elif path == SEM:
            records = list(tabular(path, text))
            open_reports = [(n,r) for n,r in records if r['status_2026_11_29'] != 'exists']
            sem = sorted((r for r in rows if r['lane']=='Semrush'), key=lambda r:r['register_id'])
            # A single path can have several HTTP methods. Require exact order
            # across all 90 report keys before using the historical row numbers.
            check([r['join'] for r in sem] == [r['report'] for _,r in open_reports], 'Semrush row alignment changed')
            for source, (line,row) in zip(sem,open_reports):
                index[source['row']] = (f'{path}:{line}', row['class'], row['evidence_or_blocker'])
            totals[path] = Counter(r['status_2026_11_29'] for _,r in records)
        elif path in (MASTER,CAM):
            counts = Counter()
            for line,row in tabular(path,text):
                key = row['id'] if path == MASTER else row['area']+'-'+row['feature']
                state = row['verdict'] if path == MASTER else row['status_2026_11_29']
                state = state.partition(':')[0]
                check(key not in index, 'Duplicate ledger key at ' + path)
                index[key] = (f'{path}:{line}', state, row['evidence'])
                counts[state] += 1
            totals[path] = counts
        elif path.startswith('docs/api-parity/') and path.endswith('-map.tsv'):
            totals[path] = Counter(row['status'] for _,row in tabular(path,text))
        elif path.endswith(('-features.csv','feature-inventory.tsv','GAPS.tsv','FEATURE-MAP.tsv')):
            totals[path] = Counter({'inventory':sum(1 for _ in tabular(path,text))})
    return index, totals


def review(row):
    if row['source_state'] in ('done','built'):
        return 'recheck prior result'
    if row['source_state'] == 'excluded':
        return 'scope or license'
    if row['source_state'] == 'blocked':
        return 'dependency check'
    if row['rank']:
        return 'priority idea'
    if row['implementation'] and row['test']:
        return 'exercise workflow'
    if row['implementation']:
        return 'find behavior test'
    if row['candidate']:
        return 'inspect adjacent module'
    return 'trace by behavior'


def reconcile(rows, hits, index, paths, test_imports):
    for row in rows:
        raw = row.pop('join')
        key = row['row'] if row['lane'] == 'Semrush' else raw.removesuffix('*')
        ledger, snapshot, text = index.get(key, ('','',''))
        row.update(ledger=ledger, ledger_state=snapshot)
        # Asterisk indicates a variant. Link the parent ledger for navigation,
        # but don't credit the parent's code and tests to the variant.
        for group in BUCKETS:
            matches = hits[row['source_id']][group]
            files = {p: matches[p] for p in sorted(matches, key=lambda p: (p in GENERIC,p))}
            row[group+'_files'] = len(files)
            row[group] = next((f'{p}:{line}' for p,line in files.items()), '')
        refs = re.findall(r'\b(?:src|views|public|mobile)/[\w./-]+?\.(?:m?js|swift|ejs|css)\b', text)
        row['candidate'] = ''
        row['basis'] = ''
        for path in refs + [REVIEW.get(raw, REVIEW.get(row['lane'], ''))]:
            if path in paths and path not in GENERIC and bucket(path)=='implementation':
                row.update(candidate=path, basis='ledger' if path in refs else 'reviewer')
                break
        # Imports help reviewers find tests written without the original vendor
        # ID. This remains a lead even if the module has a single export.
        row['test_import'], row['import_target'] = '', ''
        for target in [*hits[row['source_id']]['implementation'], row['candidate']]:
            if target not in GENERIC and test_imports.get(target):
                test, line = next(iter(test_imports[target].items()))
                row['test_import'], row['import_target'] = f'{test}:{line}', target
                break
        row['review'] = review(row)
        for value in row.values():
            check(not re.search(r'^\s*[+@=-]|[",\r\n]', str(value)), 'Unsafe spreadsheet value')


def summary(tree, inventory, totals, rows):
    out = ['# Register evidence at ' + tree[:12], '',
           'Generated by `scripts/parity-evidence.py`. See [review notes](README.md) for the method and limits.', '',
           f'The Git tree contains {sum(inventory.values()):,} tracked paths. The scan classified every path.', '',
           '| File group | Files |', '| --- | ---: |']
    out += [f'| {k} | {inventory[k]:,} |' for k in BUCKETS + ['binary','excluded']]
    out += ['', '## Direct ID matches by lane', '',
            'Each number counts export rows. A match can be in a comment, a test name or a historical ledger. These counts do not establish feature coverage.', '',
            '| Lane | Rows | Ledger | Code or UI | Tests | Both | Docs | Migration | No code ID, adjacent module only |',
            '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |']
    for lane in sorted({r['lane'] for r in rows}) + ['Total']:
        sample = [r for r in rows if lane=='Total' or r['lane']==lane]
        counts = [len(sample), *[sum(bool(r[k]) for r in sample) for k in ('ledger','implementation','test')]]
        counts += [sum(bool(r['implementation'] and r['test']) for r in sample)]
        counts += [sum(bool(r[k]) for r in sample) for k in ('docs','migration')]
        counts += [sum(bool(r['candidate'] and not r['implementation']) for r in sample)]
        out.append('| ' + lane + ' | ' + ' | '.join(map(str,counts)) + ' |')
    untagged = sum(bool(r['test_import'] and not r['test']) for r in rows)
    out += ['', f'{untagged} rows without a literal test ID have a test importing a related module. Check the assertion before relying on it.']
    for key, title in [('source_state','Export labels'),('review','Suggested review queue')]:
        out += ['', '## '+title, '', '| Group | Rows |','| --- | ---: |']
        out += [f'| {label} | {n} |' for label,n in Counter(r[key] for r in rows).most_common()]
    out += ['', '## Independent historical ledgers', '',
            'These inventories overlap. Counts use the dated source rows, except the ROS matrix which counts component references by basename. They should never be added together.', '',
            '| Repository file | Rows | Source group counts |', '| --- | ---: | --- |']
    for path, labels in sorted(totals.items()):
        detail = ', '.join(f'{label} {n}' for label,n in sorted(labels.items()))
        out.append(f'| [{path}](../../../{path}) | {sum(labels.values())} | {detail} |')
    return '\n'.join(out)+'\n'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('exports', type=Path)
    parser.add_argument('--tree', default=BASE)
    parser.add_argument('--output', type=Path, default=Path(OUTPUT))
    args = parser.parse_args()
    check(re.fullmatch('[0-9a-f]{40}', args.tree), 'Supply a full Git commit hash')
    check(args.tree == BASE or args.output.resolve() != Path(OUTPUT).resolve(), 'Choose a separate output for another commit')
    rows = load_exports(args.exports)
    hits, inventory, ledgers, paths, test_imports = scan(args.tree, {r['source_id'] for r in rows if r['source_id']})
    index, totals = ledger_index(rows, ledgers, paths)
    reconcile(rows, hits, index, paths, test_imports)
    report = summary(args.tree, inventory, totals, rows)
    args.output.mkdir(exist_ok=True, parents=True)
    with (args.output/'index.csv').open('w',encoding='utf-8',newline='') as stream:
        writer = csv.DictWriter(stream, fieldnames=list(rows[0]), lineterminator='\n')
        writer.writeheader()
        writer.writerows(rows)
    (args.output/'summary.md').write_text(report,encoding='utf-8')
    print(f'Wrote {len(rows):,} references from {len(paths):,} tracked paths at {args.tree[:12]}')


if __name__ == '__main__':
    main()
