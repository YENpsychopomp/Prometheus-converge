// Merging Prometheus API responses from several endpoints into one.
// Every function receives `parts`: [{ ep, json }] for the endpoints that answered.

function withSource(labels, opts, ep) {
  if (!opts.inject) return labels;
  return { ...labels, [opts.label]: ep.name };
}

function seriesKey(labels) {
  return JSON.stringify(Object.keys(labels).sort().map((k) => [k, labels[k]]));
}

/** /api/v1/query and /api/v1/query_range */
export function mergeQuery(parts, opts, warnings) {
  const types = [...new Set(parts.map((p) => p.json.data?.resultType).filter(Boolean))];
  if (types.length > 1) warnings.push(`各端點回傳的結果型別不同（${types.join(', ')}），只保留 ${types[0]}`);
  const resultType = types[0] || 'vector';

  if (resultType === 'scalar' || resultType === 'string') {
    const used = parts.find((p) => p.json.data?.resultType === resultType);
    if (parts.length > 1) {
      warnings.push(`純量結果無法合併，顯示的是「${used.ep.name}」的值`);
    }
    return { resultType, result: used.json.data.result };
  }

  const result = [];
  const seen = opts.inject ? null : new Set();
  for (const p of parts) {
    if (p.json.data?.resultType !== resultType) continue;
    for (const s of p.json.data.result || []) {
      const metric = withSource(s.metric || {}, opts, p.ep);
      if (seen) {
        const k = seriesKey(metric);
        if (seen.has(k)) continue; // identical series from HA replicas: keep the first
        seen.add(k);
      }
      result.push({ ...s, metric });
    }
  }
  return { resultType, result };
}

/** /api/v1/series */
export function mergeSeries(parts, opts) {
  const out = [];
  const seen = new Set();
  for (const p of parts) {
    for (const s of p.json.data || []) {
      const labels = withSource(s, opts, p.ep);
      const k = seriesKey(labels);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(labels);
    }
  }
  return out;
}

/** /api/v1/labels and /api/v1/label/<name>/values */
export function mergeStrings(parts, extra = []) {
  const set = new Set(extra);
  for (const p of parts) for (const v of p.json.data || []) set.add(v);
  return [...set].sort();
}

/** /api/v1/metadata */
export function mergeMetadata(parts) {
  const out = {};
  for (const p of parts) {
    for (const [metric, entries] of Object.entries(p.json.data || {})) {
      const list = (out[metric] ||= []);
      for (const e of entries) {
        if (!list.some((x) => x.type === e.type && x.help === e.help && x.unit === e.unit)) list.push(e);
      }
    }
  }
  return out;
}

/** /api/v1/query_exemplars */
export function mergeExemplars(parts, opts) {
  const out = [];
  for (const p of parts) {
    for (const s of p.json.data || []) out.push({ ...s, seriesLabels: withSource(s.seriesLabels || {}, opts, p.ep) });
  }
  return out;
}

/** /api/v1/targets */
export function mergeTargets(parts, opts) {
  const out = { activeTargets: [], droppedTargets: [], droppedTargetCounts: {} };
  for (const p of parts) {
    const d = p.json.data || {};
    for (const t of d.activeTargets || []) out.activeTargets.push({ ...t, labels: withSource(t.labels || {}, opts, p.ep) });
    for (const t of d.droppedTargets || []) out.droppedTargets.push(t);
    for (const [k, v] of Object.entries(d.droppedTargetCounts || {})) {
      out.droppedTargetCounts[`${p.ep.name}/${k}`] = v;
    }
  }
  return out;
}

/** /api/v1/rules */
export function mergeRules(parts, opts) {
  const groups = [];
  for (const p of parts) {
    for (const g of p.json.data?.groups || []) {
      groups.push({
        ...g,
        file: `${p.ep.name}:${g.file || ''}`,
        rules: (g.rules || []).map((r) => ({
          ...r,
          labels: withSource(r.labels || {}, opts, p.ep),
          alerts: r.alerts?.map((a) => ({ ...a, labels: withSource(a.labels || {}, opts, p.ep) })),
        })),
      });
    }
  }
  return { groups };
}

/** /api/v1/alerts */
export function mergeAlerts(parts, opts) {
  const alerts = [];
  for (const p of parts) {
    for (const a of p.json.data?.alerts || []) alerts.push({ ...a, labels: withSource(a.labels || {}, opts, p.ep) });
  }
  return { alerts };
}

/** Lowest semantic version among strings like "2.53.1". */
export function minVersion(versions) {
  const parsed = versions
    .filter(Boolean)
    .map((v) => ({ v, n: String(v).replace(/^v/, '').split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0) }));
  if (!parsed.length) return null;
  parsed.sort((a, b) => a.n[0] - b.n[0] || a.n[1] - b.n[1] || a.n[2] - b.n[2]);
  return parsed[0].v;
}
