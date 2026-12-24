import { parseProperties, propertyLineBreak } from "./properties";
import { isYamlFile, yamlMessages } from "./yamlMessages";

import type { MessageSnapshot } from "./entry";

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
