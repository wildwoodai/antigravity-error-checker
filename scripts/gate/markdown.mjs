/**
 * Text from a project file, an observation, the owner's decisions or a command option, made safe to print on a
 * page a Markdown viewer reads: every `<` becomes `\<` (a viewer drops `<word>` as a tag), with the backslashes
 * right before it doubled so the viewer shows them as written, and a line break, with the spaces around it,
 * becomes one space (a line break ends a list item and can start a heading). Kept for Plan 1A report compatibility.
 */
export function plain(text) {
  return String(text)
    .replace(/[ \t]*(?:\r\n|\r|\n)[ \t]*/g, ' ')
    .replace(/(\\*)</g, (_all, slashes) => `${slashes}${slashes}\\<`);
}

const RAW_TAG = Symbol('mqa.markdown.raw');

function oneLine(value) {
  return String(value).replace(/[ \t]*(?:\r\n|\r|\n)[ \t]*/g, ' ').trim();
}

function escapeInline(value) {
  return oneLine(value)
    .replace(/[\\`*[\]<&~|]/g, '\\$&')
    .replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, '\\_');
}

function escapeLineStart(escaped) {
  if (/^#{1,6}(?:\s|$)/.test(escaped)) return escaped.replace(/^(#{1,6})(?=\s|$)/, '\\$1');
  if (escaped.startsWith('>')) return `\\${escaped}`;
  if (/^[-+](?:\s|$)/.test(escaped)) return escaped.replace(/^([-+])(?=\s|$)/, '\\$1');
  if (/^\d{1,9}[.)](?:\s|$)/.test(escaped)) return escaped.replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2');
  if (/^(?:=+|-+)$/.test(escaped)) return `\\${escaped}`;
  return escaped;
}

/**
 * Strict CommonMark/GFM escaper for untrusted project/app text so no character turns into formatting,
 * HTML tags, links, tables, headings, or list items in a Markdown viewer.
 */
export function escapeMdText(value) {
  return escapeLineStart(escapeInline(value));
}

/** Alias of `escapeMdText` matching Plan 1B Task 1's `text(value)` interface. */
export const text = escapeMdText;

/** Wrap one-line text in a Markdown code span safely even when the text itself contains backticks. */
export function code(value) {
  const s = oneLine(value);
  let longest = 0;
  for (const m of s.matchAll(/`+/g)) if (m[0].length > longest) longest = m[0].length;
  const fence = '`'.repeat(longest + 1);
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${s}${pad}${fence}`;
}

/** Mark gate-authored Markdown as raw so `md` leaves it unescaped. */
export function raw(markdown) {
  return { [RAW_TAG]: true, value: String(markdown) };
}

const LINE_START_PREFIX = /^\s*(?:(?:#{1,6}\s+)|(?:[-+*]\s+)|(?:\d{1,9}[.)]\s+)|(?:>\s*))*$/;

/**
 * Tagged template literal: every interpolated value is escaped (inline rules always, plus line-start rules
 * when the value starts a line or follows only list/heading/quote markers). Gate-authored Markdown passes via `raw()`.
 */
export function md(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v && typeof v === 'object' && v[RAW_TAG]) {
      out += v.value;
    } else {
      const lastNl = out.lastIndexOf('\n');
      const linePrefix = lastNl === -1 ? out : out.slice(lastNl + 1);
      const inline = escapeInline(v);
      out += LINE_START_PREFIX.test(linePrefix) ? escapeLineStart(inline) : inline;
    }
    out += strings[i + 1];
  }
  return out;
}

/** Human-readable formatting for gate keys: `case::clip` -> `case / clip`, `rule@screen::variant` -> `rule on screen / variant`. */
export function shownKey(key) {
  const s = String(key);
  const design = /^([^@]+)@([^:]+)::(.+)$/.exec(s);
  if (design) return `${design[1]} on ${design[2]} / ${design[3]}`;
  if (s.includes('::')) return s.split('::').join(' / ');
  return s;
}
