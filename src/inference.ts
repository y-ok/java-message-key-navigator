import { projectFlow } from "./projectFlow";
import { parseJava, type KeyLiteral } from "./javaAst";

/**
 * Matches standard Java console calls excluded from message key inference.
 */
const consoleMethod = /^(?:java\.lang\.)?System\.(?:out|err)\./;

/**
 * Identifies the constant and variable parts of a series of message keys.
 * For numbered codes the prefix identifies the series and the digit count
 * fixes its width. Dotted, dashed and underscored keys share a parent name.
 *
 * @param value Decoded Java string literal.
 */
function keySeries(value: string) {
  const code = /^([A-Za-z][A-Za-z_.-]*)(\d+)$/.exec(value);
  if (code) {
    const [, prefix, digits] = code;
    const width = "#".repeat(digits.length);
    return {
      family: /^[A-Z]+$/.test(prefix) ? width : prefix + width,
      variant: prefix,
    };
  }
  const path = /^([\w.-]+[._-])[a-zA-Z0-9]+$/.exec(value);
  return path && { family: path[1], variant: value };
}

/**
 * Learns key formats per method path, annotation attribute and individual
 * annotation. Only defined keys supply evidence. A matching numbered series
 * or two different examples in one family can identify a missing key.
 * Any other nonempty literal rules out the target as ambiguous.
 *
 * @param entries Method calls or named annotation attributes to inspect.
 * @param definedKeys Keys loaded from the configured properties files.
 */
function supportedTargets(
  entries: { target: string; key?: KeyLiteral; owner?: number }[],
  definedKeys: Set<string>,
): Set<string> {
  const targets = new Set<string>();
  let hasUnknown = false;
  for (const { target, key } of entries) {
    if (key?.value) {
      targets.add(target);
      hasUnknown ||= !definedKeys.has(key.value);
    }
  }
  // Only unresolved strings need comparison with other key formats.
  if (!hasUnknown) {
    return targets;
  }

  const examples = new Map<string, Set<string>>();
  const unknown = [];
  for (const { target, key, owner } of entries) {
    if (!key?.value) {
      continue;
    }
    const series = keySeries(key.value);
    const groups = [];
    if (series) {
      groups.push(target + ":" + series.family);
      if (owner !== undefined) {
        groups.push(owner + ":" + series.family);
      }
    }
    if (!definedKeys.has(key.value)) {
      unknown.push({ target, groups, series });
    } else if (series) {
      for (const group of groups) {
        const variants = examples.get(group) ?? new Set<string>();
        variants.add(series.variant);
        examples.set(group, variants);
      }
    }
  }

  // Check after collecting examples so a later definition works equally well.
  for (const { target, groups, series } of unknown) {
    const matches =
      series &&
      groups.some((group) => {
        const variants = examples.get(group);
        return variants && (variants.has(series.variant) || variants.size > 1);
      });
    if (!matches) {
      targets.delete(target);
    }
  }
  return targets;
}

/**
 * Infers method paths from consistent literal keys and excludes console output.
 * Callers check Spring calls individually when a path is ambiguous across scopes.
 *
 * @param source Java source text to inspect.
 * @param definedKeys Keys loaded from the configured properties files.
 */
export function inferMethodPatterns(
  source: string,
  definedKeys: Set<string>,
): string[] {
  const { calls } = parseJava(source);
  const ordinary = calls.filter(
    (call) => !call.spring && !consoleMethod.test(call.target),
  );
  const methods = supportedTargets(ordinary, definedKeys);
  if (ordinary.length === calls.length) {
    return [...methods];
  }
  const ordinaryPaths = new Set(ordinary.map((call) => call.target));
  for (const call of calls) {
    if (call.spring && !ordinaryPaths.has(call.target)) {
      methods.add(call.target);
    }
  }
  return [...methods];
}

/**
 * Infers message attributes by name and uses sibling keys only within the
 * same annotation occurrence.
 *
 * @param source Java source text to inspect.
 * @param definedKeys Keys loaded from the configured properties files.
 */
export function inferAnnotationTargets(
  source: string,
  definedKeys: Set<string>,
): Set<string> {
  return supportedTargets(parseJava(source).attributes, definedKeys);
}

/**
 * Escapes regular-expression metacharacters in a Java name.
 *
 * @param text Literal name to match.
 */
function escapePattern(text: string): string {
  return text.replace(/[.*+?^$}{()|[\]\\]/g, "\\$&");
}

/**
 * Builds a regular-expression source that captures the quoted value of a named
 * annotation attribute in the first group.
 *
 * @param target Annotation name and attribute in `Log#start` format.
 */
function annotationPattern(target: string): string {
  const [name, attribute] = target.split("#").map(escapePattern);
  const assignment = "[^)]*?\\b" + attribute + "\\s*=\\s*";
  const prefix = attribute === "value" ? "(?:" + assignment + ")?" : assignment;
  return "@(?:[\\w$]+\\.)*" + name + "\\s*\\(\\s*" + prefix + '"([^"]+)"';
}

/**
 * Checks whether the caret is inside a supported key by temporarily closing the
 * unfinished literal and argument list for parsing.
 *
 * @param lineUntilPosition Java source text up to the caret.
 * @param methodPatterns Method paths recognized in the document.
 * @param annotationTargets Recognized annotation and attribute pairs.
 * @param context Full document with the edited key cleared, including later declarations.
 * @param definedKeys Loaded keys for matching the typed prefix or a sibling attribute.
 */
export function matchesInferredCompletionContext(
  lineUntilPosition: string,
  methodPatterns: string[],
  annotationTargets: Set<string>,
  context?: string,
  definedKeys: ReadonlySet<string> = new Set(),
): boolean {
  const quote = Math.max(
    lineUntilPosition.lastIndexOf('"'),
    lineUntilPosition.lastIndexOf("'"),
  );
  if (quote < 0) {
    return false;
  }
  const closed = lineUntilPosition.slice(0, quote) + '"")';
  const source = context ?? closed;
  const document = parseJava(source);
  if (
    projectFlow.forSource(source)?.starts.has(quote + 1) ||
    (source.length === quote + 1 &&
      projectFlow.forSource(closed)?.starts.has(quote + 1))
  ) {
    return true;
  }
  const input = lineUntilPosition.slice(quote + 1).toLowerCase();
  const matchesPrefix = () => {
    if (!input) {
      return false;
    }
    for (const key of definedKeys) {
      if (key.toLowerCase().startsWith(input)) {
        return true;
      }
    }
    return false;
  };
  const call =
    document.calls.find((c) => c.key?.start === quote + 1) ??
    parseJava(closed).calls.find((c) => c.key?.start === quote + 1);
  if (call) {
    if (consoleMethod.test(call.target)) {
      return false;
    }
    if (call.spring || methodPatterns.includes(call.target)) {
      return true;
    }
    // An existing literal for this path ruled it out during inference.
    if (document.calls.some((c) => c.target === call.target && c.key?.value)) {
      return false;
    }
    const name = call.target.split(".").pop();
    return (
      name !== "getMessage" &&
      (methodPatterns.some((pattern) => pattern.split(".").pop() === name) ||
        matchesPrefix())
    );
  }
  // The full document may contain evidence after the cursor. Fall back to
  // the closed fragment only for an unfinished annotation.
  let attributes = document.attributes;
  let current = attributes.find((a) => a.key.start === quote + 1);
  if (!current) {
    attributes = parseJava(closed).attributes;
    current = attributes.find((a) => a.key.start === quote + 1);
  }
  if (!current) {
    return false;
  }
  if (annotationTargets.has(current.target)) {
    return true;
  }
  if (
    document.attributes.some((a) => a.target === current.target && a.key.value)
  ) {
    return false;
  }
  if (input) {
    return matchesPrefix();
  }
  return attributes.some(
    (a) => a.owner === current.owner && definedKeys.has(a.key.value),
  );
}

/**
 * Associates a message pattern with its method path or annotation attribute.
 */
export type MessagePattern = RegExp & { readonly target: string };

/**
 * Builds global regular expressions for inferred targets and the default
 * `messageSource.getMessage` method. Each expression carries its target for
 * lookup in the syntax tree.
 *
 * @param source Java source text to inspect.
 * @param definedKeys Keys loaded from the configured properties files.
 */
export function messagePatterns(
  source: string,
  definedKeys: Set<string>,
): MessagePattern[] {
  const methods = new Set(inferMethodPatterns(source, definedKeys));
  const fallback = "messageSource.getMessage";
  if (!parseJava(source).calls.some((call) => call.target === fallback)) {
    methods.add(fallback);
  }
  const targets = [...methods, ...inferAnnotationTargets(source, definedKeys)];
  return targets.map((target) => {
    const expression = target.includes("#")
      ? annotationPattern(target)
      : "(?:[\\w$]+\\.)?" +
        escapePattern(target) +
        "\\s*\\(\\s*['\"]([^'\"]+)['\"]";
    return Object.assign(new RegExp(expression, "g"), { target });
  });
}

/**
 * Yields literal keys from method calls and annotations. For unused-key
 * searches, include possible references even when another call to the same
 * method contains ordinary text. Console output never counts as a reference.
 *
 * @param source Java source text to inspect.
 * @param patterns Inferred targets for validation and navigation. Omit for a reference search.
 */
export function* messageKeys(
  source: string,
  patterns?: MessagePattern[],
): Generator<KeyLiteral> {
  const targets =
    patterns && new Set(patterns.map((pattern) => pattern.target));
  const { calls, attributes } = parseJava(source);
  const flow = projectFlow.forSource(source);
  for (const call of calls) {
    const match = flow?.calls.get(call);
    if (match) {
      for (const ref of match) {
        if (ref.key.value) {
          yield ref.key;
        }
      }
      continue;
    }
    const recognized = targets
      ? call.spring || targets.has(call.target)
      : !consoleMethod.test(call.target);
    if (call.key?.value && recognized) {
      yield call.key;
    }
  }
  for (const { target, key } of attributes) {
    if (
      key.value &&
      (!targets || targets.has(target) || flow?.starts.has(key.start))
    ) {
      yield key;
    }
  }
}

/**
 * Returns the first key at the cursor, including the position just after its
 * last character, or `undefined` when no key matches.
 *
 * @param source Java source text containing the cursor.
 * @param patterns Method and annotation patterns used to identify keys.
 * @param offset UTF-16 cursor offset in the Java source.
 */
export function messageKeyAt(
  source: string,
  patterns: MessagePattern[],
  offset: number,
): string | undefined {
  for (const key of messageKeys(source, patterns)) {
    if (offset >= key.start && offset <= key.end) {
      return key.value;
    }
  }
  return undefined;
}
