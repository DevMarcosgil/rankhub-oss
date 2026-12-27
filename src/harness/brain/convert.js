// Brain file-conversion stage (Dec 26, 2026 bake-off adoption): binary office
// documents and PDFs are converted to Markdown BEFORE the ingest pipeline
// chunks, indexes or meters them. The bake-off evidence
// (markitdown-bakeoff-2026-12-26): on PDF/DOCX/XLSX/PPTX, MarkItDown recovered
// 15/15 ground-truth values where the legacy path — the raw bytes decoded as
// UTF-8 — recovered 0/15 and metered the garbage. This stage is that fix,
// behind a pluggable converter interface.
//
// Scope, exactly as decided in the bake-off:
//   CONVERTED: PDF, DOCX, XLSX, PPTX — nothing else.
//   NEVER converted: audio (MarkItDown's audio path sends the file to
//     Google's Web Speech API — transcription stays on local Whisper),
//     images (no text to extract here; OCR/vision is a separate decision),
//     HTML/MD/CSV and every other format (existing passthrough is correct).
//   LOCAL FILES ONLY: the converter is invoked on a temp file on disk; the
//     URL converters (YouTube/RSS/web) are never reachable from this stage.
//
// Converter + hosting reality: MarkItDown is a Python CLI and production runs
// on Hostinger shared hosting (LiteSpeed lsnode — Node only, no Python
// runtime, no pip, no persistent sidecar processes), so the Python sidecar
// cannot run in production today. The stage therefore ships behind the
// BRAIN_FILE_CONVERSION flag (default off; off = byte-identical legacy
// behavior) with the converter pluggable: the default implementation shells
// to a `markitdown` binary (BRAIN_MARKITDOWN_CMD) wherever one exists — a
// VPS, a self-host Docker image with Python added, a dev machine — and tests
// or a future Node-native port can registerConverter() their own. When the
// flag is on but no converter answers, ingest fails the file honestly with
// conversion_unavailable instead of indexing decoded garbage.
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { config } from '../../config.js';

export const CONVERTIBLE_MIMES = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};
const EXT_KINDS = { pdf: 'pdf', docx: 'docx', xlsx: 'xlsx', pptx: 'pptx' };

// The one routing question every caller asks: is this file in the conversion
// scope? Mime first (adapters report the real mime); the file-name extension
// is the fallback for a missing/generic mime. Anything else — audio, images,
// HTML, MD, CSV, archives — returns null and keeps its existing path.
export function conversionKind({ mime = '', title = '' } = {}) {
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  if (CONVERTIBLE_MIMES[m]) return CONVERTIBLE_MIMES[m];
  const ext = /\.([a-z0-9]{2,5})$/i.exec(String(title || '').trim())?.[1]?.toLowerCase();
  return (ext && EXT_KINDS[ext]) || null;
}

export function conversionEnabled() { return !!config.brainFileConversion; }

// Pluggable converter: fn({ buffer, kind, mime, title }) → markdown string (or
// throws an Error, optionally with .code). registerConverter(null) restores
// the default MarkItDown CLI implementation.
let converterOverride = null;
export function registerConverter(fn) { converterOverride = fn || null; }

const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

async function runMarkitdownCli({ buffer, kind }) {
  const cmd = String(config.brainMarkitdownCmd || 'markitdown');
  const timeoutMs = Math.max(1000, Number(config.brainMarkitdownTimeoutMs || 120000));
  const dir = await mkdtemp(path.join(tmpdir(), 'brain-convert-'));
  const file = path.join(dir, `input.${kind}`);
  try {
    await writeFile(file, buffer);
    return await new Promise((resolve) => {
      let child;
      try {
        child = spawn(cmd, [file], { shell: false, windowsHide: true });
      } catch (e) {
        resolve({ ok: false, code: 'conversion_unavailable', message: `converter '${cmd}' could not be started: ${e.message}` });
        return;
      }
      const chunks = [];
      let outBytes = 0;
      let stderr = '';
      let settled = false;
      const finish = (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        finish({ ok: false, code: 'conversion_timeout', message: `converter '${cmd}' exceeded ${timeoutMs}ms` });
      }, timeoutMs);
      child.on('error', (e) => {
        finish(e && e.code === 'ENOENT'
          ? { ok: false, code: 'conversion_unavailable', message: `converter '${cmd}' is not installed on this host` }
          : { ok: false, code: 'conversion_failed', message: `converter '${cmd}' failed to run: ${e.message}` });
      });
      child.stdout.on('data', (d) => {
        outBytes += d.length;
        if (outBytes > MAX_OUTPUT_BYTES) {
          try { child.kill('SIGKILL'); } catch {}
          finish({ ok: false, code: 'conversion_failed', message: `converter output exceeded ${MAX_OUTPUT_BYTES} bytes` });
          return;
        }
        chunks.push(d);
      });
      child.stderr.on('data', (d) => { stderr = (stderr + d.toString('utf8')).slice(-500); });
      child.on('close', (code) => {
        if (code === 0) finish({ ok: true, text: Buffer.concat(chunks).toString('utf8'), converter: 'markitdown-cli', kind });
        else finish({ ok: false, code: 'conversion_failed', message: `converter '${cmd}' exited ${code}${stderr ? `: ${stderr.trim()}` : ''}` });
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Convert one buffered file to Markdown. Never throws: the result is
// { ok:true, text, converter, kind } or { ok:false, code, message } with code
// one of not_convertible / conversion_unavailable / conversion_timeout /
// conversion_failed. An ok result may carry empty text (an image-only deck
// converts to nothing) — the caller decides what an empty extraction means.
export async function convertToMarkdown({ buffer, mime = '', title = '' } = {}) {
  const kind = conversionKind({ mime, title });
  if (!kind) return { ok: false, code: 'not_convertible', message: `no converter for mime '${mime || 'unknown'}' — conversion scope is PDF/DOCX/XLSX/PPTX only` };
  if (!buffer || !buffer.length) return { ok: false, code: 'conversion_failed', message: 'no file bytes to convert' };
  if (converterOverride) {
    try {
      const text = await converterOverride({ buffer, kind, mime, title });
      return { ok: true, text: String(text ?? ''), converter: 'registered', kind };
    } catch (e) {
      return { ok: false, code: e.code || 'conversion_failed', message: e.message || 'registered converter failed' };
    }
  }
  return runMarkitdownCli({ buffer, kind });
}
