import { parseProperties, propertyLineBreak } from "./properties";
import { isYamlFile, yamlMessages } from "./yamlMessages";

import type { MessageSnapshot } from "./entry";

/**
 * Matches the text exposed by VS Code for a file with a UTF-8 signature.
 * Only the first code point can be the signature, even in a multi-line file.
 *
 * @param text Full message file contents.
 */
export function withoutBom(text: string) {
  return text.replace(/^\uFEFF/, "");
}

/**
 * Selects the parser by file name, keeping editor offsets and disk lookups
 * in the same coordinate system.
 *
 * @param filePath Absolute path of the selected message file.
 * @param text Current file contents.
 */
export function parseMessageFile(
  filePath: string,
  text: string,
): MessageSnapshot {
  if (isYamlFile(filePath)) {
    const { lines, entries, duplicates, problem } = yamlMessages(
      filePath,
      text,
    );
    return { lines, entries, duplicates, problem };
  }
  const lines = text.split(propertyLineBreak);
  return { lines, ...parseProperties(lines), problem: undefined };
}
