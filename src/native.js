// src/native.js — is this request from the RankHub iPhone app? The app appends "RankHubApp/<version>" to WKWebView's user
// agent (mobile/capacitor.config.ts ios.appendUserAgent). Server-side, so plan and buy links never render in the app
// (App Review 3.1.1, Ruling R9). Not a security boundary: a browser can fake it and only loses the Billing link.
import { appHome } from './ia.js';

export const NATIVE_UA = /\bRankHubApp\/(\d{1,3}(?:\.\d{1,3}){0,2})\b/;
export const NATIVE_HOME = appHome('field');
export function nativeVersion(req) { const m = NATIVE_UA.exec(String(req?.headers?.['user-agent'] || '')); return m ? m[1] : null; }
export function isNative(req) { return nativeVersion(req) !== null; }
