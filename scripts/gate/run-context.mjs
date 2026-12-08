import fs from 'node:fs';
import path from 'node:path';
import { need } from './args.mjs';
import { readLedger } from './ledger.mjs';
import { QA_DIR, DECISIONS, loadProject } from './project.mjs';
import { lockedPaths, lockedReader, workingReader, committedDecisions } from './lock.mjs';
import { isUrlArtifact } from './build.mjs';

/** The parsed local.json of the working copy, or null when there is none. */
function readLocal(root) {
  const localText = workingReader(root)('local.json');
  if (localText === null) return null;
  try { return JSON.parse(localText); }
  catch (e) { throw new Error(`${QA_DIR}/local.json is not valid JSON: ${e.message}`); }
}

/** A project with lint problems is not used: the message names each one. */
function requireNoProblems(project) {
  if (project.problems.length) {
    throw new Error(`the project files have problems:\n${project.problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  return project;
}

/** The project as it stands in the working copy, decisions included. Nothing is frozen. */
export function loadWorkingProject(root) {
  return requireNoProblems(loadProject(workingReader(root), readLocal(root)));
}

/** Load a run's project: locked files from the run folder, decisions from `decisionsText`, local.json from the working copy. */
export function loadRunProject(root, runDir, decisionsText) {
  const locked = lockedReader(runDir);
  const read = (name) => (name === DECISIONS ? decisionsText : locked(name));
  const project = requireNoProblems(loadProject(read, readLocal(root)));
  // A relative clip or fixture path is relative to the project root, like the artifact. An empty path
  // stays empty (it counts as no path), and ffmpeg is left as given.
  for (const key of ['media', 'fixtures']) {
    for (const [id, value] of Object.entries(project.local[key])) {
      if (typeof value === 'string' && value.trim() !== '') project.local[key][id] = path.resolve(root, value);
    }
  }
  return project;
}

/** Open a run. With no init entry nothing more is loaded: init, lock, project and paths are null. */
export function openRun(flags, deps) {
  need(flags, 'project', 'run');
  const root = path.resolve(flags.project);
  const runDir = path.resolve(flags.run);
  const ledgerPath = path.join(runDir, 'ledger.jsonl');
  if (!fs.existsSync(ledgerPath)) throw new Error(`no run here: ${ledgerPath} not found. Run init first.`);
  const entries = readLedger(ledgerPath);
  const first = entries[0];
  const init = first && first.type === 'init' ? first.data : null;
  if (!init) return { root, runDir, ledgerPath, entries, init: null, lock: null, project: null, paths: null, artifactPath: null };
  // A run that started inside a repository never reads the working copy's decisions.
  const decisionsText = init.lock.head ? committedDecisions(root, deps.git) : init.decisions_text;
  const project = loadRunProject(root, runDir, decisionsText ?? null);
  const artifactPath = isUrlArtifact(init.artifact) ? init.artifact : path.resolve(root, init.artifact);
  return { root, runDir, ledgerPath, entries, init, lock: init.lock, project, paths: lockedPaths(project.profile), artifactPath };
}

/** Every command except `check` needs an init entry. */
export function requireInit(run) {
  if (!run.init) throw new Error('this run has no init entry');
  return run;
}

/**
 * The anomaly of a `run` entry that a waiver or a dispute can name, as { id, type }, or null: an audit anomaly's
 * id, or DISPLAY_MODESET when that run's telemetry counted a display mode switch.
 */
export function anomalyOf(entry, id) {
  const found = (entry.data.audit.anomalies ?? []).find((a) => a.id === id);
  if (found) return { id, type: found.type };
  if (id === 'DISPLAY_MODESET' && entry.data.telemetry && entry.data.telemetry.display_modeset_count > 0) {
    return { id, type: 'DISPLAY_MODESET' };
  }
  return null;
}

/** The `run` entry that --number names. */
export function findRun(run, number) {
  const n = Number(number);
  const e = run.entries.find((x) => x.type === 'run' && x.seq === n);
  if (!Number.isInteger(n) || !e) throw new Error(`--number ${number} is not a run in this ledger`);
  return e;
}
