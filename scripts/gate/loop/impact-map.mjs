import fs from 'node:fs';
import path from 'node:path';

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.build', 'DerivedData',
  'bin', 'obj', '__pycache__', '.venv', 'venv', '.qa', 'coverage', '.next', 'target',
]);

const SOURCE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py',
  '.swift',
  '.cs', '.xaml',
  '.css', '.scss',
]);

const GLOBAL_CONFIG_FILES = new Set([
  'package.json', 'tsconfig.json', 'jsconfig.json', 'package.swift',
  'pyproject.toml', 'cargo.toml', 'app.xaml', 'global.json', 'directory.build.props',
]);

const JS_EXT_CANDIDATES = ['', '.mjs', '.js', '.ts', '.tsx', '.jsx', '.cjs', '/index.mjs', '/index.js', '/index.ts', '/index.tsx'];

function normRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function walkSourceFiles(rootDir, currentDir = rootDir, out = []) {
  if (!fs.existsSync(currentDir)) return out;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        walkSourceFiles(rootDir, path.join(currentDir, entry.name), out);
      }
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SOURCE_EXTENSIONS.has(ext)) {
        out.push(normRel(path.relative(rootDir, path.join(currentDir, entry.name))));
      }
    }
  }
  return out;
}

function extractJsImports(content, fileRel, fileSet) {
  const deps = new Set();
  const patterns = [
    /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  const dir = path.posix.dirname(fileRel);
  for (const re of patterns) {
    for (const m of content.matchAll(re)) {
      const spec = m[1];
      if (!spec || (!spec.startsWith('.') && !spec.startsWith('/'))) continue;
      const base = spec.startsWith('/') ? spec.slice(1) : path.posix.normalize(path.posix.join(dir, spec));
      for (const suffix of JS_EXT_CANDIDATES) {
        const candidate = normRel(base + suffix);
        if (fileSet.has(candidate)) {
          deps.add(candidate);
          break;
        }
      }
    }
  }
  return deps;
}

function extractPythonImports(content, fileRel, fileSet) {
  const deps = new Set();
  const dir = path.posix.dirname(fileRel);
  const resolveMod = (modPath, baseDir) => {
    const rel = modPath.replace(/\./g, '/');
    const candidates = [
      normRel(path.posix.join(baseDir, `${rel}.py`)),
      normRel(path.posix.join(baseDir, rel, '__init__.py')),
    ];
    for (const c of candidates) {
      if (fileSet.has(c)) { deps.add(c); return true; }
    }
    return false;
  };

  for (const m of content.matchAll(/^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+([A-Za-z0-9_,\s*]+)/gm)) {
    const dots = m[1].length;
    let targetDir = dir;
    for (let i = 1; i < dots; i++) targetDir = path.posix.dirname(targetDir);
    if (m[2]) {
      resolveMod(m[2], targetDir);
    } else {
      for (const name of m[3].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
        resolveMod(name, targetDir);
      }
    }
  }
  for (const m of content.matchAll(/^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b/gm)) {
    resolveMod(m[1], '.');
    resolveMod(m[1], dir);
  }
  for (const m of content.matchAll(/^\s*import\s+([A-Za-z_][A-Za-z0-9_.,\s]*)/gm)) {
    for (const part of m[1].split(',')) {
      const mod = part.trim().split(/\s+as\s+/)[0];
      if (mod) { resolveMod(mod, '.'); resolveMod(mod, dir); }
    }
  }
  return deps;
}

function extractSwiftSymbols(content) {
  const declared = new Set();
  const importedModules = new Set();
  for (const m of content.matchAll(/^\s*(?:@testable\s+)?import\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
    importedModules.add(m[1]);
  }
  for (const m of content.matchAll(/\b(?:struct|class|enum|actor|protocol|typealias)\s+([A-Z][A-Za-z0-9_]*)/g)) {
    declared.add(m[1]);
  }
  return { declared, importedModules };
}

function extractCSharpAndXamlSymbols(content, ext) {
  const declared = new Set();
  const namespaces = new Set();
  const usings = new Set();
  const resourceKeysDefined = new Set();
  const resourceKeysUsed = new Set();
  const xamlSources = new Set();

  if (ext === '.cs') {
    for (const m of content.matchAll(/^\s*namespace\s+([A-Za-z_][A-Za-z0-9_.]*)/gm)) namespaces.add(m[1]);
    for (const m of content.matchAll(/^\s*using\s+(?:static\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*;/gm)) usings.add(m[1]);
    for (const m of content.matchAll(/\b(?:class|struct|interface|record|enum)\s+([A-Z][A-Za-z0-9_]*)/g)) declared.add(m[1]);
  } else if (ext === '.xaml') {
    for (const m of content.matchAll(/x:Key\s*=\s*"([^"]+)"/g)) resourceKeysDefined.add(m[1]);
    for (const m of content.matchAll(/\{(?:StaticResource|ThemeResource)\s+([^}\s,]+)/g)) resourceKeysUsed.add(m[1]);
    for (const m of content.matchAll(/Source\s*=\s*"([^"]+\.xaml)"/gi)) xamlSources.add(m[1]);
    for (const m of content.matchAll(/x:(?:Class|DataType)\s*=\s*"([^"]+)"/g)) {
      const typeName = m[1].split(/[.:]/).at(-1);
      if (typeName) resourceKeysUsed.add(typeName);
    }
  }
  return { declared, namespaces, usings, resourceKeysDefined, resourceKeysUsed, xamlSources };
}

/**
 * Build a zero-dependency static forward + reverse dependency graph across JS/TS, Python, Swift, and C#/XAML.
 */
export function buildDependencyGraph(projectDir, opts = {}) {
  const absRoot = path.resolve(projectDir);
  const files = opts.files ? opts.files.map(normRel).sort() : walkSourceFiles(absRoot).sort();
  const fileSet = new Set(files);
  const contents = new Map();

  for (const rel of files) {
    const abs = path.join(absRoot, rel);
    try { contents.set(rel, fs.readFileSync(abs, 'utf8')); }
    catch { contents.set(rel, ''); }
  }

  const forward = new Map(files.map((f) => [f, new Set()]));
  const reverse = new Map(files.map((f) => [f, new Set()]));
  const addEdge = (from, to) => {
    if (!from || !to || from === to || !fileSet.has(from) || !fileSet.has(to)) return;
    forward.get(from).add(to);
    reverse.get(to).add(from);
  };

  // Pass 1: Direct import graphs (JS/TS, Python) + symbol tables (Swift, C#/XAML)
  const swiftSymbolToFiles = new Map();
  const csSymbolToFiles = new Map();
  const csNsToFiles = new Map();
  const xamlKeyToFiles = new Map();
  const csMeta = new Map();

  for (const rel of files) {
    const ext = path.extname(rel).toLowerCase();
    const text = contents.get(rel) || '';
    if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext)) {
      for (const dep of extractJsImports(text, rel, fileSet)) addEdge(rel, dep);
    } else if (ext === '.py') {
      for (const dep of extractPythonImports(text, rel, fileSet)) addEdge(rel, dep);
    } else if (ext === '.swift') {
      const { declared } = extractSwiftSymbols(text);
      for (const sym of declared) {
        if (!swiftSymbolToFiles.has(sym)) swiftSymbolToFiles.set(sym, new Set());
        swiftSymbolToFiles.get(sym).add(rel);
      }
    } else if (ext === '.cs' || ext === '.xaml') {
      const meta = extractCSharpAndXamlSymbols(text, ext);
      csMeta.set(rel, meta);
      for (const sym of meta.declared) {
        if (!csSymbolToFiles.has(sym)) csSymbolToFiles.set(sym, new Set());
        csSymbolToFiles.get(sym).add(rel);
      }
      for (const ns of meta.namespaces) {
        if (!csNsToFiles.has(ns)) csNsToFiles.set(ns, new Set());
        csNsToFiles.get(ns).add(rel);
      }
      for (const key of meta.resourceKeysDefined) {
        if (!xamlKeyToFiles.has(key)) xamlKeyToFiles.set(key, new Set());
        xamlKeyToFiles.get(key).add(rel);
      }
    }
  }

  // Pass 2: Resolve Swift type references & C#/XAML type + resource-key references
  const wordTokens = (text) => new Set(text.match(/\b[A-Z][A-Za-z0-9_]*\b/g) || []);

  for (const rel of files) {
    const ext = path.extname(rel).toLowerCase();
    const text = contents.get(rel) || '';
    if (ext === '.swift') {
      const words = wordTokens(text);
      for (const sym of words) {
        const owners = swiftSymbolToFiles.get(sym);
        if (owners) for (const owner of owners) addEdge(rel, owner);
      }
    } else if (ext === '.cs') {
      const meta = csMeta.get(rel);
      const words = wordTokens(text);
      for (const sym of words) {
        const owners = csSymbolToFiles.get(sym);
        if (owners) for (const owner of owners) addEdge(rel, owner);
      }
      for (const u of meta.usings) {
        const owners = csNsToFiles.get(u);
        if (owners) for (const owner of owners) addEdge(rel, owner);
      }
    } else if (ext === '.xaml') {
      const meta = csMeta.get(rel);
      for (const key of meta.resourceKeysUsed) {
        const keyOwners = xamlKeyToFiles.get(key);
        if (keyOwners) for (const owner of keyOwners) addEdge(rel, owner);
        const typeOwners = csSymbolToFiles.get(key);
        if (typeOwners) for (const owner of typeOwners) addEdge(rel, owner);
      }
      const dir = path.posix.dirname(rel);
      for (const src of meta.xamlSources) {
        const clean = normRel(src.replace(/^ms-appx:\/\/\//i, '').replace(/^\//, ''));
        const relCandidate = normRel(path.posix.normalize(path.posix.join(dir, src)));
        if (fileSet.has(clean)) addEdge(rel, clean);
        else if (fileSet.has(relCandidate)) addEdge(rel, relCandidate);
      }
    }
  }

  return {
    root: absRoot,
    files,
    forward,
    reverse,
  };
}

/**
 * Compute direct and transitive reverse dependents for a set of changed files.
 */
export function transitiveDependents(graph, changedFiles, maxDepth = 6) {
  const seeds = changedFiles.map(normRel).filter(Boolean);
  const visited = new Set(seeds);
  const direct = new Set();
  const transitive = new Set();
  const queue = seeds.map((f) => ({ file: f, depth: 0 }));

  while (queue.length > 0) {
    const { file, depth } = queue.shift();
    if (depth >= maxDepth) continue;
    const rev = graph?.reverse?.get(file);
    if (!rev) continue;
    for (const dep of rev) {
      if (depth === 0) direct.add(dep);
      if (!visited.has(dep)) {
        visited.add(dep);
        transitive.add(dep);
        queue.push({ file: dep, depth: depth + 1 });
      }
    }
  }

  let maxFanout = 0;
  for (const f of seeds) {
    const count = graph?.reverse?.get(f)?.size || 0;
    if (count > maxFanout) maxFanout = count;
  }

  return {
    changed: seeds,
    direct: [...direct].sort(),
    transitive: [...transitive].sort(),
    allAffectedFiles: [...visited].sort(),
    maxFanout,
  };
}

function matchesPrefixOrPattern(filePath, pattern) {
  const norm = normRel(filePath);
  const pat = normRel(pattern);
  if (!pat) return false;
  if (pat.includes('*')) {
    const regexStr = '^' + pat
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*') + '$';
    return new RegExp(regexStr, 'i').test(norm);
  }
  const clean = pat.replace(/\/$/, '');
  return norm === clean || norm.startsWith(`${clean}/`) || norm.endsWith(`/${clean}`);
}

/**
 * TDAD Impact-Scoped Regression Test Selector.
 * Computes the exact protected checks to run immediately after a patch, and automatically escalates
 * to `FULL_SWEEP` on high-risk/core/high-fanout files or unmapped changed files.
 */
export function selectImpactedChecks({
  changedFiles = [],
  projectDir = null,
  graph = null,
  featureMap = null,
  designContract = null,
  stateContract = null,
  realWorld = null,
  protectedList = null,
  coFailureHistory = {},
  highRiskPaths = [],
  fanoutCountThreshold = 15,
  fanoutRatioThreshold = 0.35,
}) {
  const normChanged = [...new Set(changedFiles.map(normRel).filter(Boolean))];
  const depGraph = graph || (projectDir ? buildDependencyGraph(projectDir) : { files: [], forward: new Map(), reverse: new Map() });
  const impact = transitiveDependents(depGraph, normChanged);
  const affectedSet = new Set(impact.allAffectedFiles);

  const escalationReasons = [];
  const totalIndexed = depGraph.files.length || 0;

  // 1. Check global configs, high-risk paths, and high-fanout hubs
  for (const f of normChanged) {
    const base = path.posix.basename(f).toLowerCase();
    if (GLOBAL_CONFIG_FILES.has(base) || base.endsWith('.csproj') || base.endsWith('.sln')) {
      escalationReasons.push(`Global/build configuration file changed: ${f}`);
    }
    if (highRiskPaths.some((p) => matchesPrefixOrPattern(f, p))) {
      escalationReasons.push(`High-risk core path changed: ${f}`);
    }
    const fanout = depGraph.reverse?.get(f)?.size || 0;
    const ratio = totalIndexed > 0 ? fanout / totalIndexed : 0;
    if (fanout >= fanoutCountThreshold || (totalIndexed >= 6 && fanout >= 3 && ratio >= fanoutRatioThreshold)) {
      escalationReasons.push(`High-fanout shared file changed: ${f} (${fanout}/${totalIndexed} reverse dependents)`);
    }
  }

  // 2. Map affected files to feature rows, design rules, state specs, real-world cases
  const featureRows = new Set();
  const designRules = new Set();
  const stateSpecs = new Set();
  const realWorldCases = new Set();
  const mappedChangedFiles = new Set();

  const markFileMapped = (matchingAffected) => {
    for (const f of normChanged) {
      if (f === matchingAffected) mappedChangedFiles.add(f);
      else {
        const sub = transitiveDependents(depGraph, [f]);
        if (sub.allAffectedFiles.includes(matchingAffected)) mappedChangedFiles.add(f);
      }
    }
  };

  const rows = Array.isArray(featureMap) ? featureMap : (featureMap?.rows || []);
  for (const row of rows) {
    const rowFiles = [
      ...(row.around?.files || []),
      ...(row.files || []),
      ...(row.modules || []),
    ].map(normRel).filter(Boolean);
    for (const af of affectedSet) {
      if (rowFiles.some((rf) => matchesPrefixOrPattern(af, rf))) {
        featureRows.add(row.id);
        markFileMapped(af);
      }
    }
  }

  const tokens = designContract?.tokens || [];
  const rules = designContract?.rules || [];
  const touchedTokenIds = new Set();
  const touchedTokenGroups = new Set();
  for (const tok of tokens) {
    if (tok.defined_in && [...affectedSet].some((af) => matchesPrefixOrPattern(af, tok.defined_in))) {
      touchedTokenIds.add(tok.id);
      if (tok.group) touchedTokenGroups.add(tok.group);
      escalationReasons.push(`Shared design token definition changed (${tok.defined_in} -> token ${tok.id})`);
      markFileMapped(normRel(tok.defined_in));
    }
  }
  for (const rule of rules) {
    const ruleFiles = [...(rule.files || [])].map(normRel).filter(Boolean);
    const matchesFile = [...affectedSet].some((af) => ruleFiles.some((rf) => matchesPrefixOrPattern(af, rf)));
    const matchesToken = (rule.expect?.token && touchedTokenIds.has(rule.expect.token)) ||
      (rule.expect?.group && touchedTokenGroups.has(rule.expect.group));
    if (matchesFile || matchesToken) {
      designRules.add(rule.id);
      if (matchesFile) {
        for (const af of affectedSet) {
          if (ruleFiles.some((rf) => matchesPrefixOrPattern(af, rf))) markFileMapped(af);
        }
      }
    }
  }

  const specs = Array.isArray(stateContract) ? stateContract : (stateContract?.specs || []);
  for (const sp of specs) {
    const spFiles = [...(sp.files || []), ...(sp.modules || []), ...(sp.paths || [])].map(normRel).filter(Boolean);
    for (const af of affectedSet) {
      if (spFiles.some((sf) => matchesPrefixOrPattern(af, sf))) {
        stateSpecs.add(sp.id || sp.spec_id);
        markFileMapped(af);
      }
    }
  }

  const cases = realWorld?.cases || [];
  for (const c of cases) {
    const cFiles = [...(c.files || [])].map(normRel).filter(Boolean);
    for (const af of affectedSet) {
      if (cFiles.some((cf) => matchesPrefixOrPattern(af, cf))) {
        realWorldCases.add(c.id);
        markFileMapped(af);
      }
    }
  }

  // 3. Apply historical co-failure edges
  for (const af of affectedSet) {
    const coChecks = coFailureHistory[af];
    if (Array.isArray(coChecks) && coChecks.length > 0) {
      for (const id of coChecks) featureRows.add(id);
      markFileMapped(af);
    }
  }

  // 4. Fail-safe escalation if any changed file could not be mapped to any check
  const unmappedFiles = normChanged.filter((f) => !mappedChangedFiles.has(f));
  if (unmappedFiles.length > 0) {
    escalationReasons.push(`Unmapped changed file(s) with unknown blast radius: ${unmappedFiles.join(', ')}`);
  }

  const mode = escalationReasons.length > 0 ? 'FULL_SWEEP' : 'IMPACT_SCOPED';

  // 5. Compute protected subset (or full protected list on FULL_SWEEP)
  const protRows = protectedList?.rows || [];
  const protCells = protectedList?.cells || [];
  const protUi = protectedList?.ui || [];
  const protState = protectedList?.state || [];

  const protectedChecks = mode === 'FULL_SWEEP'
    ? {
      rows: [...protRows],
      cells: [...protCells],
      ui: [...protUi],
      state: [...protState],
    }
    : {
      rows: protRows.filter((id) => featureRows.has(id)),
      cells: protCells.filter((key) => realWorldCases.has(String(key).split('::')[0])),
      ui: protUi.filter((key) => designRules.has(String(key).split('@')[0])),
      state: protState.filter((id) => stateSpecs.has(id)),
    };

  return {
    mode,
    escalationReasons: [...new Set(escalationReasons)],
    changedFiles: normChanged,
    allAffectedFiles: impact.allAffectedFiles,
    directDependents: impact.direct,
    transitiveDependents: impact.transitive,
    unmappedFiles,
    impacted: {
      featureRows: [...featureRows].sort(),
      designRules: [...designRules].sort(),
      stateSpecs: [...stateSpecs].sort(),
      realWorldCases: [...realWorldCases].sort(),
    },
    protectedChecks,
  };
}

/**
 * Partition open repair causes into parallelizable waves whose expanded file blast radii are disjoint
 * (enabling safe parallel `workspace: "share"` swarm fixers without collisions).
 */
export function partitionDisjointCauses(causes, graph = null) {
  const waves = [];
  const enriched = (Array.isArray(causes) ? causes : []).map((c) => {
    const files = (c.files || []).map(normRel).filter(Boolean);
    const expanded = graph && files.length > 0
      ? new Set(transitiveDependents(graph, files, 2).allAffectedFiles)
      : new Set(files);
    return { cause: c, files: expanded, isWide: files.length === 0 || Boolean(c.is_wide) };
  });

  for (const item of enriched) {
    if (item.isWide) {
      waves.push([item.cause]);
      continue;
    }
    let placed = false;
    for (const wave of waves) {
      const waveIsWide = wave.some((w) => !w.files || w.files.length === 0 || w.is_wide);
      if (waveIsWide) continue;
      const waveFiles = new Set();
      for (const w of wave) {
        const wf = (w.files || []).map(normRel);
        const wExp = graph && wf.length > 0 ? transitiveDependents(graph, wf, 2).allAffectedFiles : wf;
        for (const f of wExp) waveFiles.add(f);
      }
      const overlaps = [...item.files].some((f) => waveFiles.has(f));
      if (!overlaps) {
        wave.push(item.cause);
        placed = true;
        break;
      }
    }
    if (!placed) waves.push([item.cause]);
  }
  return waves;
}
