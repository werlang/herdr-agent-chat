// Row keys are ordinals by type (`assistant#12`: the twelfth reply in the
// history), so loading older turns renumbers every row after them. The frozen
// reading window holds copies of rows: after older rows are prepended, its
// rows must take the keys they now have in the history, or two rows share a
// key and measured heights, expanded rows and the sticky prompt mix them up.

/**
 * The new key of each frozen row once `added` rows are prepended before it:
 * its ordinal grows by the number of added rows of its type.
 * @param {Array<{type: string, ekey?: string}>} frozen
 * @param {Array<{type: string}>} added
 * @returns {Map<string, string>} old ekey → new ekey (rows whose key does not change are left out)
 */
export function shiftedEkeys(frozen, added) {
  const counts = new Map();
  for (const b of added) counts.set(b?.type, (counts.get(b?.type) || 0) + 1);
  const rename = new Map();
  for (const b of frozen) {
    const m = /^(.*)#(\d+)$/.exec(b?.ekey || "");
    const shift = counts.get(b?.type) || 0;
    if (m && shift > 0) rename.set(b.ekey, `${m[1]}#${Number(m[2]) + shift}`);
  }
  return rename;
}

/**
 * Applies `shiftedEkeys` to the rows themselves: `ekey`, and the `key` that
 * starts with it.
 * @param {Array<{ekey?: string, key?: string}>} rows changed in place
 * @param {Map<string, string>} rename
 */
export function renameRows(rows, rename) {
  for (const b of rows) {
    const next = rename.get(b.ekey);
    if (!next) continue;
    if (typeof b.key === "string" && b.key.startsWith(`${b.ekey}:`)) b.key = next + b.key.slice(b.ekey.length);
    b.ekey = next;
  }
}

/**
 * State keyed by row key, after a rename: renamed rows keep their entries
 * under the new key, other row keys are dropped (they now name other rows),
 * and keys that are not row keys (no `#n`) stay.
 * @template V
 * @param {Map<string, V>} map
 * @param {Map<string, string>} rename
 * @param {Set<string>} frozenKeys the frozen rows' keys before the rename
 * @returns {Map<string, V>}
 */
export function remapByEkey(map, rename, frozenKeys) {
  const out = new Map();
  for (const [k, v] of map) {
    if (frozenKeys.has(k)) out.set(rename.get(k) ?? k, v);
    else if (!/#\d+$/.test(k)) out.set(k, v);
  }
  return out;
}
