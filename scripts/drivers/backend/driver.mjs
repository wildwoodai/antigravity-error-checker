/**
 * Zero-dependency Backend / API / CLI / Library driver for Error Checker.
 *
 * Probes local backend toolchains (`node`, `python3`, `go`, `cargo`, `curl`, `docker`,
 * `everystate`, `git`) and provides deterministic CLI & HTTP contract-check helpers
 * without requiring any GUI, display server, or video recorder.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function probeBin(cmd, args = ['--version']) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000 });
  if (res.error || res.status !== 0) {
    return { available: false, version: null };
  }
  const firstLine = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || '';
  return { available: true, version: firstLine.slice(0, 120) };
}

export async function preflight() {
  const runtimes = {
    node: { available: true, version: process.version },
    python3: probeBin(process.platform === 'win32' ? 'python' : 'python3', ['--version']),
    go: probeBin('go', ['version']),
    cargo: probeBin('cargo', ['--version']),
    dotnet: probeBin('dotnet', ['--version']),
  };
  const tools = {
    git: probeBin('git', ['--version']),
    curl: probeBin('curl', ['--version']),
    docker: probeBin('docker', ['--version']),
    everystate: probeBin(process.platform === 'win32' ? 'everystate.exe' : 'everystate', ['--version']),
  };
  const availableRuntimes = Object.entries(runtimes)
    .filter(([, v]) => v.available)
    .map(([k]) => k);

  return {
    ok: true,
    ready: true,
    status: 'ready',
    platform: process.platform,
    target_platform: 'backend',
    gui_required: false,
    video_capture_required: false,
    runtimes,
    tools,
    available_runtimes: availableRuntimes,
    notes: [
      'Backend / API / CLI / Library driver requires no GUI or screen recording.',
      'Use feature-map.json with data/log assertions for live API/CLI contract checks and VERIFICATION.md + everystate/PBT for state, concurrency, and security invariants.',
    ],
  };
}

function record_timed_out(res) {
  return Boolean(res.error && res.error.code === 'ETIMEDOUT');
}

/**
 * Execute a CLI command against a real built artifact and return a structured observation payload
 * suitable for recording into `mqa record-feature` along with saved stdout/stderr evidence.
 */
export function runCliCommand(command, args = [], { cwd = process.cwd(), env = process.env, timeoutMs = 30000, evidenceFile = null } = {}) {
  const started = Date.now();
  const res = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  const durationMs = Date.now() - started;
  const signals = {
    crashes: res.signal ? [`terminated by signal ${res.signal}`] : [],
    hangs: record_timed_out(res) ? [`command timed out after ${timeoutMs}ms`] : [],
    errors: res.error && res.error.code !== 'ETIMEDOUT' ? [String(res.error.message || res.error)] : [],
    console_errors: [],
    http_errors: [],
    dialogs: [],
  };
  const record = {
    command,
    args,
    cwd,
    exit_code: res.status,
    signal: res.signal || null,
    timed_out: record_timed_out(res),
    error: res.error ? String(res.error.message || res.error) : null,
    duration_ms: durationMs,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
    signals,
  };
  if (evidenceFile) {
    const abs = path.resolve(evidenceFile);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify(record, null, 2) + '\n', 'utf8');
  }
  return record;
}

/**
 * Execute a real HTTP request against a running local or staging service and persist
 * status, headers, latency, and response body as verifiable evidence.
 */
export async function runHttpRequest(url, { method = 'GET', headers = {}, body = undefined, timeoutMs = 15000, evidenceFile = null } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const resp = await fetch(url, {
      method,
      headers,
      body,
      signal: controller.signal,
    });
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    const record = {
      url,
      method,
      status: resp.status,
      ok: resp.ok,
      duration_ms: Date.now() - started,
      headers: Object.fromEntries(resp.headers.entries()),
      body_text: text.slice(0, 65536),
      body_json: json,
      signals: {
        crashes: [],
        hangs: [],
        errors: [],
        console_errors: [],
        http_errors: resp.status >= 500 ? [`${method} ${url} -> HTTP ${resp.status}`] : [],
        dialogs: [],
      },
    };
    if (evidenceFile) {
      const abs = path.resolve(evidenceFile);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, JSON.stringify(record, null, 2) + '\n', 'utf8');
    }
    return record;
  } finally {
    clearTimeout(timer);
  }
}
