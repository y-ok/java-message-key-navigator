/**
 * Decodes the contents of an escaped JVM string literal for key lookup and insertion.
 *
 * @param raw Literal contents excluding the surrounding quotes.
 */
export function decodeString(raw: string): string {
  if (!raw.includes("\\")) {
    return raw;
  }
  return raw.replace(
    /\\(?:u+([\da-fA-F]{4})|([0-3][0-7]{2}|[0-7]{1,2})|(.))/g,
    (_, unicode, octal, ch: string) => {
      if (unicode) {
        return String.fromCharCode(parseInt(unicode, 16));
      }
      if (octal) {
        return String.fromCharCode(parseInt(octal, 8));
      }
      const escapes: Record<string, string> = {
        n: "\n",
        r: "\r",
        t: "\t",
        b: "\b",
        f: "\f",
        s: " ",
      };
      return escapes[ch] ?? ch;
    },
  );
}

/**
 * Keeps integer addition separate from concatenation in key expressions.
 *
 * @param left Left operand, if resolved.
 * @param right Right operand, if resolved.
 */
export function addConstants(
  left: string | bigint | undefined,
  right: string | bigint | undefined,
) {
  if (left === undefined || right === undefined) {
    return;
  }
  return typeof left === "bigint" && typeof right === "bigint"
    ? left + right
    : String(left) + String(right);
}

/**
 * Selects only arguments rendered as strings by a Java Formatter pattern.
 * Explicit indices and reuse do not advance the implicit argument index.
 * Escaped percent signs and platform line breaks consume no arguments.
 *
 * @param format Decoded format string.
 * @param values Expressions following the pattern.
 */
export function stringArguments<T>(format: string, values: T[]): T[] {
  const selected = new Set<T>();
  const token = /%(?:(\d+)\$)?([-#+ 0,(<]*)\d*(?:\.\d+)?([tT]?[a-zA-Z]|%)/g;
  let next = 0;
  let previous = -1;
  for (const [, index, flags, conversion] of format.matchAll(token)) {
    if (conversion === "%" || conversion === "n") {
      continue;
    }
    if (!flags.includes("<")) {
      previous = index ? Number(index) - 1 : next++;
    }
    if (/^[sS]$/.test(conversion) && values[previous]) {
      selected.add(values[previous]);
    }
  }
  return [...selected];
}
