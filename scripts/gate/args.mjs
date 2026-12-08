export function parseArgs(argv, { booleanFlags = [], rejectDuplicates = false } = {}) {
  const flags = Object.create(null);
  const positional = [];
  const boolSet = new Set(booleanFlags);
  let endOfFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!endOfFlags && tok === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && tok.startsWith('--')) {
      const name = tok.slice(2);
      if (rejectDuplicates && Object.prototype.hasOwnProperty.call(flags, name)) {
        throw new Error(`duplicate option --${name}`);
      }
      const next = argv[i + 1];
      if (!boolSet.has(name) && next !== undefined && !next.startsWith('--')) { flags[name] = next; i++; }
      else flags[name] = true;
    } else positional.push(tok);
  }
  return { positional, flags };
}

export function need(flags, ...names) {
  const missing = names.filter((n) => flags[n] === undefined || flags[n] === true);
  if (missing.length) throw new Error(`missing required option(s): ${missing.map((m) => '--' + m).join(', ')}`);
  const empty = names.find((n) => typeof flags[n] === 'string' && flags[n].trim() === '');
  if (empty) throw new Error(`--${empty} must not be empty`);
}

export function needPositiveInt(flags, name) {
  need(flags, name);
  const raw = String(flags[name]).trim();
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
    throw new Error(`--${name} must be a positive integer`);
  }
  return n;
}

export function only(flags, ...names) {
  for (const name of Object.keys(flags)) {
    if (!names.includes(name)) throw new Error(`unknown option --${name}`);
  }
}
