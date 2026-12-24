import type { PropertyEntry } from "./entry";

export const propertyLineBreak = /\r\n?|\n/;

/**
 * Decodes one layer of Java properties escapes in a key or value.
 *
 * @param raw Text before escape processing.
 */
function decodeProperty(raw: string): string {
  if (!raw.includes("\\")) {
    return raw;
  }
  const escapes: Record<string, string> = {
    t: "\t",
    n: "\n",
    r: "\r",
    f: "\f",
  };
  return raw.replace(/\\(?:u([\da-fA-F]{4})|(.))/gs, (_, unicode, char) =>
    unicode
      ? String.fromCharCode(parseInt(unicode, 16))
      : (escapes[char] ?? char),
  );
}

// java.util.Properties skips only spaces, tabs and form feeds before keys
// and around separators. Whitespace after the value starts is significant.
export const propertyIndent = /^[ \t\f]+/;
const propertySeparator = /^[ \t\f]*(?:[:=][ \t\f]*)?/;

// Only an odd number of trailing backslashes continues a logical line.
export const continuation = /(?<!\\)(?:\\\\)*\\$/;

/**
 * Reads one file in source order. The last definition wins, while each
 * duplicate points back to the first definition in this file.
 *
 * @param lines Physical lines of a properties file.
 */
export function parseProperties(lines: string[]) {
  const entries = new Map<string, PropertyEntry>();
  const duplicates: PropertyEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = i;
    let text = lines[line].replace(propertyIndent, "");
    if (!text || /^[#!]/.test(text)) {
      continue;
    }
    const start = lines[line].length - text.length;

    while (continuation.test(text)) {
      text = text.slice(0, -1);
      if (i + 1 === lines.length) {
        break;
      }
      text += lines[++i].replace(propertyIndent, "");
    }
    // The first unescaped equals sign, colon or whitespace terminates a key.
    const [rawKey] = /^(?:\\.|[^\\=:\t\f ])*/s.exec(text)!;
    const key = decodeProperty(rawKey);
    const value = text.slice(rawKey.length).replace(propertySeparator, "");
    const firstLine = entries.get(key)?.firstLine ?? line;
    const entry = {
      key,
      value: decodeProperty(value),
      line,
      lastLine: i,
      start,
      firstLine,
      keyLength: rawKey.length,
      hasSeparator: rawKey.length < text.length,
    };
    if (firstLine !== line) {
      duplicates.push(entry);
    }
    entries.set(key, entry);
  }
  return { entries, duplicates };
}

/**
 * Keeps the properties file's existing separators, comments and line endings.
 *
 * @param raw File text before insertion.
 * @param allLines Physical lines to edit.
 * @param entries Effective property definitions.
 * @param key Decoded message key to insert.
 */
export function insertPropertyMessage(
  raw: string,
  allLines: string[],
  entries: Map<string, PropertyEntry>,
  key: string,
) {
  const eol = propertyLineBreak.exec(raw)?.[0] ?? "\n";
  // Preserve standalone lines without a separator when choosing where to insert.
  const sorted = [...entries.keys(), key].sort((a, b) => a.localeCompare(b));
  const next = entries.get(sorted[sorted.indexOf(key) + 1]);
  const line = next?.hasSeparator ? next.line : allLines.length;

  // Escape separators before inserting the key.
  const escapedKey = key
    .replace(/[\\:= \t\f]|^[#!]/g, "\\$&")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
  const entry = escapedKey + "=";
  const append = line === allLines.length;
  let offset = raw.length;
  if (!append) {
    offset = 0;
    for (let i = 0; i < line; i++) {
      offset += allLines[i].length;
      offset += raw.startsWith("\r\n", offset) ? 2 : 1;
    }
  }
  const addition = append ? eol + entry : entry + eol;
  const text = raw.slice(0, offset) + addition + raw.slice(offset);
  // A final continuation can swallow the new line even though the write succeeds.
  const lines = text.split(propertyLineBreak);
  const parsed = parseProperties(lines);
  const updated = parsed.entries;
  if (
    updated.get(key)?.value !== "" ||
    !Array.from(entries).every(
      ([name, old]) => updated.get(name)?.value === old.value,
    )
  ) {
    return;
  }
  return {
    text,
    offset,
    addition,
    line,
    escapedKey,
    snapshot: { lines, ...parsed, problem: undefined },
  };
}
