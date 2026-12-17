// Routing hints inside PromQL.
//
// Downstream servers do not know the synthetic source label, so a query like
//   rate(http_requests_total{source="prod-tw", code="500"}[5m])
// would match nothing there. We lift every matcher on the source label out of
// the query, use it to decide which endpoints receive the query, and send the
// rest of the query unchanged:
//   rate(http_requests_total{code="500"}[5m])  ->  only to "prod-tw"
//
// This is a small lexer, not a full PromQL parser: it understands string
// literals, comments and {...} matcher lists, which is all that is needed.

const IDENT_CHAR = /[a-zA-Z0-9_:]/;
const MATCHER_RE = /^\s*([a-zA-Z_][a-zA-Z0-9_]*|"(?:[^"\\]|\\.)*")\s*(=~|!~|!=|=)\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)\s*$/s;

function unquote(lit) {
  const q = lit[0];
  const body = lit.slice(1, -1);
  if (q === '`') return body;
  if (q === "'") return JSON.parse('"' + body.replace(/\\'/g, "'").replace(/"/g, '\\"') + '"');
  return JSON.parse(lit);
}

/** Scan to the end of a string literal starting at i; returns index after the closing quote. */
function skipString(s, i) {
  const q = s[i];
  let j = i + 1;
  while (j < s.length) {
    if (s[j] === '\\' && q !== '`') { j += 2; continue; }
    if (s[j] === q) return j + 1;
    j++;
  }
  return s.length;
}

/** Split matcher list content on top-level commas. Returns [{text}] pieces. */
function splitMatchers(body) {
  const parts = [];
  let start = 0;
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '"' || c === "'" || c === '`') { i = skipString(body, i); continue; }
    if (c === ',') { parts.push(body.slice(start, i)); start = i + 1; }
    i++;
  }
  parts.push(body.slice(start));
  return parts;
}

/**
 * Remove matchers on `label` from all selectors in `query`.
 * Returns { query, selectors } where selectors is an array (one per selector that
 * had source matchers) of arrays of { op, value }.
 */
export function extractSourceMatchers(query, label) {
  if (!query || !query.includes(label)) return { query, selectors: [] };
  let out = '';
  let i = 0;
  const selectors = [];
  while (i < query.length) {
    const c = query[i];
    if (c === '"' || c === "'" || c === '`') {
      const j = skipString(query, i);
      out += query.slice(i, j);
      i = j;
      continue;
    }
    if (c === '#') {
      const j = query.indexOf('\n', i);
      const end = j < 0 ? query.length : j;
      out += query.slice(i, end);
      i = end;
      continue;
    }
    if (c === '{') {
      // Find the matching close brace, honouring strings.
      let j = i + 1;
      while (j < query.length && query[j] !== '}') {
        const cj = query[j];
        j = cj === '"' || cj === "'" || cj === '`' ? skipString(query, j) : j + 1;
      }
      const body = query.slice(i + 1, j);
      const kept = [];
      const found = [];
      for (const part of splitMatchers(body)) {
        const m = MATCHER_RE.exec(part);
        if (m) {
          const name = m[1].startsWith('"') ? unquote(m[1]) : m[1];
          if (name === label) {
            try { found.push({ op: m[2], value: unquote(m[3]) }); continue; } catch { /* keep as is */ }
          }
        }
        if (part.trim() !== '' || kept.length) kept.push(part);
      }
      if (found.length) {
        selectors.push(found);
        let inner = kept.map((p) => p.trim()).filter(Boolean).join(', ');
        // `{}` with no metric name in front is not valid PromQL; keep it selecting everything.
        const before = out.replace(/\s+$/, '');
        const hasName = before.length > 0 && IDENT_CHAR.test(before[before.length - 1]) && !/\b(by|without|on|ignoring|group_left|group_right|offset|bool)$/.test(before);
        if (!inner && !hasName) inner = '__name__=~".+"';
        out += '{' + inner + '}';
      } else {
        out += query.slice(i, j + 1);
      }
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return { query: out, selectors };
}

function matches(op, value, name) {
  switch (op) {
    case '=': return name === value;
    case '!=': return name !== value;
    case '=~': return safeRegex(value).test(name);
    case '!~': return !safeRegex(value).test(name);
    default: return true;
  }
}

const reCache = new Map();
function safeRegex(src) {
  let re = reCache.get(src);
  if (!re) {
    try { re = new RegExp(`^(?:${src})$`); } catch { re = /(?!)/; }
    if (reCache.size > 500) reCache.clear();
    reCache.set(src, re);
  }
  return re;
}

/**
 * Given the selectors found by extractSourceMatchers, decide whether an endpoint
 * name should receive the query. No selectors means no restriction.
 * With several selectors, the endpoint is used if any selector accepts it.
 */
export function endpointMatches(selectors, name) {
  if (!selectors.length) return true;
  return selectors.some((ms) => ms.every((m) => matches(m.op, m.value, name)));
}
