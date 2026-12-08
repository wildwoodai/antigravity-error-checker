import { execFile as execFileCb, spawn as spawnCb } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

export const SIGNAL_KINDS = ['crashes', 'hangs', 'errors', 'console_errors', 'http_errors', 'dialogs'];
export const IOS_MIN_TOUCH_TARGET_PT = 44;

const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/**
 * Plan-1B allowed measured property names (never include derived frame properties
 * like width, height, inset_*, gap_* in element.props).
 */
const ALLOWED_MEASURED_PROPS = new Set([
  'text_colour',
  'fill',
  'border_colour',
  'font_size',
  'corner_radius',
  'border_width',
  'padding_left',
  'padding_right',
  'padding_top',
  'padding_bottom',
  'line_height',
  'letter_spacing',
  'backdrop_blur',
  'font_weight',
  'opacity',
  'contrast_ratio',
  'line_count',
  'font_family',
  'rendered_font_family',
]);

const VALID_HOW = new Set(['style', 'ax', 'debug', 'pixels']);

const INTERACTIVE_ROLES = new Set([
  'button',
  'toggle',
  'slider',
  'input',
  'link',
  'tab',
  'stepper',
  'segmented-item',
  'picker',
  'menu-item',
  'search',
]);

const CHROME_SAFE_AREA_ROLES = new Set([
  'window',
  'application',
  'navigation',
  'tabbar',
  'toolbar',
  'status-bar',
  'background',
  'scroll',
]);

/**
 * Maps Apple XCUIElement.ElementType numeric rawValues and string names
 * to canonical Plan-1B role names.
 */
const XCUI_TYPE_TO_ROLE = {
  0: 'any',
  1: 'group',        // other
  2: 'application',
  3: 'group',
  4: 'window',
  5: 'sheet',
  6: 'drawer',
  7: 'alert',
  8: 'dialog',
  9: 'button',
  10: 'toggle',      // radioButton
  11: 'group',       // radioGroup
  12: 'toggle',      // checkBox
  13: 'button',      // disclosureTriangle
  14: 'button',      // popUpButton
  15: 'input',       // comboBox
  16: 'button',      // menuButton
  17: 'toolbar',     // toolbarButton -> toolbar/button handled below
  18: 'popover',
  19: 'keyboard',
  20: 'button',      // key
  21: 'navigation',  // navigationBar
  22: 'tabbar',      // tabBar
  23: 'group',       // tabGroup
  24: 'toolbar',
  25: 'status-bar',
  26: 'list',        // table
  27: 'list-item',   // tableRow
  28: 'group',       // tableColumn
  29: 'list',        // outline
  30: 'list-item',   // outlineRow
  31: 'group',       // browser
  32: 'list',        // collectionView
  33: 'slider',
  34: 'indicator',   // pageIndicator
  35: 'indicator',   // progressIndicator
  36: 'indicator',   // activityIndicator
  37: 'group',       // segmentedControl
  38: 'picker',
  39: 'picker',      // pickerWheel
  40: 'toggle',      // switch
  41: 'toggle',
  42: 'link',
  43: 'image',
  44: 'image',       // icon
  45: 'search',      // searchField
  46: 'scroll',      // scrollView
  47: 'group',       // scrollBar
  48: 'text',        // staticText
  49: 'input',       // textField
  50: 'input',       // secureTextField
  51: 'picker',      // datePicker
  52: 'input',       // textView
  53: 'menu',
  54: 'menu-item',
  55: 'menu',        // menuBar
  56: 'menu-item',   // menuBarItem
  57: 'group',       // map
  58: 'webview',
  59: 'button',      // incrementArrow
  60: 'button',      // decrementArrow
  61: 'group',       // timeline
  62: 'indicator',   // ratingIndicator
  63: 'indicator',   // valueIndicator
  64: 'group',       // splitGroup
  65: 'group',       // splitter
  66: 'indicator',   // relevanceIndicator
  67: 'button',      // colorWell
  68: 'text',        // helpTag
  69: 'group',       // matte
  70: 'group',       // dockItem
  71: 'group',       // ruler
  72: 'group',       // rulerMarker
  73: 'group',       // grid
  74: 'indicator',   // levelIndicator
  75: 'list-item',   // cell
  76: 'group',       // layoutArea
  77: 'group',       // layoutItem
  78: 'group',       // handle
  79: 'stepper',
  80: 'tab',
  81: 'group',       // touchBar
  82: 'status-bar',  // statusItem
};

const XCUI_NAME_TO_ROLE = {
  other: 'group',
  application: 'application',
  group: 'group',
  window: 'window',
  sheet: 'sheet',
  alert: 'alert',
  dialog: 'dialog',
  button: 'button',
  radiobutton: 'toggle',
  checkbox: 'toggle',
  switch: 'toggle',
  toggle: 'toggle',
  navigationbar: 'navigation',
  tabbar: 'tabbar',
  tab: 'tab',
  toolbar: 'toolbar',
  statusbar: 'status-bar',
  table: 'list',
  tablerow: 'list-item',
  collectionview: 'list',
  cell: 'list-item',
  slider: 'slider',
  segmentedcontrol: 'group',
  picker: 'picker',
  pickerwheel: 'picker',
  link: 'link',
  image: 'image',
  icon: 'image',
  searchfield: 'search',
  scrollview: 'scroll',
  statictext: 'text',
  text: 'text',
  textfield: 'input',
  securetextfield: 'input',
  textview: 'input',
  input: 'input',
  menu: 'menu',
  menuitem: 'menu-item',
  webview: 'webview',
  stepper: 'stepper',
  popover: 'popover',
  keyboard: 'keyboard',
};

const ACCESSIBILITY_CONTENT_SIZES = new Set([
  'UICTContentSizeCategoryAccessibilityM',
  'UICTContentSizeCategoryAccessibilityL',
  'UICTContentSizeCategoryAccessibilityXL',
  'UICTContentSizeCategoryAccessibilityXXL',
  'UICTContentSizeCategoryAccessibilityXXXL',
  'accessibility-medium',
  'accessibility-large',
  'accessibility-extra-large',
  'accessibility-extra-extra-large',
  'accessibility-extra-extra-extra-large',
]);

/**
 * Enforces explicit Simulator UDIDs. Never accepts "booted" or arbitrary aliases,
 * which silently target the wrong simulator when multiple simulators are booted.
 */
export function validateUdid(udid) {
  if (typeof udid !== 'string' || udid.trim() === '') {
    throw new Error('iOS Simulator UDID is required (explicit UUID; never pass "booted").');
  }
  const trimmed = udid.trim();
  if (trimmed.toLowerCase() === 'booted') {
    throw new Error('Refusing fragile "booted" alias: always pass an explicit Simulator UDID.');
  }
  if (!UUID_RE.test(trimmed)) {
    throw new Error(`Invalid iOS Simulator UDID "${trimmed}": expected canonical UUID format.`);
  }
  return trimmed.toUpperCase();
}

/**
 * Infers logical screen size, scale factor (@2x/@3x), safe-area insets,
 * and Display-P3 color metadata from a CoreSimulator device type identifier or name.
 */
export function inferDeviceMetrics(deviceTypeIdentifier = '', name = '') {
  const hay = `${deviceTypeIdentifier} ${name}`.toLowerCase();
  if (hay.includes('ipad-pro-13') || hay.includes('ipad-pro-12-9') || hay.includes('ipad pro 13')) {
    return {
      scaleFactor: 2,
      scaleLabel: '@2x',
      logicalSize: { width: 1032, height: 1376 },
      pixelSize: { width: 2064, height: 2752 },
      colorSpace: 'display-p3',
      safeAreaInsets: { top: 24, bottom: 20, left: 0, right: 0 },
    };
  }
  if (hay.includes('ipad-mini') || hay.includes('ipad mini')) {
    return {
      scaleFactor: 2,
      scaleLabel: '@2x',
      logicalSize: { width: 744, height: 1133 },
      pixelSize: { width: 1488, height: 2266 },
      colorSpace: 'display-p3',
      safeAreaInsets: { top: 24, bottom: 20, left: 0, right: 0 },
    };
  }
  if (hay.includes('ipad')) {
    return {
      scaleFactor: 2,
      scaleLabel: '@2x',
      logicalSize: { width: 820, height: 1180 },
      pixelSize: { width: 1640, height: 2360 },
      colorSpace: 'display-p3',
      safeAreaInsets: { top: 24, bottom: 20, left: 0, right: 0 },
    };
  }
  if (hay.includes('iphone-se') || hay.includes('iphone se')) {
    return {
      scaleFactor: 2,
      scaleLabel: '@2x',
      logicalSize: { width: 375, height: 667 },
      pixelSize: { width: 750, height: 1334 },
      colorSpace: 'display-p3',
      safeAreaInsets: { top: 20, bottom: 0, left: 0, right: 0 },
    };
  }
  if (hay.includes('pro-max') || hay.includes('pro max') || hay.includes('plus')) {
    return {
      scaleFactor: 3,
      scaleLabel: '@3x',
      logicalSize: { width: 440, height: 956 },
      pixelSize: { width: 1320, height: 2868 },
      colorSpace: 'display-p3',
      safeAreaInsets: { top: 62, bottom: 34, left: 0, right: 0 },
    };
  }
  if (hay.includes('pro') || hay.includes('air') || hay.includes('iphone')) {
    return {
      scaleFactor: 3,
      scaleLabel: '@3x',
      logicalSize: { width: 402, height: 874 },
      pixelSize: { width: 1206, height: 2622 },
      colorSpace: 'display-p3',
      safeAreaInsets: { top: 62, bottom: 34, left: 0, right: 0 },
    };
  }
  return {
    scaleFactor: 3,
    scaleLabel: '@3x',
    logicalSize: { width: 393, height: 852 },
    pixelSize: { width: 1179, height: 2556 },
    colorSpace: 'display-p3',
    safeAreaInsets: { top: 59, bottom: 34, left: 0, right: 0 },
  };
}

function defaultRunner(cmd, args, opts = {}) {
  return execFileAsync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
    timeout: opts.timeoutMs ?? 60_000,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
  }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' }),
    (err) => ({
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? '',
      error: err,
    }),
  );
}

function parseXcodeVersion(raw) {
  const text = String(raw || '').trim();
  const verMatch = text.match(/Xcode\s+([0-9]+(?:\.[0-9]+)*)/i);
  const buildMatch = text.match(/Build version\s+([A-Za-z0-9]+)/i);
  return {
    raw: text,
    version: verMatch ? verMatch[1] : null,
    build: buildMatch ? buildMatch[1] : null,
  };
}

function parseRuntimeKey(runtimeKey) {
  const short = String(runtimeKey || '').replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, '');
  const m = short.match(/^([A-Za-z]+)-(.+)$/);
  if (!m) return { platform: 'unknown', version: short, raw: runtimeKey };
  return {
    platform: m[1],
    version: m[2].replace(/-/g, '.'),
    raw: runtimeKey,
  };
}

/**
 * Inspects local Xcode + CoreSimulator toolchain in read-only mode.
 * Always returns explicit device UDIDs (never recommending "booted").
 */
export async function preflight(options = {}) {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? defaultRunner;
  const warnings = [];
  const errors = [];

  if (platform !== 'darwin') {
    return {
      ok: false,
      status: 'unsupported_host',
      platform,
      xcode: null,
      simctl: null,
      simulators: [],
      allDevices: [],
      bootedCount: 0,
      availableCount: 0,
      capabilities: {
        sips: false,
        explicitUdidEnforced: true,
        displayP3Aware: true,
      },
      warnings: [],
      errors: [`iOS Simulator driver requires macOS (darwin); current host is "${platform}".`],
    };
  }

  const [xcodeRes, simctlRes, sipsRes] = await Promise.all([
    runner('xcodebuild', ['-version'], { timeoutMs: 15_000 }),
    runner('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { timeoutMs: 20_000 }),
    runner('which', ['sips'], { timeoutMs: 5_000 }),
  ]);

  let xcode = null;
  if (xcodeRes.code === 0) {
    xcode = parseXcodeVersion(xcodeRes.stdout);
  } else {
    errors.push(`xcodebuild -version failed: ${(xcodeRes.stderr || xcodeRes.stdout).trim() || `exit ${xcodeRes.code}`}`);
  }

  const allDevices = [];
  const simulators = [];
  let simctlOk = false;

  if (simctlRes.code === 0) {
    try {
      const parsed = JSON.parse(simctlRes.stdout);
      const deviceMap = parsed && typeof parsed.devices === 'object' ? parsed.devices : {};
      simctlOk = true;
      for (const [runtimeKey, list] of Object.entries(deviceMap)) {
        if (!Array.isArray(list)) continue;
        const rt = parseRuntimeKey(runtimeKey);
        for (const dev of list) {
          if (!dev || dev.isAvailable === false || !dev.udid) continue;
          const entry = {
            udid: String(dev.udid).toUpperCase(),
            name: String(dev.name || ''),
            state: String(dev.state || 'Unknown'),
            isAvailable: dev.isAvailable !== false,
            runtime: runtimeKey,
            runtimePlatform: rt.platform,
            runtimeVersion: rt.version,
            deviceTypeIdentifier: String(dev.deviceTypeIdentifier || ''),
            metrics: inferDeviceMetrics(dev.deviceTypeIdentifier, dev.name),
          };
          allDevices.push(entry);
          if (rt.platform.toLowerCase() === 'ios') {
            simulators.push(entry);
          }
        }
      }
    } catch (err) {
      errors.push(`Failed to parse xcrun simctl JSON: ${err.message}`);
    }
  } else {
    errors.push(`xcrun simctl list devices available -j failed: ${(simctlRes.stderr || simctlRes.stdout).trim() || `exit ${simctlRes.code}`}`);
  }

  const bootedCount = simulators.filter((d) => d.state.toLowerCase() === 'booted').length;
  if (bootedCount > 1) {
    warnings.push(`${bootedCount} iOS Simulators are currently booted; always target an explicit UDID (never "booted").`);
  }
  if (simctlOk && simulators.length === 0) {
    errors.push('No available iOS Simulators discovered by xcrun simctl.');
  }

  const status = errors.length === 0
    ? 'ready'
    : !xcode || !simctlOk
      ? 'missing_toolchain'
      : 'no_simulators';

  return {
    ok: status === 'ready',
    status,
    platform,
    xcode,
    simctl: { available: simctlOk, explicitUdidEnforced: true },
    simulators,
    allDevices,
    bootedCount,
    availableCount: simulators.length,
    capabilities: {
      sips: sipsRes.code === 0,
      explicitUdidEnforced: true,
      displayP3Aware: true,
    },
    warnings,
    errors,
  };
}

/**
 * Boots an explicit Simulator UDID and waits for boot completion.
 */
export async function bootSimulator(udid, options = {}) {
  const safeUdid = validateUdid(udid);
  const runner = options.runner ?? defaultRunner;
  const waitForBoot = options.waitForBoot !== false;
  const t0 = Date.now();

  const bootRes = await runner('xcrun', ['simctl', 'boot', safeUdid], { timeoutMs: options.timeoutMs ?? 60_000 });
  const stderr = String(bootRes.stderr || '');
  const alreadyBooted = bootRes.code !== 0 && /already booted|current state:\s*booted/i.test(stderr);

  if (bootRes.code !== 0 && !alreadyBooted) {
    throw new Error(`Failed to boot simulator ${safeUdid}: ${stderr.trim() || `exit ${bootRes.code}`}`);
  }

  if (waitForBoot) {
    const statusRes = await runner('xcrun', ['simctl', 'bootstatus', safeUdid, '-b'], {
      timeoutMs: options.bootStatusTimeoutMs ?? 120_000,
    });
    if (statusRes.code !== 0) {
      throw new Error(`Simulator ${safeUdid} bootstatus failed: ${(statusRes.stderr || statusRes.stdout).trim()}`);
    }
  }

  return {
    ok: true,
    udid: safeUdid,
    alreadyBooted,
    bootDurationMs: Date.now() - t0,
  };
}

/**
 * Shuts down an explicit Simulator UDID (for dedicated scratch simulators only).
 */
export async function shutdownSimulator(udid, options = {}) {
  const safeUdid = validateUdid(udid);
  const runner = options.runner ?? defaultRunner;
  const res = await runner('xcrun', ['simctl', 'shutdown', safeUdid], { timeoutMs: options.timeoutMs ?? 30_000 });
  const alreadyShutdown = res.code !== 0 && /current state:\s*shutdown/i.test(String(res.stderr || ''));
  if (res.code !== 0 && !alreadyShutdown) {
    throw new Error(`Failed to shut down simulator ${safeUdid}: ${(res.stderr || res.stdout).trim()}`);
  }
  return { ok: true, udid: safeUdid, alreadyShutdown };
}

/**
 * Installs a simulator .app bundle onto an explicit Simulator UDID and launches it.
 */
export async function installAndLaunch(udid, appPath, bundleId, options = {}) {
  const safeUdid = validateUdid(udid);
  if (typeof appPath !== 'string' || appPath.trim() === '') {
    throw new Error('appPath must be a non-empty path to an iOS Simulator .app bundle.');
  }
  if (typeof bundleId !== 'string' || bundleId.trim() === '') {
    throw new Error('bundleId must be a non-empty reverse-DNS identifier.');
  }
  const resolvedApp = path.resolve(appPath);
  if (!options.skipPathCheck && !fs.existsSync(resolvedApp)) {
    throw new Error(`Simulator app bundle not found: ${resolvedApp}`);
  }

  const runner = options.runner ?? defaultRunner;
  const installRes = await runner('xcrun', ['simctl', 'install', safeUdid, resolvedApp], {
    timeoutMs: options.installTimeoutMs ?? 120_000,
  });
  if (installRes.code !== 0) {
    throw new Error(`simctl install failed for ${safeUdid}: ${(installRes.stderr || installRes.stdout).trim()}`);
  }

  const launchArgs = ['simctl', 'launch'];
  if (options.terminateRunningProcess) launchArgs.push('--terminate-running-process');
  launchArgs.push(safeUdid, bundleId.trim());
  if (Array.isArray(options.args) && options.args.length > 0) {
    launchArgs.push(...options.args.map(String));
  }

  const childEnv = {};
  if (options.env && typeof options.env === 'object') {
    for (const [k, v] of Object.entries(options.env)) {
      const key = k.startsWith('SIMCTL_CHILD_') ? k : `SIMCTL_CHILD_${k}`;
      childEnv[key] = String(v);
    }
  }

  const launchRes = await runner('xcrun', launchArgs, {
    timeoutMs: options.launchTimeoutMs ?? 60_000,
    env: Object.keys(childEnv).length > 0 ? childEnv : undefined,
  });
  if (launchRes.code !== 0) {
    throw new Error(`simctl launch failed for ${bundleId} on ${safeUdid}: ${(launchRes.stderr || launchRes.stdout).trim()}`);
  }

  const pidMatch = String(launchRes.stdout || '').match(/:\s*(\d+)\s*$/m);
  return {
    ok: true,
    udid: safeUdid,
    appPath: resolvedApp,
    bundleId: bundleId.trim(),
    pid: pidMatch ? Number(pidMatch[1]) : null,
    stdout: String(launchRes.stdout || '').trim(),
  };
}

/**
 * Terminates a running app on an explicit Simulator UDID.
 */
export async function terminateApp(udid, bundleId, options = {}) {
  const safeUdid = validateUdid(udid);
  if (typeof bundleId !== 'string' || bundleId.trim() === '') {
    throw new Error('bundleId must be a non-empty string.');
  }
  const runner = options.runner ?? defaultRunner;
  const res = await runner('xcrun', ['simctl', 'terminate', safeUdid, bundleId.trim()], {
    timeoutMs: options.timeoutMs ?? 30_000,
  });
  const notRunning = res.code !== 0 && /not running|found nothing to terminate/i.test(String(res.stderr || ''));
  if (res.code !== 0 && !(options.ignoreNotRunning !== false && notRunning)) {
    throw new Error(`simctl terminate failed for ${bundleId} on ${safeUdid}: ${(res.stderr || res.stdout).trim()}`);
  }
  return {
    ok: true,
    udid: safeUdid,
    bundleId: bundleId.trim(),
    alreadyStopped: notRunning,
  };
}

/**
 * Configures simulator UI traits (appearance, Dynamic Type content_size, increase_contrast)
 * for deterministic multi-variant UI sweeps.
 */
export async function configureSimulatorUi(udid, traits = {}, options = {}) {
  const safeUdid = validateUdid(udid);
  const runner = options.runner ?? defaultRunner;
  const applied = [];

  if (traits.appearance) {
    const val = String(traits.appearance).toLowerCase();
    if (val !== 'light' && val !== 'dark') {
      throw new Error(`Invalid appearance "${traits.appearance}": expected "light" or "dark".`);
    }
    const r = await runner('xcrun', ['simctl', 'ui', safeUdid, 'appearance', val]);
    if (r.code !== 0) throw new Error(`simctl ui appearance failed: ${(r.stderr || r.stdout).trim()}`);
    applied.push({ trait: 'appearance', value: val });
  }
  if (traits.contentSize) {
    const val = String(traits.contentSize);
    const r = await runner('xcrun', ['simctl', 'ui', safeUdid, 'content_size', val]);
    if (r.code !== 0) throw new Error(`simctl ui content_size failed: ${(r.stderr || r.stdout).trim()}`);
    applied.push({ trait: 'content_size', value: val });
  }
  if (traits.increaseContrast !== undefined) {
    const val = traits.increaseContrast ? 'enabled' : 'disabled';
    const r = await runner('xcrun', ['simctl', 'ui', safeUdid, 'increase_contrast', val]);
    if (r.code !== 0) throw new Error(`simctl ui increase_contrast failed: ${(r.stderr || r.stdout).trim()}`);
    applied.push({ trait: 'increase_contrast', value: val });
  }

  return { ok: true, udid: safeUdid, applied };
}

/**
 * Captures a PNG screenshot from an explicit Simulator UDID, optionally color-converting
 * its embedded Display-P3 ICC profile to sRGB using macOS ColorSync (`sips -m`).
 */
export async function captureScreenshot(udid, outPath, options = {}) {
  const safeUdid = validateUdid(udid);
  if (typeof outPath !== 'string' || outPath.trim() === '') {
    throw new Error('outPath must be a non-empty file path.');
  }
  const resolvedOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const runner = options.runner ?? defaultRunner;
  const res = await runner('xcrun', ['simctl', 'io', safeUdid, 'screenshot', '--type=png', resolvedOut]);
  if (res.code !== 0) {
    throw new Error(`simctl screenshot failed for ${safeUdid}: ${(res.stderr || res.stdout).trim()}`);
  }

  let srgbPath = null;
  if (options.convertToSrgb) {
    srgbPath = options.srgbOutPath
      ? path.resolve(options.srgbOutPath)
      : resolvedOut.replace(/\.png$/i, '.srgb.png');
    const iccProfile = options.srgbProfilePath ?? '/System/Library/ColorSync/Profiles/sRGB Profile.icc';
    const sipsRes = await runner('sips', ['-m', iccProfile, resolvedOut, '--out', srgbPath]);
    if (sipsRes.code !== 0) {
      throw new Error(`sips Display-P3 -> sRGB conversion failed: ${(sipsRes.stderr || sipsRes.stdout).trim()}`);
    }
  }

  return {
    ok: true,
    udid: safeUdid,
    outPath: resolvedOut,
    srgbPath,
    sourceColorSpace: 'display-p3',
  };
}

/**
 * Builds the canonical xcrun simctl recordVideo argument list.
 */
export function buildRecordVideoArgs(udid, outPath, options = {}) {
  const safeUdid = validateUdid(udid);
  if (typeof outPath !== 'string' || outPath.trim() === '') {
    throw new Error('outPath must be a non-empty file path.');
  }
  const codec = options.codec ?? 'h264';
  if (codec !== 'h264' && codec !== 'hevc') {
    throw new Error(`Unsupported iOS recordVideo codec "${codec}": expected "h264" or "hevc".`);
  }
  const args = ['simctl', 'io', safeUdid, 'recordVideo', `--codec=${codec}`, '--force'];
  if (options.mask) args.push(`--mask=${options.mask}`);
  if (options.display) args.push(`--display=${options.display}`);
  args.push(path.resolve(outPath));
  return args;
}

/**
 * Records Simulator video via `xcrun simctl io <udid> recordVideo --codec=h264 --force <outPath>`.
 *
 * Critical harness guarantees:
 * 1. Always uses explicit UDID (never "booted").
 * 2. Waits cleanly for `Recording started` before resolving the recorder handle.
 * 3. Stops gracefully with `SIGINT` (NEVER `SIGKILL` which corrupts the MP4 `moov` atom).
 * 4. Emits capture metadata JSON (device scale `@2x`/`@3x`, screen size, VFR PTS flag, Display-P3 color space).
 */
export async function recordVideo(udid, outPath, options = {}) {
  const safeUdid = validateUdid(udid);
  const resolvedOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });

  const codec = options.codec ?? 'h264';
  const args = buildRecordVideoArgs(safeUdid, resolvedOut, {
    codec,
    mask: options.mask,
    display: options.display,
  });
  const spawnFn = options.spawn ?? spawnCb;
  const startTimeoutMs = options.startTimeoutMs ?? 15_000;
  const metadataPath = options.metadataPath
    ? path.resolve(options.metadataPath)
    : `${resolvedOut}.meta.json`;

  const metrics = options.deviceMetrics ?? inferDeviceMetrics(options.deviceTypeIdentifier, options.deviceName);
  const scaleFactor = options.scaleFactor ?? metrics.scaleFactor;
  const screenSizePt = options.screenSizePt ?? metrics.logicalSize;
  const screenSizePx = {
    width: Math.round(screenSizePt.width * scaleFactor),
    height: Math.round(screenSizePt.height * scaleFactor),
  };

  const proc = spawnFn('xcrun', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdoutBuf = '';
  let stderrBuf = '';
  let started = false;
  let closed = false;
  let closeResult = null;
  const closeWaiters = [];

  const finishClose = (code, signal) => {
    if (closed) return;
    closed = true;
    closeResult = { code, signal };
    while (closeWaiters.length) closeWaiters.shift()(closeResult);
  };

  const waitForClose = () => (closed
    ? Promise.resolve(closeResult)
    : new Promise((resolve) => closeWaiters.push(resolve)));

  const startedAtMono = Date.now();
  let startedAtIso = null;

  await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill('SIGINT'); } catch { /* ignore */ }
      reject(new Error(`Timed out after ${startTimeoutMs}ms waiting for "Recording started" from simctl recordVideo. stderr: ${stderrBuf.trim()}`));
    }, startTimeoutMs);

    const checkStarted = () => {
      if (!settled && /recording started/i.test(`${stderrBuf}\n${stdoutBuf}`)) {
        settled = true;
        started = true;
        startedAtIso = new Date().toISOString();
        clearTimeout(timer);
        resolve();
      }
    };

    proc.stdout?.on('data', (chunk) => {
      stdoutBuf += String(chunk);
      checkStarted();
    });
    proc.stderr?.on('data', (chunk) => {
      stderrBuf += String(chunk);
      checkStarted();
    });
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code, signal) => {
      finishClose(code, signal);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`simctl recordVideo exited before "Recording started" (code=${code}, signal=${signal}): ${stderrBuf.trim()}`));
      }
    });
  });

  const baseMetadata = {
    platform: 'ios',
    udid: safeUdid,
    codec,
    video_path: resolvedOut,
    started_at: startedAtIso,
    stopped_at: null,
    duration_sec: null,
    stop_signal: null,
    moov_finalized: false,
    vfr: true,
    pts_native_required: true,
    device_scale: scaleFactor,
    scale_label: `@${scaleFactor}x`,
    screen_size_pt: screenSizePt,
    screen_size_px: screenSizePx,
    color_space: options.colorSpace ?? metrics.colorSpace ?? 'display-p3',
    icc_profile: options.iccProfile ?? 'Display P3',
    simulator_only_timing: true,
  };

  let stopped = false;

  async function stop(stopOptions = {}) {
    if (stopped) {
      return {
        ok: true,
        alreadyStopped: true,
        udid: safeUdid,
        outPath: resolvedOut,
        metadataPath,
        metadata: baseMetadata,
      };
    }
    stopped = true;
    const gracefulTimeoutMs = stopOptions.gracefulTimeoutMs ?? 8_000;
    const stopSignal = 'SIGINT';
    let timedOut = false;

    if (!closed) {
      // Strictly send SIGINT so simctl flushes and writes the MP4 moov atom.
      proc.kill(stopSignal);
      const outcome = await Promise.race([
        waitForClose().then((r) => ({ kind: 'closed', ...r })),
        new Promise((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), gracefulTimeoutMs)),
      ]);
      if (outcome.kind === 'timeout') {
        timedOut = true;
        // Escalate only to SIGTERM (never blind SIGKILL) unless explicitly forced by caller.
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        if (stopOptions.forceKillOnTimeout) {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        }
        await Promise.race([
          waitForClose(),
          new Promise((resolve) => setTimeout(resolve, 1_500)),
        ]);
      }
    }

    const stoppedAtIso = new Date().toISOString();
    const durationSec = Number(((Date.now() - startedAtMono) / 1000).toFixed(3));
    const exitCode = closeResult ? closeResult.code : null;
    const exitSignal = closeResult ? closeResult.signal : null;
    // simctl recordVideo exits 0 (or terminates cleanly via SIGINT) when moov atom is flushed.
    const moovFinalized = !timedOut && (exitCode === 0 || exitSignal === 'SIGINT');

    const finalMetadata = {
      ...baseMetadata,
      stopped_at: stoppedAtIso,
      duration_sec: durationSec,
      stop_signal: stopSignal,
      exit_code: exitCode,
      exit_signal: exitSignal,
      moov_finalized: moovFinalized,
      moov_integrity_risk: !moovFinalized,
      timed_out: timedOut,
    };

    if (options.writeMetadata !== false) {
      fs.writeFileSync(metadataPath, JSON.stringify(finalMetadata, null, 2) + '\n', 'utf8');
    }

    return {
      ok: moovFinalized,
      udid: safeUdid,
      outPath: resolvedOut,
      metadataPath,
      stopSignal,
      exitCode,
      exitSignal,
      timedOut,
      durationSec,
      metadata: finalMetadata,
      stderr: stderrBuf,
      stdout: stdoutBuf,
    };
  }

  return {
    udid: safeUdid,
    outPath: resolvedOut,
    metadataPath,
    pid: proc.pid ?? null,
    started,
    startedAt: startedAtIso,
    args: ['xcrun', ...args],
    metadata: baseMetadata,
    stop,
  };
}

/**
 * Creates an empty 6-kind signals object compatible with scripts/gate/signals.mjs.
 */
export function emptySignals() {
  return {
    crashes: [],
    hangs: [],
    errors: [],
    console_errors: [],
    http_errors: [],
    dialogs: [],
  };
}

function mergeSignals(target, source) {
  if (!source || typeof source !== 'object') return target;
  for (const kind of SIGNAL_KINDS) {
    if (Array.isArray(source[kind])) {
      target[kind].push(...source[kind]);
    }
  }
  return target;
}

/**
 * Parses NDJSON output from `xcrun simctl spawn <udid> log show --style ndjson`.
 */
export function parseSimctlNdjsonLogs(ndjsonText, options = {}) {
  const signals = emptySignals();
  const entries = [];
  const lines = String(ndjsonText || '').split(/\r?\n/);
  const processFilter = options.processName ? String(options.processName).toLowerCase() : null;
  const bundleFilter = options.bundleId ? String(options.bundleId).toLowerCase() : null;

  let parsedLines = 0;
  let faultCount = 0;
  let errorCount = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    parsedLines += 1;

    const messageType = String(obj.messageType || obj.level || '');
    const eventMessage = String(obj.eventMessage || obj.message || '');
    const subsystem = String(obj.subsystem || '');
    const category = String(obj.category || '');
    const procImage = String(obj.processImagePath || obj.process || '');
    const procBase = procImage ? path.basename(procImage) : '';
    const ts = String(obj.timestamp || '');

    if (processFilter || bundleFilter) {
      const hay = `${procImage} ${subsystem} ${eventMessage}`.toLowerCase();
      const isSystemGraphics = subsystem.startsWith('com.apple.Metal')
        || subsystem.startsWith('com.apple.AVFoundation')
        || subsystem.startsWith('com.apple.QuartzCore');
      const matchesApp = (processFilter && hay.includes(processFilter))
        || (bundleFilter && hay.includes(bundleFilter));
      if (!matchesApp && !isSystemGraphics) continue;
    }

    const msgLower = eventMessage.toLowerCase();
    const typeLower = messageType.toLowerCase();
    const label = `[${ts || 'sim-log'}] ${procBase || subsystem || 'ios'} (${messageType || 'log'}): ${eventMessage}`;

    const entry = {
      timestamp: ts,
      messageType,
      subsystem,
      category,
      process: procBase,
      eventMessage,
    };

    if (/exc_bad_access|exc_crash|sigabrt|sigsegv|fatal error:|terminating app due to uncaught exception|assertion failure/i.test(eventMessage)) {
      signals.crashes.push(label);
      faultCount += 1;
      entries.push({ ...entry, signalKind: 'crashes' });
    } else if (/watchdog|main thread checker|hang detected|ui unresponsive|application hang/i.test(eventMessage)) {
      signals.hangs.push(label);
      entries.push({ ...entry, signalKind: 'hangs' });
    } else if (/status(?: code)?\s*[=:]?\s*(4\d\d|5\d\d)\b|http\s+(4\d\d|5\d\d)\b/i.test(eventMessage)) {
      signals.http_errors.push(label);
      entries.push({ ...entry, signalKind: 'http_errors' });
    } else if (/(tcc|springboard).*(alert|prompt|dialog|permission)/i.test(`${subsystem} ${eventMessage}`)) {
      signals.dialogs.push(label);
      entries.push({ ...entry, signalKind: 'dialogs' });
    } else if (typeLower === 'fault') {
      faultCount += 1;
      signals.errors.push(label);
      entries.push({ ...entry, signalKind: 'errors' });
    } else if (typeLower === 'error') {
      errorCount += 1;
      signals.errors.push(label);
      if (category.toLowerCase().includes('console') || msgLower.includes('console')) {
        signals.console_errors.push(label);
      }
      entries.push({ ...entry, signalKind: 'errors' });
    }
  }

  return {
    signals,
    entries,
    stats: {
      totalLines: lines.length,
      parsedLines,
      faultCount,
      errorCount,
    },
  };
}

/**
 * Parses Apple `.ips` v2 crash / JetsamEvent JSON reports (2-document NDJSON format:
 * line 1 = metadata header JSON, remainder = payload JSON) as well as single-JSON `.ips`.
 */
export function parseIpsCrashReport(rawText, filePath = '') {
  const fileName = filePath ? path.basename(filePath) : '';
  const text = String(rawText || '').trim();
  let header = null;
  let body = null;

  if (text.startsWith('{')) {
    const firstNewline = text.indexOf('\n');
    if (firstNewline > 0) {
      const firstLine = text.slice(0, firstNewline).trim();
      const rest = text.slice(firstNewline + 1).trim();
      try {
        header = JSON.parse(firstLine);
        if (rest.startsWith('{')) {
          body = JSON.parse(rest);
        }
      } catch {
        // Fall through to single-JSON parse
      }
    }
    if (!header) {
      try {
        const single = JSON.parse(text);
        header = single;
        body = single;
      } catch {
        // Legacy plain-text crash report
      }
    }
  }

  const bugType = String(header?.bug_type ?? body?.bug_type ?? '');
  const isJetsam = /^JetsamEvent/i.test(fileName) || bugType === '298' || Boolean(body?.memoryStatus && Array.isArray(body?.processes));
  const isHang = /\.hang$|\.spin$/i.test(fileName) || bugType === '224' || bugType === '288';

  if (isJetsam) {
    const killedProcesses = Array.isArray(body?.processes)
      ? body.processes
          .filter((p) => p && (p.reason || p.killed || p.rpages))
          .map((p) => ({
            name: String(p.name || ''),
            pid: p.pid ?? null,
            reason: String(p.reason || ''),
            rpages: p.rpages ?? null,
            bundleId: String(p.bundleId || p.bundleID || ''),
          }))
      : [];
    const largestProcess = String(body?.largestProcess || header?.app_name || killedProcesses[0]?.name || 'unknown');
    const primaryReason = killedProcesses.find((p) => p.reason)?.reason || 'jetsam-memory-limit';
    return {
      kind: 'jetsam',
      filePath,
      fileName,
      timestamp: String(header?.timestamp || body?.timestamp || ''),
      appName: largestProcess,
      bundleId: String(header?.bundleID || killedProcesses[0]?.bundleId || ''),
      bugType: bugType || '298',
      reason: primaryReason,
      killedProcesses,
      summary: `JetsamEvent (${fileName || 'ips'}): ${largestProcess} killed (${primaryReason})`,
    };
  }

  const appName = String(header?.app_name || body?.procName || '');
  const bundleId = String(header?.bundleID || body?.bundleInfo?.CFBundleIdentifier || '');
  const excType = String(body?.exception?.type || body?.exception?.signal || '');
  const termIndicator = String(body?.termination?.indicator || '');
  const reason = [excType, termIndicator].filter(Boolean).join(' / ') || (isHang ? 'application hang' : 'crash');

  return {
    kind: isHang ? 'hang' : 'crash',
    filePath,
    fileName,
    timestamp: String(header?.timestamp || body?.captureTime || ''),
    appName,
    bundleId,
    bugType: bugType || (isHang ? '224' : '309'),
    reason,
    killedProcesses: [],
    summary: `${isHang ? 'Hang' : 'Crash'} (${fileName || 'ips'}): ${appName || bundleId || 'unknown'} — ${reason}`,
  };
}

function parseTimestampMs(ts) {
  if (!ts) return null;
  // Apple .ips timestamps sometimes look like "2026-12-06 00:34:51.00 -0800"
  const normalized = String(ts).replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s*([+-]\d{2})(\d{2})$/, '$1T$2$3:$4');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Scans diagnostic directories (e.g. ~/Library/Logs/DiagnosticReports) for
 * JetsamEvent*.ips and app .ips/.crash/.hang reports newer than sinceIso.
 */
export function scanDiagnosticReports(dirs, options = {}) {
  const sinceMs = options.sinceIso ? Date.parse(options.sinceIso) : null;
  const bundleFilter = options.bundleId ? String(options.bundleId).toLowerCase() : null;
  const procFilter = options.processName ? String(options.processName).toLowerCase() : null;
  const reports = [];

  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (!/\.(ips|crash|hang|spin)$/i.test(ent.name)) continue;
      const fullPath = path.join(dir, ent.name);
      let stat;
      let raw;
      try {
        stat = fs.statSync(fullPath);
        raw = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      const parsed = parseIpsCrashReport(raw, fullPath);
      const reportMs = parseTimestampMs(parsed.timestamp) ?? stat.mtimeMs;
      if (Number.isFinite(sinceMs) && Number.isFinite(reportMs) && reportMs < sinceMs) {
        continue;
      }

      if (bundleFilter || procFilter) {
        const names = [
          parsed.appName,
          parsed.bundleId,
          ent.name,
          ...parsed.killedProcesses.flatMap((p) => [p.name, p.bundleId]),
        ].join(' ').toLowerCase();
        const matches = (bundleFilter && names.includes(bundleFilter))
          || (procFilter && names.includes(procFilter));
        if (!matches) continue;
      }

      reports.push(parsed);
    }
  }

  return reports;
}

/**
 * Parses XCUITest failures & iOS 17+ `performAccessibilityAudit()` results
 * (either JSON produced by xctest-template.swift or raw xcodebuild test stdout).
 */
export function parseXcuitestResults(input) {
  const signals = emptySignals();
  const failures = [];
  const accessibilityIssues = [];

  if (!input) {
    return { signals, failures, accessibilityIssues };
  }

  let data = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        data = JSON.parse(trimmed);
      } catch {
        data = trimmed;
      }
    }
  }

  if (typeof data === 'string') {
    for (const line of data.split(/\r?\n/)) {
      const failMatch = line.match(/Test Case\s+['"](.+?)['"]\s+failed\s+\(([^)]+)\)/i);
      if (failMatch) {
        const entry = { testCase: failMatch[1], duration: failMatch[2], message: line.trim() };
        failures.push(entry);
        signals.errors.push(`XCUITest failure: ${failMatch[1]}`);
      }
      const axMatch = line.match(/Accessibility Audit(?:\s+Issue)?:\s*(.+)$/i);
      if (axMatch) {
        const issue = { auditType: 'accessibility', description: axMatch[1].trim() };
        accessibilityIssues.push(issue);
        signals.errors.push(`XCUITest accessibility audit: ${issue.description}`);
      }
      if (/Application crashed|App crashed during test/i.test(line)) {
        signals.crashes.push(`XCUITest app crash: ${line.trim()}`);
      }
    }
    return { signals, failures, accessibilityIssues };
  }

  const rawFailures = Array.isArray(data.failures) ? data.failures : [];
  for (const f of rawFailures) {
    if (!f) continue;
    const msg = typeof f === 'string'
      ? f
      : `${f.testCase || f.name || 'test'}: ${f.message || f.reason || 'failed'}`;
    failures.push(typeof f === 'string' ? { message: f } : f);
    if (typeof f === 'object' && /crash/i.test(String(f.kind || f.message || ''))) {
      signals.crashes.push(`XCUITest crash: ${msg}`);
    } else {
      signals.errors.push(`XCUITest failure: ${msg}`);
    }
  }

  const rawAx = Array.isArray(data.accessibilityIssues)
    ? data.accessibilityIssues
    : Array.isArray(data.accessibility_audit)
      ? data.accessibility_audit
      : Array.isArray(data.issues)
        ? data.issues
        : [];

  for (const issue of rawAx) {
    if (!issue) continue;
    const auditType = String(issue.auditType || issue.audit_type || issue.type || 'accessibility');
    const desc = String(issue.compactDescription || issue.detailedDescription || issue.description || issue.message || 'Accessibility audit issue');
    const element = issue.element ?? issue.elementIdentifier ?? null;
    const normalized = { auditType, description: desc, element };
    accessibilityIssues.push(normalized);
    signals.errors.push(`Accessibility audit [${auditType}]: ${desc}${element ? ` (${element})` : ''}`);
  }

  return { signals, failures, accessibilityIssues };
}

/**
 * Collects all iOS always-on signals for a run window:
 * 1. `xcrun simctl spawn <udid> log show --style ndjson` faults/errors
 * 2. DiagnosticReports (`JetsamEvent*.ips`, app `.ips` crash/hang reports)
 * 3. XCUITest failure & `performAccessibilityAudit()` results
 */
export async function collectSignals(udid, bundleId, sinceIso, options = {}) {
  const safeUdid = validateUdid(udid);
  const runner = options.runner ?? defaultRunner;
  const signals = emptySignals();
  const processName = options.processName ?? (bundleId ? bundleId.split('.').pop() : null);

  let logResult = { signals: emptySignals(), entries: [], stats: { totalLines: 0, parsedLines: 0, faultCount: 0, errorCount: 0 } };
  let logError = null;

  if (options.skipLogShow !== true) {
    const predicateParts = [];
    if (processName) predicateParts.push(`process == "${processName}"`);
    if (bundleId) predicateParts.push(`subsystem BEGINSWITH "${bundleId}"`);
    predicateParts.push('subsystem == "com.apple.Metal"');
    predicateParts.push('subsystem == "com.apple.AVFoundation"');
    predicateParts.push('subsystem == "com.apple.QuartzCore"');

    const logArgs = ['simctl', 'spawn', safeUdid, 'log', 'show', '--style', 'ndjson'];
    if (sinceIso) logArgs.push('--start', sinceIso);
    logArgs.push('--predicate', predicateParts.join(' OR '));

    const res = await runner('xcrun', logArgs, { timeoutMs: options.logTimeoutMs ?? 30_000 });
    if (res.code === 0) {
      logResult = parseSimctlNdjsonLogs(res.stdout, { bundleId, processName });
      mergeSignals(signals, logResult.signals);
    } else {
      logError = (res.stderr || res.stdout || `exit ${res.code}`).trim();
    }
  }

  const diagnosticDirs = options.diagnosticDirs ?? [
    path.join(os.homedir(), 'Library', 'Logs', 'DiagnosticReports'),
    path.join(os.homedir(), 'Library', 'Logs', 'CoreSimulator', safeUdid),
  ];

  const diagnosticReports = scanDiagnosticReports(diagnosticDirs, {
    bundleId,
    processName,
    sinceIso,
  });

  const jetsamEvents = [];
  for (const rep of diagnosticReports) {
    if (rep.kind === 'jetsam') {
      jetsamEvents.push(rep);
      signals.crashes.push(rep.summary);
    } else if (rep.kind === 'hang') {
      signals.hangs.push(rep.summary);
    } else {
      signals.crashes.push(rep.summary);
    }
  }

  const xcuitest = parseXcuitestResults(options.xcuitestResults);
  mergeSignals(signals, xcuitest.signals);

  return {
    ok: true,
    udid: safeUdid,
    bundleId: bundleId ?? null,
    sinceIso: sinceIso ?? null,
    signals,
    details: {
      logStats: logResult.stats,
      logEntries: logResult.entries,
      logError,
      diagnosticReports,
      jetsamEvents,
      xcuitestFailures: xcuitest.failures,
      accessibilityIssues: xcuitest.accessibilityIssues,
    },
  };
}

function srgbTransfer(cLinear) {
  const clamped = Math.max(0, Math.min(1, cLinear));
  return clamped <= 0.0031308
    ? 12.92 * clamped
    : 1.055 * (clamped ** (1 / 2.4)) - 0.055;
}

function invSrgbTransfer(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * Converts Display-P3 [r, g, b] (0..1) into clamped sRGB hex `#RRGGBB` or `#RRGGBBAA`
 * via exact CIE XYZ (D65) matrices so macOS/iOS Display-P3 colors never trigger false ΔE drift.
 */
export function displayP3ToSrgbHex(r, g, b, alpha = 1) {
  const rl = invSrgbTransfer(r);
  const gl = invSrgbTransfer(g);
  const bl = invSrgbTransfer(b);

  // Linear Display-P3 -> CIE XYZ (D65)
  const X = 0.4865709 * rl + 0.2656677 * gl + 0.1982173 * bl;
  const Y = 0.2289748 * rl + 0.6917385 * gl + 0.0792869 * bl;
  const Z = 0.0000000 * rl + 0.0451134 * gl + 1.0439444 * bl;

  // CIE XYZ (D65) -> Linear sRGB
  const srLin =  3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z;
  const sgLin = -0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z;
  const sbLin =  0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z;

  const R = Math.round(srgbTransfer(srLin) * 255);
  const G = Math.round(srgbTransfer(sgLin) * 255);
  const B = Math.round(srgbTransfer(sbLin) * 255);
  const A = Math.round(Math.max(0, Math.min(1, alpha)) * 255);

  const hex2 = (n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0').toUpperCase();
  return A >= 255 ? `#${hex2(R)}${hex2(G)}${hex2(B)}` : `#${hex2(R)}${hex2(G)}${hex2(B)}${hex2(A)}`;
}

function normalizeColorHex(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/.test(trimmed)) {
      let hex = trimmed.slice(1).toUpperCase();
      if (hex.length === 3 || hex.length === 4) {
        hex = [...hex].map((ch) => ch + ch).join('');
      }
      if (hex.length === 8 && hex.endsWith('FF')) hex = hex.slice(0, 6);
      return `#${hex}`;
    }
    return null;
  }
  if (value && typeof value === 'object' && Array.isArray(value.components) && value.components.length >= 3) {
    const [r, g, b] = value.components.map(Number);
    const a = value.alpha !== undefined ? Number(value.alpha) : 1;
    if (![r, g, b, a].every(Number.isFinite)) return null;
    if (String(value.colorSpace || '').toLowerCase() === 'display-p3') {
      return displayP3ToSrgbHex(r, g, b, a);
    }
    const hex2 = (n) => Math.max(0, Math.min(255, Math.round(n * 255))).toString(16).padStart(2, '0').toUpperCase();
    const aByte = Math.round(Math.max(0, Math.min(1, a)) * 255);
    return aByte >= 255 ? `#${hex2(r)}${hex2(g)}${hex2(b)}` : `#${hex2(r)}${hex2(g)}${hex2(b)}${hex2(aByte)}`;
  }
  return null;
}

function resolveRole(node) {
  if (typeof node.role === 'string' && node.role.trim()) {
    return node.role.trim().toLowerCase();
  }
  if (typeof node.elementType === 'number' && XCUI_TYPE_TO_ROLE[node.elementType]) {
    return XCUI_TYPE_TO_ROLE[node.elementType];
  }
  if (typeof node.elementType === 'string') {
    const key = node.elementType.replace(/[^A-Za-z]/g, '').toLowerCase();
    if (XCUI_NAME_TO_ROLE[key]) return XCUI_NAME_TO_ROLE[key];
    if (key) return key;
  }
  return 'group';
}

function sanitizeIdPart(str) {
  return String(str || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function normalizeFrame(rawFrame, divideByScale) {
  if (!rawFrame || typeof rawFrame !== 'object') return null;
  const x = Number(rawFrame.x ?? rawFrame.X ?? rawFrame.origin?.x ?? 0);
  const y = Number(rawFrame.y ?? rawFrame.Y ?? rawFrame.origin?.y ?? 0);
  const w = Number(rawFrame.w ?? rawFrame.width ?? rawFrame.Width ?? rawFrame.size?.width ?? 0);
  const h = Number(rawFrame.h ?? rawFrame.height ?? rawFrame.Height ?? rawFrame.size?.height ?? 0);
  if (![x, y, w, h].every(Number.isFinite)) return null;
  const div = divideByScale ? divideByScale : 1;
  return {
    x: round2(x / div),
    y: round2(y / div),
    w: round2(w / div),
    h: round2(h / div),
  };
}

function normalizeProps(rawProps) {
  if (!rawProps || typeof rawProps !== 'object') return undefined;
  const out = {};
  for (const [key, entry] of Object.entries(rawProps)) {
    if (!ALLOWED_MEASURED_PROPS.has(key)) continue;
    if (!entry || typeof entry !== 'object') continue;
    const how = VALID_HOW.has(entry.how) ? entry.how : 'debug';
    let value = entry.value;
    if (key === 'text_colour' || key === 'fill' || key === 'border_colour') {
      const hex = normalizeColorHex(value);
      if (!hex) continue;
      value = hex;
    } else if (key === 'font_family' || key === 'rendered_font_family') {
      if (typeof value !== 'string' || value.trim() === '') continue;
      value = value.trim();
    } else {
      const num = Number(value);
      if (!Number.isFinite(num)) continue;
      value = round2(num);
    }
    out[key] = { value, how };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Converts an XCUITest / Simulator accessibility hierarchy snapshot + `@2x`/`@3x`
 * pixel/point coordinates into a strict Plan-1B-compatible Measurement JSON
 * alongside deterministic iOS HIG touch-target (`>= 44×44 pt`), safe-area/clipping,
 * and Dynamic Type variant checks.
 */
export function parseAccessibilitySnapshot(snapshotJson, scaleFactor = 3, options = {}) {
  const parsed = typeof snapshotJson === 'string' ? JSON.parse(snapshotJson) : snapshotJson;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('snapshotJson must be a JSON object or JSON string.');
  }

  const effectiveScale = Number(parsed.scaleFactor ?? parsed.scale ?? scaleFactor);
  if (!Number.isFinite(effectiveScale) || effectiveScale <= 0) {
    throw new Error(`Invalid scaleFactor "${effectiveScale}": expected a positive number (e.g. 2 or 3).`);
  }

  const sourceCoordinateSpace = String(
    options.coordinateSpace ?? parsed.coordinateSpace ?? 'points',
  ).toLowerCase();
  const divideBy = sourceCoordinateSpace === 'pixels' ? effectiveScale : 1;

  const screen = String(options.screen ?? parsed.screen ?? 'main');
  const contentSizeCategory = String(
    options.contentSizeCategory
      ?? parsed.dynamicType?.contentSizeCategory
      ?? parsed.contentSizeCategory
      ?? 'UICTContentSizeCategoryL',
  );
  const appearance = String(
    options.appearance ?? parsed.dynamicType?.appearance ?? parsed.appearance ?? 'light',
  );
  const increaseContrast = Boolean(
    options.increaseContrast ?? parsed.dynamicType?.increaseContrast ?? parsed.increaseContrast ?? false,
  );
  const horizontalSizeClass = String(parsed.horizontalSizeClass ?? parsed.dynamicType?.horizontalSizeClass ?? 'compact');
  const verticalSizeClass = String(parsed.verticalSizeClass ?? parsed.dynamicType?.verticalSizeClass ?? 'regular');
  const variant = String(options.variant ?? parsed.variant ?? appearance);
  const evidence = Array.isArray(options.evidence)
    ? options.evidence.map(String)
    : Array.isArray(parsed.evidence)
      ? parsed.evidence.map(String)
      : [];

  const screenSizePt = parsed.screenSizePt
    ?? (parsed.screenSizePx
      ? { width: round2(parsed.screenSizePx.width / effectiveScale), height: round2(parsed.screenSizePx.height / effectiveScale) }
      : parsed.frame
        ? { width: round2((parsed.frame.w ?? parsed.frame.width ?? 393) / divideBy), height: round2((parsed.frame.h ?? parsed.frame.height ?? 852) / divideBy) }
        : { width: 393, height: 852 });

  const safeAreaInsets = options.safeAreaInsets ?? parsed.safeAreaInsets ?? {
    top: screenSizePt.height >= 800 ? 59 : 20,
    bottom: screenSizePt.height >= 800 ? 34 : 0,
    left: 0,
    right: 0,
  };

  const minTouchTargetPt = options.minTouchTargetPt ?? IOS_MIN_TOUCH_TARGET_PT;

  const elements = [];
  const pixelFrames = {};
  const touchTargetItems = [];
  const touchTargetViolations = [];
  const safeAreaViolations = [];
  const clippingViolations = [];
  const usedIds = new Set();
  const parentMap = new Map();

  function allocId(node, role, treePath) {
    const rawIdent = sanitizeIdPart(node.identifier || node.id);
    const rawLabel = sanitizeIdPart(node.label || node.title);
    let base = rawIdent
      ? (usedIds.has(rawIdent) ? `${role}:${rawIdent}:${treePath}` : rawIdent)
      : rawLabel
        ? `${role}:${rawLabel}:${treePath}`
        : `${role}:${treePath}`;
    let candidate = base;
    let n = 2;
    while (usedIds.has(candidate)) {
      candidate = `${base}-${n++}`;
    }
    usedIds.add(candidate);
    return candidate;
  }

  function walk(node, parentId, treePath, insideScroll) {
    if (!node || typeof node !== 'object') return;
    const role = resolveRole(node);
    const frame = normalizeFrame(node.frame, divideBy);
    if (!frame) return;

    const id = allocId(node, role, treePath);
    const el = {
      id,
      role,
      frame,
    };
    if (typeof node.component === 'string' && node.component.trim()) {
      el.component = node.component.trim();
    }
    const labelText = typeof node.label === 'string' && node.label.trim()
      ? node.label.trim()
      : typeof node.title === 'string' && node.title.trim()
        ? node.title.trim()
        : null;
    if (labelText) el.label = labelText;
    if (parentId) el.parent = parentId;

    const props = normalizeProps(node.props ?? node.style);
    if (props) el.props = props;

    elements.push(el);
    parentMap.set(id, { el, role, insideScroll, isScroll: role === 'scroll' || role === 'list' });
    pixelFrames[id] = {
      x: round2(frame.x * effectiveScale),
      y: round2(frame.y * effectiveScale),
      w: round2(frame.w * effectiveScale),
      h: round2(frame.h * effectiveScale),
    };

    const enabled = node.isEnabled !== false && node.enabled !== false;
    const visible = frame.w > 0 && frame.h > 0 && node.isHidden !== true;
    const isInteractive = Boolean(node.isInteractive) || INTERACTIVE_ROLES.has(role);

    if (enabled && visible && isInteractive) {
      const deficitW = Math.max(0, round2(minTouchTargetPt - frame.w));
      const deficitH = Math.max(0, round2(minTouchTargetPt - frame.h));
      const pass = deficitW === 0 && deficitH === 0;
      const item = {
        elementId: id,
        role,
        label: labelText,
        widthPt: frame.w,
        heightPt: frame.h,
        minPt: minTouchTargetPt,
        pass,
        deficitW,
        deficitH,
      };
      touchTargetItems.push(item);
      if (!pass) touchTargetViolations.push(item);
    }

    if (visible && !CHROME_SAFE_AREA_ROLES.has(role) && node.ignoresSafeArea !== true) {
      const topOverlap = safeAreaInsets.top > 0 && frame.y < safeAreaInsets.top - 0.5 && (frame.y + frame.h) > 0;
      const bottomLimit = screenSizePt.height - safeAreaInsets.bottom;
      const bottomOverlap = safeAreaInsets.bottom > 0 && (frame.y + frame.h) > bottomLimit + 0.5 && frame.y < screenSizePt.height;
      const leftOverlap = safeAreaInsets.left > 0 && frame.x < safeAreaInsets.left - 0.5;
      const rightLimit = screenSizePt.width - safeAreaInsets.right;
      const rightOverlap = safeAreaInsets.right > 0 && (frame.x + frame.w) > rightLimit + 0.5;

      if (topOverlap || bottomOverlap || leftOverlap || rightOverlap) {
        const edges = [];
        if (topOverlap) edges.push('top');
        if (bottomOverlap) edges.push('bottom');
        if (leftOverlap) edges.push('left');
        if (rightOverlap) edges.push('right');
        safeAreaViolations.push({
          elementId: id,
          role,
          label: labelText,
          frame,
          edges,
          safeAreaInsets,
        });
      }
    }

    if (visible && role !== 'application' && role !== 'window') {
      const outOfScreen = frame.x < -1
        || frame.y < -1
        || (frame.x + frame.w) > screenSizePt.width + 1
        || (frame.y + frame.h) > screenSizePt.height + 1;
      if (outOfScreen && !insideScroll) {
        clippingViolations.push({
          elementId: id,
          role,
          label: labelText,
          kind: 'screen_overflow',
          frame,
          bounds: { x: 0, y: 0, w: screenSizePt.width, h: screenSizePt.height },
        });
      } else if (parentId) {
        const parentInfo = parentMap.get(parentId);
        if (parentInfo && !parentInfo.isScroll && !insideScroll) {
          const pf = parentInfo.el.frame;
          const overflowsParent = frame.x < pf.x - 1
            || frame.y < pf.y - 1
            || (frame.x + frame.w) > (pf.x + pf.w) + 1
            || (frame.y + frame.h) > (pf.y + pf.h) + 1;
          if (overflowsParent) {
            clippingViolations.push({
              elementId: id,
              role,
              label: labelText,
              kind: 'parent_clipping',
              parentId,
              frame,
              parentFrame: pf,
            });
          }
        }
      }
      if (node.isClipped === true || node.isTruncated === true) {
        clippingViolations.push({
          elementId: id,
          role,
          label: labelText,
          kind: 'text_clipped',
          frame,
        });
      }
    }

    const children = Array.isArray(node.children) ? node.children : [];
    const nextScroll = insideScroll || role === 'scroll' || role === 'list';
    for (let i = 0; i < children.length; i += 1) {
      walk(children[i], id, `${treePath}.${i}`, nextScroll);
    }
  }

  if (Array.isArray(parsed.elements)) {
    for (let i = 0; i < parsed.elements.length; i += 1) {
      walk(parsed.elements[i], parsed.elements[i]?.parent ?? null, String(i), false);
    }
  } else if (parsed.root) {
    walk(parsed.root, null, '0', false);
  } else {
    walk(parsed, null, '0', false);
  }

  const measurement = {
    screen,
    variant,
    captured_at: options.capturedAt ?? parsed.captured_at ?? new Date().toISOString(),
    elements,
    evidence,
  };
  if (options.signals) {
    measurement.signals = options.signals;
  }

  return {
    measurement,
    checks: {
      touchTargets: {
        minPt: minTouchTargetPt,
        checkedCount: touchTargetItems.length,
        failCount: touchTargetViolations.length,
        items: touchTargetItems,
        violations: touchTargetViolations,
      },
      safeArea: {
        insets: safeAreaInsets,
        screenSizePt,
        violationCount: safeAreaViolations.length,
        violations: safeAreaViolations,
      },
      clipping: {
        violationCount: clippingViolations.length,
        violations: clippingViolations,
      },
    },
    meta: {
      platform: 'ios',
      scaleFactor: effectiveScale,
      scaleLabel: `@${effectiveScale}x`,
      coordinateSpace: 'points',
      sourceCoordinateSpace,
      colorSpace: String(parsed.colorSpace ?? 'display-p3'),
      dynamicType: {
        contentSizeCategory,
        isAccessibilitySize: ACCESSIBILITY_CONTENT_SIZES.has(contentSizeCategory),
        appearance,
        increaseContrast,
        horizontalSizeClass,
        verticalSizeClass,
      },
      pixelFrames,
    },
  };
}
