const MAX_KEYS = 96;

/**
 * Convert a value into a stable contract shape: top-level object keys and a
 * coarse type per key. It records no values, no string lengths, no array
 * lengths, no array items, and no nested object keys. Nested objects are
 * opaque because they can carry host configuration (the model object is the
 * obvious case), and null/undefined fields become "any" because optional
 * state can be absent on a fresh session.
 */
export function shape(value) {
  if (value === null || value === undefined) return "any";
  if (Array.isArray(value)) return { type: "array" };
  if (typeof value !== "object") return { type: typeof value };
  const keys = Object.keys(value).sort();
  const fields = {};
  for (const key of keys.slice(0, MAX_KEYS)) {
    fields[key] = fieldShape(value[key]);
  }
  return {
    type: "object",
    keys: keys.slice(0, MAX_KEYS),
    fields,
  };
}

function fieldShape(value) {
  if (value === null || value === undefined) return "any";
  if (Array.isArray(value)) return { type: "array" };
  if (typeof value === "object") return { type: "object" };
  return { type: typeof value };
}

export function stableStringify(value) {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, item[key]]),
      );
    }
    return item;
  });
}

export function sameShape(a, b) {
  return stableStringify(a) === stableStringify(b);
}
