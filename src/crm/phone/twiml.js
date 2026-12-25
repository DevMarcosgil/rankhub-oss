// TwiML builders (pure: no database, no network). Every piece of text that came from a person is XML-escaped; every URL is
// built by the caller from the configured app URL and the number's webhook token, never from caller input.
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const attr = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => ` ${k}="${esc(v)}"`).join('');

export const say = (text) => `<Say>${esc(text)}</Say>`;
export const play = (url) => `<Play>${esc(url)}</Play>`;
export const hangup = () => '<Hangup/>';
export const reject = () => '<Reject/>';
export const redirect = (url) => `<Redirect method="POST">${esc(url)}</Redirect>`;
export const pause = (sec = 1) => `<Pause length="${Math.max(1, Math.min(10, Number(sec) || 1))}"/>`;
export const response = (...verbs) => `<?xml version="1.0" encoding="UTF-8"?><Response>${verbs.flat().filter(Boolean).join('')}</Response>`;
export const empty = () => response();

// A speech prompt: audio file when the node has one, else text-to-speech.
export const prompt = (node) => (node?.audio_url ? play(node.audio_url) : node?.say ? say(node.say) : '');

export function gather({ action, prompts = [], timeout = 6, numDigits = 1 }) {
  return `<Gather${attr({ input: 'dtmf', numDigits, timeout, action, method: 'POST' })}>${prompts.join('')}</Gather>`;
}
// number: E.164. whisperUrl: a URL that returns TwiML the CALLEE hears before the bridge (call connect and whisper message).
export function dial({ number, callerId, timeout = 20, timeLimit, action, record, recordingCallback, whisperUrl, answerOnBridge = true }) {
  const num = `<Number${attr({ url: whisperUrl, method: whisperUrl ? 'POST' : undefined })}>${esc(number)}</Number>`;
  return `<Dial${attr({ callerId, timeout, timeLimit, action, method: action ? 'POST' : undefined, answerOnBridge: answerOnBridge ? 'true' : undefined,
    record: record ? 'record-from-answer-dual' : undefined, recordingStatusCallback: record ? recordingCallback : undefined, recordingStatusCallbackMethod: record ? 'POST' : undefined })}>${num}</Dial>`;
}
export function record({ action, callback, maxLength = 120 }) {
  return `<Record${attr({ maxLength, playBeep: 'true', action, method: 'POST', recordingStatusCallback: callback, recordingStatusCallbackMethod: 'POST', trim: 'trim-silence' })}/>`;
}
// A call from the browser softphone: dial the number the agent typed.
export function dialOut({ to, callerId, record: rec, recordingCallback, action }) {
  return response(dial({ number: to, callerId, timeout: 30, action, record: rec, recordingCallback, answerOnBridge: true }));
}
