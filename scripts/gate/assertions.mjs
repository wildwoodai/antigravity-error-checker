import { OPS, CHANNELS } from './project.mjs';

const NOT_IN_CAPTURE = 'not in the capture';
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const json = (v) => JSON.stringify(v);

// Looks up the value an assertion points at in one capture.
// Returns { channel: bool, found: bool, value }. `channel` is false when the
// capture has no usable section for the channel at all.
function lookup(capture, a) {
  const section = isObject(capture) ? capture[a.channel] : undefined;
  if (a.channel === 'log') {
    if (!Array.isArray(section)) return { channel: false, found: false };
    return { channel: true, found: true, value: section.join('\n') };
  }
  if (!isObject(section)) return { channel: false, found: false };
  const target = Object.hasOwn(section, a.target) ? section[a.target] : undefined;
  if (!isObject(target) || !Object.hasOwn(target, a.property)) return { channel: true, found: false };
  const value = target[a.property];
  return value === undefined ? { channel: true, found: false } : { channel: true, found: true, value };
}

function describe(a) {
  const op = a && a.op;
  const subject = a && a.channel === 'log' ? 'log' : a && a.property;
  const value = a && a.value !== undefined ? ` ${json(a.value)}` : '';
  return `${subject} ${op}${value}`;
}

const OP_WORDS = {
  equals: (v) => `is ${v}`, not_equals: (v) => `is not ${v}`, contains: (v) => `contains ${v}`,
  matches: (v) => `matches the pattern ${v}`, gte: (v) => `is at least ${v}`, lte: (v) => `is at most ${v}`,
  changed: () => 'changes', increased: () => 'goes up', exists: () => 'is there', absent: () => 'is not there',
};

/** One assertion in words, for the review page: `<target> <property> <words>`, or `the log <words>`. */
export function assertionWords(a) {
  const words = (OP_WORDS[a.op] ?? (() => a.op))(json(a.value));
  return a.channel === 'log' ? `the log ${words}` : `${a.target} ${a.property} ${words}`;
}

// Decides one assertion against a capture. ok is true, false, or null (cannot tell).
export function evaluateAssertion(a, obs) {
  const expected = describe(a);
  if (!isObject(a) || !OPS.includes(a.op) || !CHANNELS.includes(a.channel)) {
    return { ok: null, expected, actual: NOT_IN_CAPTURE };
  }
  const o = isObject(obs) ? obs : {};
  const after = lookup(o.after, a);
  const actual = after.found ? json(after.value) : NOT_IN_CAPTURE;
  const result = (ok) => ({ ok, expected, actual });

  if (!after.channel) return result(null);
  if (a.op === 'exists') return result(after.found);
  if (a.op === 'absent') return result(!after.found);
  if (!after.found) return result(null);

  const v = after.value;
  switch (a.op) {
    case 'equals':
    case 'not_equals': {
      if (a.value === undefined) return result(null);
      const same = json(v) === json(a.value);
      return result(a.op === 'equals' ? same : !same);
    }
    case 'contains':
      if (typeof v === 'string') return result(typeof a.value === 'string' ? v.includes(a.value) : null);
      if (Array.isArray(v)) return result(a.value === undefined ? null : v.some((e) => json(e) === json(a.value)));
      return result(null);
    case 'matches': {
      if (typeof a.value !== 'string') return result(null);
      let re;
      try { re = new RegExp(a.value); } catch { return result(null); }
      return result(re.test(String(v)));
    }
    case 'gte':
      return result(isNumber(v) && isNumber(a.value) ? v >= a.value : null);
    case 'lte':
      return result(isNumber(v) && isNumber(a.value) ? v <= a.value : null);
    case 'changed': {
      const before = lookup(o.before, a);
      return result(before.found ? json(before.value) !== json(v) : null);
    }
    case 'increased': {
      const before = lookup(o.before, a);
      return result(before.found && isNumber(before.value) && isNumber(v) ? v > before.value : null);
    }
    default:
      return result(null);
  }
}
