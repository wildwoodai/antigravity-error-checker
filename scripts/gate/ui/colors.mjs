/**
 * Deterministic color parsing, color-space conversion (sRGB, Display-P3, OKLCH, OKLab,
 * W3C DTCG 2025.10 -> CIE XYZ D65), linear-light alpha pre-compositing, CIEDE2000,
 * OKLab Euclidean distance, WCAG 2.1 contrast ratio, and scalar design value helpers.
 *
 * Zero external dependencies; Node 24 built-ins only.
 */

export const KINDS = ['colour', 'length', 'number', 'text', 'boolean'];

export const KIND_WORDS = {
  colour: 'a colour',
  length: 'a length',
  number: 'a number',
  text: 'text',
  boolean: 'a boolean',
};

const COLOR_SPACES = ['srgb', 'display-p3', 'oklch', 'oklab', 'srgb-linear', 'xyz-d65'];
const FP_EPS = 1e-9;

// IEC 61966-2-1 transfer curve shared by sRGB and Display-P3
export function compandedToLinear(c) {
  const sign = c < 0 ? -1 : 1;
  const abs = Math.abs(c);
  return sign * (abs <= 0.04045 ? abs / 12.92 : ((abs + 0.055) / 1.055) ** 2.4);
}

export function linearToCompanded(c) {
  const sign = c < 0 ? -1 : 1;
  const abs = Math.abs(c);
  return sign * (abs <= 0.0031308 ? 12.92 * abs : 1.055 * (abs ** (1 / 2.4)) - 0.055);
}

// Linear sRGB -> CIE XYZ (D65)
export function linearSrgbToXyz(r, g, b) {
  return {
    x: 0.4124564 * r + 0.3575761 * g + 0.1804375 * b,
    y: 0.2126729 * r + 0.7151522 * g + 0.0721750 * b,
    z: 0.0193339 * r + 0.1191920 * g + 0.9503041 * b,
  };
}

// CIE XYZ (D65) -> Linear sRGB (exact inverse of linearSrgbToXyz)
export function xyzToLinearSrgb({ x, y, z }) {
  return {
    r: 3.2404542 * x - 1.5371385 * y - 0.4985314 * z,
    g: -0.9692660 * x + 1.8760108 * y + 0.0415560 * z,
    b: 0.0556434 * x - 0.2040259 * y + 1.0572252 * z,
  };
}

// Linear Display-P3 -> CIE XYZ (D65) (W3C CSS Color 4)
export function linearP3ToXyz(r, g, b) {
  return {
    x: 0.4865709 * r + 0.2656677 * g + 0.1982173 * b,
    y: 0.2289748 * r + 0.6917385 * g + 0.0792869 * b,
    z: 0.0000000 * r + 0.0451134 * g + 1.0439444 * b,
  };
}

// CIE XYZ (D65) -> CIE Lab (D65 white point 0.95047, 1.0, 1.08883)
export function xyzToLab({ x, y, z }) {
  const eps = 216 / 24389;
  const kappa = 24389 / 27;
  const f = (t) => (t > eps ? Math.cbrt(t) : (kappa * t + 16) / 116);
  const fx = f(x / 0.95047);
  const fy = f(y / 1.0);
  const fz = f(z / 1.08883);
  return {
    L: 116 * fy - 16,
    a: 500 * (fx - fy),
    b: 200 * (fy - fz),
  };
}

// CIE XYZ (D65) -> OKLab (Bjorn Ottosson 2020 / W3C CSS Color 4)
export function xyzToOklab({ x, y, z }) {
  const l = 0.8189330101 * x + 0.3618667424 * y - 0.1288597137 * z;
  const m = 0.0329845436 * x + 0.9293118715 * y + 0.0361456387 * z;
  const s = 0.0482003018 * x + 0.2643662691 * y + 0.6338517070 * z;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  return {
    L: 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
  };
}

// OKLab -> CIE XYZ (D65) (exact inverse of M2 and M1)
export function oklabToXyz({ L, a, b }) {
  const l_ = 0.9999999984505199 * L + 0.39633779217376786 * a + 0.2158037580607588 * b;
  const m_ = 1.0000000088817607 * L - 0.10556134232365634 * a - 0.0638541747717059 * b;
  const s_ = 1.000000054672411 * L - 0.08948418209496577 * a - 1.291485537864092 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return {
    x: 1.2270138511035211 * l - 0.5577999806518222 * m + 0.28125614896646783 * s,
    y: -0.04058017842328059 * l + 1.11225686961683 * m - 0.07167667866560119 * s,
    z: -0.0763812845057069 * l - 0.4214819784180127 * m + 1.586163220440795 * s,
  };
}

export function oklchToOklab(L, C, H) {
  const rad = (H * Math.PI) / 180;
  return { L, a: C * Math.cos(rad), b: C * Math.sin(rad) };
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function roundTo(n, decimals) {
  const f = 10 ** decimals;
  const v = Math.round((n + Number.EPSILON) * f) / f;
  return Object.is(v, -0) ? 0 : v;
}

function formatNum(n, decimals = 4) {
  const r = roundTo(n, decimals);
  return String(r);
}

function byteHex(n) {
  const c = Math.max(0, Math.min(255, Math.round(n)));
  return c.toString(16).toUpperCase().padStart(2, '0');
}

function formatSrgbHex(r, g, b, a) {
  const base = `#${byteHex(r)}${byteHex(g)}${byteHex(b)}`;
  const alphaByte = Math.max(0, Math.min(255, Math.round(clamp01(a) * 255)));
  return alphaByte === 255 ? base : `${base}${byteHex(alphaByte)}`;
}

function makeParsedColor(colorSpace, components, alpha, xyz, exactSrgb = null) {
  const a = clamp01(alpha);
  let r;
  let g;
  let b;
  if (exactSrgb) {
    ({ r, g, b } = exactSrgb);
  } else {
    const lin = xyzToLinearSrgb(xyz);
    r = clamp01(linearToCompanded(lin.r)) * 255;
    g = clamp01(linearToCompanded(lin.g)) * 255;
    b = clamp01(linearToCompanded(lin.b)) * 255;
  }
  const hex = formatSrgbHex(r, g, b, a);
  return {
    colorSpace,
    components: components.slice(0, 3),
    r,
    g,
    b,
    a,
    xyz,
    hex,
  };
}

function parseAlphaToken(token) {
  if (token === undefined || token === null) return 1;
  const t = token.trim();
  if (t.endsWith('%')) {
    const n = Number(t.slice(0, -1));
    if (!Number.isFinite(n) || n < 0 || n > 100) return null;
    return n / 100;
  }
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > 1) return null;
  return n;
}

function parseUnitOrPercent(token, percentScale) {
  const t = token.trim();
  if (t === 'none') return 0;
  if (t.endsWith('%')) {
    const n = Number(t.slice(0, -1));
    if (!Number.isFinite(n)) return null;
    return (n / 100) * percentScale;
  }
  const n = Number(t);
  if (!Number.isFinite(n)) return null;
  return n;
}

function parseAngleDeg(token) {
  const t = token.trim().toLowerCase();
  if (t === 'none') return 0;
  const m = t.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(deg|rad|grad|turn)?$/);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  const unit = m[2] || 'deg';
  if (unit === 'deg') return v;
  if (unit === 'rad') return (v * 180) / Math.PI;
  if (unit === 'grad') return v * 0.9;
  if (unit === 'turn') return v * 360;
  return null;
}

/** Parse hex-only colour (`#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`). */
export function parseHexColor(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  const m = s.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/);
  if (!m) return null;
  let d = m[1];
  if (d.length === 3 || d.length === 4) {
    d = [...d].map((ch) => ch + ch).join('');
  }
  const r = parseInt(d.slice(0, 2), 16);
  const g = parseInt(d.slice(2, 4), 16);
  const b = parseInt(d.slice(4, 6), 16);
  const a = d.length === 8 ? parseInt(d.slice(6, 8), 16) / 255 : 1;
  const xyz = linearSrgbToXyz(
    compandedToLinear(r / 255),
    compandedToLinear(g / 255),
    compandedToLinear(b / 255),
  );
  return makeParsedColor('srgb', [r / 255, g / 255, b / 255], a, xyz, { r, g, b });
}

function parseRgbFunction(str) {
  const m = str.match(/^rgba?\(\s*(.+?)\s*\)$/i);
  if (!m) return null;
  const inner = m[1].trim();
  if (!inner) return null;
  let channels;
  let alphaStr;

  if (inner.includes(',')) {
    if (inner.includes('/')) return null;
    const parts = inner.split(',').map((p) => p.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    channels = parts.slice(0, 3);
    alphaStr = parts[3];
  } else {
    const slashParts = inner.split('/');
    if (slashParts.length > 2) return null;
    channels = slashParts[0].trim().split(/\s+/).filter(Boolean);
    if (channels.length !== 3) return null;
    alphaStr = slashParts[1];
  }

  const rgb = [];
  for (const ch of channels) {
    if (ch.endsWith('%')) {
      const pct = Number(ch.slice(0, -1));
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
      rgb.push((pct / 100) * 255);
    } else {
      const v = Number(ch);
      if (!Number.isFinite(v) || v < 0 || v > 255) return null;
      rgb.push(v);
    }
  }
  const a = parseAlphaToken(alphaStr);
  if (a === null) return null;
  const [r, g, b] = rgb;
  const xyz = linearSrgbToXyz(
    compandedToLinear(r / 255),
    compandedToLinear(g / 255),
    compandedToLinear(b / 255),
  );
  return makeParsedColor('srgb', [r / 255, g / 255, b / 255], a, xyz, { r, g, b });
}

function parseColorFunction(str) {
  const m = str.match(/^color\(\s*([a-z0-9-]+)\s+(.+?)\s*\)$/i);
  if (!m) return null;
  const space = m[1].toLowerCase();
  if (!['srgb', 'display-p3', 'srgb-linear', 'xyz-d65'].includes(space)) return null;
  const slashParts = m[2].split('/');
  if (slashParts.length > 2) return null;
  const raw = slashParts[0].trim().split(/\s+/).filter(Boolean);
  if (raw.length !== 3) return null;
  const comps = [];
  for (const tok of raw) {
    const v = parseUnitOrPercent(tok, 1);
    if (v === null) return null;
    comps.push(v);
  }
  const a = parseAlphaToken(slashParts[1]);
  if (a === null) return null;
  return fromColorSpaceComponents(space, comps, a);
}

function parseOklchFunction(str) {
  const m = str.match(/^oklch\(\s*(.+?)\s*\)$/i);
  if (!m) return null;
  const slashParts = m[1].split('/');
  if (slashParts.length > 2) return null;
  const raw = slashParts[0].trim().split(/\s+/).filter(Boolean);
  if (raw.length !== 3) return null;
  const L = parseUnitOrPercent(raw[0], 1);
  const C = parseUnitOrPercent(raw[1], 0.4);
  const H = parseAngleDeg(raw[2]);
  if (L === null || C === null || H === null || L < 0 || L > 1 || C < 0) return null;
  const a = parseAlphaToken(slashParts[1]);
  if (a === null) return null;
  return fromColorSpaceComponents('oklch', [L, C, H], a);
}

function parseOklabFunction(str) {
  const m = str.match(/^oklab\(\s*(.+?)\s*\)$/i);
  if (!m) return null;
  const slashParts = m[1].split('/');
  if (slashParts.length > 2) return null;
  const raw = slashParts[0].trim().split(/\s+/).filter(Boolean);
  if (raw.length !== 3) return null;
  const L = parseUnitOrPercent(raw[0], 1);
  const aCh = parseUnitOrPercent(raw[1], 0.4);
  const bCh = parseUnitOrPercent(raw[2], 0.4);
  if (L === null || aCh === null || bCh === null || L < 0 || L > 1) return null;
  const alpha = parseAlphaToken(slashParts[1]);
  if (alpha === null) return null;
  return fromColorSpaceComponents('oklab', [L, aCh, bCh], alpha);
}

function fromColorSpaceComponents(space, comps, alpha) {
  const [c0, c1, c2] = comps;
  if (space === 'srgb') {
    const xyz = linearSrgbToXyz(
      compandedToLinear(c0),
      compandedToLinear(c1),
      compandedToLinear(c2),
    );
    return makeParsedColor('srgb', [c0, c1, c2], alpha, xyz, {
      r: clamp01(c0) * 255,
      g: clamp01(c1) * 255,
      b: clamp01(c2) * 255,
    });
  }
  if (space === 'display-p3') {
    const xyz = linearP3ToXyz(
      compandedToLinear(c0),
      compandedToLinear(c1),
      compandedToLinear(c2),
    );
    return makeParsedColor('display-p3', [c0, c1, c2], alpha, xyz);
  }
  if (space === 'srgb-linear') {
    const xyz = linearSrgbToXyz(c0, c1, c2);
    return makeParsedColor('srgb-linear', [c0, c1, c2], alpha, xyz);
  }
  if (space === 'xyz-d65') {
    return makeParsedColor('xyz-d65', [c0, c1, c2], alpha, { x: c0, y: c1, z: c2 });
  }
  if (space === 'oklch') {
    const oklab = oklchToOklab(c0, c1, c2);
    const xyz = oklabToXyz(oklab);
    return makeParsedColor('oklch', [c0, c1, c2], alpha, xyz);
  }
  if (space === 'oklab') {
    const xyz = oklabToXyz({ L: c0, a: c1, b: c2 });
    return makeParsedColor('oklab', [c0, c1, c2], alpha, xyz);
  }
  return null;
}

/** Parse a W3C DTCG 2025.10 color object (`{ colorSpace, components, alpha?, hex? }`). */
export function parseDtcgColor(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (typeof obj.colorSpace !== 'string') return null;
  const space = obj.colorSpace.toLowerCase();
  if (!COLOR_SPACES.includes(space)) return null;
  if (!Array.isArray(obj.components) || obj.components.length !== 3) return null;
  const comps = [];
  for (const c of obj.components) {
    if (c === 'none') comps.push(0);
    else if (typeof c === 'number' && Number.isFinite(c)) comps.push(c);
    else return null;
  }
  let alpha = 1;
  if (obj.alpha !== undefined) {
    if (typeof obj.alpha !== 'number' || !Number.isFinite(obj.alpha) || obj.alpha < 0 || obj.alpha > 1) {
      return null;
    }
    alpha = obj.alpha;
  }
  if (space === 'oklch' && (comps[0] < 0 || comps[0] > 1 || comps[1] < 0)) return null;
  if (space === 'oklab' && (comps[0] < 0 || comps[0] > 1)) return null;
  return fromColorSpaceComponents(space, comps, alpha);
}

/**
 * Parse any supported color representation:
 * - Hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`)
 * - `rgb(...)` / `rgba(...)` (comma or CSS Color 4 space/slash syntax)
 * - `color(display-p3 r g b [/ a])`, `color(srgb ...)`, `color(srgb-linear ...)`, `color(xyz-d65 ...)`
 * - `oklch(L C H [/ a])`, `oklab(L a b [/ a])`
 * - W3C DTCG 2025.10 color object `{ colorSpace, components, alpha?, hex? }`
 * - Already-parsed color object (containing `xyz` and `colorSpace`)
 */
export function parseColor(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'object' && !Array.isArray(input)) {
    if (input.xyz && typeof input.xyz.x === 'number' && typeof input.a === 'number' && typeof input.colorSpace === 'string') {
      return input;
    }
    return parseDtcgColor(input);
  }
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s) return null;
  if (s.startsWith('#')) return parseHexColor(s);
  const lower = s.toLowerCase();
  if (lower.startsWith('rgb(') || lower.startsWith('rgba(')) return parseRgbFunction(s);
  if (lower.startsWith('color(')) return parseColorFunction(s);
  if (lower.startsWith('oklch(')) return parseOklchFunction(s);
  if (lower.startsWith('oklab(')) return parseOklabFunction(s);
  return null;
}

export const parseColour = parseColor;

/**
 * Canonical string representation of a parsed color:
 * - sRGB colors -> uppercase `#RRGGBB` or `#RRGGBBAA` (alpha last when non-opaque)
 * - Display-P3 / linear / XYZ -> `color(<space> c0 c1 c2 [/ a])`
 * - OKLCH / OKLab -> `oklch(L C H [/ a])` / `oklab(L a b [/ a])`
 */
export function canonicalColor(input) {
  const c = parseColor(input);
  if (!c) return null;
  if (c.colorSpace === 'srgb') return c.hex;
  const alphaSuffix = c.a < 1 - 1e-4 ? ` / ${formatNum(c.a, 4)}` : '';
  const [c0, c1, c2] = c.components;
  if (c.colorSpace === 'oklch') {
    return `oklch(${formatNum(c0, 4)} ${formatNum(c1, 4)} ${formatNum(c2, 2)}${alphaSuffix})`;
  }
  if (c.colorSpace === 'oklab') {
    return `oklab(${formatNum(c0, 4)} ${formatNum(c1, 4)} ${formatNum(c2, 4)}${alphaSuffix})`;
  }
  return `color(${c.colorSpace} ${formatNum(c0, 4)} ${formatNum(c1, 4)} ${formatNum(c2, 4)}${alphaSuffix})`;
}

export const canonicalColour = canonicalColor;

/**
 * Porter-Duff source-over pre-compositing in linear light (CIE XYZ D65).
 * Preserves wide-gamut Display-P3 and OKLCH fidelity with zero sRGB gamut clipping.
 */
export function compositeOver(fgInput, bgInput) {
  const fg = parseColor(fgInput);
  const bg = parseColor(bgInput);
  if (!fg || !bg) return null;
  const fa = fg.a;
  const ba = bg.a;
  const outA = fa + ba * (1 - fa);
  if (outA <= FP_EPS) {
    return makeParsedColor('srgb', [0, 0, 0], 0, { x: 0, y: 0, z: 0 }, { r: 0, g: 0, b: 0 });
  }
  const xyz = {
    x: (fg.xyz.x * fa + bg.xyz.x * ba * (1 - fa)) / outA,
    y: (fg.xyz.y * fa + bg.xyz.y * ba * (1 - fa)) / outA,
    z: (fg.xyz.z * fa + bg.xyz.z * ba * (1 - fa)) / outA,
  };
  if (fg.colorSpace === 'srgb' && bg.colorSpace === 'srgb') {
    const lin = xyzToLinearSrgb(xyz);
    const r = clamp01(linearToCompanded(lin.r)) * 255;
    const g = clamp01(linearToCompanded(lin.g)) * 255;
    const b = clamp01(linearToCompanded(lin.b)) * 255;
    return makeParsedColor('srgb', [r / 255, g / 255, b / 255], outA, xyz, { r, g, b });
  }
  return makeParsedColor('xyz-d65', [xyz.x, xyz.y, xyz.z], outA, xyz);
}

/**
 * Exact CIEDE2000 color difference between two CIE Lab objects `{ L, a, b }`.
 * Verified against Sharma, Wu, and Dalal (2005) published test pairs (kL = kC = kH = 1).
 */
export function deltaELab(lab1, lab2) {
  const { L: L1, a: a1, b: b1 } = lab1;
  const { L: L2, a: a2, b: b2 } = lab2;
  const rad = Math.PI / 180;
  const deg = 180 / Math.PI;

  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const Cbar7 = Cbar ** 7;
  const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + 25 ** 7)));

  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);

  const hue = (ap, bp) => {
    if (ap === 0 && bp === 0) return 0;
    const h = Math.atan2(bp, ap) * deg;
    return h >= 0 ? h : h + 360;
  };
  const h1p = hue(a1p, b1);
  const h2p = hue(a2p, b2);

  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    if (Math.abs(h2p - h1p) <= 180) dhp = h2p - h1p;
    else if (h2p - h1p > 180) dhp = h2p - h1p - 360;
    else dhp = h2p - h1p + 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp / 2) * rad);

  const Lbarp = (L1 + L2) / 2;
  const Cbarp = (C1p + C2p) / 2;
  let hbarp = h1p + h2p;
  if (C1p * C2p !== 0) {
    if (Math.abs(h1p - h2p) <= 180) hbarp = (h1p + h2p) / 2;
    else if (h1p + h2p < 360) hbarp = (h1p + h2p + 360) / 2;
    else hbarp = (h1p + h2p - 360) / 2;
  }

  const T = 1
    - 0.17 * Math.cos((hbarp - 30) * rad)
    + 0.24 * Math.cos(2 * hbarp * rad)
    + 0.32 * Math.cos((3 * hbarp + 6) * rad)
    - 0.20 * Math.cos((4 * hbarp - 63) * rad);

  const dTheta = 30 * Math.exp(-(((hbarp - 275) / 25) ** 2));
  const Cbarp7 = Cbarp ** 7;
  const RC = 2 * Math.sqrt(Cbarp7 / (Cbarp7 + 25 ** 7));
  const LbarpMinus50Sq = (Lbarp - 50) ** 2;
  const SL = 1 + (0.015 * LbarpMinus50Sq) / Math.sqrt(20 + LbarpMinus50Sq);
  const SC = 1 + 0.045 * Cbarp;
  const SH = 1 + 0.015 * Cbarp * T;
  const RT = -Math.sin(2 * dTheta * rad) * RC;

  const termL = dLp / SL;
  const termC = dCp / SC;
  const termH = dHp / SH;
  return Math.sqrt(termL * termL + termC * termC + termH * termH + RT * termC * termH);
}

/** OKLab Euclidean distance between two `{ L, a, b }` OKLab colors. */
export function deltaEOklab(ok1, ok2) {
  return Math.hypot(ok2.L - ok1.L, ok2.a - ok1.a, ok2.b - ok1.b);
}

function resolveColorPair(c1, c2, opts = {}) {
  let p1 = parseColor(c1);
  let p2 = parseColor(c2);
  if (!p1 || !p2) return null;
  if (opts.background) {
    const bg = parseColor(opts.background);
    if (bg) {
      if (p1.a < 1) p1 = compositeOver(p1, bg);
      if (p2.a < 1) p2 = compositeOver(p2, bg);
    }
  }
  return [p1, p2];
}

/** CIEDE2000 perceptual color difference between any two supported colors (optional linear-light background compositing). */
export function deltaE2000(c1, c2, opts = {}) {
  const pair = resolveColorPair(c1, c2, opts);
  if (!pair) return NaN;
  return deltaELab(xyzToLab(pair[0].xyz), xyzToLab(pair[1].xyz));
}

export const deltaE = deltaE2000;

/** OKLab Euclidean distance between any two supported colors (optional linear-light background compositing). */
export function deltaEOK(c1, c2, opts = {}) {
  const pair = resolveColorPair(c1, c2, opts);
  if (!pair) return NaN;
  return deltaEOklab(xyzToOklab(pair[0].xyz), xyzToOklab(pair[1].xyz));
}

/**
 * Compare two colors with full perceptual + alpha diagnostics.
 * Fixes Plan 1B's alpha-mismatch reporting bug by explicitly reporting `alphaDifference`
 * and `alphaMismatch`, and supports optional linear-light compositing over `background`
 * as well as `metric: 'ciede2000' | 'oklab'`.
 */
export function compareColors(expected, actual, opts = {}) {
  const eRaw = parseColor(expected);
  const aRaw = parseColor(actual);
  if (!eRaw || !aRaw) {
    return {
      ok: false,
      difference: null,
      deltaE2000: null,
      deltaEOK: null,
      alphaDifference: null,
      alphaMismatch: false,
      reason: 'invalid colour value',
    };
  }

  const metric = opts.metric === 'oklab' ? 'oklab' : 'ciede2000';
  const tol = opts.tolerance ?? (metric === 'oklab' ? 0.035 : 2);
  const alphaTol = opts.alphaTolerance ?? 0.02;

  let eEval = eRaw;
  let aEval = aRaw;
  let composited = false;
  if (opts.background) {
    const bg = parseColor(opts.background);
    if (bg) {
      if (eEval.a < 1) eEval = compositeOver(eEval, bg);
      if (aEval.a < 1) aEval = compositeOver(aEval, bg);
      composited = true;
    }
  }

  const d00 = deltaELab(xyzToLab(eEval.xyz), xyzToLab(aEval.xyz));
  const dOk = deltaEOklab(xyzToOklab(eEval.xyz), xyzToOklab(aEval.xyz));
  const alphaDiffRaw = composited ? Math.abs(eEval.a - aEval.a) : Math.abs(eRaw.a - aRaw.a);
  const alphaDifference = roundTo(alphaDiffRaw, 2);
  const alphaMismatch = !composited && alphaDiffRaw > alphaTol + FP_EPS;

  const primaryRaw = metric === 'oklab' ? dOk : d00;
  const primaryOk = primaryRaw <= tol + FP_EPS;
  const ok = primaryOk && !alphaMismatch;

  const difference = metric === 'oklab' ? roundTo(dOk, 4) : roundTo(d00, 1);
  let reason = null;
  if (!ok) {
    if (alphaMismatch && primaryOk) {
      reason = `alpha differs by ${alphaDifference.toFixed(2)}`;
    } else if (alphaMismatch && !primaryOk) {
      reason = `colour difference ${difference} exceeds ${tol} and alpha differs by ${alphaDifference.toFixed(2)}`;
    } else {
      reason = metric === 'oklab'
        ? `OKLab difference ${difference} exceeds ${tol}`
        : `colour difference ${difference} exceeds ${tol}`;
    }
  }

  return {
    ok,
    difference,
    deltaE2000: roundTo(d00, 1),
    deltaEOK: roundTo(dOk, 4),
    alphaDifference,
    alphaMismatch,
    composited,
    reason,
  };
}

/**
 * Group candidate ranking score: penalizes alpha mismatches heavily so translucent
 * glassmorphism tokens win over opaque tokens with identical RGB.
 */
export function colorCandidateScore(expected, actual, opts = {}) {
  const e = parseColor(expected);
  const a = parseColor(actual);
  if (!e || !a) return Infinity;
  const metric = opts.metric === 'oklab' ? 'oklab' : 'ciede2000';
  const alphaTol = opts.alphaTolerance ?? 0.02;
  const d = metric === 'oklab' ? deltaEOK(e, a, opts) : deltaE2000(e, a, opts);
  const alphaDiff = opts.background ? 0 : Math.abs(e.a - a.a);
  const alphaPenalty = alphaDiff > alphaTol + FP_EPS ? (metric === 'oklab' ? 10 : 100) * alphaDiff : 0;
  return d + alphaPenalty;
}

/**
 * WCAG 2.1 relative luminance (CIE XYZ Y, linear light in [0, 1]).
 * Supports sRGB, Display-P3, OKLCH, OKLab, and DTCG 2025.10 color objects.
 */
export function relativeLuminance(colorInput, backgroundInput = null) {
  let c = parseColor(colorInput);
  if (!c) return NaN;
  if (c.a < 1 && backgroundInput) {
    c = compositeOver(c, backgroundInput);
  }
  return clamp01(c.xyz.y);
}

/**
 * Exact WCAG 2.1 contrast ratio `(L1 + 0.05) / (L2 + 0.05)` in `[1, 21]`.
 * Pre-composites translucent foreground over background in linear light before computing luminance.
 * Never rounds up (e.g., 4.49 stays 4.49 and fails AA 4.5).
 */
export function contrastRatio(fgInput, bgInput, backdropInput = null) {
  let bg = parseColor(bgInput);
  let fg = parseColor(fgInput);
  if (!fg || !bg) return NaN;
  if (bg.a < 1 && backdropInput) {
    bg = compositeOver(bg, backdropInput);
  }
  if (fg.a < 1) {
    fg = compositeOver(fg, bg);
  }
  const l1 = Math.max(clamp01(fg.xyz.y), clamp01(bg.xyz.y));
  const l2 = Math.min(clamp01(fg.xyz.y), clamp01(bg.xyz.y));
  return (l1 + 0.05) / (l2 + 0.05);
}

/**
 * Check WCAG 2.1 contrast conformance (`AA` 4.5 / 3.0 large or UI, `AAA` 7.0 / 4.5 large, or custom `minRatio`).
 */
export function checkContrast(fgInput, bgInput, opts = {}) {
  const ratio = contrastRatio(fgInput, bgInput, opts.backdrop ?? null);
  let threshold = opts.minRatio;
  if (threshold === undefined || threshold === null) {
    if (opts.uiComponent) threshold = 3.0;
    else if (opts.level === 'AAA') threshold = opts.largeText ? 4.5 : 7.0;
    else threshold = opts.largeText ? 3.0 : 4.5;
  }
  if (!Number.isFinite(ratio)) {
    return { ok: false, ratio: null, threshold };
  }
  return {
    ok: ratio + FP_EPS >= threshold,
    ratio: roundTo(ratio, 2),
    rawRatio: ratio,
    threshold,
  };
}

/** Validate a scalar value against a design kind. */
export function isValue(kind, v) {
  if (kind === 'colour') return parseColor(v) !== null;
  if (kind === 'length' || kind === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (kind === 'text') return typeof v === 'string' && v.trim() !== '';
  if (kind === 'boolean') return typeof v === 'boolean';
  return false;
}

/** Canonical form of a design value. */
export function canonicalValue(kind, v) {
  if (kind === 'colour') return canonicalColor(v);
  if (kind === 'text') return typeof v === 'string' ? v.trim() : v;
  return v;
}

/** Human-readable display form of a design value. */
export function shownValue(kind, v) {
  if (kind === 'colour') return canonicalColor(v) ?? String(v);
  if (kind === 'length' || kind === 'number') return String(roundTo(Number(v), 2));
  if (kind === 'text') return `"${String(v).trim()}"`;
  if (kind === 'boolean') return String(Boolean(v));
  return String(v);
}

/**
 * Compare expected vs actual value for any design kind.
 * For `colour`, returns rich perceptual & alpha diagnostics.
 */
export function compareValues(kind, expected, actual, tolerance = null, opts = {}) {
  if (kind === 'colour') {
    const res = compareColors(expected, actual, {
      tolerance: tolerance ?? (opts.metric === 'oklab' ? 0.035 : 2),
      alphaTolerance: opts.alphaTolerance ?? 0.02,
      metric: opts.metric ?? 'ciede2000',
      background: opts.background ?? null,
    });
    return res;
  }
  if (kind === 'length') {
    const rawDiff = Math.abs(actual - expected);
    const tol = tolerance ?? 0;
    return { ok: rawDiff <= tol + FP_EPS, difference: roundTo(rawDiff, 2) };
  }
  if (kind === 'number') {
    const rawDiff = Math.abs(actual - expected);
    const tol = tolerance ?? 0;
    return { ok: rawDiff <= tol + FP_EPS, difference: roundTo(rawDiff, 2) };
  }
  if (kind === 'text') {
    const ok = String(expected).trim().toLowerCase() === String(actual).trim().toLowerCase();
    return { ok, difference: null };
  }
  if (kind === 'boolean') {
    return { ok: Boolean(expected) === Boolean(actual), difference: null };
  }
  return { ok: false, difference: null };
}

export const compare = compareValues;
