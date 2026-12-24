/**
 * MongoDB maps cannot hold a key that contains "." or starts with "$", and one such key makes the whole
 * lead fail to save. Form questions are free text ("budget_(approx._rs)"), so their names are cleaned first.
 */
export const safeFieldKey = (key) => String(key).replace(/\./g, '_').replace(/^\$+/, '') || 'question';

/** Copies an object with safe keys; two questions that end up with the same key both keep their answer. */
export const safeFields = (fields) => {
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    const base = safeFieldKey(key);
    let k = base;
    for (let n = 2; Object.hasOwn(out, k); n++) k = `${base}_${n}`;
    out[k] = value;
  }
  return out;
};
