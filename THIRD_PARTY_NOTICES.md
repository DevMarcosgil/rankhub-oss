# Third-party notices

RankHub is open-source software licensed under the GNU Affero General Public License v3.0 (`LICENSE`; trademark terms in
`TRADEMARK.md`). It uses the open-source packages below, each **unmodified**, under compatible licences (MIT, BSD, ISC,
Apache-2.0, BlueOak-1.0.0, 0BSD; plus `web-push` under MPL-2.0 and `libheif-js` via `heic-decode` under LGPL-3.0, both
installed unmodified from npm, see below). Nothing here is SSPL, BSL, non-commercial or fair-code. Policy and vetting:
the OSS sweep of 2026-10-04 and Stage 1 dependency audit of 2026-12-21.

Browser libraries are vendored into `public/vendor/` (file list and the exact source path in each tarball:
`public/vendor/VERSIONS.md`). Server packages are installed from npm at the versions in `package-lock.json`.
`test/oss.vendor.test.js` fails if a pin, a file or a line of this notice goes missing, or if a FullCalendar
scheduler / headless-grid package (commercial or AGPL) ever enters the tree.

## Adopted 2026-10-05 (OSS track)

| Package | Version | Licence | Where | Used for |
|---|---|---|---|---|
| sortablejs | 1.15.7 | MIT | `public/vendor/Sortable.min.js` | Job Board drag-and-drop (touch and mouse) and checklist item reordering on the Job page |
| fullcalendar (standard bundle: core, daygrid, timegrid, list, multimonth, interaction) | 6.1.21 | MIT | `public/vendor/fullcalendar.global.min.js` | Jobs > Dispatch Calendar (appointments, time entries, job dates; drag to reschedule an appointment) |
| signature_pad | 5.1.4 | MIT | `public/vendor/signature_pad.umd.min.js` | Signature canvases on `/sign/<token>`, `/p/<token>`, `/c/<token>` and in-app "Sign as me"; stroke data kept for the audit trail |
| linkinator | 7.6.1 (range ^7.6.1, kept below 8) | MIT | npm dependency | SEO > Broken Links report (run in a worker thread behind an SSRF guard) |

Why linkinator stays on 7.x: linkinator 8.x depends on undici ^8, and every undici 8 release requires Node >=22.19.0.
Production runs Node 22.18.0 (`.nvmrc` 22), so 8.x is not compatible with the live runtime. Re-check when production
moves to Node 22.19 or later.

### Vendored files are byte-identical to the upstream npm release (checked 2026-10-04)

Each file was compared with the file inside the official npm tarball (`npm pack <name>@<version>`, registry
integrity shown). `.gitattributes` marks `public/vendor/**` as `-text` so a Windows checkout never rewrites line
endings; `test/oss.vendor.test.js` re-checks these sha256 values.

| File | Upstream release and path in the tarball | sha256 |
|---|---|---|
| `public/vendor/Sortable.min.js` | sortablejs@1.15.7 `package/Sortable.min.js` (tarball sha512-Kk8wLQPlS+yi1ZEf…) | `bf4241bc73fef7f11c59a283a69fe8051cdd31c6d8ff5a2b9ba219e7831fcf76` |
| `public/vendor/fullcalendar.global.min.js` | fullcalendar@6.1.21 `package/index.global.min.js` (tarball sha512-yGZhflQmfCJK…) | `4e72ff169af857bbb8fee626364949d570424b00df36c01bd087a9580371515e` |
| `public/vendor/signature_pad.umd.min.js` | signature_pad@5.1.4 `package/dist/signature_pad.umd.min.js` (tarball sha512-q0wO5a+U+AWP…) | `e3ad651350055083e8f635d07598bc3a96f1e7be075977b49067d28803066af4` |

Not adopted, with the reason (see the PR body for detail): Konva (the camera lane's photo editor already has eight
vector tools, undo/redo and a tested JSON format), ical-generator (the existing ICS writer in `src/field/calendar.js`
is 35 lines, RFC 5545 folding included, and tested; a swap would add a dependency without removing risk).
FullCalendar packages that are **never** allowed: every `@fullcalendar/*-scheduler`, `fullcalendar-scheduler`,
`@fullcalendar/premium-common`, `@fullcalendar/resource*`, `@fullcalendar/timeline`, `@full-ui/headless-grid`.

### linkinator dependency tree (all unmodified, installed by npm)

| Package | Licence |
|---|---|
| chalk, escape-html, htmlparser2, dom-serializer, marked, marked-gfm-heading-id, meow, mime, srcset, undici, brace-expansion, balanced-match | MIT |
| domelementtype, domhandler, domutils, entities | BSD-2-Clause |
| github-slugger | ISC |
| glob, minimatch, minipass, path-scurry, lru-cache | BlueOak-1.0.0 (permissive; approved for this track) |

## Ported 2026-10-05 (r11 jobs track)

| Source | Licence | Where | Used for |
|---|---|---|---|
| QR Code generator library, Project Nayuki (byte mode, levels L/M; ported and trimmed, not vendored) | MIT, Copyright (c) Project Nayuki | `src/field/qr.js` | Per-job QR code (inline SVG) on the Job page |
## Adopted 2026-10-05 (push notifications)

| Package | Version | Licence | Where | Used for |
|---|---|---|---|---|
| web-push | 3.6.7 | MPL-2.0 | npm dependency (unmodified) | Sending phone/browser push notifications (VAPID-signed, aes128gcm-encrypted) from `src/crm/push.js` |

**MPL-2.0 terms we follow.** MPL-2.0 is a file-level copyleft licence: it applies only to the files of web-push itself.
RankHub uses web-push **unmodified**, installed from npm at the exact version pinned in `package.json` /
`package-lock.json`, and imports it as a library. No web-push source is copied into, edited in, or vendored into this
repository. If web-push ever has to be patched, the patched files must be published under MPL-2.0; do not patch it
in place. The licence text ships in `node_modules/web-push/LICENSE`; source: https://github.com/web-push-libs/web-push.

### web-push dependency tree (all unmodified, installed by npm; LICENSE files checked in node_modules 2026-10-05)

| Package | Version | Licence |
|---|---|---|
| asn1.js | 5.4.1 | MIT |
| bn.js | 4.12.5 | MIT |
| inherits | 2.0.4 | ISC |
| minimalistic-assert | 1.0.1 | ISC |
| safer-buffer | 2.1.2 | MIT |
| http_ece | 1.2.0 | MIT (declared in its package.json; the package ships no separate LICENSE file) |
| https-proxy-agent | 7.0.6 | MIT |
| agent-base | 7.1.4 | MIT |
| debug | 4.4.3 | MIT |
| ms | 2.1.3 | MIT |
| jws | 4.0.1 | MIT |
| jwa | 2.0.1 | MIT |
| buffer-equal-constant-time | 1.0.1 | BSD-3-Clause |
| ecdsa-sig-formatter | 1.0.11 | Apache-2.0 (via jws > jwa; permissive) |
| safe-buffer | 5.2.1 | MIT |
| minimist | 1.2.8 | MIT |

## Adopted (iPhone HEIC photo decoding: heic-decode / libheif-js)

| Package | Version | Licence | Where | Used for |
|---|---|---|---|---|
| heic-decode | 2.1.0 | MIT | npm dependency (unmodified) | Decoding `.heic` / `.heif` job photos uploaded from iPhones on the server |
| libheif-js | 1.19.8+ (resolved in `package-lock.json` via `heic-decode`) | LGPL-3.0-or-later | transitive npm dependency (unmodified) | Emscripten/WebAssembly build of `libheif` invoked dynamically by `heic-decode` |

**LGPL-3.0 terms we follow.** `libheif-js` is licensed under the GNU Lesser General Public License v3.0 (compatible with RankHub's GNU AGPL-3.0 license under AGPL-3.0 Section 13 / LGPL-3.0 Section 2). RankHub uses `heic-decode` and `libheif-js` **unmodified**, installed dynamically from npm (`node_modules/libheif-js`) rather than copied or statically compiled into RankHub's source files; any recipient or self-hoster can inspect, upgrade, or replace `node_modules/libheif-js` directly. The full LGPL-3.0 licence text ships in `node_modules/libheif-js/COPYING` (and `LICENSE`); upstream source code for `libheif` / `libheif-js` is available at https://github.com/strukturag/libheif and https://github.com/catdad-experiments/libheif-js.

## Adopted 2026-10-06 (round 13, track 4: maintenance plans)

| Package | Version | Licence | Where | Used for |
|---|---|---|---|---|
| rrule | 2.8.1 | BSD-3-Clause | npm dependency (unmodified, pinned exactly in `package.json` / `package-lock.json`) | Reading the RFC 5545 repeat rules of maintenance plans and recurring invoice drafts (`src/field/plans.js`) |
| tslib | 2.8.1 | 0BSD | npm dependency of rrule (already installed for @cantoo/pdf-lib; unmodified) | TypeScript runtime helpers used by rrule's build |

rrule is used as a library, unmodified; no rrule source is copied into this repository. Its licence file
(`node_modules/rrule/LICENCE`) carries two BSD-3-Clause notices, both reproduced below as required for binary
redistribution.

### BSD-3-Clause (rrule.js)

rrule.js: Library for working with recurrence rules for calendar dates.

Copyright 2010, Jakub Roztocil <jakub@roztocil.name> and Lars Schöning

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following
   disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
   disclaimer in the documentation and/or other materials provided with the distribution.
3. Neither the name of The author nor the names of its contributors may be used to endorse or promote products derived
   from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE AUTHOR AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT
NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO
EVENT SHALL THE AUTHOR AND CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT
LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF
ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

### BSD-3-Clause (python-dateutil, which rrule.js is based on)

python-dateutil - Extensions to the standard Python datetime module.

Copyright (c) 2003-2011 - Gustavo Niemeyer <gustavo@niemeyer.net>
Copyright (c) 2012 - Tomi Pieviläinen <tomi.pievilainen@iki.fi>

All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
following conditions are met:

* Redistributions of source code must retain the above copyright notice, this list of conditions and the following
  disclaimer.
* Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
  disclaimer in the documentation and/or other materials provided with the distribution.
* Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote
  products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY,
WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

## Adopted earlier (vendored)

| Package | Version | Licence | Where |
|---|---|---|---|
| maplibre-gl | 6.12.0 | BSD-3-Clause | `public/vendor/maplibre-gl*.mjs`, `maplibre-gl.css` |
| terra-draw | 1.36.0 | MIT | `public/vendor/terra-draw.module.js` |
| terra-draw-maplibre-gl-adapter | 1.4.1 | MIT | `public/vendor/terra-draw-maplibre-gl-adapter.module.js` |

## Licence texts

### MIT (sortablejs)

Copyright (c) 2019 All contributors to Sortable

### MIT (signature_pad)

Copyright (c) 2018 Szymon Nowak

### MIT (fullcalendar)

Copyright (c) 2021 Adam Shaw

### MIT (linkinator)

Copyright (c) Justin Beckwith

### The MIT License (applies to each MIT entry above, with its copyright line)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

### BlueOak-1.0.0, BSD-2-Clause, BSD-3-Clause, ISC

The full texts ship inside each installed package (`node_modules/<name>/LICENSE*`) and, for the vendored MapLibre
build, in the header of `public/vendor/maplibre-gl.mjs`. They permit closed-source use with the notice kept.

## iPhone app, `mobile/` (Capacitor, 2026-10-18)

The iPhone app in `mobile/` bundles these packages unmodified; none is used by the server. Exact versions are pinned in `mobile/package.json` and `mobile/package-lock.json` (every non-dev package in the lockfile is MIT, ISC, BlueOak-1.0.0, 0BSD or Apache-2.0). The two `@aparajita/*` plugins were read before adoption (licence, install scripts, network calls): see `docs/mobile/SETUP.md`.

| Package | Version | Licence | Where | Used for |
|---|---|---|---|---|
| @capacitor/core | 8.5.2 | MIT | iPhone app bundle (unmodified) | Capacitor runtime inside the App Store app |
| @capacitor/ios | 8.5.2 | MIT | iPhone app bundle (unmodified) | Capacitor iOS platform (Swift package) |
| @capacitor/cli | 8.5.2 | MIT | iPhone app bundle (unmodified) | Build tool only (`npx cap add|sync`); not shipped in the app |
| @capacitor/camera | 8.2.5 | MIT | iPhone app bundle (unmodified) | Native camera and photo library for job photos |
| @capacitor/push-notifications | 8.1.3 | MIT | iPhone app bundle (unmodified) | APNs registration and notification taps |
| @capacitor/filesystem | 8.1.4 | MIT | iPhone app bundle (unmodified) | Photo queue kept on disk so uploads survive an app kill |
| @capacitor/geolocation | 8.2.3 | MIT | iPhone app bundle (unmodified) | Location tag on job photos |
| @capacitor/app | 8.1.2 | MIT | iPhone app bundle (unmodified) | App lifecycle and universal-link events |
| @capacitor/network | 8.0.1 | MIT | iPhone app bundle (unmodified) | Online and offline detection for the photo queue |
| @capacitor/preferences | 8.0.1 | MIT | iPhone app bundle (unmodified) | Small non-secret settings (UserDefaults) |
| @capacitor/share | 8.0.3 | MIT | iPhone app bundle (unmodified) | iOS share sheet for share links |
| @capacitor/status-bar | 8.0.4 | MIT | iPhone app bundle (unmodified) | Status bar style |
| @capacitor/file-transfer | 2.0.6 | MIT | iPhone app bundle (unmodified) | Photo uploads from the on-disk queue |
| @aparajita/capacitor-secure-storage | 8.0.1 | MIT | iPhone app bundle (unmodified) | Device token in the iOS Keychain |
| @aparajita/capacitor-biometric-auth | 10.0.0 | MIT | iPhone app bundle (unmodified) | Face ID gate on app open |

## Ported logic, not vendored code (open-seo, 2026-11-12, SEO lane)

RankHub reimplements a few rules from **open-seo** in its own plain JavaScript. No open-seo file is copied in,
and nothing of open-seo runs in RankHub. open-seo calls its hosted service, telemetry and third parties; none of
that is used here.

| Project | URL | Commit | Licence | RankHub files holding ported logic | What was ported |
|---|---|---|---|---|---|
| open-seo | https://github.com/every-app/open-seo | 4fa42c879fd26657aec3472dcf44f08226816df3 | MIT | `src/engines/search-opportunity.js`, `src/tools/seo-opportunities.js` | Search Opportunities: page-key join (host + path), percentile ranks, and the score formula round(100 x (0.5 demand + 0.3 business value + 0.2 reachability)). Source: `src/server/features/ga4/services/SearchOpportunityService.ts`. |
| open-seo | https://github.com/every-app/open-seo | 4fa42c879fd26657aec3472dcf44f08226816df3 | MIT | `src/engines/ga4-health.js`, `src/tools/traffic-ga4-health.js` | GA4 measurement health: the issue checks (no web stream, enhanced measurement, site search, no key events), internal or private-network referrers, the (not set) share at 5%, and source/medium case variants. Sources: `Ga4MeasurementHealthService.ts`, `Ga4ReportEnhancements.ts`. |
| open-seo | https://github.com/every-app/open-seo | 4fa42c879fd26657aec3472dcf44f08226816df3 | MIT | `src/engines/crawl-status-rules.js` (issue ids and `classify-fetch.ts` logic) | Site Audit page classes: blocked (401, 403, bot-check page) and rate-limited (429), plus the page-limit check. Wording is RankHub's own. |

SEO indexing (IndexNow submit, URL Inspection), same project, commit and licence:

- Vendor files read: `src/server/features/indexnow/services/IndexNowService.ts` (engine order and fall-through, key-file check, one POST per host), `src/server/lib/gscClient.ts` (URL Inspection request shape and the result fields kept), `src/server/mcp/tools/search-console-tools.ts`.
- RankHub files holding ported logic: `src/engines/indexnow.js`, `src/engines/url-inspection.js`, `src/integrations/google.js` (`inspectUrl`).

SEO Parity Fix-Pack (2026-12-06, migrations 588/589): the modules under `src/engines/seo-parity/` (Search Opportunities formula, IndexNow/429 throttle and AI mention matching patterns) also derive from **open-seo** — Copyright (c) 2026 Ben Senescu, MIT License (full text above).

The MIT licence below is copied verbatim from the vendor `LICENSE` file at that commit:

```text
MIT License

Copyright (c) 2026 Ben Senescu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
