// A human or the business's own assistant supplies the spoken words.
// These are starter briefs, never an instruction to run an AI model.
export const starters = [
  { id: 'recap', title: 'Job recap', note: 'Explain what the customer needed, the work performed and the outcome. Use only verified facts. Leave out names and street addresses.' },
  { id: 'review', title: 'Customer thank-you', note: 'Thank a customer for feedback about a repair. Quote only words they approved. Never offer a reward or ask for a particular rating.' },
  { id: 'season', title: 'Seasonal offer', note: 'Name the service, who qualifies, valid dates and the actual price. Leave placeholders where terms are missing.' },
  { id: 'storm', title: 'Storm response', note: 'Share a ground-level safety tip after a storm, explain how to book an inspection and avoid promising insurance coverage.' },
  { id: 'before', title: 'Before and after', note: 'Describe a visible problem, the approach and the change. Mention only photos cleared for sharing.' },
  { id: 'team', title: 'Meet the team', note: 'Explain what your crew handles and what a first visit is like. Use the owner or mascot to narrate.' },
];

export const disclosure = 'AI-generated presenter and voice.';
export function brief(name, starterId) {
  const choice = starters.find(s => s.id === starterId);
  return [
    'AI Twin brief for ' + name,
    'Write a spoken script of up to 1,500 characters, a short version up to 320 characters, a caption and up to eight hashtags.',
    'Use only facts I supply. Ask me to fill any gaps. Remove personal details and never invent a testimonial, outcome or price.',
    'I will review the result. Keep the disclosure “' + disclosure + '” in the caption.',
    '',
    ...(choice ? [choice] : starters).map(s => s.title + '\n' + s.note + '\n'),
  ].join('\n');
}
