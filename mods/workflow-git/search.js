// Find and replace over the editor's text. Offsets are UTF-16 code units, as in selected_range().

// More is counted as "10000+": a pattern like `a*` matches at every position.
export const LIMIT = 10000;

const escape = (s) => s.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
// Letters of any script: \b knows only ASCII.
const WORD_U = "[\\p{L}\\p{N}_]", WORD = "[\\w\\u00C0-\\u024F\\u0370-\\u03FF\\u0400-\\u04FF]";

// The pattern for a query, { re } (null for an empty query) or { error }.
// A user's regex is tried in Unicode mode first, then as is: some valid patterns are errors in Unicode mode.
export function compile(query, { regex = false, caseSensitive = false, wholeWord = false } = {}) {
  if (!query) return { re: null };
  const source = regex ? query : escape(query), flags = "gm" + (caseSensitive ? "" : "i");
  const bounded = (word) => wholeWord ? `(?<!${word})(?:${source})(?!${word})` : source;
  try { return { re: new RegExp(bounded(WORD_U), flags + "u") }; } catch (first) {
    if (!regex) return { error: String(first?.message ?? first) };
    try { return { re: new RegExp(bounded(WORD), flags) }; } catch (e) { return { error: String(e?.message ?? e) }; }
  }
}

// Every match as { start, end }, the first `limit` of them; `more` when there are others.
export function findAll(text, re, limit = LIMIT) {
  const matches = [];
  if (!re) return { matches, more: false };
  re.lastIndex = 0;
  for (let m; (m = re.exec(text)); ) {
    if (matches.length === limit) return { matches, more: true };
    matches.push({ start: m.index, end: m.index + m[0].length });
    // An empty match would be found again at the same place; in Unicode mode don't split a surrogate pair.
    if (m[0] === "") re.lastIndex = m.index + (re.unicode && /[\uD800-\uDBFF]/.test(text[m.index] ?? "") ? 2 : 1);
  }
  return { matches, more: false };
}

// The match at or after a position, wrapping to the first: where a new query lands.
export function nearest(matches, pos) {
  if (!matches.length) return -1;
  const i = matches.findIndex((m) => m.start >= pos);
  return i >= 0 ? i : 0;
}

// The next or previous match from the selection, around the ends.
export function step(matches, sel, back = false) {
  if (!matches.length) return -1;
  if (back) {
    for (let i = matches.length - 1; i >= 0; i--) if (matches[i].start < sel.start) return i;
    return matches.length - 1;
  }
  const i = matches.findIndex((m) => m.start > sel.start || (m.start === sel.start && m.end > sel.end));
  return i >= 0 ? i : 0;
}

// Which match the selection is, or -1.
export const current = (matches, sel) => matches.findIndex((m) => m.start === sel.start && m.end === sel.end);

// The text that replaces the match at `start`: with a regex, $1, $<name>, $& and $$ work as in String.replace.
export function replacement(text, re, start, end, by, regex) {
  if (!regex) return by;
  const at = new RegExp(re.source, re.flags.replace("g", "") + "y");
  at.lastIndex = start;
  const out = text.replace(at, by);
  return out.slice(start, out.length - (text.length - end));
}

// The whole text with every match replaced, and how many there were.
export function replaceAll(text, re, by, regex) {
  const count = findAll(text, re, Infinity).matches.length;
  re.lastIndex = 0;
  return { text: text.replace(re, regex ? by : () => by), count };
}
