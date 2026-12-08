import { isUrlArtifact } from './build.mjs';
import { escapeMdText, shownKey } from './markdown.mjs';
import { uiNoteHelpers } from './ui/index.mjs';

const NOT_CHECKED = ' (given by the caller, not checked)';
const STRENGTH = { machine: 'machine-checked', 'two-readings': 'two readings' };

const list = (items) => items.map((l) => `- ${escapeMdText(l)}`).join('\n');

function buildText(project, res) {
  if (!project || res.build_id === null) return 'unknown';
  if (isUrlArtifact(project.profile.artifact)) return `\`${res.build_id}\`${NOT_CHECKED}`;
  return `\`${res.build_id.slice(0, 12)}\``;
}

function lockLine(res) {
  const lock = res.lock;
  if (!lock) return 'no init entry';
  if (lock.draft) return `DRAFT. ${lock.draft_reason} This result does not count.`;
  if (lock.mode === 'commit') {
    return `locked to commit ${String(lock.head).slice(0, 7)} (this machine signs every commit: ${lock.signing_required ? 'yes' : 'no'})`;
  }
  return 'hashed at the start of the run (no repository, so a change is visible but not prevented)';
}

function baselineLine(res) {
  if (!res.baseline) return 'none given, so nothing was compared with an earlier build';
  return `build \`${res.baseline.build_id.slice(0, 12)}\`, ${res.baseline.protected} protected, baseline entry \`${res.baseline.entry_hash}\``;
}

function checkerLine(res) {
  const v = res.verifier;
  const earlier = (res.earlier_disagreements ?? []).map((d) => (d.cleared_by === null
    ? `entry #${d.seq} (context ${d.context})`
    : `entry #${d.seq} (context ${d.context}, agreed at #${d.cleared_by})`));
  const ending = earlier.length ? `; disagreed earlier: ${earlier.join(', ')}` : '';
  if (!v) return `none${ending}`;
  const second = v.tool !== res.tool && v.tool !== 'unknown' && res.tool !== 'unknown';
  return `${v.model} via ${v.tool} (context ${v.context}), ${v.verdict}, ${second ? 'second-tool check' : 'fresh-context check'}${ending}`;
}

function ledgerLine(res) {
  const l = res.ledger ?? { entries: 0, last_hash: null };
  return `${l.entries} entries, last entry \`${l.last_hash}\``;
}

function statusSentence(res, fixtures) {
  if (res.status === 'INCOMPLETE') {
    const n = res.rows.filter((s) => s.verdict === 'not-working').length;
    if (n === 0) return 'Nothing failed, and the items under "Not shown" were not shown. Do not describe this build as tested.';
    const what = n === 1 ? '1 feature does not do what the map says and needs your ruling' : `${n} features do not do what the map says and need your ruling`;
    return `No check that counts has failed, but ${what}. The items under "Not shown" were not shown. Do not describe this build as tested.`;
  }
  if (res.status === 'FAIL') return 'Do not ship this build or describe it as tested.';
  const flagged = (fixtures || []).some((f) => f.kind === 'bad' && !f.error && f.verdict === 'FAIL');
  const spotCount = res.spot_checks.length + (res.ui?.spot_checks?.length || 0);
  const head = spotCount
    ? 'Every listed check except those under "Look at these yourself" was shown working on this build'
    : 'Every listed check was shown working on this build';
  return `${head}${flagged ? ', the detectors caught their known faults' : ''}, and an independent checker agreed. This is not a statement that the app is free of defects.`;
}

function countsSection(res, uiParts) {
  const r = res.counts.rows;
  const c = res.counts.cells;
  const out = [
    '## Counts',
    '',
    '| Features | Working | Not working | Blocked | Inconclusive | Untested | Look yourself |',
    '|---|---|---|---|---|---|---|',
    `| ${r.total} | ${r.working} | ${r.not_working} | ${r.blocked} | ${r.inconclusive} | ${r.untested} | ${r.spot_check} |`,
    '',
    '| Real-world cases | Passed | Failed | Untested |',
    '|---|---|---|---|',
    `| ${c.total} | ${c.passed} | ${c.failed} | ${c.untested} |`,
  ];
  if (r.current_behaviour > 0) {
    out.push('', `Of the ${r.total} features, ${r.current_behaviour} ${r.current_behaviour === 1 ? 'is' : 'are'} current behaviour that nobody has confirmed.`);
  }
  if (uiParts && uiParts.counts) {
    out.push('', uiParts.counts);
  }
  if (res.state && res.state.specs && res.state.specs.length > 0 && res.counts.state) {
    const sc = res.counts.state;
    out.push(
      '',
      '| State checks | Passed | Failed | Blocked | Inconclusive | Untested |',
      '|---|---|---|---|---|---|',
      `| ${sc.total} | ${sc.pass} | ${sc.fail} | ${sc.blocked} | ${sc.inconclusive} | ${sc.untested} |`,
    );
  }
  return out.join('\n');
}

function sinceBaseline(res) {
  const cmp = res.comparison;
  if (!cmp) return null;
  const labelled = [
    ['Newly broken:', cmp.newly_broken], ['Removed:', cmp.missing], ['Not shown again:', cmp.not_reshown],
    ['Newly visible:', cmp.newly_visible], ['Fixed:', cmp.fixed],
  ].filter(([, ids]) => ids.length);
  if (!labelled.length) return null;
  return `## Since baseline\n\n${list(labelled.map(([label, ids]) => `${label} ${ids.map(shownKey).join(', ')}`))}`;
}

function spotCheckSection(project, res, uiParts) {
  const rulings = project.decisions.rulings;
  const rowLines = res.spot_checks.map((s) => {
    const row = project.rows.find((r) => r.id === s.id);
    const ruling = rulings.findLast((g) => g.row === s.id && g.ruling === 'spot-check-only');
    return `- **${escapeMdText(s.id)}** ${escapeMdText(row ? row.trigger : '')}: ${escapeMdText(ruling ? ruling.reason : '')}`;
  });
  const uiLines = uiParts?.spot_checks || [];
  return [...rowLines, ...uiLines].join('\n');
}

function issueLines(issues) {
  const open = issues.filter((i) => i.status !== 'dismissed')
    .map((i) => `rank ${i.rank} · ${i.title} · ${i.status} · ${i.findings.length} finding(s)`);
  const dismissed = issues.filter((i) => i.status === 'dismissed').map((i) => `${i.title} — ${i.dismissed.fault}: ${i.dismissed.reason}`);
  return { open, dismissed };
}

function fixtureLines(fixtures) {
  return fixtures.map((f) => {
    if (f.error) return `${f.id}: ${f.error}`;
    const types = f.types.join(', ');
    if (f.kind === 'good') return f.verdict === 'PASS' ? `${f.id} (known good): not flagged` : `${f.id} (known good): flagged as ${types}`;
    return f.verdict === 'FAIL' ? `${f.id}: flagged as ${types}` : `${f.id}: NOT flagged`;
  });
}

function decisionLines(project, res) {
  const inMap = new Set([...res.rows.map((s) => s.id), ...res.cells.map((c) => `${c.case}::${c.media}`)]);
  const inRules = new Set((res.ui?.rules || []).map((r) => r.id));
  const inState = new Set((res.state?.specs || []).map((s) => s.spec_id));
  const rulings = project.decisions.rulings
    .filter((g) => {
      if (typeof g.row === 'string' && g.row !== '') return inMap.has(g.row) || (g.ruling === 'removed' && res.comparison);
      if (typeof g.rule === 'string' && g.rule !== '') return inRules.has(g.rule) || (g.ruling === 'removed' && res.comparison);
      if (typeof g.property === 'string' && g.property !== '') return inState.has(g.property) || (g.ruling === 'removed' && res.comparison);
      return false;
    })
    .map((g) => {
      const target = g.row ?? g.rule ?? g.property;
      return `${target}: ${g.ruling} — ${g.reason} (${g.date})`;
    });
  const waivers = res.waivers_used.map((w) => `run #${w.run} ${w.anomaly} (${w.type}): waived — ${w.reason} (${w.date})`);
  return [...rulings, ...waivers];
}

function stateSection(res) {
  if (!res.state || !Array.isArray(res.state.specs) || res.state.specs.length === 0) return '';
  return res.state.specs.map((s) => {
    const meta = [s.tool, s.tier ? `tier ${s.tier}` : null].filter(Boolean).join(', ');
    const inv = s.invariant_violated ? ` — violated ${escapeMdText(s.invariant_violated)}` : '';
    const trace = s.counterexample_trace ? ` · trace: ${escapeMdText(s.counterexample_trace)}` : '';
    const replay = s.replay_case_id ? ` · replay: ${escapeMdText(s.replay_case_id)}` : '';
    const note = !inv && s.notes?.length ? ` (${escapeMdText(s.notes[0])})` : '';
    return `- **${escapeMdText(s.spec_id)}**${meta ? ` (${escapeMdText(meta)})` : ''}: ${escapeMdText(s.verdict)}${inv}${note}${trace}${replay}`;
  }).join('\n');
}

function loopSection(loop) {
  if (!loop) return '';
  const lines = [];
  if (loop.exit) lines.push(`- Exit: **${escapeMdText(loop.exit)}**${loop.summary ? ` — ${escapeMdText(loop.summary)}` : ''}`);
  if (Array.isArray(loop.attempts) && loop.attempts.length > 0) {
    const rolled = loop.attempts.filter((a) => a.status === 'rolled_back' || a.status === 'regressed').length;
    lines.push(`- Fix attempts: ${loop.attempts.length} recorded (${rolled} rolled back)`);
  }
  if (Array.isArray(loop.parked) && loop.parked.length > 0) {
    for (const p of loop.parked) {
      lines.push(`- Parked **${escapeMdText(p.cause)}** (${escapeMdText(p.escalation_class || p.reason_code || 'parked')}): ${escapeMdText(p.summary || p.decision_needed || '')}`);
    }
  }
  return lines.join('\n');
}

function everyCheck(res, uiParts) {
  const out = ['## Every check'];
  if (res.rows.length) {
    out.push('', '| Row | Result | Evidence |', '|---|---|---|',
      ...res.rows.map((s) => `| ${escapeMdText(s.id)} | ${escapeMdText(s.verdict)} | ${STRENGTH[s.strength] || 'none'} |`));
  }
  if (res.cells.length) {
    out.push('', '| Case | Clip | Status |', '|---|---|---|',
      ...res.cells.map((c) => `| ${escapeMdText(c.case)} | ${escapeMdText(c.media)} | ${escapeMdText(c.status)} |`));
  }
  if (uiParts && uiParts.every_check) {
    out.push('', uiParts.every_check);
  }
  if (res.state && Array.isArray(res.state.specs) && res.state.specs.length > 0) {
    out.push('', '| State spec | Tool | Result | Invariant |', '|---|---|---|---|',
      ...res.state.specs.map((s) => `| ${escapeMdText(s.spec_id)} | ${escapeMdText(s.tool || '')} | ${escapeMdText(s.verdict)} | ${escapeMdText(s.invariant_violated || '—')} |`));
  }
  return out.length > 1 ? out.join('\n') : null;
}

/**
 * The report text of a check result. Pure: `project` is null for a ledger with no init entry, `issues` are the
 * issues of the result, `fixtures` is the detector check (null when it was skipped) and `now` is a Date.
 */
export function renderReport(project, res, { issues = [], fixtures = null, loop = null, now }) {
  const uiParts = project && res.ui ? uiNoteHelpers.renderUiReportParts(project, res) : null;
  const head = [
    `# QA check: ${res.status}`,
    '',
    statusSentence(res, fixtures),
    '',
    `- App: ${escapeMdText(project ? project.profile.app : 'unknown')} · build ${buildText(project, res)} · ${now.toISOString()}`,
    `- Checks: ${escapeMdText(lockLine(res))}`,
    `- Baseline: ${baselineLine(res)}`,
    `- Checker: ${escapeMdText(checkerLine(res))}`,
    `- Ledger: ${ledgerLine(res)}`,
    '- Gate scripts: counted as they stood when this run started; they are not compared with a commit',
  ].join('\n');

  const sections = [countsSection(res, uiParts)];
  const add = (title, body) => { if (body) sections.push(`## ${title}\n\n${body}`); };
  add('Not working', res.fail.length ? list(res.fail) : '');
  sections.push(sinceBaseline(res));
  add('Not shown', res.incomplete.length ? list(res.incomplete) : '');
  if (project) {
    const { open, dismissed } = issueLines(issues);
    const current = res.rows.filter((s) => s.class === 'current-behaviour').map((s) => s.id);
    add('Look at these yourself', spotCheckSection(project, res, uiParts));
    add('Issues', list(open));
    add('Dismissed, with reasons', list(dismissed));
    add('Design deviations', uiParts?.deviations || '');
    add('Needs your eye', uiParts?.needs_eye || '');
    add('State testing', stateSection(res));
    add('Fix loop', loopSection(loop));
    add('Detector health', fixtures === null ? 'Detector check skipped.' : list(fixtureLines(fixtures)));
    add('Current behaviour, not confirmed', escapeMdText(current.join(', ')));
    add('Inferred design rules, not confirmed', uiParts?.inferred ? escapeMdText(uiParts.inferred) : '');
    add('Source lint leads', uiParts?.leads || '');
    add('Your decisions used', list(decisionLines(project, res)));
    sections.push(everyCheck(res, uiParts));
  }
  return [head, ...sections.filter(Boolean)].join('\n\n');
}
