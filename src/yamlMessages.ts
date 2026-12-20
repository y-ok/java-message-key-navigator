import type { YAMLMap } from "yaml";
import type { PropertyEntry } from "./utils";

type Group = {
  indent: number;
  end: number;
  children: { name: string; line: number }[];
  quote?: string;
};

type YamlIndex = {
  entries: Map<string, PropertyEntry>;
  duplicates: PropertyEntry[];
  problem?: { line: number; start: number; message: string };
  groups: Map<string, Group>;
  occupied: Set<string>;
  step: number;
};

const cache = new Map<string, { text: string; index: YamlIndex }>();

/**
 * Identifies YAML independently of the editor's language mode.
 *
 * @param filePath Path of the candidate message file.
 */
export function isYamlFile(filePath: string) {
  return /\.ya?ml$/i.test(filePath);
}

/**
 * Releases snapshots of files removed from the workspace selection.
 *
 * @param selected Files matched by the current patterns.
 */
export function pruneYamlCache(selected: ReadonlySet<string>) {
  for (const path of cache.keys()) {
    if (!selected.has(path)) {
      cache.delete(path);
    }
  }
}

/**
 * Reuses the parsed snapshot across diagnostics, navigation and editor events.
 *
 * @param path Absolute file path.
 * @param text Current contents, including original line endings.
 */
export function yamlMessages(path: string, text: string) {
  const previous = cache.get(path);
  if (previous?.text === text) {
    return previous.index;
  }
  const index = parseYaml(text);
  cache.set(path, { text, index });
  return index;
}

/**
 * Indexes scalar strings without expanding aliases or converting mappings
 * into JS objects. Source offsets refer to the original UTF-16 text.
 *
 * @param text Contents of a single YAML document.
 */
function parseYaml(text: string): YamlIndex {
  // Properties-only workspaces never load the YAML parser.
  const { parseDocument, LineCounter, isMap, isScalar } =
    require("yaml") as typeof import("yaml");
  const counter = new LineCounter();
  const document = parseDocument(text, {
    lineCounter: counter,
    uniqueKeys: false,
    prettyErrors: false,
  });
  const index: YamlIndex = {
    entries: new Map(),
    duplicates: [],
    occupied: new Set(),
    groups: new Map(),
    step: 2,
  };
  const error = document.errors[0];
  if (error) {
    const { line, col } = counter.linePos(error.pos[0]);
    index.problem = {
      line: line - 1,
      start: col - 1,
      message:
        error.code === "MULTIPLE_DOCS"
          ? "Multiple YAML documents are not supported."
          : error.message,
    };
    return index;
  }
  const root = document.contents;
  if (!root || (isScalar(root) && root.source === "" && root.value === null)) {
    index.groups.set("", {
      indent: 0,
      end: text.split("\n").length,
      children: [],
    });
    return index;
  }

  const visit = (map: YAMLMap.Parsed, prefix: string, parentIndent: number) => {
    const indent = counter.linePos(map.range[0]).col - 1;
    const group: Group = {
      indent,
      end: counter.linePos(map.range[1] - 1).line,
      children: [],
    };
    if (!map.flow) {
      index.groups.set(prefix, group);
      if (prefix) {
        index.step = indent - parentIndent;
      }
    }
    for (const { key, value } of map.items) {
      if (!isScalar(key) || !key.source || key.anchor) {
        continue;
      }
      // Scalar.source preserves numeric segments such as 404 and 001.
      const name = key.source;
      const path = prefix + name;
      const [from, to] = key.range;
      const { line, col } = counter.linePos(from);
      group.children.push({ name, line: line - 1 });
      index.occupied.add(path);
      if (!value || value.anchor) {
        continue;
      }
      if (isMap(value)) {
        visit(value, path + ".", indent);
        continue;
      }
      // Deleting the last child leaves its parent in place. Reuse only
      // an implicit empty value, never an explicit null or a quoted string.
      if (
        isScalar(value) &&
        value.source === "" &&
        value.value === null &&
        !map.flow &&
        !value.tag
      ) {
        index.groups.set(path + ".", {
          indent: indent + index.step,
          end: line,
          children: [],
        });
      }
      if (!isScalar(value) || typeof value.value !== "string") {
        continue;
      }
      const previous = index.entries.get(path);
      const lastLine = counter.linePos(value.range[1] - 1).line - 1;
      const commentStart =
        value.comment &&
        lastLine === line - 1 &&
        value.range[1] < value.range[2]
          ? counter.linePos(text.indexOf("#", value.range[1])).col - 1
          : undefined;
      const entry: PropertyEntry = {
        key: path,
        value: value.value,
        line: line - 1,
        start: col - 1,
        firstLine: previous?.firstLine ?? line - 1,
        keyLength: to - from,
        lastLine,
        hasSeparator: true,
        commentStart,
        readOnly:
          !!map.flow ||
          !!previous ||
          col - 1 !== indent ||
          (!!value.comment && commentStart === undefined) ||
          !!value.commentBefore ||
          text.slice(from, to).includes("\n"),
      };
      if (previous) {
        index.duplicates.push(entry);
      }
      index.entries.set(path, entry);
      group.quote ??= value.type === "QUOTE_SINGLE" ? "''" : '""';
    }
  };
  if (isMap(root) && !root.anchor) {
    visit(root, "", 0);
  }
  return index;
}

/**
 * Emits plain keys only when their YAML type and spelling are unambiguous.
 *
 * @param name One key or a dotted key at the selected nesting level.
 */
function spellKey(name: string) {
  return /^[a-zA-Z_][\w.-]*$/.test(name) && !/^(true|false|null)$/i.test(name)
    ? name
    : JSON.stringify(name);
}

/**
 * Inserts into the deepest existing block mapping. Reparse before writing so
 * an unusual layout can never change a sibling's key or scalar value.
 *
 * @param text Unmodified file contents.
 * @param index Snapshot for these contents.
 * @param key Decoded Java message key.
 */
export function insertYamlMessage(text: string, index: YamlIndex, key: string) {
  if (!key || index.occupied.has(key) || index.duplicates.length) {
    return;
  }
  let prefix = "";
  for (let at = key.indexOf("."); at >= 0; at = key.indexOf(".", at + 1)) {
    const path = key.slice(0, at);
    if (index.occupied.has(path)) {
      prefix = path + ".";
    }
  }
  const group = index.groups.get(prefix);
  if (!group) {
    return;
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const suffix = key.slice(prefix.length);
  const flat = group.children.some(({ name }) => name.includes("."));
  const parts = flat ? [suffix] : suffix.split(".");
  const next = group.children.find(
    ({ name }) => name.localeCompare(parts[0]) > 0,
  );
  let at = next?.line ?? group.end;
  if (next) {
    const comment = " ".repeat(group.indent) + "#";
    while (at && lines[at - 1].startsWith(comment)) {
      at--;
    }
  } else if (at === lines.length && lines[at - 1] === "") {
    at--;
  }
  const added = parts.map(
    (part, i) =>
      " ".repeat(group.indent + i * index.step) + spellKey(part) + ":",
  );
  const value = added.length - 1;
  added[value] += " " + (group.quote ?? '""');
  // Insert at one offset so open editors can apply the same edit without
  // replacing the buffer or normalizing line endings elsewhere in the file.
  let offset = 0;
  let addition = added.join(eol);
  if (at === lines.length) {
    offset = text.length;
    addition = eol + addition;
  } else if (text) {
    for (let i = 0; i < at; i++) {
      offset = text.indexOf("\n", offset) + 1;
    }
    addition += eol;
  }
  const result = text.slice(0, offset) + addition + text.slice(offset);
  const updated = parseYaml(result);
  if (
    updated.entries.get(key)?.value !== "" ||
    !Array.from(index.entries).every(
      ([name, entry]) => updated.entries.get(name)?.value === entry.value,
    )
  ) {
    return;
  }
  return {
    text: result,
    offset,
    addition,
    line: at + value,
    character: added[value].length - 1,
  };
}
