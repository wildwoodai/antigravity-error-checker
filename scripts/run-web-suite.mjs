#!/usr/bin/env node
/**
 * Deterministic Web QA Suite Runner (CDP + `measureDom` + `mqa`).
 *
 * Reusable zero-glue CLI runner so Error Checker agents do not re-write custom
 * 500-line CDP harness scripts for every web application:
 *   1. Runs `mqa ui-lint` (when design-contract.json defines source_lint)
 *   2. Launches headless Chrome CDP once via `./drivers/web/driver.mjs`
 *   3. Sweeps every configured screen x variant with `driver.measureDom({ captureCrops: true, strictPlan1B: true })`
 *      and records each measurement via `mqa record-ui`
 *   4. Executes declarative feature steps via real CDP `driver.runSteps(...)`,
 *      writes `obs-<ROW>.json`, and records `mqa record-feature` + `mqa record-reading`
 *   5. Runs `mqa ui-infer`
 *
 * Zero external npm dependencies — Node 24 built-ins only.
 *
 * Usage:
 *   node scripts/run-web-suite.mjs \
 *     --project <dir> --run <roundDir> --url <baseUrl> \
 *     [--routes-file <routes.json>] [--variants desktop,narrow,mobile] \
 *     [--context web-suite] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWebDriver, DEFAULT_WEB_VIEWPORTS } from './drivers/web/driver.mjs';
import { QA_DIR } from './gate/project.mjs';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MQA_BIN = path.join(SCRIPTS_DIR, 'mqa.mjs');
const SELF_REALPATH = fs.realpathSync(fileURLToPath(import.meta.url));

const BUILTIN_VIEWPORTS = {
  ...DEFAULT_WEB_VIEWPORTS,
  narrow: { width: 900, height: 900, deviceScaleFactor: 2, mobile: false },
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFile = (p) => {
  try { return fs.existsSync(p) && fs.statSync(p).isFile(); }
  catch { return false; }
};

function slugify(str) {
  return String(str || 'item')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'item';
}

function readJsonSafe(filePath, fallback = null) {
  if (!isFile(filePath)) return fallback;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return fallback; }
}

function resolveRouteUrl(baseUrl, routePath) {
  const raw = String(routePath || '/').trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  return new URL(raw, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).href;
}

function parseWindowSpec(winStr) {
  const m = String(winStr || '').match(/^(\d+)\s*[xX×]\s*(\d+)$/);
  if (!m) return null;
  return { width: Number(m[1]), height: Number(m[2]) };
}

function resolveVariantSpec(variantId, designContract) {
  const contractVariant = Array.isArray(designContract?.variants)
    ? designContract.variants.find((v) => v && v.id === variantId)
    : null;

  const baseVp = BUILTIN_VIEWPORTS[variantId] || BUILTIN_VIEWPORTS.desktop;
  const parsedWin = contractVariant?.window ? parseWindowSpec(contractVariant.window) : null;
  const viewport = {
    width: parsedWin ? parsedWin.width : baseVp.width,
    height: parsedWin ? parsedWin.height : baseVp.height,
    deviceScaleFactor: baseVp.deviceScaleFactor ?? 2,
    mobile: contractVariant?.touch !== undefined ? Boolean(contractVariant.touch) : Boolean(baseVp.mobile),
  };

  let colorScheme = null;
  const themeHint = String(contractVariant?.theme || variantId || '').toLowerCase();
  if (themeHint.includes('dark')) colorScheme = 'dark';
  else if (themeHint.includes('light')) colorScheme = 'light';

  return { id: variantId, viewport, colorScheme };
}

function runMqa(args) {
  try {
    const stdout = execFileSync(process.execPath, [MQA_BIN, ...args], {
      encoding: 'utf8',
      shell: false,
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let json = null;
    try { json = JSON.parse(stdout); } catch { /* plain text output */ }
    return { ok: true, status: 0, stdout: stdout.trim(), stderr: '', json };
  } catch (err) {
    const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : '';
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : String(err.message || '');
    let json = null;
    try { json = JSON.parse(stdout); } catch { /* ignore */ }
    return { ok: false, status: err.status ?? 1, stdout, stderr, json };
  }
}

function hasFatalSignals(signals) {
  if (!isObject(signals)) return false;
  return (
    (signals.crashes?.length || 0) > 0 ||
    (signals.hangs?.length || 0) > 0 ||
    (signals.errors?.length || 0) > 0 ||
    (signals.console_errors?.length || 0) > 0 ||
    (signals.http_errors?.length || 0) > 0
  );
}

/**
 * Run the full deterministic Web QA suite in a single headless Chrome CDP session.
 */
export async function runWebSuite({
  projectDir,
  runDir,
  baseUrl,
  routesFile = null,
  variants = ['desktop', 'narrow', 'mobile'],
  context = 'web-suite',
} = {}) {
  const absProject = path.resolve(projectDir);
  const absRun = path.resolve(runDir);
  fs.mkdirSync(absRun, { recursive: true });

  const designContract = readJsonSafe(path.join(absProject, QA_DIR, 'design-contract.json'), null);
  let routesConfig = { screens: {}, features: {} };
  if (routesFile) {
    const absRoutes = path.resolve(routesFile);
    if (!isFile(absRoutes)) throw new Error(`routes file not found: ${routesFile}`);
    const parsed = JSON.parse(fs.readFileSync(absRoutes, 'utf8'));
    if (!isObject(parsed)) throw new Error(`routes file must contain a JSON object: ${routesFile}`);
    routesConfig = {
      screens: isObject(parsed.screens) ? parsed.screens : {},
      features: isObject(parsed.features) ? parsed.features : {},
    };
  } else if (Array.isArray(designContract?.screens) && designContract.screens.length > 0) {
    for (const s of designContract.screens) {
      if (s && s.id) routesConfig.screens[s.id] = '/';
    }
  }

  const summary = {
    ok: true,
    project: absProject,
    run: absRun,
    url: baseUrl,
    context,
    variants,
    ui_lint: null,
    ui_measurements: [],
    features: [],
    ui_infer: null,
    errors: [],
  };

  // Step 1: Run `mqa ui-lint` when design contract defines `source_lint`
  if (designContract?.source_lint) {
    const lintRes = runMqa(['ui-lint', '--project', absProject, '--run', absRun, '--json']);
    summary.ui_lint = {
      ok: lintRes.ok,
      status: lintRes.status,
      counts: lintRes.json?.counts ?? null,
      error: lintRes.ok ? null : (lintRes.stderr || lintRes.stdout),
    };
    if (!lintRes.ok) {
      summary.ok = false;
      summary.errors.push(`ui-lint failed: ${summary.ui_lint.error}`);
    }
  } else {
    summary.ui_lint = { ok: true, skipped: true, reason: 'no design-contract.json source_lint configured' };
  }

  const uiOutDir = path.join(absRun, 'web-suite-ui');
  const featOutDir = path.join(absRun, 'web-suite-features');
  fs.mkdirSync(uiOutDir, { recursive: true });
  fs.mkdirSync(featOutDir, { recursive: true });

  // Step 2: Launch headless Chrome CDP once
  const driver = createWebDriver({ mode: 'cdp', headless: true });
  try {
    await driver.launch();

    // Step 3: Measure every configured screen x variant and record via `mqa record-ui`
    const screenEntries = Object.entries(routesConfig.screens);
    for (const [screenId, rawRoute] of screenEntries) {
      const routeObj = typeof rawRoute === 'string'
        ? { path: rawRoute }
        : (isObject(rawRoute) ? rawRoute : { path: '/' });
      const targetUrl = resolveRouteUrl(baseUrl, routeObj.url || routeObj.path || '/');
      const contractScreen = Array.isArray(designContract?.screens)
        ? designContract.screens.find((s) => s && s.id === screenId)
        : null;
      const screenVariants = Array.isArray(routeObj.variants) && routeObj.variants.length > 0
        ? routeObj.variants
        : (Array.isArray(contractScreen?.variants) && contractScreen.variants.length > 0
          ? variants.filter((v) => contractScreen.variants.includes(v))
          : variants);

      const effectiveVariants = screenVariants.length > 0 ? screenVariants : variants;

      for (const variantId of effectiveVariants) {
        const vSpec = resolveVariantSpec(variantId, designContract);
        driver.resetSignals();
        await driver.setViewport(vSpec.viewport);
        if (vSpec.colorScheme) {
          await driver.emulateMedia({ colorScheme: vSpec.colorScheme });
        }
        await driver.goto(targetUrl, { settleMs: routeObj.settleMs ?? 180 });
        if (Array.isArray(routeObj.steps) && routeObj.steps.length > 0) {
          await driver.runSteps(routeObj.steps, { outDir: uiOutDir });
        }
        if (routeObj.waitForSelector) {
          await driver.runSteps([{ action: 'waitForSelector', selector: routeObj.waitForSelector }], { outDir: uiOutDir });
        }

        const measured = await driver.measureDom({
          screen: screenId,
          variant: variantId,
          outDir: uiOutDir,
          captureCrops: true,
          strictPlan1B: true,
          spotlightSelectors: Array.isArray(routeObj.spotlightSelectors) ? routeObj.spotlightSelectors : [],
        });

        let rec = { ok: true, skipped: true, reason: 'no design-contract.json present' };
        if (designContract && measured.measurementPath && measured.screenshotPath) {
          const recArgs = [
            'record-ui',
            '--project', absProject,
            '--run', absRun,
            '--measurement', measured.measurementPath,
            '--screenshot', measured.screenshotPath,
            '--context', context,
            '--json',
          ];
          const recRes = runMqa(recArgs);
          rec = {
            ok: recRes.ok,
            seq: recRes.json?.seq ?? null,
            deviations: recRes.json?.deviations ?? null,
            rules_measured: recRes.json?.rules_measured ?? null,
            error: recRes.ok ? null : (recRes.stderr || recRes.stdout),
          };
          if (!recRes.ok) {
            summary.ok = false;
            summary.errors.push(`record-ui (${screenId}/${variantId}) failed: ${rec.error}`);
          }
        }

        summary.ui_measurements.push({
          screen: screenId,
          variant: variantId,
          url: targetUrl,
          measurement_file: measured.measurementPath,
          screenshot: measured.screenshotPath,
          crops_captured: measured.crops.length,
          craft_issues: measured.craftChecks?.allIssues?.length ?? 0,
          recorded: rec,
        });
      }
    }

    // Step 4: Execute declarative feature steps via real CDP + write obs-<ROW>.json + record-feature + record-reading
    const featureEntries = Object.entries(routesConfig.features);
    for (const [rowId, featRaw] of featureEntries) {
      const feat = isObject(featRaw) ? featRaw : {};
      const featUrl = resolveRouteUrl(baseUrl, feat.url || feat.path || '/');
      const vSpec = resolveVariantSpec(feat.viewport || variants[0] || 'desktop', designContract);

      driver.resetSignals();
      await driver.setViewport(vSpec.viewport);
      if (vSpec.colorScheme) await driver.emulateMedia({ colorScheme: vSpec.colorScheme });

      let stepError = null;
      let beforeState = {};
      let afterState = {};
      let assertPassed = true;
      let assertValue = null;

      try {
        await driver.goto(featUrl, { settleMs: feat.settleMs ?? 150 });
        const beforeExpr =
          feat.beforeExpr ||
          feat.readState ||
          '({ url: location.href, title: document.title })';
        const bVal = await driver.evaluate(beforeExpr);
        beforeState = isObject(bVal) ? bVal : { value: bVal };

        if (Array.isArray(feat.steps) && feat.steps.length > 0) {
          await driver.runSteps(feat.steps, { outDir: featOutDir });
        }

        const afterExpr =
          feat.readState ||
          '({ url: location.href, title: document.title })';
        const aVal = await driver.evaluate(afterExpr);
        afterState = isObject(aVal) ? aVal : { value: aVal };

        if (typeof feat.assert === 'string' && feat.assert.trim()) {
          assertValue = await driver.evaluate(feat.assert);
          assertPassed = Boolean(assertValue);
          afterState = {
            ...afterState,
            assert_ok: assertPassed,
            assert_value: assertValue,
          };
        }
      } catch (err) {
        stepError = err.message;
        assertPassed = false;
        afterState = { ...afterState, step_error: stepError, assert_ok: false };
      }

      const signals = driver.getSignals();
      const shotName = `feature-${slugify(rowId)}-after.png`;
      const shotPath = path.join(featOutDir, shotName);
      await driver.captureScreenshot(shotPath, { format: 'png' });

      const obsPath = path.join(featOutDir, `obs-${slugify(rowId)}.json`);
      const observation = {
        row: rowId,
        input: 'real',
        before: beforeState,
        after: afterState,
        signals,
        evidence: [shotName],
      };
      fs.writeFileSync(obsPath, JSON.stringify(observation, null, 2) + '\n', 'utf8');

      const recFeat = runMqa([
        'record-feature',
        '--project', absProject,
        '--run', absRun,
        '--row', rowId,
        '--observation', obsPath,
        '--context', context,
      ]);

      const fatalSignals = hasFatalSignals(signals);
      const readingVerdict = !stepError && assertPassed && !fatalSignals ? 'working' : 'not-working';
      const observedParts = [];
      if (stepError) observedParts.push(`step error: ${stepError}`);
      if (typeof feat.assert === 'string' && feat.assert.trim()) {
        observedParts.push(`assert=${String(assertValue)}`);
      }
      if (fatalSignals) {
        observedParts.push(
          `signals(errors=${signals.errors.length}, console=${signals.console_errors.length}, http=${signals.http_errors.length})`,
        );
      }
      if (observedParts.length === 0) observedParts.push(`navigated ${featUrl} and executed ${(feat.steps || []).length} CDP step(s) cleanly`);
      const observedText = observedParts.join('; ');

      const recReading = recFeat.ok
        ? runMqa([
            'record-reading',
            '--project', absProject,
            '--run', absRun,
            '--row', rowId,
            '--role', 'tester',
            '--verdict', readingVerdict,
            '--observed', observedText,
            '--evidence', shotPath,
            '--context', context,
          ])
        : { ok: false, stderr: 'skipped because record-feature failed' };

      if (!recFeat.ok || !recReading.ok || readingVerdict !== 'working') {
        summary.ok = false;
        if (!recFeat.ok) summary.errors.push(`record-feature (${rowId}) failed: ${recFeat.stderr || recFeat.stdout}`);
        if (recFeat.ok && !recReading.ok) {
          summary.errors.push(`record-reading (${rowId}) failed: ${recReading.stderr || recReading.stdout}`);
        }
      }

      summary.features.push({
        row: rowId,
        url: featUrl,
        verdict: readingVerdict,
        assert_passed: assertPassed,
        step_error: stepError,
        observation_file: obsPath,
        screenshot: shotPath,
        signals_fatal: fatalSignals,
        record_feature_ok: recFeat.ok,
        record_reading_ok: recReading.ok,
      });
    }
  } finally {
    await driver.close().catch(() => {});
  }

  // Step 5: Run `mqa ui-infer` if design contract exists and measurements were recorded
  if (designContract && summary.ui_measurements.length > 0) {
    const inferRes = runMqa(['ui-infer', '--project', absProject, '--run', absRun, '--json']);
    summary.ui_infer = {
      ok: inferRes.ok,
      measurement_count: inferRes.json?.measurement_count ?? 0,
      proposals: inferRes.json?.proposals?.length ?? 0,
      unresolved: inferRes.json?.unresolved?.length ?? 0,
      error: inferRes.ok ? null : (inferRes.stderr || inferRes.stdout),
    };
    if (!inferRes.ok) {
      summary.ok = false;
      summary.errors.push(`ui-infer failed: ${summary.ui_infer.error}`);
    }
  } else {
    summary.ui_infer = { ok: true, skipped: true, reason: 'no UI measurements recorded against a design contract' };
  }

  return summary;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const opts = {
    project: null,
    run: null,
    url: null,
    routesFile: null,
    variants: ['desktop', 'narrow', 'mobile'],
    context: 'web-suite',
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--help' || tok === '-h') opts.help = true;
    else if (tok === '--json') opts.json = true;
    else if (tok === '--project') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--project requires a directory path');
      opts.project = next;
    } else if (tok === '--run') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--run requires a round directory path');
      opts.run = next;
    } else if (tok === '--url') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--url requires a base URL (e.g. http://127.0.0.1:3000)');
      opts.url = next;
    } else if (tok === '--routes-file') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--routes-file requires a JSON file path');
      opts.routesFile = next;
    } else if (tok === '--variants') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--variants requires a comma-separated list');
      opts.variants = next.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (tok === '--context') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--context requires a non-empty context name');
      opts.context = next;
    } else {
      throw new Error(`unknown option ${tok}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log([
    'Usage: node scripts/run-web-suite.mjs [options]',
    '',
    'Deterministic Web QA Suite Runner (headless Chrome CDP + measureDom + mqa).',
    'Launches Chrome once, runs `mqa ui-lint`, sweeps screen x variant DOM measurements',
    '(`captureCrops: true, strictPlan1B: true`) + `mqa record-ui`, executes declarative',
    'feature steps + `mqa record-feature` + `mqa record-reading`, and runs `mqa ui-infer`.',
    '',
    'Options:',
    '  --project <dir>        Project root directory containing .qa/master-qa-loop/ (required)',
    '  --run <roundDir>       Initialized mqa round directory containing ledger.jsonl (required)',
    '  --url <baseUrl>        Base URL of the running web application (required)',
    '  --routes-file <json>   Optional JSON mapping { "screens": { "<id>": "/path" }, "features": { "<F-1>": { "url": "/path", "steps": [...], "assert": "<js>" } } }',
    '  --variants <csv>       Comma-separated viewport variants (default: desktop,narrow,mobile)',
    '  --context <name>       Recorder context identifier for mqa ledger entries (default: web-suite)',
    '  --json                 Emit machine-readable JSON summary',
    '  --help, -h             Show this help message without launching Chrome',
  ].join('\n'));
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      printHelp();
      return 0;
    }
    const missing = [];
    if (!opts.project) missing.push('--project');
    if (!opts.run) missing.push('--run');
    if (!opts.url) missing.push('--url');
    if (missing.length > 0) {
      throw new Error(`missing required option(s): ${missing.join(', ')} (pass --help for usage)`);
    }

    const res = await runWebSuite({
      projectDir: opts.project,
      runDir: opts.run,
      baseUrl: opts.url,
      routesFile: opts.routesFile,
      variants: opts.variants,
      context: opts.context,
    });

    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[run-web-suite] ${res.ok ? 'PASS' : 'ISSUES FOUND'}: ${res.ui_measurements.length} UI measurement(s), ${res.features.length} feature(s)`,
      );
      for (const m of res.ui_measurements) {
        const devStr = m.recorded?.deviations !== null && m.recorded?.deviations !== undefined
          ? `${m.recorded.deviations} deviation(s)`
          : 'unrecorded';
        console.log(`  [UI] ${m.screen}/${m.variant}: ${devStr}, ${m.crops_captured} crop(s)`);
      }
      for (const f of res.features) {
        console.log(`  [FEATURE] ${f.row}: ${f.verdict}`);
      }
      if (res.errors.length > 0) {
        for (const e of res.errors) console.log(`  [ERROR] ${e}`);
      }
    }
    return res.ok ? 0 : 2;
  } catch (err) {
    console.error(`[run-web-suite] ERROR: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === SELF_REALPATH) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
