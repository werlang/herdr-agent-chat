/**
 * Pure helpers for the model & effort control.
 *
 * The slider speaks percent (0-100) while efforts are discrete stops on it,
 * so the two conversions live here where they can be tested without a host.
 */

/** Keeps a number inside a range. */
export function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * The effort stop under a slider value.
 * @param {number} value slider value, 0-100
 * @param {number} count number of effort stops
 * @returns {number} stop index, or -1 when there are no stops
 */
export function effortIndexFromSlider(value, count) {
  if (!Number.isFinite(count) || count <= 0) return -1;
  if (count === 1) return 0;
  const ratio = clampNumber(Number(value) || 0, 0, 100) / 100;
  return Math.round(ratio * (count - 1));
}

/**
 * Where an effort stop sits on the slider.
 * @param {number} index stop index
 * @param {number} count number of effort stops
 * @returns {number} slider value, 0-100
 */
export function sliderValueForEffort(index, count) {
  if (!Number.isFinite(count) || count <= 1) return 0;
  return (clampNumber(Number(index) || 0, 0, count - 1) / (count - 1)) * 100;
}

/**
 * The stop a known effort id sits on: an exact match first, then the default
 * alias for an unknown effort, then medium, then the middle of the scale.
 * @param {string[]} ids effort ids, low to high
 * @param {string|null} effortId
 * @returns {number} stop index, or -1 when there are no ids
 */
export function resolveEffortIndex(ids, effortId) {
  if (!Array.isArray(ids) || ids.length === 0) return -1;
  const want = String(effortId || "").toLowerCase();
  const exact = ids.findIndex((id) => String(id).toLowerCase() === want);
  if (exact >= 0) return exact;
  const alias = ids.findIndex((id) => /^(default|auto)$/i.test(String(id)));
  if (alias >= 0 && !want) return alias;
  const medium = ids.findIndex((id) => String(id).toLowerCase() === "medium");
  if (medium >= 0) return medium;
  return Math.floor((ids.length - 1) / 2);
}
