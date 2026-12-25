// src/crm/form-templates-w16.js — W1.6 S-303: ready-made quizzes and surveys. Our own questions and result ranges; nothing here is copied from another
// product. A template becomes an ordinary form (createForm + updateForm), so everything that validates a form validates it, and the owner edits it
// like any other. Scored choices use `points`; result ranges cover every possible total.
import { tx, fail } from './store.js';
import * as crm from './store.js';

const yn = (a, b) => ({ type: 'select', options: [a, b] });
export const TEMPLATES = {
  'roof-health-quiz': {
    kind: 'quiz', title: 'How healthy is your roof?', blurb: 'Five questions, a score, and a result that tells the homeowner what to do next.',
    thank_you: 'Thanks. We will follow up about your roof.',
    fields: [
      { key: 'roof_age', label: 'How old is your roof?', type: 'select', options: ['Under 10 years', '10 to 20 years', 'Over 20 years', 'Not sure'], points: { 'Under 10 years': 0, '10 to 20 years': 2, 'Over 20 years': 4, 'Not sure': 2 } },
      { key: 'leaks', label: 'Have you seen a leak or a water stain inside?', type: 'select', options: ['Never', 'Once, a while ago', 'Yes, recently'], points: { Never: 0, 'Once, a while ago': 2, 'Yes, recently': 4 } },
      { key: 'shingles', label: 'Are shingles missing, curled or cracked?', type: 'select', options: ['No', 'A few', 'Many'], points: { No: 0, 'A few': 2, Many: 4 } },
      { key: 'gutters', label: 'Do your gutters overflow or pull away from the house?', ...yn('No', 'Yes'), points: { No: 0, Yes: 2 } },
      { key: 'storm', label: 'Has a hail or wind storm hit your area in the last two years?', ...yn('No', 'Yes'), points: { No: 0, Yes: 2 } },
    ],
    buckets: [
      { title: 'In good shape', min: 0, max: 4, message: 'Nothing urgent. A yearly look keeps it that way.' },
      { title: 'Worth a check', min: 5, max: 9, message: 'A few signs of wear. An inspection now is cheaper than a repair later.' },
      { title: 'Needs attention', min: 10, max: 100, message: 'Several warning signs. Ask for an inspection soon.' },
    ],
  },
  'repair-or-replace-quiz': {
    kind: 'quiz', title: 'Repair or replace?', blurb: 'Helps a visitor see whether a repair is likely enough.',
    thank_you: 'Thanks. We will be in touch with a suggestion.',
    fields: [
      { key: 'area', label: 'How much of the roof is damaged?', type: 'select', options: ['One small spot', 'One side', 'Most of it'], points: { 'One small spot': 0, 'One side': 2, 'Most of it': 4 } },
      { key: 'prior', label: 'How many repairs has it had already?', type: 'select', options: ['None', 'One or two', 'Three or more'], points: { None: 0, 'One or two': 1, 'Three or more': 3 } },
      { key: 'plan', label: 'How long do you plan to keep the building?', type: 'select', options: ['Under 5 years', '5 to 10 years', 'More than 10 years'], points: { 'Under 5 years': 0, '5 to 10 years': 1, 'More than 10 years': 2 } },
    ],
    buckets: [
      { title: 'A repair is likely enough', min: 0, max: 3, message: 'A targeted repair should do the job. We will confirm on site.' },
      { title: 'Compare both options', min: 4, max: 6, message: 'Repair and replacement are both reasonable. We can price each.' },
      { title: 'Look at replacement', min: 7, max: 100, message: 'Repeated repairs add up. We can price a replacement.' },
    ],
  },
  'customer-satisfaction-survey': {
    kind: 'survey', title: 'How did we do?', blurb: 'A short satisfaction survey for after a job.',
    thank_you: 'Thank you for telling us.',
    fields: [
      { key: 'rating', label: 'Overall, how satisfied are you?', type: 'select', options: ['Very satisfied', 'Satisfied', 'Neutral', 'Unsatisfied'], points: { 'Very satisfied': 3, Satisfied: 2, Neutral: 1, Unsatisfied: 0 } },
      { key: 'on_time', label: 'Did we arrive and finish when we said we would?', ...yn('Yes', 'No'), points: { Yes: 1, No: 0 } },
      { key: 'clean', label: 'Was the work area left clean?', ...yn('Yes', 'No'), points: { Yes: 1, No: 0 } },
      { key: 'refer', label: 'Would you recommend us to a neighbour?', ...yn('Yes', 'No'), points: { Yes: 1, No: 0 } },
      { key: 'comments', label: 'Anything we could do better?', type: 'textarea' },
    ],
    buckets: [
      { title: 'Needs a follow-up', min: 0, max: 2, message: 'We will call to make it right.' },
      { title: 'Good', min: 3, max: 4, message: 'Glad it went well.' },
      { title: 'Great', min: 5, max: 100, message: 'Thank you.' },
    ],
  },
  'lead-qualifier-survey': {
    kind: 'survey', title: 'Tell us about your project', blurb: 'A two-step survey that sorts new enquiries before anyone calls.',
    thank_you: 'Thanks. We will review this and reach out.',
    fields: [
      { key: 'service', label: 'What do you need?', type: 'select', options: ['Repair', 'Inspection', 'Replacement', 'Gutters', 'Something else'], step: 1 },
      { key: 'type', label: 'What kind of building is it?', type: 'select', options: ['House', 'Rental property', 'Commercial building'], step: 1 },
      { key: 'timing', label: 'When would you like it done?', type: 'select', options: ['As soon as possible', 'This month', 'Just planning'], step: 2, points: { 'As soon as possible': 3, 'This month': 2, 'Just planning': 0 } },
      { key: 'details', label: 'Anything else we should know?', type: 'textarea', step: 2 },
    ],
    buckets: [
      { title: 'Planning ahead', min: 0, max: 1, message: 'We will send information and check in later.' },
      { title: 'Ready soon', min: 2, max: 100, message: 'We will call you shortly.' },
    ],
  },
};

// W5.1 D-A4-084: more lead quizzes. These use the W5.1 builder features: category (personality) results, a disqualify rule, a scored rating and a
// calculation. No price or figure of ours appears in any of them; the result messages only say what to do next.
Object.assign(TEMPLATES, {
  'roof-style-personality-quiz': {
    kind: 'quiz', title: 'Which roof suits your home?', blurb: 'Four questions, scored by category. Each visitor gets the roof style their answers point to.',
    thank_you: 'Thanks. We will follow up with options for your home.',
    settings: { result_mode: 'highest', progress_bar: true, categories: [
      { key: 'classic', title: 'Classic asphalt shingle', message: 'A familiar look and a wide range of colours. We can show you samples.' },
      { key: 'metal', title: 'Standing seam metal', message: 'Long lasting and sheds snow and rain well. Ask us for a quote.' },
      { key: 'flat', title: 'Low-slope membrane', message: 'Suited to flat and low roofs. We can inspect and advise.' },
    ] },
    fields: [
      { key: 'style', label: 'Which describes your home?', type: 'radio', options: ['Traditional house', 'Modern or farmhouse', 'Flat or low roof, or an addition'], cats: { 'Traditional house': { classic: 2 }, 'Modern or farmhouse': { metal: 2 }, 'Flat or low roof, or an addition': { flat: 3 } } },
      { key: 'years', label: 'How long will you stay in the home?', type: 'radio', options: ['Under 10 years', '10 to 20 years', 'More than 20 years'], cats: { 'Under 10 years': { classic: 2 }, '10 to 20 years': { classic: 1, metal: 1 }, 'More than 20 years': { metal: 2 } } },
      { key: 'weather', label: 'What worries you most?', type: 'multiselect', options: ['Hail', 'Wind', 'Heavy rain or snow', 'Looks'], cats: { Hail: { metal: 1 }, Wind: { metal: 1 }, 'Heavy rain or snow': { flat: 1, metal: 1 }, Looks: { classic: 2 } } },
      { key: 'care', label: 'How much upkeep do you want?', type: 'radio', options: ['As little as possible', 'A yearly check is fine'], cats: { 'As little as possible': { metal: 2 }, 'A yearly check is fine': { classic: 1, flat: 1 } } },
    ],
    buckets: [],
  },
  'storm-damage-qualifier-quiz': {
    kind: 'quiz', title: 'Does your roof need a storm check?', blurb: 'Sorts storm-damage enquiries. A renter is told kindly to ask the owner, and no opportunity is opened.',
    thank_you: 'Thanks. We will call to set up a free check.',
    settings: { progress_bar: true },
    fields: [
      { key: 'owner', label: 'Do you own the property?', type: 'radio', options: ['Yes, I own it', 'No, I rent it'] },
      { key: 'storm', label: 'Did a storm hit your area recently?', type: 'radio', options: ['Yes', 'Not sure', 'No'], points: { Yes: 3, 'Not sure': 1, No: 0 }, messages: { 'Not sure': 'Hail and wind damage is often easy to miss from the ground.' } },
      { key: 'signs', label: 'What have you noticed?', type: 'multiselect', options: ['Missing shingles', 'Dents in vents or gutters', 'A leak inside', 'Granules in the gutters'], points: { 'Missing shingles': 2, 'Dents in vents or gutters': 2, 'A leak inside': 3, 'Granules in the gutters': 1 }, allow_other: true },
      { key: 'concern', label: 'How worried are you? (1 is not at all)', type: 'rating', max: 5, score: true },
    ],
    rules: [{ from: 1, key: 'owner', op: 'is', value: 'No, I rent it', goto: 'disqualify', message: 'Thanks for asking. The property owner needs to request a roof check. Please share this page with them.' }],
    buckets: [
      { title: 'Book a check soon', min: 6, max: 1000, message: 'Your answers point to possible damage. We will call to set up a free check.' },
      { title: 'A check is still worth it', min: 0, max: 5, message: 'Little sign so far, but a quick look can confirm it.' },
    ],
  },
  'roof-urgency-calculator-quiz': {
    kind: 'quiz', title: 'How urgent is your roof?', blurb: 'A calculated urgency score from roof age and concern, mapped to a result.',
    thank_you: 'Thanks. We will be in touch about next steps.',
    settings: { one_per_slide: true, progress_bar: true },
    fields: [
      { key: 'age', label: 'About how old is the roof, in years?', type: 'number', min: 0, max: 100, required: true },
      { key: 'leaks', label: 'How many leaks or stains have you seen?', type: 'number', min: 0, max: 20 },
      { key: 'urgency', label: 'Roof urgency score', type: 'calculation', formula: 'min(100, {age} * 2 + {leaks} * 10)', score: true },
    ],
    buckets: [
      { title: 'Low urgency', min: 0, max: 29, message: 'Keep an eye on it and book a yearly look.' },
      { title: 'Plan a visit', min: 30, max: 59, message: 'Worth a visit this season.' },
      { title: 'Act soon', min: 60, max: 100, message: 'We recommend a visit as soon as you can.' },
    ],
  },
});
export const templateList = () => Object.entries(TEMPLATES).map(([key, t]) => ({ key, kind: t.kind, title: t.title, blurb: t.blurb, questions: t.fields.length }));

// input: template (key), stage_id, title (optional). The form is created paused-safe like any other (active by default, as createForm does);
// a failure while filling it removes the empty form again so nothing half-made is left behind.
export async function createFromTemplate(scope, input) {
  const t = TEMPLATES[String(input.template || '')];
  if (!t) fail(400, `Choose a template: ${Object.keys(TEMPLATES).join(', ')}`);
  const made = await crm.createForm(scope, { title: String(input.title || '').trim() || t.title, stage_id: input.stage_id, form_type: t.kind });
  try {
    await crm.updateForm(scope, { form_id: made.id, title: String(input.title || '').trim() || t.title, stage_id: input.stage_id, locale: 'en', thank_you: t.thank_you, redirect_url: '', fields: t.fields.map((f) => structuredClone(f)), result_buckets: (t.buckets || []).map((b) => ({ ...b })), ...(t.rules ? { logic: structuredClone(t.rules) } : {}), ...(t.settings ? { settings: structuredClone(t.settings) } : {}) });
  } catch (e) {
    await tx((db) => db.run('DELETE FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=?', [made.id, scope.workspaceId, scope.projectId]));
    throw e;
  }
  return { ...made, template: String(input.template) };
}
