/**
 * Deterministic Web DOM UI Measurement Extractor for `master-qa-loop`.
 *
 * Injects a zero-dependency browser sweep script via CDP/Playwright, enriches
 * typography with real rendered fonts from CDP `CSS.getPlatformFontsForNode`,
 * and outputs:
 *  1. Plan-1B-compatible Measurement JSON (`{ screen, variant, elements, evidence, ... }`)
 *  2. Extended per-element metrics (rendered fonts, WCAG contrast, line count,
 *     overflow/clipping, bilateral padding symmetry, concentric corner radii,
 *     sibling group parity, touch target sizing)
 *  3. Deterministic `craftChecks` issues with element rects ready for 2x Retina 1:1 crops.
 */

const GENERIC_FONT_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  '-apple-system',
  'blinkmacsystemfont',
  'emoji',
  'math',
  'fangsong',
]);

function round2(n) {
  return Math.round(n * 100) / 100;
}

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c) {
  const clamped = Math.max(0, Math.min(1, c));
  return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * (clamped ** (1 / 2.4)) - 0.055;
}

/** Convert Display-P3 normalized [0..1] channels to sRGB [0..255] via D65 CIE XYZ. */
function displayP3ToSrgb255(r, g, b) {
  const rl = srgbToLinear(r);
  const gl = srgbToLinear(g);
  const bl = srgbToLinear(b);
  // Linear Display P3 -> CIE XYZ (D65)
  const X = 0.4865709 * rl + 0.2656677 * gl + 0.1982173 * bl;
  const Y = 0.2289748 * rl + 0.6917385 * gl + 0.0792869 * bl;
  const Z = 0.0 * rl + 0.0451134 * gl + 1.0439444 * bl;
  // CIE XYZ (D65) -> Linear sRGB
  const sr = 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z;
  const sg = -0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z;
  const sb = 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z;
  return {
    r: clampByte(linearToSrgb(sr) * 255),
    g: clampByte(linearToSrgb(sg) * 255),
    b: clampByte(linearToSrgb(sb) * 255),
  };
}

/**
 * Parse a browser computed CSS color string (`rgb(...)`, `rgba(...)`,
 * `color(srgb ...)`, `color(display-p3 ...)`, `#hex`, `transparent`) to `{ r, g, b, a }`.
 */
export function parseCssColor(str) {
  if (!str || typeof str !== 'string') return null;
  const s = str.trim().toLowerCase();
  if (!s || s === 'none' || s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  if (s === 'white') return { r: 255, g: 255, b: 255, a: 1 };
  if (s === 'black') return { r: 0, g: 0, b: 0, a: 1 };

  if (s.startsWith('#')) {
    const h = s.slice(1);
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0] + h[0], 16);
      const g = parseInt(h[1] + h[1], 16);
      const b = parseInt(h[2] + h[2], 16);
      const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
      return Number.isNaN(r) ? null : { r, g, b, a };
    }
    if (h.length === 6 || h.length === 8) {
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return Number.isNaN(r) ? null : { r, g, b, a };
    }
    return null;
  }

  // Legacy comma or CSS Color 4 space syntax: rgb(r, g, b[, a]) | rgb(r g b [/ a])
  const rgbMatch = s.match(
    /^rgba?\(\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/,
  );
  if (rgbMatch) {
    const chan = (v) => (v.endsWith('%') ? (parseFloat(v) / 100) * 255 : parseFloat(v));
    const alpha = rgbMatch[4] === undefined
      ? 1
      : rgbMatch[4].endsWith('%')
        ? parseFloat(rgbMatch[4]) / 100
        : parseFloat(rgbMatch[4]);
    return {
      r: clampByte(chan(rgbMatch[1])),
      g: clampByte(chan(rgbMatch[2])),
      b: clampByte(chan(rgbMatch[3])),
      a: Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1)),
    };
  }

  // CSS Color 4 color(srgb|display-p3 r g b [/ a])
  const csMatch = s.match(
    /^color\(\s*(srgb|display-p3)\s+([\d.+-]+%?)\s+([\d.+-]+%?)\s+([\d.+-]+%?)(?:\s*\/\s*([\d.+-]+%?))?\s*\)$/,
  );
  if (csMatch) {
    const unit = (v) => (v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v));
    const c1 = unit(csMatch[2]);
    const c2 = unit(csMatch[3]);
    const c3 = unit(csMatch[4]);
    const a = csMatch[5] === undefined
      ? 1
      : csMatch[5].endsWith('%')
        ? parseFloat(csMatch[5]) / 100
        : parseFloat(csMatch[5]);
    const clampedA = Math.max(0, Math.min(1, Number.isFinite(a) ? a : 1));
    if (csMatch[1] === 'display-p3') {
      return { ...displayP3ToSrgb255(c1, c2, c3), a: clampedA };
    }
    return {
      r: clampByte(c1 * 255),
      g: clampByte(c2 * 255),
      b: clampByte(c3 * 255),
      a: clampedA,
    };
  }

  return null;
}

/** Convert `{ r, g, b, a }` to canonical Plan-1B uppercase `#RRGGBB` or `#RRGGBBAA`. */
export function rgbaToHex(rgba) {
  if (!rgba) return null;
  const h2 = (n) => clampByte(n).toString(16).padStart(2, '0').toUpperCase();
  const alphaByte = clampByte((rgba.a ?? 1) * 255);
  const base = `#${h2(rgba.r)}${h2(rgba.g)}${h2(rgba.b)}`;
  return alphaByte === 255 ? base : `${base}${h2(alphaByte)}`;
}

/** Porter-Duff source-over composite of `fg` over `bg`. */
export function compositeRgba(fg, bg) {
  if (!fg) return bg || { r: 255, g: 255, b: 255, a: 1 };
  if (!bg || fg.a >= 0.999) return { r: fg.r, g: fg.g, b: fg.b, a: fg.a };
  const outA = fg.a + bg.a * (1 - fg.a);
  if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: clampByte((fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / outA),
    g: clampByte((fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / outA),
    b: clampByte((fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / outA),
    a: Math.min(1, outA),
  };
}

/** Split a CSS value list by top-level commas, respecting nested parentheses and quotes. */
function splitTopLevelCommas(str) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      if (depth > 0) depth--;
    } else if (ch === ',' && depth === 0) {
      parts.push(str.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = str.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Parse a single CSS gradient expression (`linear-gradient(...)`, `radial-gradient(...)`,
 * `conic-gradient(...)`, or `repeating-*` variants) and average its color stops in
 * CSS Images 4 premultiplied RGBA space into an effective `{ r, g, b, a }` layer.
 */
export function parseCssGradient(expr) {
  if (!expr || typeof expr !== 'string') return null;
  const match = expr.trim().match(/^(?:repeating-)?(?:linear|radial|conic)-gradient\(([\s\S]*)\)$/i);
  if (!match) return null;

  const args = splitTopLevelCommas(match[1]);
  const stops = [];
  for (const arg of args) {
    if (!arg) continue;
    const fnMatch = arg.match(/\b(?:rgba?|color)\([^)]*\)/i);
    let parsed = fnMatch ? parseCssColor(fnMatch[0]) : null;
    if (!parsed) {
      const hexMatch = arg.match(/#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})\b/i);
      if (hexMatch) parsed = parseCssColor(hexMatch[0]);
    }
    if (!parsed) {
      const kwMatch = arg.match(/\b(transparent|white|black)\b/i);
      if (kwMatch) parsed = parseCssColor(kwMatch[1]);
    }
    if (parsed) stops.push(parsed);
  }

  if (stops.length === 0) return null;

  let sumA = 0;
  let sumRA = 0;
  let sumGA = 0;
  let sumBA = 0;
  for (const s of stops) {
    sumA += s.a;
    sumRA += s.r * s.a;
    sumGA += s.g * s.a;
    sumBA += s.b * s.a;
  }
  const avgA = Math.max(0, Math.min(1, sumA / stops.length));
  if (sumA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: clampByte(sumRA / sumA),
    g: clampByte(sumGA / sumA),
    b: clampByte(sumBA / sumA),
    a: avgA,
  };
}

/**
 * Parse all gradient layers from a CSS `background-image` string and return them in
 * bottom-to-top paint order (reverse of CSS list order, since CSS paints the last layer first).
 */
export function parseBackgroundImageLayers(bgImage) {
  if (!bgImage || typeof bgImage !== 'string') return [];
  const trimmed = bgImage.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none' || !/gradient\(/i.test(trimmed)) return [];

  const layers = splitTopLevelCommas(trimmed).reverse();
  const out = [];
  for (const layer of layers) {
    const rgba = parseCssGradient(layer);
    if (rgba && rgba.a > 0) out.push(rgba);
  }
  return out;
}

/** Compute exact WCAG 2.1 contrast ratio between foreground and background RGBA. */
export function wcagContrastRatio(fgRgba, bgRgba) {
  if (!fgRgba || !bgRgba) return null;
  const effBg = bgRgba.a < 1 ? compositeRgba(bgRgba, { r: 255, g: 255, b: 255, a: 1 }) : bgRgba;
  const effFg = fgRgba.a < 1 ? compositeRgba(fgRgba, effBg) : fgRgba;
  const lum = (c) =>
    0.2126 * srgbToLinear(c.r / 255) +
    0.7152 * srgbToLinear(c.g / 255) +
    0.0722 * srgbToLinear(c.b / 255);
  const l1 = lum(effFg);
  const l2 = lum(effBg);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return round2((hi + 0.05) / (lo + 0.05));
}

/** Parse first font family from a CSS font-family stack. */
export function primaryDeclaredFont(fontFamilyStack) {
  if (!fontFamilyStack || typeof fontFamilyStack !== 'string') return null;
  const first = fontFamilyStack.split(',')[0]?.trim().replace(/^["']|["']$/g, '').trim();
  return first || null;
}

/**
 * In-page browser DOM sweep function serialized into `Runtime.evaluate`.
 * Keeps DOM 100% read-only (stores element refs in `window.__mqaMeasureNodes`
 * so CDP `DOM.requestNode` + `CSS.getPlatformFontsForNode` can query rendered glyphs).
 */
function browserDomSweep(opts) {
  const {
    maxElements = 600,
    globalNodeMap = '__mqaMeasureNodes',
    includeSelector = null,
    ignoreSelectors = ['nextjs-portal', '[data-nextjs-toast]', '[data-nextjs-dialog]'],
  } = opts || {};

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const scrollX = window.scrollX || 0;
  const scrollY = window.scrollY || 0;
  const dpr = window.devicePixelRatio || 1;
  const isDarkMedia = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const isReducedMotion = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const parsePx = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  };

  const slug = (text) =>
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);

  const isIgnored = (el) => {
    if (!el || el.nodeType !== 1) return true;
    const tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template' || tag === 'meta' || tag === 'link') {
      return true;
    }
    for (const sel of ignoreSelectors) {
      try {
        if (el.matches(sel) || el.closest(sel)) return true;
      } catch {
        // ignore bad selector
      }
    }
    return false;
  };

  const isInsideClosedDetails = (el) => {
    let cur = el;
    let prev = null;
    while (cur && cur.nodeType === 1) {
      if (cur.tagName.toLowerCase() === 'details' && !cur.open) {
        // Closed <details> hides every descendant except the <details> itself
        // and its first direct child <summary> (per HTML spec).
        if (prev) {
          const firstDirectSummary = Array.from(cur.children).find(
            (ch) => ch.tagName && ch.tagName.toLowerCase() === 'summary',
          );
          if (prev !== firstDirectSummary) return true;
        }
      }
      prev = cur;
      cur = cur.parentElement;
    }
    return false;
  };

  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hasAttribute('hidden') || isInsideClosedDetails(el)) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5;
  };

  const inferRole = (el) => {
    const explicit = el.getAttribute('role');
    if (explicit && explicit.trim()) return explicit.trim().toLowerCase();
    const tag = el.tagName.toLowerCase();
    if (tag === 'body') return 'window';
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      return 'input';
    }
    if (tag === 'textarea' || tag === 'select') return 'input';
    if (tag === 'nav') return 'navigation';
    if (tag === 'dialog') return 'dialog';
    if (tag === 'img' || tag === 'picture' || tag === 'svg') return 'image';
    if (tag === 'video') return 'video';
    if (tag === 'canvas') return 'canvas';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'li') return 'listitem';
    if (/^h[1-6]$/.test(tag) || tag === 'p' || tag === 'label' || tag === 'span' || tag === 'small' || tag === 'strong' || tag === 'em') {
      return 'text';
    }
    if (tag === 'header' || tag === 'footer' || tag === 'main' || tag === 'section' || tag === 'article' || tag === 'aside' || tag === 'form') {
      return 'group';
    }
    // Check if element directly contains meaningful text and no block children
    const hasDirectText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length > 0);
    if (hasDirectText && el.children.length === 0) return 'text';
    return 'group';
  };

  const inferComponent = (el, role, cs, rect) => {
    const explicit = el.getAttribute('data-component') || el.getAttribute('data-mqa-component');
    if (explicit && explicit.trim()) return explicit.trim();
    const tag = el.tagName.toLowerCase();
    const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (/\b(pill|badge|chip|eyebrow|status-pill|tag)\b/.test(cls)) return 'pill';
    if (/\b(toolbar|action-bar|topbar|navbar|app-header)\b/.test(cls) || role === 'toolbar') return 'toolbar';
    if (/\b(sidebar|panel|drawer)\b/.test(cls) || tag === 'aside') return 'panel';
    if (/\b(card|tile|sheet)\b/.test(cls)) return 'card';
    if (/\b(modal|dialog)\b/.test(cls) || role === 'dialog') return 'dialog';
    if (/\b(viewport|player|canvas)\b/.test(cls) || tag === 'canvas' || tag === 'video') return 'viewport';
    const tl = parsePx(cs.borderTopLeftRadius);
    const minSide = Math.min(rect.width, rect.height);
    if (role !== 'button' && role !== 'input' && minSide > 0 && minSide <= 40 && rect.width <= 320 && tl >= minSide / 2 - 1.5 && tl >= 10) {
      return 'pill';
    }
    return null;
  };

  const hasDirectTextContent = (el) => {
    for (const node of el.childNodes) {
      if (node.nodeType === 3 && node.nodeValue && node.nodeValue.trim().length > 0) return true;
    }
    return false;
  };

  const textSample = (el) => {
    const raw = el.getAttribute('aria-label') || el.innerText || el.textContent || el.getAttribute('placeholder') || '';
    return raw.replace(/\s+/g, ' ').trim().slice(0, 120);
  };

  const domPathOf = (el) => {
    const segs = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.body && depth < 8) {
      const testId = cur.getAttribute('data-testid') || cur.getAttribute('data-mqa-id');
      if (testId && cur !== el) {
        segs.unshift(`#${slug(testId)}`);
        break;
      }
      if (cur.id && cur !== el) {
        segs.unshift(`#${slug(cur.id)}`);
        break;
      }
      const tag = cur.tagName.toLowerCase();
      let nth = 1;
      let sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) nth++;
        sib = sib.previousElementSibling;
      }
      segs.unshift(`${tag}${nth > 1 ? `[${nth}]` : ''}`);
      cur = cur.parentElement;
      depth++;
    }
    return segs.join('/') || 'body';
  };

  const hasVisibleBorder = (cs) => {
    const widths = [
      parsePx(cs.borderTopWidth),
      parsePx(cs.borderRightWidth),
      parsePx(cs.borderBottomWidth),
      parsePx(cs.borderLeftWidth),
    ];
    const styles = [cs.borderTopStyle, cs.borderRightStyle, cs.borderBottomStyle, cs.borderLeftStyle];
    return widths.some((w, i) => w >= 0.5 && styles[i] !== 'none');
  };

  const hasVisibleBorderAllSides = (cs) => {
    const sides = [
      [parsePx(cs.borderTopWidth), cs.borderTopStyle],
      [parsePx(cs.borderRightWidth), cs.borderRightStyle],
      [parsePx(cs.borderBottomWidth), cs.borderBottomStyle],
      [parsePx(cs.borderLeftWidth), cs.borderLeftStyle],
    ];
    return sides.every(([w, st]) => w >= 0.5 && st !== 'none');
  };

  const isTransparentCss = (c) => !c || c === 'transparent' || c === 'rgba(0, 0, 0, 0)' || c === 'rgb(0 0 0 / 0)';

  const hasPaintedBg = (cs) => {
    if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
    return !isTransparentCss(cs.backgroundColor);
  };

  const isFlushClippedByRoundedAncestor = (el, rect) => {
    let p = el.parentElement;
    let depth = 0;
    while (p && depth < 4) {
      const pcs = getComputedStyle(p);
      const ov = `${pcs.overflow} ${pcs.overflowX} ${pcs.overflowY}`;
      const pr = p.getBoundingClientRect();
      const pRad = Math.max(
        parsePx(pcs.borderTopLeftRadius),
        parsePx(pcs.borderTopRightRadius),
        parsePx(pcs.borderBottomLeftRadius),
        parsePx(pcs.borderBottomRightRadius),
      );
      if ((ov.includes('hidden') || ov.includes('clip')) && pRad >= 4) {
        const flushL = Math.abs(rect.left - pr.left) <= 2.5;
        const flushR = Math.abs(rect.right - pr.right) <= 2.5;
        const flushT = Math.abs(rect.top - pr.top) <= 2.5;
        const flushB = Math.abs(rect.bottom - pr.bottom) <= 2.5;
        if ((flushL && flushR && (flushT || flushB)) || ((flushL || flushR) && flushT && flushB)) {
          return true;
        }
      }
      p = p.parentElement;
      depth++;
    }
    return false;
  };

  const measureTextLines = (el, rect, padL, padR) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const lineRects = [];
    let node;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      // Only include text nodes whose immediate parent is visible
      if (node.parentElement && !isVisible(node.parentElement)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const lr of Array.from(range.getClientRects())) {
        if (lr.width > 0.5 && lr.height > 0.5) lineRects.push(lr);
      }
    }
    const lines = [];
    for (const lr of lineRects) {
      let grp = lines.find((g) => Math.abs(g.top - lr.top) <= 5);
      if (!grp) {
        grp = { top: lr.top, bottom: lr.bottom, left: lr.left, right: lr.right };
        lines.push(grp);
      } else {
        grp.left = Math.min(grp.left, lr.left);
        grp.right = Math.max(grp.right, lr.right);
        grp.top = Math.min(grp.top, lr.top);
        grp.bottom = Math.max(grp.bottom, lr.bottom);
      }
    }
    if (lines.length === 0) return null;
    lines.sort((a, b) => a.top - b.top);
    let contentLeft = Math.min(...lines.map((l) => l.left));
    let contentRight = Math.max(...lines.map((l) => l.right));
    const contentTop = Math.min(...lines.map((l) => l.top));
    const contentBottom = Math.max(...lines.map((l) => l.bottom));
    for (const child of Array.from(el.children)) {
      if (!isVisible(child)) continue;
      const cr = child.getBoundingClientRect();
      contentLeft = Math.min(contentLeft, cr.left);
      contentRight = Math.max(contentRight, cr.right);
    }
    const textCy = (contentTop + contentBottom) / 2;
    const rectCy = rect.top + rect.height / 2;
    return {
      lineCount: lines.length,
      firstLineWidth: Math.round((lines[0].right - lines[0].left) * 100) / 100,
      lastLineWidth: Math.round((lines[lines.length - 1].right - lines[lines.length - 1].left) * 100) / 100,
      contentLeftGap: Math.round((contentLeft - rect.left) * 100) / 100,
      contentRightGap: Math.round((rect.right - contentRight) * 100) / 100,
      innerContentWidth: Math.round((contentRight - contentLeft) * 100) / 100,
      expectedHugWidth: Math.round((contentRight - contentLeft + padL + padR) * 100) / 100,
      textCenterYOffset: Math.round(Math.abs(textCy - rectCy) * 100) / 100,
    };
  };

  // Determine which elements to include in the measurement tree
  const shouldInclude = (el) => {
    if (el === document.body) return true;
    if (isIgnored(el) || !isVisible(el)) return false;
    if (includeSelector) {
      try {
        if (el.matches(includeSelector)) return true;
      } catch {
        // ignore
      }
    }
    if (el.getAttribute('data-testid') || el.getAttribute('data-mqa-id') || el.getAttribute('data-component') || el.id) {
      return true;
    }
    const tag = el.tagName.toLowerCase();
    const cs = getComputedStyle(el);
    if (['button', 'a', 'input', 'textarea', 'select', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'label', 'nav', 'header', 'footer', 'main', 'aside', 'dialog', 'canvas', 'video', 'img'].includes(tag)) {
      return true;
    }
    if (el.hasAttribute('role')) return true;
    if (hasDirectTextContent(el)) return true;
    if (hasPaintedBg(cs) || hasVisibleBorder(cs) || (cs.boxShadow && cs.boxShadow !== 'none')) return true;
    return false;
  };

  const candidates = [document.body, ...Array.from(document.querySelectorAll('body *'))];
  const included = [];
  const elToId = new WeakMap();
  const usedIds = new Set();
  const nodeMap = Object.create(null);

  for (const el of candidates) {
    if (included.length >= maxElements) break;
    if (!shouldInclude(el)) continue;

    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const role = inferRole(el);
    const component = inferComponent(el, role, cs, rect);
    const label = el === document.body ? document.title || 'window' : textSample(el);

    // Build stable deterministic ID
    let baseId =
      el === document.body
        ? 'window'
        : el.getAttribute('data-testid') ||
          el.getAttribute('data-mqa-id') ||
          el.id ||
          `${role}:${slug(label) || el.tagName.toLowerCase()}@${domPathOf(el)}`;
    baseId = String(baseId).trim().replace(/\s+/g, '-') || `el@${domPathOf(el)}`;

    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}~${suffix++}`;
    }
    usedIds.add(id);
    elToId.set(el, id);
    included.push({ el, id, cs, rect, role, component, label });
  }

  // Build bottom-up ancestor background stack per element (html -> body -> ... -> el),
  // capturing both backgroundColor and translucent gradient backgroundImage layers
  const getBgStack = (el) => {
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      chain.push(cur);
      cur = cur.parentElement;
    }
    chain.reverse(); // root-most (canvas/html/body) first, target element last
    const stack = [];
    for (const node of chain) {
      const ncs = getComputedStyle(node);
      if (!isTransparentCss(ncs.backgroundColor)) {
        stack.push(ncs.backgroundColor);
      }
      if (ncs.backgroundImage && ncs.backgroundImage !== 'none' && /gradient\(/i.test(ncs.backgroundImage)) {
        stack.push(ncs.backgroundImage);
      }
    }
    return stack;
  };

  const rawElements = included.map(({ el, id, cs, rect, role, component, label }) => {
    // Find nearest included ancestor as parent
    let parentId = null;
    if (el !== document.body) {
      let p = el.parentElement;
      while (p) {
        if (elToId.has(p)) {
          parentId = elToId.get(p);
          break;
        }
        p = p.parentElement;
      }
      if (!parentId && elToId.has(document.body)) parentId = 'window';
    }

    const tl = parsePx(cs.borderTopLeftRadius);
    const tr = parsePx(cs.borderTopRightRadius);
    const br = parsePx(cs.borderBottomRightRadius);
    const bl = parsePx(cs.borderBottomLeftRadius);
    const cornerRadius = Math.round(((tl + tr + br + bl) / 4) * 100) / 100;
    const minCornerRadius = Math.min(tl, tr, br, bl);
    const maxCornerRadius = Math.max(tl, tr, br, bl);

    const bTop = parsePx(cs.borderTopWidth);
    const bRight = parsePx(cs.borderRightWidth);
    const bBottom = parsePx(cs.borderBottomWidth);
    const bLeft = parsePx(cs.borderLeftWidth);
    const borderWidth = Math.max(bTop, bRight, bBottom, bLeft);

    const padL = parsePx(cs.paddingLeft);
    const padR = parsePx(cs.paddingRight);
    const padT = parsePx(cs.paddingTop);
    const padB = parsePx(cs.paddingBottom);

    const hasText = hasDirectTextContent(el) || (role === 'text' && label.length > 0) || (role === 'button' && label.length > 0) || (role === 'link' && label.length > 0) || component === 'pill';
    if (hasText && el !== document.body) {
      nodeMap[id] = el;
    }

    const textMetrics = hasText && el !== document.body ? measureTextLines(el, rect, padL, padR) : null;

    const overflowX = cs.overflowX || cs.overflow || 'visible';
    const overflowY = cs.overflowY || cs.overflow || 'visible';
    const isScrollableX = overflowX === 'auto' || overflowX === 'scroll';
    const isScrollableY = overflowY === 'auto' || overflowY === 'scroll';
    const isClosedDetails = el.tagName.toLowerCase() === 'details' && !el.open;
    const clippedX = el !== document.body && !isClosedDetails && !isScrollableX && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1;
    const clippedY = el !== document.body && !isClosedDetails && !isScrollableY && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1;

    const minSide = Math.min(rect.width, rect.height);
    const isCapsule = minSide > 0 && tl >= minSide / 2 - 1.5 && tl >= 10;
    const painted = hasPaintedBg(cs);
    const bordered = hasVisibleBorderAllSides(cs);
    const shadowed = Boolean(cs.boxShadow && cs.boxShadow !== 'none');

    const frame = el === document.body
      ? { x: 0, y: 0, w: vw, h: vh }
      : {
          x: Math.round((rect.left + scrollX) * 100) / 100,
          y: Math.round((rect.top + scrollY) * 100) / 100,
          w: Math.round(rect.width * 100) / 100,
          h: Math.round(rect.height * 100) / 100,
        };

    const viewportRect = {
      left: Math.round(rect.left * 100) / 100,
      top: Math.round(rect.top * 100) / 100,
      right: Math.round(rect.right * 100) / 100,
      bottom: Math.round(rect.bottom * 100) / 100,
      width: Math.round(rect.width * 100) / 100,
      height: Math.round(rect.height * 100) / 100,
    };

    const fontWeightNum = parseInt(cs.fontWeight, 10);
    const lineHeightPx = cs.lineHeight === 'normal' ? null : parsePx(cs.lineHeight);
    const letterSpacingPx = cs.letterSpacing === 'normal' ? 0 : parsePx(cs.letterSpacing);

    return {
      id,
      tag: el.tagName.toLowerCase(),
      role,
      component,
      label: label || null,
      parent: parentId,
      frame,
      viewportRect,
      hasText,
      painted,
      bordered,
      shadowed,
      isCapsule,
      isFlushClipped: el !== document.body ? isFlushClippedByRoundedAncestor(el, rect) : false,
      styles: {
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        backgroundImage: cs.backgroundImage !== 'none' ? cs.backgroundImage : null,
        bgStack: getBgStack(el),
        borderTopColor: cs.borderTopColor,
        borderColor: borderWidth > 0 ? cs.borderTopColor : null,
        borderWidth,
        borderWidths: { top: bTop, right: bRight, bottom: bBottom, left: bLeft },
        cornerRadius,
        minCornerRadius,
        maxCornerRadius,
        borderRadii: { tl, tr, br, bl },
        fontFamily: cs.fontFamily,
        fontSize: parsePx(cs.fontSize),
        fontWeight: Number.isFinite(fontWeightNum) ? fontWeightNum : 400,
        lineHeight: lineHeightPx,
        letterSpacing: letterSpacingPx,
        opacity: parseFloat(cs.opacity),
        backdropFilter: cs.backdropFilter && cs.backdropFilter !== 'none' ? cs.backdropFilter : null,
        boxShadow: shadowed ? cs.boxShadow : null,
        display: cs.display,
        position: cs.position,
        overflowX,
        overflowY,
        padding: { left: padL, right: padR, top: padT, bottom: padB },
        margin: {
          left: parsePx(cs.marginLeft),
          right: parsePx(cs.marginRight),
          top: parsePx(cs.marginTop),
          bottom: parsePx(cs.marginBottom),
        },
        gap: {
          row: parsePx(cs.rowGap),
          column: parsePx(cs.columnGap),
        },
      },
      overflow: {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        clippedX,
        clippedY,
        isClipped: clippedX || clippedY,
        isScrollableX,
        isScrollableY,
      },
      textMetrics,
    };
  });

  // Expose element references for CDP CSS.getPlatformFontsForNode without mutating DOM
  window[globalNodeMap] = nodeMap;

  const documentFonts = [];
  if (document.fonts && typeof document.fonts[Symbol.iterator] === 'function') {
    for (const f of document.fonts) {
      documentFonts.push({
        family: String(f.family || '').replace(/^["']|["']$/g, ''),
        weight: String(f.weight || ''),
        style: String(f.style || ''),
        status: String(f.status || ''),
      });
    }
  }

  return {
    url: window.location.href,
    title: document.title,
    viewport: {
      width: vw,
      height: vh,
      devicePixelRatio: dpr,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      colorScheme: isDarkMedia ? 'dark' : 'light',
      reducedMotion: isReducedMotion ? 'reduce' : 'no-preference',
    },
    documentFonts,
    elements: rawElements,
  };
}

/** Build the serialized JS expression to run `browserDomSweep(opts)` inside the page. */
export function buildDomMeasureExpression(opts = {}) {
  return `(${browserDomSweep.toString()})(${JSON.stringify(opts)})`;
}

const INTERACTIVE_ROLES = new Set(['button', 'link', 'input', 'tab', 'checkbox', 'radio', 'switch']);
const STRUCTURAL_SQUARE_SKIP = new Set(['window', 'navigation', 'list', 'listitem', 'text', 'image', 'canvas', 'video']);

/**
 * Normalize raw browser DOM sweep + CDP platform fonts into:
 *  - `measurement`: Plan-1B-compatible Measurement JSON
 *  - `extended`: rich per-element details
 *  - `siblingGroups`: horizontal row groupings, height/baseline spreads, gaps, overlaps
 *  - `craftChecks`: deterministic structural UI craft findings (symmetry, concentricity,
 *    zero square corners, sibling height uniformity, pill wrapping, clipping/overflow,
 *    WCAG contrast, touch target size, rendered font fallback)
 */
export function assembleDomMeasurement(rawSweep, options = {}) {
  const {
    screen = 'main',
    variant = rawSweep?.viewport?.colorScheme || 'light',
    evidence = [],
    signals = null,
    platformFonts = {},
    preferRenderedFont = true,
    includeExtendedProps = false,
    strictPlan1B = false,
    craftTolerances = {},
    capturedAt = new Date().toISOString(),
  } = options;

  const tol = {
    paddingSymmetry: craftTolerances.paddingSymmetry ?? 2.5,
    siblingHeight: craftTolerances.siblingHeight ?? 3,
    concentric: craftTolerances.concentric ?? 1.5,
    pillBalance: craftTolerances.pillBalance ?? 8,
    wcagNormal: craftTolerances.wcagNormal ?? 4.5,
    wcagLarge: craftTolerances.wcagLarge ?? 3.0,
    minTouchMobile: craftTolerances.minTouchMobile ?? 42,
    minTouchDesktop: craftTolerances.minTouchDesktop ?? 24,
  };

  const vp = rawSweep.viewport || { width: 1440, height: 900, colorScheme: 'light', scrollWidth: 1440, scrollHeight: 900 };
  const isMobile = vp.width <= 480;
  const defaultCanvasRgba = vp.colorScheme === 'dark' ? { r: 17, g: 19, b: 24, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };

  const byId = new Map();
  for (const el of rawSweep.elements || []) byId.set(el.id, el);

  const planElements = [];
  const extendedElements = [];
  const craftChecks = {
    documentHorizontalOverflow: vp.scrollWidth > vp.width + 1
      ? { scrollWidth: vp.scrollWidth, viewportWidth: vp.width, overflowPx: vp.scrollWidth - vp.width }
      : null,
    bilateralPaddingAsymmetry: [],
    concentricRadiusIssues: [],
    squareCornerIssues: [],
    siblingHeightMismatches: [],
    pillWrapOrBalanceIssues: [],
    overflowOrClippingIssues: [],
    wcagContrastIssues: [],
    touchTargetIssues: [],
    fontFallbackIssues: [],
    allIssues: [],
  };

  const pushIssue = (bucket, issue) => {
    craftChecks[bucket].push(issue);
    craftChecks.allIssues.push(issue);
  };

  for (const raw of rawSweep.elements || []) {
    const st = raw.styles || {};

    // Composite effective background color bottom-up over ancestor stack (colors + gradient layers)
    let effectiveBg = defaultCanvasRgba;
    const bgStack = Array.isArray(st.bgStack) ? st.bgStack : [];
    for (const cssLayer of bgStack) {
      if (typeof cssLayer !== 'string') continue;
      if (/gradient\(/i.test(cssLayer)) {
        for (const gradLayer of parseBackgroundImageLayers(cssLayer)) {
          if (gradLayer && gradLayer.a > 0) effectiveBg = compositeRgba(gradLayer, effectiveBg);
        }
      } else {
        const parsed = parseCssColor(cssLayer);
        if (parsed && parsed.a > 0) effectiveBg = compositeRgba(parsed, effectiveBg);
      }
    }
    // Fallback for synthetic rawSweeps where element's own gradient backgroundImage wasn't placed in bgStack
    if (st.backgroundImage && /gradient\(/i.test(st.backgroundImage) && !bgStack.includes(st.backgroundImage)) {
      for (const gradLayer of parseBackgroundImageLayers(st.backgroundImage)) {
        if (gradLayer && gradLayer.a > 0) effectiveBg = compositeRgba(gradLayer, effectiveBg);
      }
    }

    const textRgba = parseCssColor(st.color);
    let fillRgba = parseCssColor(st.backgroundColor);
    if (fillRgba && fillRgba.a <= 0.01) fillRgba = null;
    if (st.backgroundImage && /gradient\(/i.test(st.backgroundImage)) {
      for (const gradLayer of parseBackgroundImageLayers(st.backgroundImage)) {
        if (gradLayer && gradLayer.a > 0.01) {
          fillRgba = fillRgba ? compositeRgba(gradLayer, fillRgba) : gradLayer;
        }
      }
    }
    const borderRgba = st.borderColor ? parseCssColor(st.borderColor) : null;

    const textHex = textRgba && textRgba.a > 0 ? rgbaToHex(textRgba) : null;
    const fillHex = fillRgba && fillRgba.a > 0.01 ? rgbaToHex(fillRgba) : null;
    const borderHex = borderRgba && borderRgba.a > 0.01 && st.borderWidth > 0 ? rgbaToHex(borderRgba) : null;
    const effectiveBgHex = rgbaToHex(effectiveBg);

    const contrastRatio = raw.hasText && textRgba ? wcagContrastRatio(textRgba, effectiveBg) : null;
    const isLargeText = st.fontSize >= 24 || (st.fontSize >= 18.66 && st.fontWeight >= 700);
    const contrastThreshold = isLargeText ? tol.wcagLarge : tol.wcagNormal;

    // Rendered font info from CDP CSS.getPlatformFontsForNode
    const renderedFonts = Array.isArray(platformFonts[raw.id]) ? platformFonts[raw.id] : [];
    const primaryRenderedFont = renderedFonts.length > 0 ? renderedFonts[0].familyName : null;
    const declaredPrimary = primaryDeclaredFont(st.fontFamily);

    let fontFallbackDetected = false;
    if (declaredPrimary && renderedFonts.length > 0) {
      const declNorm = declaredPrimary.toLowerCase();
      if (!GENERIC_FONT_FAMILIES.has(declNorm)) {
        const matched = renderedFonts.some((rf) => {
          const rNorm = String(rf.familyName || '').toLowerCase();
          return rNorm === declNorm || rNorm.includes(declNorm) || declNorm.includes(rNorm);
        });
        if (!matched) fontFallbackDetected = true;
      }
    }

    const effectiveFontFamily = preferRenderedFont && primaryRenderedFont
      ? primaryRenderedFont
      : declaredPrimary;

    // Parent geometry, insets, and concentricity analysis
    const parentRaw = raw.parent ? byId.get(raw.parent) : null;
    let parentInsets = null;
    let concentric = null;
    let childOverflow = null;

    if (parentRaw) {
      const pFrame = parentRaw.frame;
      const cFrame = raw.frame;
      parentInsets = {
        left: round2(cFrame.x - pFrame.x),
        top: round2(cFrame.y - pFrame.y),
        right: round2((pFrame.x + pFrame.w) - (cFrame.x + cFrame.w)),
        bottom: round2((pFrame.y + pFrame.h) - (cFrame.y + cFrame.h)),
      };

      // Child protruding past parent bounds:
      // Exempt vertical overflow inside intentional vertical scroll containers (overflow-y: auto|scroll or root window),
      // while strictly catching horizontal overflow, non-scrollable vertical clipping, and viewport horizontal overflow.
      const parentIsVertScroller =
        parentRaw.id === 'window' ||
        parentRaw.tag === 'body' ||
        parentRaw.tag === 'html' ||
        Boolean(parentRaw.overflow?.isScrollableY);
      const horizProtrusion = Math.max(0, -parentInsets.left, -parentInsets.right);
      const vertProtrusion = parentRaw.overflow?.isScrollableY
        ? 0
        : parentIsVertScroller
          ? Math.max(0, -parentInsets.top)
          : Math.max(0, -parentInsets.top, -parentInsets.bottom);
      const viewportRightOver = raw.viewportRect ? Math.max(0, raw.viewportRect.right - vp.width) : 0;
      const protrusion = Math.max(horizProtrusion, vertProtrusion, viewportRightOver);
      if (protrusion > 1.5 && st.position !== 'fixed' && st.position !== 'absolute') {
        childOverflow = {
          parentId: Math.max(horizProtrusion, vertProtrusion) >= viewportRightOver ? parentRaw.id : 'viewport',
          protrusionPx: round2(protrusion),
          horizontalPx: round2(Math.max(horizProtrusion, viewportRightOver)),
          verticalPx: round2(vertProtrusion),
          insets: parentInsets,
        };
      }

      // Concentricity check when nested styled box sits inside rounded styled parent
      const pSt = parentRaw.styles || {};
      const parentIsStyledRounded =
        parentRaw.id !== 'window' &&
        (parentRaw.painted || parentRaw.bordered) &&
        pSt.maxCornerRadius >= 4;
      const childIsStyled = (raw.painted || raw.bordered) && raw.frame.w >= 20 && raw.frame.h >= 16;

      if (parentIsStyledRounded && childIsStyled) {
        const minInset = Math.min(
          Math.max(0, parentInsets.left),
          Math.max(0, parentInsets.top),
          Math.max(0, parentInsets.right),
          Math.max(0, parentInsets.bottom),
        );
        if (parentRaw.isCapsule && INTERACTIVE_ROLES.has(raw.role) && !raw.isCapsule) {
          concentric = {
            family: 'capsule-in-capsule',
            parentId: parentRaw.id,
            parentRadius: pSt.cornerRadius,
            childRadius: st.cornerRadius,
            inset: round2(minInset),
            expectedRadius: null,
            violation: true,
            reason: `Interactive ${raw.role} inside capsule container "${parentRaw.id}" has non-capsule radius ${st.cornerRadius}px`,
          };
        } else if (!parentRaw.isCapsule && !raw.isCapsule && !raw.isFlushClipped) {
          const expected = round2(Math.max(0, pSt.cornerRadius - minInset));
          const exceedsParent = st.maxCornerRadius > pSt.maxCornerRadius + 1;
          const delta = round2(Math.abs(st.cornerRadius - expected));
          const nearCorner = minInset < pSt.cornerRadius;
          concentric = {
            family: 'architectural',
            parentId: parentRaw.id,
            parentRadius: pSt.cornerRadius,
            childRadius: st.cornerRadius,
            inset: round2(minInset),
            expectedRadius: nearCorner ? expected : null,
            delta: nearCorner ? delta : round2(Math.max(0, st.maxCornerRadius - pSt.maxCornerRadius)),
            violation: exceedsParent || (nearCorner && delta > tol.concentric && st.cornerRadius > pSt.cornerRadius - minInset + tol.concentric),
            reason: exceedsParent
              ? `Child radius (${st.maxCornerRadius}px) exceeds parent "${parentRaw.id}" radius (${pSt.maxCornerRadius}px)`
              : `Child radius (${st.cornerRadius}px) diverges from concentric expectation ${expected}px (parent ${pSt.cornerRadius}px - inset ${round2(minInset)}px)`,
          };
        }
      }
    }

    // Bilateral padding symmetry
    const padL = st.padding?.left ?? 0;
    const padR = st.padding?.right ?? 0;
    const padT = st.padding?.top ?? 0;
    const padB = st.padding?.bottom ?? 0;
    const paddingSymmetryDiffX = round2(Math.abs(padL - padR));
    const paddingSymmetryDiffY = round2(Math.abs(padT - padB));

    // Square corner check for styled UI boxes (not full-bleed viewport bars or flush-clipped children)
    const isFullBleed = raw.viewportRect.left <= 2 && raw.viewportRect.right >= vp.width - 2;
    const isStyledBox =
      raw.id !== 'window' &&
      (raw.painted || raw.bordered || raw.shadowed) &&
      raw.frame.w >= 26 &&
      raw.frame.h >= 18 &&
      !isFullBleed &&
      !STRUCTURAL_SQUARE_SKIP.has(raw.role) &&
      raw.tag !== 'header' &&
      raw.tag !== 'footer' &&
      raw.tag !== 'main' &&
      raw.tag !== 'section';
    const hasSquareCorner = isStyledBox && !raw.isFlushClipped && st.minCornerRadius === 0;

    // Touch target evaluation
    const touchTarget = INTERACTIVE_ROLES.has(raw.role)
      ? {
          width: raw.frame.w,
          height: raw.frame.h,
          meetsWcag24: raw.frame.w >= 24 && raw.frame.h >= 24,
          meetsTouch44: raw.frame.w >= 44 && raw.frame.h >= 44,
        }
      : null;

    // Build Plan-1B strict element props (NO derived width/height/inset_*/gap_*!)
    const props = {};
    const ovX = st.overflowX || 'visible';
    const ovY = st.overflowY || 'visible';
    const overflowStr = ovX === ovY ? ovX : `${ovX} ${ovY}`;
    if (raw.id === 'window') {
      if (!strictPlan1B && overflowStr && overflowStr !== 'visible') {
        props.overflow = { value: overflowStr, how: 'style' };
      }
    } else {
      if (raw.hasText && textHex) {
        props.text_colour = {
          value: textHex,
          how: 'style',
          ...(!strictPlan1B && effectiveBgHex ? { background: effectiveBgHex } : {}),
        };
      }
      if (fillHex) props.fill = { value: fillHex, how: 'style' };
      if (borderHex) props.border_colour = { value: borderHex, how: 'style' };
      if (raw.hasText && Number.isFinite(st.fontSize) && st.fontSize > 0) {
        props.font_size = { value: st.fontSize, how: 'style' };
      }
      if (raw.hasText && Number.isFinite(st.fontWeight)) {
        props.font_weight = { value: st.fontWeight, how: 'style' };
      }
      if (raw.hasText && effectiveFontFamily) {
        props.font_family = { value: effectiveFontFamily, how: 'style' };
      }
      if (raw.painted || raw.bordered || raw.shadowed || INTERACTIVE_ROLES.has(raw.role) || st.maxCornerRadius > 0) {
        props.corner_radius = { value: st.cornerRadius, how: 'style' };
      }
      if (st.borderWidth > 0) {
        props.border_width = { value: st.borderWidth, how: 'style' };
      }
      if (padL > 0 || padR > 0 || padT > 0 || padB > 0) {
        props.padding_left = { value: padL, how: 'style' };
        props.padding_right = { value: padR, how: 'style' };
        props.padding_top = { value: padT, how: 'style' };
        props.padding_bottom = { value: padB, how: 'style' };
      }
      if (!strictPlan1B && overflowStr && overflowStr !== 'visible') {
        props.overflow = { value: overflowStr, how: 'style' };
      }

      if (includeExtendedProps && !strictPlan1B) {
        if (st.lineHeight !== null) props.line_height = { value: st.lineHeight, how: 'style' };
        if (Number.isFinite(st.letterSpacing)) props.letter_spacing = { value: st.letterSpacing, how: 'style' };
        if (st.borderRadii) {
          props.corner_radius_tl = { value: st.borderRadii.tl, how: 'style' };
          props.corner_radius_tr = { value: st.borderRadii.tr, how: 'style' };
          props.corner_radius_br = { value: st.borderRadii.br, how: 'style' };
          props.corner_radius_bl = { value: st.borderRadii.bl, how: 'style' };
        }
        if (Number.isFinite(st.opacity)) props.opacity = { value: round2(st.opacity), how: 'style' };
        if (contrastRatio !== null) props.contrast_ratio = { value: contrastRatio, how: 'style' };
        if (raw.textMetrics) {
          props.line_count = { value: raw.textMetrics.lineCount, how: 'style' };
          props.content_left_gap = { value: raw.textMetrics.contentLeftGap, how: 'style' };
          props.content_right_gap = { value: raw.textMetrics.contentRightGap, how: 'style' };
          props.text_center_y = { value: round2(raw.frame.y + raw.frame.h / 2 + raw.textMetrics.textCenterYOffset), how: 'style' };
        }
        if (raw.overflow) {
          props.scroll_width = { value: raw.overflow.scrollWidth, how: 'style' };
          props.client_width = { value: raw.overflow.clientWidth, how: 'style' };
          props.scroll_height = { value: raw.overflow.scrollHeight, how: 'style' };
          props.client_height = { value: raw.overflow.clientHeight, how: 'style' };
          props.is_clipped = { value: Boolean(raw.overflow.isClipped), how: 'style' };
        }
        props.is_flush_clipped = { value: Boolean(raw.isFlushClipped), how: 'style' };
        props.is_painted = { value: Boolean(raw.painted), how: 'style' };
        props.is_capsule = { value: Boolean(raw.isCapsule), how: 'style' };
        if (primaryRenderedFont) props.rendered_font_family = { value: primaryRenderedFont, how: 'style' };
      }
    }

    const planEl = {
      id: raw.id,
      role: raw.role,
      ...(raw.component ? { component: raw.component } : {}),
      ...(raw.label ? { label: raw.label } : {}),
      ...(raw.parent ? { parent: raw.parent } : {}),
      ...(!strictPlan1B && raw.tag ? { tag: raw.tag } : {}),
      ...(!strictPlan1B && INTERACTIVE_ROLES.has(raw.role) ? { interactive: true } : {}),
      frame: raw.frame,
      ...(Object.keys(props).length > 0 ? { props } : {}),
    };
    planElements.push(planEl);

    extendedElements.push({
      id: raw.id,
      tag: raw.tag,
      role: raw.role,
      component: raw.component,
      label: raw.label,
      parent: raw.parent,
      frame: raw.frame,
      colors: {
        text: textHex,
        fill: fillHex,
        border: borderHex,
        effectiveBackground: effectiveBgHex,
        wcagContrast: contrastRatio,
        isLargeText,
        meetsWcagAA: contrastRatio !== null ? contrastRatio >= contrastThreshold : null,
      },
      typography: raw.hasText
        ? {
            declaredFontStack: st.fontFamily,
            declaredPrimaryFont: declaredPrimary,
            renderedFonts,
            renderedFontFamily: primaryRenderedFont,
            fontFallbackDetected,
            fontSize: st.fontSize,
            fontWeight: st.fontWeight,
            lineHeight: st.lineHeight,
            letterSpacing: st.letterSpacing,
            textMetrics: raw.textMetrics,
          }
        : null,
      box: {
        borderRadii: st.borderRadii,
        borderWidths: st.borderWidths,
        padding: st.padding,
        margin: st.margin,
        gap: st.gap,
        paddingSymmetryDiffX,
        paddingSymmetryDiffY,
        opacity: st.opacity,
        backdropFilter: st.backdropFilter,
        isCapsule: raw.isCapsule,
        isFlushClipped: raw.isFlushClipped,
        hasSquareCorner,
        parentInsets,
        concentric,
      },
      overflow: {
        ...raw.overflow,
        childOverflow,
      },
      touchTarget,
    });

    // Populate craftChecks deterministic issues
    const shouldCheckSymmetry =
      raw.id !== 'window' &&
      (raw.component === 'panel' ||
        raw.component === 'card' ||
        raw.component === 'pill' ||
        raw.component === 'toolbar' ||
        raw.role === 'button') &&
      (padL > 0 || padR > 0);
    if (shouldCheckSymmetry && paddingSymmetryDiffX > tol.paddingSymmetry) {
      pushIssue('bilateralPaddingAsymmetry', {
        code: 'ASYMMETRIC_HORIZONTAL_PADDING',
        severity: 'error',
        elementId: raw.id,
        role: raw.role,
        component: raw.component,
        rect: raw.frame,
        message: `Element "${raw.id}" has asymmetric horizontal padding: left=${padL}px vs right=${padR}px (diff ${paddingSymmetryDiffX}px > ${tol.paddingSymmetry}px)`,
        details: { paddingLeft: padL, paddingRight: padR, diff: paddingSymmetryDiffX },
      });
    }

    if (hasSquareCorner) {
      pushIssue('squareCornerIssues', {
        code: 'NO_SQUARE_BOXES',
        severity: 'error',
        elementId: raw.id,
        role: raw.role,
        component: raw.component,
        rect: raw.frame,
        message: `Styled box "${raw.id}" has square 0px corner(s) (${st.borderRadii.tl}/${st.borderRadii.tr}/${st.borderRadii.br}/${st.borderRadii.bl}px)`,
        details: { borderRadii: st.borderRadii },
      });
    }

    if (concentric?.violation) {
      pushIssue('concentricRadiusIssues', {
        code: 'CONCENTRIC_CORNER_PARITY',
        severity: 'error',
        elementId: raw.id,
        role: raw.role,
        component: raw.component,
        rect: raw.frame,
        message: concentric.reason,
        details: concentric,
      });
    }

    if (raw.component === 'pill' && raw.textMetrics) {
      if (raw.textMetrics.lineCount > 1) {
        pushIssue('pillWrapOrBalanceIssues', {
          code: 'PILL_WRAPPED_MULTILINE',
          severity: 'error',
          elementId: raw.id,
          role: raw.role,
          component: raw.component,
          rect: raw.frame,
          message: `Pill "${raw.id}" wrapped onto ${raw.textMetrics.lineCount} lines ("${raw.label || ''}")`,
          details: raw.textMetrics,
        });
      }
      const balanceDiff = round2(Math.abs(raw.textMetrics.contentLeftGap - raw.textMetrics.contentRightGap));
      if (balanceDiff > tol.pillBalance && raw.frame.w > 40) {
        pushIssue('pillWrapOrBalanceIssues', {
          code: 'PILL_ASYMMETRIC_SPACE',
          severity: 'error',
          elementId: raw.id,
          role: raw.role,
          component: raw.component,
          rect: raw.frame,
          message: `Pill "${raw.id}" has unbalanced inner gaps (left=${raw.textMetrics.contentLeftGap}px vs right=${raw.textMetrics.contentRightGap}px)`,
          details: { ...raw.textMetrics, balanceDiff },
        });
      }
    }

    if (raw.overflow?.isClipped) {
      pushIssue('overflowOrClippingIssues', {
        code: 'ELEMENT_CLIPPED_OVERFLOW',
        severity: 'error',
        elementId: raw.id,
        role: raw.role,
        component: raw.component,
        rect: raw.frame,
        message: `Element "${raw.id}" clips content (scroll ${raw.overflow.scrollWidth}x${raw.overflow.scrollHeight} > client ${raw.overflow.clientWidth}x${raw.overflow.clientHeight})`,
        details: raw.overflow,
      });
    }

    if (childOverflow) {
      pushIssue('overflowOrClippingIssues', {
        code: 'CHILD_PARENT_OVERFLOW',
        severity: 'error',
        elementId: raw.id,
        role: raw.role,
        component: raw.component,
        rect: raw.frame,
        message: `Element "${raw.id}" overflows parent "${childOverflow.parentId}" by ${childOverflow.protrusionPx}px`,
        details: childOverflow,
      });
    }

    if (contrastRatio !== null && contrastRatio < contrastThreshold) {
      pushIssue('wcagContrastIssues', {
        code: 'WCAG_LOW_CONTRAST',
        severity: 'error',
        elementId: raw.id,
        role: raw.role,
        component: raw.component,
        rect: raw.frame,
        message: `Element "${raw.id}" contrast ratio ${contrastRatio}:1 is below WCAG AA ${contrastThreshold}:1 (fg ${textHex} on bg ${effectiveBgHex})`,
        details: { contrastRatio, threshold: contrastThreshold, fg: textHex, bg: effectiveBgHex, isLargeText },
      });
    }

    if (touchTarget) {
      const floor = isMobile ? tol.minTouchMobile : tol.minTouchDesktop;
      if (touchTarget.width < floor || touchTarget.height < floor) {
        pushIssue('touchTargetIssues', {
          code: 'TOUCH_TARGET_TOO_SMALL',
          severity: isMobile ? 'error' : 'warning',
          elementId: raw.id,
          role: raw.role,
          component: raw.component,
          rect: raw.frame,
          message: `Interactive ${raw.role} "${raw.id}" is ${touchTarget.width}x${touchTarget.height}px (minimum ${floor}px)`,
          details: { ...touchTarget, floor, isMobile },
        });
      }
    }

    if (fontFallbackDetected) {
      pushIssue('fontFallbackIssues', {
        code: 'FONT_FALLBACK_DETECTED',
        severity: 'warning',
        elementId: raw.id,
        role: raw.role,
        component: raw.component,
        rect: raw.frame,
        message: `Element "${raw.id}" declared "${declaredPrimary}" but actually rendered "${primaryRenderedFont}"`,
        details: { declaredPrimary, renderedFonts },
      });
    }
  }

  // Sibling group analysis: horizontal row height uniformity, baseline alignment, gaps & overlaps
  const childrenByParent = new Map();
  for (const el of rawSweep.elements || []) {
    if (!el.parent || el.id === 'window') continue;
    let list = childrenByParent.get(el.parent);
    if (!list) {
      list = [];
      childrenByParent.set(el.parent, list);
    }
    list.push(el);
  }

  const siblingGroups = [];
  for (const [parentId, kids] of childrenByParent.entries()) {
    if (kids.length < 2) continue;

    // Group siblings sharing a horizontal row (|top_a - top_b| <= 10px)
    const rows = [];
    for (const kid of kids) {
      let row = rows.find((r) => Math.abs(r.top - kid.frame.y) <= 10);
      if (!row) {
        row = { top: kid.frame.y, items: [] };
        rows.push(row);
      }
      row.items.push(kid);
    }

    for (const row of rows) {
      if (row.items.length < 2) continue;
      row.items.sort((a, b) => a.frame.x - b.frame.x);

      const heights = row.items.map((k) => k.frame.h);
      const cys = row.items.map((k) => k.frame.y + k.frame.h / 2);
      const heightSpread = round2(Math.max(...heights) - Math.min(...heights));
      const verticalCenterSpread = round2(Math.max(...cys) - Math.min(...cys));

      const gaps = [];
      const overlaps = [];
      for (let i = 0; i < row.items.length - 1; i++) {
        const a = row.items[i];
        const b = row.items[i + 1];
        const gap = round2(b.frame.x - (a.frame.x + a.frame.w));
        if (gap < -1) {
          overlaps.push({ leftId: a.id, rightId: b.id, overlapPx: round2(-gap) });
        } else {
          gaps.push({ leftId: a.id, rightId: b.id, gapPx: Math.max(0, gap) });
        }
      }

      const roles = [...new Set(row.items.map((k) => k.role))];
      const uniformRole = roles.length === 1 ? roles[0] : null;
      const groupInfo = {
        parentId,
        uniformRole,
        itemIds: row.items.map((k) => k.id),
        heights,
        heightSpread,
        verticalCenterSpread,
        gaps,
        overlaps,
      };
      siblingGroups.push(groupInfo);

      // Flag mismatched sibling button or card heights within the same row
      if (
        (uniformRole === 'button' || row.items.every((k) => k.component === 'card')) &&
        heightSpread > tol.siblingHeight
      ) {
        const parentEl = byId.get(parentId);
        pushIssue('siblingHeightMismatches', {
          code: 'SIBLING_HEIGHT_MISMATCH',
          severity: 'error',
          elementId: parentId,
          role: parentEl?.role || 'group',
          component: parentEl?.component || null,
          rect: parentEl?.frame || row.items[0].frame,
          message: `Sibling ${uniformRole || 'card'}s in "${parentId}" have uneven heights [${heights.join(', ')}]px (spread ${heightSpread}px > ${tol.siblingHeight}px)`,
          details: groupInfo,
        });
      }
    }
  }

  // Construct Plan-1B Measurement JSON
  const measurement = {
    screen,
    variant,
    ...(!strictPlan1B && capturedAt ? { captured_at: capturedAt } : {}),
    ...(!strictPlan1B ? {
      color_space: 'srgb',
      viewport: { width: vp.width, height: vp.height },
      device_scale: vp.devicePixelRatio || 1,
      driver: 'web-cdp',
    } : {}),
    elements: planElements,
    evidence: Array.isArray(evidence) ? evidence : [],
    ...(!strictPlan1B && signals ? { signals } : {}),
  };

  return {
    measurement,
    extended: {
      url: rawSweep.url || null,
      title: rawSweep.title || null,
      viewport: vp,
      documentFonts: rawSweep.documentFonts || [],
      platformFonts,
      elements: extendedElements,
      siblingGroups,
    },
    craftChecks,
  };
}

/**
 * Strip optional v2 fields (`captured_at`, `signals`, `color_space`, `viewport`,
 * `device_scale`, `driver`, `interactive`, `background`) to produce a strict Plan-1B v1 Measurement JSON.
 */
export function toStrictPlan1BMeasurement(measurement) {
  const CORE_PROPS = new Set([
    'text_colour',
    'fill',
    'border_colour',
    'font_size',
    'font_weight',
    'font_family',
    'corner_radius',
    'border_width',
    'padding_left',
    'padding_right',
    'padding_top',
    'padding_bottom',
  ]);
  const elements = (measurement.elements || []).map((el) => {
    const clean = {
      id: el.id,
      role: el.role,
      ...(el.component ? { component: el.component } : {}),
      ...(el.label ? { label: el.label } : {}),
      ...(el.parent ? { parent: el.parent } : {}),
      frame: el.frame,
    };
    if (el.props) {
      const cleanProps = {};
      for (const [k, v] of Object.entries(el.props)) {
        if (CORE_PROPS.has(k) && v && typeof v === 'object') {
          cleanProps[k] = { value: v.value, how: v.how };
        }
      }
      if (Object.keys(cleanProps).length > 0) clean.props = cleanProps;
    }
    return clean;
  });
  const out = {
    screen: measurement.screen,
    variant: measurement.variant,
    elements,
    evidence: measurement.evidence,
  };
  if (measurement.blocked) out.blocked = measurement.blocked;
  return out;
}
