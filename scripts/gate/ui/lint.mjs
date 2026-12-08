/**
 * Multi-language source-code `ui-lint` leads scanner across Swift/SwiftUI,
 * CSS/SCSS, Tailwind/HTML/TSX/JSX/Vue/Svelte, and XAML/WinUI.
 *
 * Leads are strictly advisory (they never fail a gate verdict directly; only
 * leaving a configured `source_lint` unrun holds a check at INCOMPLETE).
 *
 * Fixes Plan 1B's Swift `#?` hex false-positive bug, strips comments cleanly
 * while preserving exact line numbers, skips CSS ID selectors, and supports
 * CSS Color 4 (`rgb(r g b / a)`, `color(display-p3 ...)`, `oklch(...)`) plus
 * Tailwind arbitrary values (`bg-[#...]`, `p-[13px]`, `rounded-[5px]`).
 *
 * Zero external dependencies; Node 24 built-ins only.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  parseColor,
  canonicalColor,
  compareColors,
  colorCandidateScore,
} from './colors.mjs';
import { DEFAULT_TOLERANCES } from './contract.mjs';

const MAX_FILE_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const FP_EPS = 1e-9;

const NUM = '(\\d+(?:\\.\\d+)?)';
const HEX_STRICT = /#([0-9A-Fa-f]{8}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{4}|[0-9A-Fa-f]{3})(?![0-9A-Za-z_])/g;
const CSS_FUNC_COLOR = /(?:rgba?\(\s*[^)]+\)|oklch\(\s*[^)]+\)|oklab\(\s*[^)]+\)|color\(\s*[a-z0-9-]+\s+[^)]+\))/gi;

function hexToCanonical(digits, alphaFirst = false) {
  let d = digits;
  if (d.length === 3 || d.length === 4) {
    d = [...d].map((ch) => ch + ch).join('');
  }
  if (alphaFirst && d.length === 8) {
    d = d.slice(2) + d.slice(0, 2);
  }
  return canonicalColor(`#${d}`);
}

function rgbFloatToCanonical(r01, g01, b01, a = 1) {
  const r = Math.max(0, Math.min(255, Math.round(Number(r01) * 255)));
  const g = Math.max(0, Math.min(255, Math.round(Number(g01) * 255)));
  const b = Math.max(0, Math.min(255, Math.round(Number(b01) * 255)));
  const alpha = Math.max(0, Math.min(1, Number(a)));
  return canonicalColor(`rgba(${r}, ${g}, ${b}, ${alpha})`);
}

function extractNumbers(value, unit = '') {
  const re = new RegExp(`(?<![\\w.#-])${NUM}${unit}(?![\\w.%])`, 'g');
  return [...value.matchAll(re)].map((m) => Number(m[1]));
}

function reader(line, unit, each) {
  const out = [];
  each((what, pattern) => {
    for (const m of line.matchAll(pattern)) {
      const seen = new Set();
      for (const value of extractNumbers(m[1], unit)) {
        if (!seen.has(value)) {
          seen.add(value);
          out.push({ what, value });
        }
      }
    }
  });
  return out;
}

/**
 * Strip comments while preserving exact `\n` line counts.
 * `style`: `'c'` (Swift/CSS/JS/TSX) or `'xml'` (XAML/HTML/Vue/Svelte).
 */
export function stripCommentsPreservingLines(source, style = 'c') {
  const keepNewlines = (match) => match.replace(/[^\n]/g, ' ');
  if (style === 'xml') {
    return source
      .replace(/<!--[\s\S]*?-->/g, keepNewlines)
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, keepNewlines);
  }
  // C-like: preserve string literals so `//` or `/*` inside strings (e.g. URLs) are untouched,
  // while stripping `/* ... */` block comments and `// ...` line comments.
  let out = '';
  let i = 0;
  const n = source.length;
  let inString = null;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === inString) inString = null;
      i++;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      inString = ch;
      out += ch;
      i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      let j = i + 2;
      while (j < n && !(source[j] === '*' && source[j + 1] === '/')) {
        out += source[j] === '\n' ? '\n' : ' ';
        j++;
      }
      out += '  ';
      i = Math.min(n, j + 2);
      continue;
    }

    if (ch === '/' && next === '/') {
      let j = i;
      while (j < n && source[j] !== '\n') {
        out += ' ';
        j++;
      }
      i = j;
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

function extractCssValuePortion(line) {
  // Only scan after `:` for CSS declarations so ID selectors like `#deadbe {` or `#add,` are never flagged as colors
  const decls = [];
  for (const part of line.split(';')) {
    const colonIdx = part.indexOf(':');
    if (colonIdx !== -1) {
      decls.push(part.slice(colonIdx + 1));
    }
  }
  return decls.join(';');
}

function extractFuncColors(text) {
  const out = [];
  for (const m of text.matchAll(CSS_FUNC_COLOR)) {
    const c = canonicalColor(m[0]);
    if (c) out.push(c);
  }
  return out;
}

const WEB_EXTENSIONS = ['.html', '.htm', '.tsx', '.jsx', '.vue', '.svelte'];

function scanWebColours(line) {
  const out = [];
  // 1. Tailwind arbitrary colors: bg-[#...], text-[rgb(...)], border-[oklch(...)], etc.
  const twColorRe = /\b(?:bg|text|border|ring|fill|stroke|from|to|via|outline|decoration|accent|shadow)-\[([^\]]+)\]/g;
  for (const m of line.matchAll(twColorRe)) {
    const inner = m[1].trim().replace(/_/g, ' ');
    const c = canonicalColor(inner);
    if (c) out.push(c);
  }
  // 2. Inline HTML / JSX style colors (avoiding duplicate capture of Tailwind bracket matches)
  const strippedTw = line.replace(twColorRe, ' ');
  const stylePropRe = /\b(?:color|background(?:-?color)?|border(?:-(?:top|right|bottom|left))?-?color|fill|stroke)\s*[:=]\s*(['"]?)([^'";},)]+(?:\([^)]*\))?)\1/gi;
  for (const m of strippedTw.matchAll(stylePropRe)) {
    const val = m[2];
    for (const hm of val.matchAll(HEX_STRICT)) {
      const c = hexToCanonical(hm[1], false);
      if (c) out.push(c);
    }
    for (const fc of extractFuncColors(val)) out.push(fc);
  }
  return out;
}

function scanWebLengths(line) {
  const out = [];
  const addMatch = (what, pattern) => {
    for (const m of line.matchAll(pattern)) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) out.push({ what, value: n });
    }
  };
  // Tailwind arbitrary px classes
  addMatch('spacing', new RegExp(`\\b(?:p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|gap-x|gap-y|space-x|space-y)-\\[${NUM}px\\]`, 'g'));
  addMatch('corner_radius', new RegExp(`\\brounded(?:-[a-z0-9]+)?-\\[${NUM}px\\]`, 'g'));
  addMatch('font_size', new RegExp(`\\btext-\\[${NUM}px\\]`, 'g'));
  addMatch('border_width', new RegExp(`\\bborder(?:-[a-z]+)?-\\[${NUM}px\\]`, 'g'));

  // Inline HTML/JSX style attributes
  addMatch('spacing', new RegExp(`\\b(?:padding(?:Left|Right|Top|Bottom)?|margin(?:Left|Right|Top|Bottom)?|gap|rowGap|columnGap|padding-(?:left|right|top|bottom)|margin-(?:left|right|top|bottom)|row-gap|column-gap)\\s*:\\s*['"]?${NUM}(?:px)?['"]?(?![\\w.%])`, 'g'));
  addMatch('corner_radius', new RegExp(`\\b(?:border(?:TopLeft|TopRight|BottomLeft|BottomRight)?Radius|border(?:-[a-z]+)*-radius)\\s*:\\s*['"]?${NUM}(?:px)?['"]?(?![\\w.%])`, 'g'));
  addMatch('font_size', new RegExp(`\\b(?:fontSize|font-size)\\s*:\\s*['"]?${NUM}(?:px)?['"]?(?![\\w.%])`, 'g'));
  addMatch('border_width', new RegExp(`\\b(?:border(?:Top|Right|Bottom|Left)?Width|border(?:-[a-z]+)*-width)\\s*:\\s*['"]?${NUM}(?:px)?['"]?(?![\\w.%])`, 'g'));

  return out;
}

export const LINT_SETS = {
  swift: {
    extensions: ['.swift'],
    commentStyle: 'c',
    colours: (line) => {
      const out = [];
      for (const m of line.matchAll(/(?:Color|NSColor|UIColor|#colorLiteral)\(\s*(?:\.\w+\s*,\s*)?red:\s*([0-9.]+)\s*,\s*green:\s*([0-9.]+)\s*,\s*blue:\s*([0-9.]+)\s*(?:,\s*(?:opacity|alpha):\s*([0-9.]+)\s*)?\)/g)) {
        const c = rgbFloatToCanonical(m[1], m[2], m[3], m[4] === undefined ? 1 : m[4]);
        if (c) out.push(c);
      }
      for (const m of line.matchAll(/0x([0-9A-Fa-f]{6})(?![0-9A-Za-z_])/g)) {
        const c = hexToCanonical(m[1], false);
        if (c) out.push(c);
      }
      // FIXED: Require explicit `#` inside quotes so arbitrary 6/8-char hex strings ("123456", "DEADBEEF") are NEVER false positives!
      for (const m of line.matchAll(/"#([0-9A-Fa-f]{8}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{4}|[0-9A-Fa-f]{3})"/g)) {
        const c = hexToCanonical(m[1], false);
        if (c) out.push(c);
      }
      return out;
    },
    lengths: (line) => reader(line, '', (add) => {
      add('spacing', new RegExp(`\\bspacing:\\s*${NUM}`, 'g'));
      add('spacing', new RegExp(`\\.padding\\(\\s*(?:\\.[A-Za-z]+\\s*,\\s*)?${NUM}\\s*\\)`, 'g'));
      add('corner_radius', new RegExp(`\\bcornerRadius:\\s*${NUM}`, 'g'));
      add('corner_radius', new RegExp(`\\.cornerRadius\\(\\s*${NUM}`, 'g'));
      add('font_size', new RegExp(`\\.system\\(\\s*size:\\s*${NUM}`, 'g'));
      add('border_width', new RegExp(`\\blineWidth:\\s*${NUM}`, 'g'));
    }),
  },

  xaml: {
    extensions: ['.xaml'],
    commentStyle: 'xml',
    colours: (line) => {
      const out = [];
      for (const m of line.matchAll(HEX_STRICT)) {
        const c = hexToCanonical(m[1], true); // XAML 8-digit hex is #AARRGGBB
        if (c) out.push(c);
      }
      return out;
    },
    lengths: (line) => reader(line, '', (add) => {
      add('spacing', /\b(?:Margin|Padding|Spacing|RowSpacing|ColumnSpacing)="([^"{]*)"/g);
      add('corner_radius', /\bCornerRadius="([^"{]*)"/g);
      add('font_size', /\bFontSize="([^"{]*)"/g);
      add('border_width', /\bBorderThickness="([^"{]*)"/g);
    }),
  },

  css: {
    extensions: ['.css', '.scss', '.sass', '.less'],
    commentStyle: 'c',
    colours: (line) => {
      const valuePart = extractCssValuePortion(line);
      if (!valuePart) return [];
      const out = [];
      for (const m of valuePart.matchAll(HEX_STRICT)) {
        const c = hexToCanonical(m[1], false);
        if (c) out.push(c);
      }
      for (const fc of extractFuncColors(valuePart)) out.push(fc);
      return out;
    },
    lengths: (line) => reader(line, 'px', (add) => {
      add('spacing', /(?<![\w-])(?:padding|margin|gap|row-gap|column-gap)(?:-[a-z]+)*\s*:\s*([^;}]*)/g);
      add('corner_radius', /(?<![\w-])border(?:-[a-z]+)*-radius\s*:\s*([^;}]*)/g);
      add('font_size', /(?<![\w-])font-size\s*:\s*([^;}]*)/g);
      add('border_width', /(?<![\w-])border(?:-[a-z]+)*-width\s*:\s*([^;}]*)/g);
    }),
  },

  tailwind: {
    extensions: WEB_EXTENSIONS,
    commentStyle: 'c',
    colours: scanWebColours,
    lengths: scanWebLengths,
  },

  web: {
    extensions: WEB_EXTENSIONS,
    commentStyle: 'c',
    colours: scanWebColours,
    lengths: scanWebLengths,
  },
};

const FAMILY_PROPERTIES = {
  spacing: new Set([
    'padding_left', 'padding_right', 'padding_top', 'padding_bottom',
    'inset_left', 'inset_right', 'inset_top', 'inset_bottom',
    'gap_right', 'gap_below',
  ]),
  corner_radius: new Set(['corner_radius', 'corner_radius_tl', 'corner_radius_tr', 'corner_radius_br', 'corner_radius_bl']),
  font_size: new Set(['font_size']),
  border_width: new Set(['border_width']),
};

function allTokenValues(tok) {
  const vals = [tok.value];
  if (tok.values) {
    for (const v of Object.values(tok.values)) vals.push(v);
  }
  return vals;
}

function lengthTokensByFamily(design) {
  const map = { spacing: [], corner_radius: [], font_size: [], border_width: [] };
  const added = { spacing: new Set(), corner_radius: new Set(), font_size: new Set(), border_width: new Set() };

  for (const rule of design.rules || []) {
    if (!rule.expect) continue;
    for (const [family, propSet] of Object.entries(FAMILY_PROPERTIES)) {
      if (!propSet.has(rule.property)) continue;
      const addTok = (tok) => {
        if (tok && tok.kind === 'length' && !added[family].has(tok.id)) {
          added[family].add(tok.id);
          map[family].push(tok);
        }
      };
      if (rule.expect.token) addTok(design.tokens.find((t) => t.id === rule.expect.token));
      if (rule.expect.min_token) addTok(design.tokens.find((t) => t.id === rule.expect.min_token));
      if (rule.expect.max_token) addTok(design.tokens.find((t) => t.id === rule.expect.max_token));
      if (rule.expect.group) {
        for (const tok of design.tokens) {
          if (tok.kind === 'length' && tok.group === rule.expect.group) addTok(tok);
        }
      }
    }
  }
  return map;
}

function forbiddenColoursOf(design) {
  const out = [];
  for (const rule of design.rules || []) {
    if (rule.type === 'forbidden_colours' && Array.isArray(rule.params?.colours)) {
      out.push(...rule.params.colours);
    }
  }
  return out;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function setForFile(filePath, allowedSets) {
  const ext = path.extname(filePath).toLowerCase();
  for (const name of allowedSets) {
    const def = LINT_SETS[name];
    if (def && def.extensions.includes(ext)) return { name, def };
  }
  return null;
}

/**
 * Scan in-memory `{ path, text }[]` source files against a built design contract.
 * Returns `{ counts: { token_exists, near_token, no_token }, unused_tokens, leads }`.
 */
export function lintSource(design, files) {
  const activeSets = design.source_lint?.sets || Object.keys(LINT_SETS);
  const t = design.tolerances || DEFAULT_TOLERANCES;
  const colourTokens = (design.tokens || []).filter((tok) => tok.kind === 'colour');
  const lengthMap = lengthTokensByFamily(design);
  const forbidden = forbiddenColoursOf(design);

  const leads = [];
  const fullTexts = [];

  for (const f of files) {
    const matchedSet = setForFile(f.path, activeSets);
    if (!matchedSet) continue;
    fullTexts.push(f.text);

    const ext = path.extname(f.path).toLowerCase();
    const commentStyle = (ext === '.xaml' || ext === '.html' || ext === '.htm' || ext === '.vue' || ext === '.svelte')
      ? 'xml'
      : matchedSet.def.commentStyle;

    // For HTML/Vue/Svelte, strip both XML and C comments cleanly
    let cleaned = stripCommentsPreservingLines(f.text, commentStyle);
    if (ext === '.tsx' || ext === '.jsx') {
      cleaned = stripCommentsPreservingLines(cleaned, 'xml');
    }
    const lines = cleaned.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      const lineNum = i + 1;

      // 1. Colours
      if (colourTokens.length > 0 || forbidden.length > 0) {
        const foundColours = matchedSet.def.colours(lineText);
        for (const col of foundColours) {
          const parsed = parseColor(col);
          if (!parsed) continue;
          const isForbidden = forbidden.some((fc) => compareColors(fc, col, { tolerance: t.colour, alphaTolerance: t.alpha ?? 0.02 }).ok);

          if (colourTokens.length === 0) {
            if (isForbidden) {
              leads.push({
                file: f.path,
                line: lineNum,
                what: 'colour',
                value: col,
                class: 'no-token',
                token: null,
                forbidden: true,
              });
            }
            continue;
          }

          let bestTok = null;
          let bestDiff = Infinity;
          for (const tok of colourTokens) {
            for (const tv of allTokenValues(tok)) {
              const pTok = parseColor(tv);
              if (!pTok) continue;
              if (Math.abs(pTok.a - parsed.a) > (t.alpha ?? 0.02) + FP_EPS) continue;
              const cmp = compareColors(tv, col, { tolerance: t.colour, alphaTolerance: t.alpha ?? 0.02 });
              if (cmp.deltaE2000 !== null && cmp.deltaE2000 < bestDiff) {
                bestDiff = cmp.deltaE2000;
                bestTok = tok.id;
              }
            }
          }

          let cls = 'no-token';
          let token = null;
          if (bestTok !== null && bestDiff <= t.colour + FP_EPS) {
            cls = 'token-exists';
            token = bestTok;
          } else if (bestTok !== null && bestDiff <= t.near_colour + FP_EPS) {
            cls = 'near-token';
            token = bestTok;
          }

          const lead = {
            file: f.path,
            line: lineNum,
            what: 'colour',
            value: col,
            class: cls,
            token,
          };
          if (isForbidden) lead.forbidden = true;
          leads.push(lead);
        }
      }

      // 2. Lengths
      const foundLengths = matchedSet.def.lengths(lineText);
      for (const { what, value } of foundLengths) {
        if (value === 0) continue;
        const familyTokens = lengthMap[what] || [];
        if (familyTokens.length === 0) continue;

        let bestTok = null;
        let bestDiff = Infinity;
        for (const tok of familyTokens) {
          for (const tv of allTokenValues(tok)) {
            const diff = Math.abs(tv - value);
            if (diff < bestDiff) {
              bestDiff = diff;
              bestTok = tok.id;
            }
          }
        }

        const nearTol = what === 'font_size' ? (t.font_size ?? DEFAULT_TOLERANCES.font_size) : (t.length ?? DEFAULT_TOLERANCES.length);
        let cls = 'no-token';
        let token = null;
        if (bestTok !== null && bestDiff <= FP_EPS) {
          cls = 'token-exists';
          token = bestTok;
        } else if (bestTok !== null && bestDiff <= nearTol + FP_EPS) {
          cls = 'near-token';
          token = bestTok;
        }

        leads.push({
          file: f.path,
          line: lineNum,
          what,
          value,
          class: cls,
          token,
        });
      }
    }
  }

  // Unused tokens: tokens with `code` names that never appear as whole words in any scanned file
  const combinedSource = fullTexts.join('\n');
  const unused_tokens = [];
  for (const tok of design.tokens || []) {
    if (!Array.isArray(tok.code) || tok.code.length === 0) continue;
    const anyUsed = tok.code.some((name) => {
      const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(name)}(?![A-Za-z0-9_-])`);
      return re.test(combinedSource);
    });
    if (!anyUsed) unused_tokens.push(tok.id);
  }

  const counts = {
    token_exists: leads.filter((l) => l.class === 'token-exists').length,
    near_token: leads.filter((l) => l.class === 'near-token').length,
    no_token: leads.filter((l) => l.class === 'no-token').length,
  };

  return { counts, unused_tokens, leads };
}

/** Order leads by class priority (`token-exists`, `near-token`, `no-token`) preserving within-class discovery order. */
export function prioritizeLeads(leads, limit = 50) {
  const ordered = [
    ...leads.filter((l) => l.class === 'token-exists'),
    ...leads.filter((l) => l.class === 'near-token'),
    ...leads.filter((l) => l.class === 'no-token'),
  ];
  return limit ? ordered.slice(0, limit) : ordered;
}

const WHAT_WORDS = {
  colour: 'colour',
  spacing: 'spacing',
  corner_radius: 'corner radius',
  font_size: 'font size',
  border_width: 'border width',
};

export function formatLeadLine(lead) {
  const what = WHAT_WORDS[lead.what] || lead.what;
  const advice = lead.class === 'token-exists'
    ? `use ${lead.token}`
    : lead.class === 'near-token'
      ? `near ${lead.token}`
      : 'no token has this value';
  const suffix = lead.forbidden ? ' (forbidden colour)' : '';
  return `- \`${lead.file}:${lead.line}\` ${what} ${lead.value}: ${advice}${suffix}`;
}

/** Render the Markdown listing file for `ui-lint`. */
export function renderLintListing({ filesCount, counts, unused_tokens, leads, skipped = [] }) {
  const total = counts.token_exists + counts.near_token + counts.no_token;
  const out = [
    '# Source lint',
    '',
    `The source scan read ${filesCount} file(s) and found ${total} hard-coded value(s): ${counts.token_exists} where a token exists, ${counts.near_token} near a token, ${counts.no_token} that match no token. They are leads for whoever fixes the app. They change no result.`,
  ];

  const groups = [
    ['A token exists', leads.filter((l) => l.class === 'token-exists')],
    ['Near a token', leads.filter((l) => l.class === 'near-token')],
    ['No token', leads.filter((l) => l.class === 'no-token')],
  ];
  for (const [heading, items] of groups) {
    if (items.length === 0) continue;
    out.push('', `## ${heading}`, '', ...items.map(formatLeadLine));
  }
  if (unused_tokens.length > 0) {
    out.push('', `Tokens the source never names: ${unused_tokens.join(', ')}`);
  }
  if (skipped.length > 0) {
    out.push('', `Files not read: ${skipped.join(', ')}`);
  }
  return out.join('\n') + '\n';
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isIgnored(relPosix, ignoreList, definedInSet) {
  if (definedInSet.has(relPosix)) return true;
  for (const ig of ignoreList) {
    const clean = ig.replace(/\/+$/, '');
    if (relPosix === clean || relPosix.startsWith(`${clean}/`)) return true;
  }
  return false;
}

/**
 * Walk `design.source_lint.paths` under `root`, respecting `sets`, `ignore`,
 * token `defined_in`, symlinks (never followed, added to `skipped`), and 1 MiB cap.
 */
export function collectSourceFiles(root, design) {
  const sl = design.source_lint;
  if (!sl) throw new Error('the design contract has no source_lint, so there is nothing to scan');

  const rootAbs = path.resolve(root);
  const definedInSet = new Set(
    (design.tokens || [])
      .map((t) => t.defined_in)
      .filter(Boolean)
      .map((p) => toPosix(path.normalize(p))),
  );
  const ignoreList = (sl.ignore || []).map((p) => toPosix(path.normalize(p)));

  const files = [];
  const skipped = [];
  const seen = new Set();

  function visit(absPath) {
    const rel = toPosix(path.relative(rootAbs, absPath));
    if (seen.has(rel)) return;
    seen.add(rel);

    let lst;
    try {
      lst = fs.lstatSync(absPath);
    } catch {
      skipped.push(rel);
      return;
    }
    if (lst.isSymbolicLink()) {
      skipped.push(rel);
      return;
    }
    if (lst.isDirectory()) {
      if (SKIP_DIRS.has(path.basename(absPath))) return;
      if (rel !== '' && isIgnored(rel, ignoreList, definedInSet)) return;
      let entries;
      try {
        entries = fs.readdirSync(absPath);
      } catch {
        skipped.push(rel);
        return;
      }
      for (const name of entries) {
        visit(path.join(absPath, name));
      }
      return;
    }
    if (!lst.isFile()) return;
    if (isIgnored(rel, ignoreList, definedInSet)) return;
    if (!setForFile(rel, sl.sets)) return;

    if (lst.size > MAX_FILE_BYTES) {
      skipped.push(rel);
      return;
    }
    try {
      const text = fs.readFileSync(absPath, 'utf8');
      files.push({ path: rel, text });
    } catch {
      skipped.push(rel);
    }
  }

  for (const relPath of sl.paths) {
    const abs = path.resolve(rootAbs, relPath);
    if (!fs.existsSync(abs)) {
      throw new Error(`source_lint path ${relPath} does not exist in the project folder`);
    }
    visit(abs);
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  skipped.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { files, skipped };
}
