// GTM Executors Phase 2, Lane B — pure deterministic reply classifier.
// No LLM, no I/O: rules-first, in a strict priority order. The order IS
// the compliance posture:
//   1. stop          — an opt-out wins over EVERYTHING. A reply that says
//                      stop is never positive, whatever else it says.
//   2. out-of-office — an auto-reply is not engagement.
//   3. wrong-person  — the contact cannot act on the offer.
//   4. negative      — an explicit rejection beats polite filler.
//   5. positive      — an explicit buying signal beats a trailing "?".
//   6. question      — a genuine question about the offer.
//   7. other         — everything else (acknowledgements, noise, abuse
//                      of the sender's sourcing, unclassifiable text).
// Labels are the Dobson taxonomy behind the north star (positive reply
// rate): only `positive` counts toward it.

export const LABELS = ['positive', 'question', 'negative', 'out-of-office', 'stop', 'wrong-person', 'other'];

const norm = (text) => String(text ?? '').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();

// Carrier / list opt-out keywords standing alone are a stop on their own.
const STOP_STANDALONE = new Set(['stop', 'unsubscribe', 'quit', 'end', 'cancel', 'optout', 'opt out', 'remove me']);

const RULES = [
  ['stop', [
    [/\bunsubscribe\b/, 'says unsubscribe'],
    [/\bopt ?out\b/, 'says opt out'],
    [/\bstop\b[^.!?]*\b(texting|text|emailing|email|calling|messaging|sending|contacting|messaging me|bothering)\b/, 'stop + a contact verb'],
    [/^\s*stop\b/, 'leads with stop'],
    [/remove (me|my|this)[^.!?]*\b(from|off)\b/, 'remove me/my address from the list'],
    [/take me off\b/, 'take me off the list'],
    [/\bdo not (contact|call|text|email)\b/, 'do not contact/call/text/email'],
    [/don'?t contact me\b/, "don't contact me"],
    [/\bquit (sending|texting|emailing|calling)\b/, 'quit sending/contacting'],
    [/never (contact|call|email|text) (me|us|this)\b/, 'never contact me again'],
  ]],
  ['out-of-office', [
    [/out of (the )?office/, 'out of office'],
    [/\bon (vacation|leave|holiday|maternity|paternity)\b/, 'on vacation/leave'],
    [/(limited|no) (access to|checking) (email|messages)/, 'limited/no email access'],
    [/(automatic|auto) ?reply/, 'automatic reply'],
    [/office is closed|closed for the holidays/, 'office closed'],
    [/\bi'?m away\b|away at a\b|away from (the )?office/, 'away from the office'],
    [/will return (on|by)\b|return on \w+ \d/, 'states a return date'],
    [/direct all .* requests to \w+ in the meantime/, 'redirects while away'],
  ]],
  ['wrong-person', [
    [/wrong (person|number|email|address|company|guy)/, 'wrong person/number/email'],
    [/(left|no longer with|no longer at) (the )?company|left in \w+|no longer works/, 'person left the company'],
    [/\bretired\b/, 'person retired'],
    [/not the (right )?person/, 'not the person who handles this'],
    [/don'?t (deal with|handle|work on) (that|facilities|this)/, "doesn't deal with this area"],
    [/not my (department|job|area|call)/, 'not their department'],
    [/i'?m just the (tenant|receptionist|assistant)/, 'respondent is not the decision contact'],
  ]],
  ['negative', [
    [/not interested/, 'not interested'],
    [/no thanks|no thank you/, 'no thanks'],
    [/already have (a|an|our)/, 'already has a provider'],
    [/handle .* in[- ]house|in[- ]house/, 'handled in-house'],
    [/we'?re (all )?(good|set|covered)\b/, "we're good / covered"],
    [/(don'?t|do not|no) need (it|this|that|any)/, "doesn't need it"],
    [/too expensive|hard no\b/, 'price rejection / hard no'],
    [/not looking for\b/, 'not looking for this'],
    [/(isn'?t|not) a priority/, 'not a priority'],
    [/budget'?s frozen|no budget/, 'no budget'],
    [/(^|\.\s+)pass\.\s|^\s*pass\b/, 'a flat pass'],
  ]],
  ['positive', [
    [/sounds (good|great|perfect|like something)/, 'sounds good / like a fit'],
    [/\binterested\b/, 'says interested'],
    [/let'?s (talk|chat|meet|set|get|schedule|do it)/, "let's talk/meet/set it up"],
    [/call me\b/, 'asks to be called'],
    [/set up a (call|meeting|time)/, 'asks to set up a call/meeting'],
    [/count (us|me) in/, 'count us in'],
    [/on the calendar|get something scheduled/, 'wants it scheduled'],
    [/swing by\b/, 'invites a visit'],
    [/(that|the) timing works|works for (me|us)\b/, 'timing works'],
    [/^\s*(yes|yeah|yep|sure)\b/, 'leads with yes/sure'],
    [/we need (this|that|something)/, 'states the need'],
  ]],
];

// A "where did you get my address" challenge is not a question about the
// offer — it is sourcing pushback, and lands in other.
const SOURCE_CHALLENGE = /who gave you|where did you get|how did you get (my|this)/;

export function classifyReply(text) {
  const t = norm(text);
  if (!t) return { label: 'other', reason: 'empty reply' };
  if (STOP_STANDALONE.has(t.replace(/[.!]+$/, ''))) return { label: 'stop', reason: 'standalone opt-out keyword' };
  for (const [label, patterns] of RULES) {
    for (const [re, why] of patterns) {
      if (re.test(t)) return { label, reason: why };
    }
  }
  if (SOURCE_CHALLENGE.test(t)) return { label: 'other', reason: 'challenges where the address came from, not the offer' };
  if (/\?/.test(t) || /^(what|how|when|where|who|why|can|could|do|does|did|is|are|would|will|which)\b/.test(t)) {
    return { label: 'question', reason: 'asks a question about the offer' };
  }
  return { label: 'other', reason: 'no rule matched' };
}
