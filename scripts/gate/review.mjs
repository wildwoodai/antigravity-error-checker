import { escapeMdText } from './markdown.mjs';
import { assertionWords } from './assertions.mjs';
import { uiNoteHelpers } from './ui/index.mjs';

const SOURCE_LABELS = {
  owner: 'you said so',
  spec: 'the spec',
  docs: "the app's documentation",
  'design-rule': 'a design rule',
  platform: 'a platform guideline',
  'previous-release': 'the previous release',
  code: 'only what the app does today',
};

const FIXED_QUESTION = 'This is what the app does today. Is it what it should do?';
const NOT_SHOWN = ['blocked', 'inconclusive', 'untested'];

// The command sits in a code span: outside one a Markdown viewer reads <id> and <why> as tags and shows nothing.
const DECIDE_LINE = 'Answer in chat. Each answer is recorded with the gate\'s decide command, run from the project folder: '
  + '`decide --project . --row <id> --ruling confirmed|spot-check-only|removed --reason "<why>"`';

const READERS = 'two readers of the evidence: a tester and an independent checker';

/** How a row is checked: by machine, by two readers, or by machine and then two readers. */
function checkedLine(row) {
  const asserts = Array.isArray(row.assert) ? row.assert : [];
  if (asserts.length === 0) return `Checked by ${READERS}`;
  const machine = `Checked by machine: ${asserts.map(assertionWords).join('; ')}`;
  const reading = row.needs_reading !== undefined ? row.needs_reading : false;
  return reading ? `${machine}. Then by ${READERS}` : machine;
}

function rowLine(row) {
  const when = row.start ? `When ${escapeMdText(row.start)}, and you` : 'When you';
  // one full stop: none is added after an expected text that already ends a sentence
  const stop = /[.!?]$/.test(row.expected) ? '' : '.';
  return [
    `- **${escapeMdText(row.id)}** ${when} ${escapeMdText(row.trigger)}: ${escapeMdText(row.expected)}${stop} *(Source: ${escapeMdText(SOURCE_LABELS[row.source] ?? row.source)})*`,
    `  - ${escapeMdText(checkedLine(row))}`,
  ].join('\n');
}

/** Rows grouped by area, areas in the order they first appear in the map, a row with no area under Other. */
function areaSections(rows) {
  const areas = new Map();
  for (const row of rows) {
    const area = escapeMdText(row.area || 'Other');
    if (!areas.has(area)) areas.set(area, []);
    areas.get(area).push(rowLine(row));
  }
  return [...areas].map(([area, lines]) => `## ${area}\n${lines.join('\n')}`);
}

const NO_EXPECTATION = "No expectation is listed: this case is judged by the frame detector and the recorder's numbers alone.";

/** "Real-world cases": the audit line, then each case with its clips, runs, length, motion, gestures and expectations. */
function caseSection(rw) {
  const audit = rw.audit;
  const head = `Each recording is analysed at ${audit.min_fps} frames a second or more.`;
  const lines = [audit.roi
    ? `${head} Only this part of the picture is analysed: ${escapeMdText(audit.roi)} (left, top, width, height, as fractions of the picture).`
    : `${head} The whole picture is analysed.`];
  for (const c of rw.cases) {
    const clips = c.media === '*' || c.media === undefined ? `every clip (${rw.media.length})` : [].concat(c.media).map(escapeMdText).join(', ');
    const trials = c.trials === 1 ? '1 run of each clip' : `${c.trials} runs of each clip`;
    const motion = c.motion ? 'the picture must keep moving' : 'the picture may stand still';
    const gestures = c.required_gesture_types.length ? ` The recorder must log: ${c.required_gesture_types.map(escapeMdText).join(', ')}.` : '';
    lines.push(`- **${escapeMdText(c.id)}** on ${clips}: ${trials}, at least ${c.min_duration_sec} s each, ${motion}.${gestures}`);
    const expectations = c.expectations.length ? c.expectations.map((e) => e.text) : [NO_EXPECTATION];
    for (const text of expectations) lines.push(`  - ${escapeMdText(text)}`);
  }
  return lines;
}

/** "Detector checks": each known-bad and known-good recording, and a line when a case is listed and no known-bad one is. */
function detectorLines(rw) {
  const lines = [];
  if (rw.cases.length && rw.known_bad.length === 0) {
    lines.push('- No known-bad recording is listed, so nothing shows that the frame detector catches a real fault in this app.');
  }
  const description = (f) => (f.description ? ` ${escapeMdText(f.description)}` : '');
  for (const f of rw.known_bad) {
    const types = Array.isArray(f.expect_types) && f.expect_types.length ? ` as ${f.expect_types.map(escapeMdText).join(', ')}` : '';
    lines.push(`- **${escapeMdText(f.id)}** (known bad) must be flagged${types}.${description(f)}`);
  }
  for (const f of rw.known_good) lines.push(`- **${escapeMdText(f.id)}** (known good) must not be flagged.${description(f)}`);
  return lines;
}

function questionLines(project, res, uiParts) {
  const ruledRows = new Set(project.decisions.rulings.filter((g) => g.row).map((g) => g.row));
  const ruledProps = new Set(project.decisions.rulings.filter((g) => g.property).map((g) => g.property));
  const rowQs = project.rows
    .filter((row) => !ruledRows.has(row.id) && (row.question || row.source === 'code'))
    .map((row) => `- **${escapeMdText(row.id)}** ${escapeMdText(row.question || FIXED_QUESTION)}`);
  const uiQs = uiParts ? uiParts.questions : [];
  const stateQs = (res?.state?.specs || [])
    .filter((s) => !ruledProps.has(s.spec_id) && s.legitimacy && s.legitimacy.ok === false)
    .map((s) => `- **${escapeMdText(s.spec_id)}** Property-based test failed legitimacy check (${s.legitimacy.total}/15). Is this property what the app should enforce?`);
  return [...rowQs, ...uiQs, ...stateQs];
}

function notShownLines(res, uiParts) {
  const rows = res.rows
    .filter((s) => NOT_SHOWN.includes(s.verdict) && s.class !== 'spot-check')
    .map((s) => `- **${escapeMdText(s.id)}** ${escapeMdText(s.verdict)}${s.notes.length ? `: ${escapeMdText(s.notes[0])}` : ''}`);
  const ui = uiParts ? uiParts.not_shown : [];
  const state = (res.state?.specs || [])
    .filter((s) => NOT_SHOWN.includes(s.verdict))
    .map((s) => `- **${escapeMdText(s.spec_id)}** ${escapeMdText(s.verdict)}${s.notes.length ? `: ${escapeMdText(s.notes[0])}` : ''}`);
  return [...rows, ...ui, ...state];
}

function disputeLines(res) {
  return res.disputes
    .filter((d) => !res.waivers_used.some((w) => w.run === d.run && w.anomaly === d.anomaly))
    .map((d) => `- **run #${d.run} ${escapeMdText(d.anomaly)}** ${escapeMdText(d.reason)}`);
}

function stateReviewLines(project, res) {
  const specs = res?.state?.specs || [];
  if (specs.length > 0) {
    return specs.map((s) => `- **${escapeMdText(s.spec_id)}** (${escapeMdText(s.tool || 'everystate')}): ${escapeMdText(s.verdict)}${s.invariant_violated ? ` — ${escapeMdText(s.invariant_violated)}` : ''}`);
  }
  if (Array.isArray(project.stateSpecs) && project.stateSpecs.length > 0) {
    return project.stateSpecs.map((id) => `- **${escapeMdText(id)}** state specification`);
  }
  return [];
}

const STATE_DECIDE_LINE = 'For a state property, name it with `--property` in place of `--row`: '
  + '`decide --project . --property <id> --ruling confirmed|spot-check-only|removed --reason "<why>"`';

/**
 * The page the owner reads: what each feature should do, and what is left for the owner to answer.
 * Pure. `res` is a check result, or null for a draft read without a run (then nothing about a run is shown).
 */
export function renderReviewPage(project, res) {
  const uiParts = project.design ? uiNoteHelpers.renderUiReviewParts(project, res) : null;
  const stateLines = stateReviewLines(project, res);
  const blocks = [`# What each feature should do: ${escapeMdText(project.profile.app)}`, ...areaSections(project.rows)];
  const add = (title, lines) => { if (lines.length) blocks.push(`## ${title}\n${lines.join('\n')}`); };
  const rw = project.realWorld ?? { cases: [], known_bad: [], known_good: [] };
  if (rw.cases.length) add('Real-world cases', caseSection(rw));
  if (rw.cases.length || rw.known_bad.length || rw.known_good.length) add('Detector checks', detectorLines(rw));
  if (uiParts) {
    add('Design rules', uiParts.rules);
    add('Screens measured', uiParts.screens);
  }
  add('State checks', stateLines);
  add('Questions for you', questionLines(project, res, uiParts));
  if (res) {
    add('Could not be shown', notShownLines(res, uiParts));
    if (uiParts) add('Inferred rules not followed', uiParts.not_followed);
    add('Disputed detections', disputeLines(res));
  }
  blocks.push(DECIDE_LINE);
  if (uiParts) blocks.push(uiParts.decide);
  if (stateLines.length) blocks.push(STATE_DECIDE_LINE);
  return blocks.join('\n\n');
}
