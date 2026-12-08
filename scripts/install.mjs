#!/usr/bin/env node
/**
 * install.mjs — Zero-dependency Antigravity skill & blind-verifier installer
 * for Antigravity Error Checker (`/error-checker`).
 *
 * Installs BOTH:
 *   1. The standalone `error-checker` skill directory (SKILL.md, scripts/,
 *      references/, templates/, hooks/, agents/, MANIFEST.sha256)
 *   2. The 3 blind read-only verifier subagents (`ec-checker.md`,
 *      `ec-patch-reviewer.md`, `ec-state-auditor.md`) into the matching
 *      Antigravity agents directory, updating their `<ENGINE_ROOT>` default hint
 *      to match the installed skill path.
 *
 * Usage:
 *   node scripts/install.mjs                  # Global install (default)
 *   node scripts/install.mjs --global         # -> ~/.gemini/config/skills/error-checker & ~/.gemini/config/agents/
 *   node scripts/install.mjs --project <dir>  # -> <dir>/.agents/skills/error-checker & <dir>/.agents/agents/
 *   node scripts/install.mjs --help
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const SKILL_NAME = 'error-checker';
const AGENT_FILES = [
  'ec-checker.md',
  'ec-patch-reviewer.md',
  'ec-state-auditor.md',
];

const EXCLUDED_DIRS = new Set([
  '.git',
  '__pycache__',
  '.qa',
  'node_modules',
]);

const EXCLUDED_FILES = new Set([
  '.DS_Store',
]);

const EXECUTABLE_FILES = [
  'scripts/mqa.mjs',
  'scripts/install.mjs',
  'scripts/run-web-suite.mjs',
  'scripts/sast-sca-scan.mjs',
  'scripts/lock-and-learn.mjs',
  'scripts/detectors/temporal-video-audit.py',
  'hooks/error-checker-guard.py',
];

function printUsage() {
  console.log([
    'Usage: node scripts/install.mjs [--global | --project <dir>]',
    '',
    'Installs the standalone Antigravity Error Checker skill AND its 3 blind',
    'read-only verifier subagents (ec-checker, ec-patch-reviewer, ec-state-auditor).',
    '',
    'Options:',
    '  --global          Install globally to ~/.gemini/config/skills/error-checker',
    '                    and ~/.gemini/config/agents/ (default)',
    '  --project <dir>   Install into <dir>/.agents/skills/error-checker',
    '                    and <dir>/.agents/agents/ for project/team sharing',
    '  --help, -h        Show this help message',
  ].join('\n'));
}

function parseArgs(argv) {
  let mode = null;
  let projectDir = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { help: true };
    }
    if (arg === '--global') {
      if (mode && mode !== 'global') {
        throw new Error('Cannot combine --global and --project');
      }
      mode = 'global';
      continue;
    }
    if (arg === '--project') {
      if (mode && mode !== 'project') {
        throw new Error('Cannot combine --global and --project');
      }
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw new Error('--project requires a directory path');
      }
      mode = 'project';
      projectDir = path.resolve(next);
      continue;
    }
    if (arg.startsWith('--project=')) {
      if (mode && mode !== 'project') {
        throw new Error('Cannot combine --global and --project');
      }
      const val = arg.slice('--project='.length).trim();
      if (!val) throw new Error('--project=<dir> requires a non-empty directory path');
      mode = 'project';
      projectDir = path.resolve(val);
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  return { help: false, mode: mode || 'global', projectDir };
}

function shouldSkipEntry(entry) {
  if (entry.isDirectory()) return EXCLUDED_DIRS.has(entry.name);
  if (EXCLUDED_FILES.has(entry.name)) return true;
  if (entry.name.endsWith('.pyc') || entry.name.endsWith('.pyo') || entry.name.endsWith('.tmp')) return true;
  return false;
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (shouldSkipEntry(entry)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyTree(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
      try {
        fs.chmodSync(to, fs.statSync(from).mode);
      } catch {
        // Ignore chmod errors on platforms/filesystems that do not support POSIX modes
      }
    }
  }
}

function rewriteAgentEngineRoot(content, engineRootHint) {
  const DEFAULT_HINT = '$HOME/.gemini/config/skills/error-checker';
  if (engineRootHint === DEFAULT_HINT) return content;
  return content.replaceAll(DEFAULT_HINT, engineRootHint);
}

function isSamePath(a, b) {
  try {
    return fs.existsSync(a) && fs.existsSync(b) && fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return 0;
  }

  const isProject = opts.mode === 'project';
  const skillDest = isProject
    ? path.join(opts.projectDir, '.agents', 'skills', SKILL_NAME)
    : path.join(os.homedir(), '.gemini', 'config', 'skills', SKILL_NAME);
  const agentsDest = isProject
    ? path.join(opts.projectDir, '.agents', 'agents')
    : path.join(os.homedir(), '.gemini', 'config', 'agents');
  const engineRootHint = isProject
    ? '.agents/skills/error-checker'
    : '$HOME/.gemini/config/skills/error-checker';

  // Sanity check source repo
  const requiredSources = [
    path.join(REPO_ROOT, 'SKILL.md'),
    path.join(REPO_ROOT, 'scripts', 'mqa.mjs'),
    path.join(REPO_ROOT, 'MANIFEST.sha256'),
  ];
  for (const req of requiredSources) {
    if (!fs.existsSync(req)) {
      throw new Error(`Missing required source file: ${req}`);
    }
  }

  // 1. Copy skill tree cleanly (guard against installing directly onto REPO_ROOT)
  if (!isSamePath(REPO_ROOT, skillDest)) {
    if (fs.existsSync(skillDest)) {
      fs.rmSync(skillDest, { recursive: true, force: true });
    }
    copyTree(REPO_ROOT, skillDest);
  }

  for (const rel of EXECUTABLE_FILES) {
    const p = path.join(skillDest, rel);
    if (fs.existsSync(p)) {
      try { fs.chmodSync(p, 0o755); } catch { /* Windows safe */ }
    }
  }

  // 2. Install the 3 blind read-only verifier subagents with updated ENGINE_ROOT hint
  fs.mkdirSync(agentsDest, { recursive: true });
  const installedAgents = [];
  for (const fileName of AGENT_FILES) {
    const srcAgent = path.join(REPO_ROOT, 'agents', fileName);
    if (!fs.existsSync(srcAgent)) {
      throw new Error(`Missing blind verifier agent file: ${srcAgent}`);
    }
    const raw = fs.readFileSync(srcAgent, 'utf8');
    const rendered = rewriteAgentEngineRoot(raw, engineRootHint);
    const dstAgent = path.join(agentsDest, fileName);
    fs.writeFileSync(dstAgent, rendered, 'utf8');
    installedAgents.push(dstAgent);
  }

  // 3. Verify SHA-256 script manifest in the installed skill directory
  execFileSync(
    process.execPath,
    [
      path.join(skillDest, 'scripts', 'mqa.mjs'),
      'manifest',
      '--verify',
      '--dir',
      path.join(skillDest, 'scripts'),
      '--file',
      path.join(skillDest, 'MANIFEST.sha256'),
    ],
    { stdio: 'inherit' },
  );

  // 4. Print clear activation and optional hook instructions
  const hookPath = isProject
    ? './.agents/skills/error-checker/hooks/error-checker-guard.py'
    : '~/.gemini/config/skills/error-checker/hooks/error-checker-guard.py';

  console.log('');
  console.log(`Installed Antigravity Error Checker (${opts.mode}):`);
  console.log(`  Skill:  ${skillDest}`);
  console.log(`  Agents: ${agentsDest}`);
  for (const a of installedAgents) {
    console.log(`    - ${path.basename(a)}`);
  }
  console.log('');
  console.log('Next steps in Google Antigravity:');
  console.log('  1. Run `/skills reload` in chat (or open a new session).');
  console.log('  2. Invoke `/error-checker` to run a 4-pillar QA check, baseline, or guarded fix loop.');
  console.log('');
  console.log('Optional: register the PreToolUse & Stop integrity guard hook in your Antigravity hooks.json');
  console.log('(starts in safe `--mode observe`; switch to `--mode enforce` to hard-block locked-file writes):');
  console.log(JSON.stringify({
    'ec-protect-judging-files': {
      enabled: false,
      PreToolUse: [
        {
          matcher: 'edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|read_file|run_command',
          hooks: [
            {
              type: 'command',
              command: `python3 ${hookPath} --mode observe`,
              timeout: 10,
            },
          ],
        },
      ],
    },
    'ec-stop-gate': {
      enabled: false,
      Stop: [
        {
          type: 'command',
          command: `python3 ${hookPath} --mode observe --max-stop-blocks 3`,
          timeout: 15,
        },
      ],
    },
  }, null, 2));

  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`[error-checker install] ERROR: ${err.message}`);
  process.exitCode = 1;
}
