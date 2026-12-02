// Concrete port list of a node from its catalog template (mirrors agent/src/catalog.js portsOf).
export function portsFor(cat, config = {}) {
  const spec = cat.portSpec;
  if (!spec) return cat.ports;
  if (spec.fixed) return spec.fixed.map((label, i) => ({ id: `p${i + 1}`, label }));
  const count = Math.max(spec.min, Math.min(spec.max, Number(config?.portCount) || spec.count));
  return Array.from({ length: count }, (_, i) => ({
    id: `p${i + 1}`,
    label: spec.label.replace('{n0}', String(i)).replace('{n}', String(i + 1)),
  }));
}

function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])
      ? deepMerge(base[k], v) : v;
  }
  return out;
}

/** Node config with the template preset filled in under it (what the agent will run). */
export function withTemplate(cat, config = {}) {
  return deepMerge(structuredClone(cat?.defaults || {}), config || {});
}
