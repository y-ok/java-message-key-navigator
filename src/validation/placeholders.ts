/**
 * Reads Java MessageFormat argument indices, ignoring quoted braces.
 * Two adjacent apostrophes represent one literal apostrophe.
 *
 * @param value Decoded message pattern.
 */
export function placeholderIndices(value: string) {
  const indices = new Set<number>();
  let quoted = false;
  let depth = 0;
  const tokens =
    /''|'|(?<!\\)\{(?:(\d+)(?=\}|,\s*(?:number|date|time|choice)\s*[,}]))?|(?<!\\)\}/gi;
  for (const [token, index] of value.matchAll(tokens)) {
    if (token === "'") {
      quoted = !quoted;
    } else if (!quoted && token !== "''") {
      if (token === "}") {
        depth--;
      } else if (index) {
        indices.add(Number(index));
        depth++;
      } else {
        // An incomplete or unsupported format has no reliable argument count.
        return;
      }
    }
  }
  if (depth !== 0) {
    return;
  }
  return [...indices].sort((a, b) => a - b);
}

/**
 * Compares the inputs used by placeholder diagnostics. Cache the sorted
 * indices for this refresh only, since many sources can use the same text.
 * Missing and empty messages have separate handling in the validators.
 */
export function messageFormatComparison() {
  const formats = new Map<string, string>();
  const format = (value: string) => {
    let indices = formats.get(value);
    if (indices === undefined) {
      indices = placeholderIndices(value)?.join(",") ?? "invalid";
      formats.set(value, indices);
    }
    return indices;
  };
  return (before: string | undefined, after: string | undefined) =>
    !!before && !!after && format(before) === format(after);
}
