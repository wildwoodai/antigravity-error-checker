export const SIGNAL_KINDS = ['crashes', 'hangs', 'errors', 'console_errors', 'http_errors', 'dialogs'];

const SINGULAR = { crashes: 'crash', hangs: 'hang', errors: 'error', console_errors: 'console_error',
  http_errors: 'http_error', dialogs: 'dialog' };

// Turns the always-on signals into problem lines. A problem counts whenever its
// kind is a list, even if other kinds are missing. `collected` is true only when
// every one of the six kinds is an array.
export function signalProblems(signals) {
  if (signals === null || typeof signals !== 'object' || Array.isArray(signals)) return { collected: false, problems: [] };
  const problems = [];
  for (const kind of SIGNAL_KINDS) {
    if (!Array.isArray(signals[kind])) continue;
    for (const item of signals[kind]) problems.push(`${SINGULAR[kind]}: ${typeof item === 'string' ? item : JSON.stringify(item)}`);
  }
  return { collected: SIGNAL_KINDS.every((k) => Array.isArray(signals[k])), problems };
}
