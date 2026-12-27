import { definitions } from "../definitions/DefinitionIndex";
import type { KeyLiteral, ResolvedCall } from "./model";
import { projectFlow } from "./ProjectFlow";
import {
  completesValidationMessage,
  interpolationKeys,
  standardConstraint,
  validationReference,
} from "./validationMessages";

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
 * @param calls Parsed calls from either supported language.
 * @param definedKeys Keys loaded from the configured properties files.
 */
function methodTargets(
  calls: readonly Pick<ResolvedCall, "key" | "target" | "spring">[],
  definedKeys: Set<string>,
): Set<string> {
  const ordinary = calls.filter(
    (call) => !call.spring && !consoleMethod.test(call.target),
  );
  const methods = supportedTargets(ordinary, definedKeys);
  if (ordinary.length === calls.length) {
    return methods;
  }
  const ordinaryPaths = new Set(ordinary.map((call) => call.target));
  for (const call of calls) {
    if (call.spring && !ordinaryPaths.has(call.target)) {
      methods.add(call.target);
    }
  }
  return methods;
}

/**
 * Supplies the method paths used for completion in an incomplete document.
 *
 * @param source Source text with the current literal cleared.
 * @param definedKeys Keys loaded from the selected message files.
 * @param path Source file path.
 */
export function inferMethodPatterns(
  source: string,
  definedKeys: Set<string>,
  path?: string,
): string[] {
  return [
    ...methodTargets(projectFlow.syntax(source, path).calls, definedKeys),
  ];
}

/**
 * Infers message attributes by name and uses sibling keys only within the
 * same annotation occurrence.
 *
 * @param source Java source text to inspect.
 * @param definedKeys Keys loaded from the configured properties files.
 * @param path Source file path.
 */
export function inferAnnotationTargets(
  source: string,
  definedKeys: Set<string>,
  path?: string,
): Set<string> {
  return supportedTargets(
    projectFlow.syntax(source, path).attributes,
    definedKeys,
  );
}

/**
 * Shares the source text and inferred targets between diagnostics for one
 * validation pass. Annotation targets use a separate Name#attribute syntax.
 *
 * @param text Source text being validated.
 * @param keys Key index for the current message definitions.
 * @param path Source file path.
 */
export function inferValidationTargets(
  text: string,
  keys: Set<string>,
  path: string,
) {
  const syntax = projectFlow.syntax(text, path);
  const targets = methodTargets(syntax.calls, keys);
  if (syntax.attributes.length) {
    for (const attribute of supportedTargets(syntax.attributes, keys)) {
      targets.add(attribute);
    }
  }
  return { text, keys, targets };
}

export type ValidationTargets = ReturnType<typeof inferValidationTargets>;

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
 * unfinished literal and argument list. Validation messages need braced edits.
 *
 * @param lineUntilPosition Java source text up to the caret.
 * @param methodPatterns Method paths recognized in the document.
 * @param annotationTargets Recognized annotation and attribute pairs.
 * @param context Full document with the edited key cleared, including later declarations.
 * @param path Source file path.
 * @param definedKeys Loaded keys for matching the typed prefix or a sibling attribute.
 * @param quote Last opening delimiter character when the caller has identified the literal.
 */
export function matchesInferredCompletionContext(
  lineUntilPosition: string,
  methodPatterns: string[],
  annotationTargets: Set<string>,
  context?: string,
  definedKeys: ReadonlySet<string> = new Set(),
  path?: string,
  quote = Math.max(
    lineUntilPosition.lastIndexOf('"'),
    lineUntilPosition.lastIndexOf("'"),
  ),
): boolean | "validation" {
  if (quote < 0) {
    return false;
  }
  const delimiter =
    lineUntilPosition.slice(0, quote + 1).endsWith('"""') &&
    path?.endsWith(".kt")
      ? '"""'
      : '"';
  const closed = lineUntilPosition.slice(0, quote) + '"' + delimiter + ")";
  const source = context ?? closed;
  const document = projectFlow.syntax(source, path);
  if (
    projectFlow.forSource(source, path)?.starts.has(quote + 1) ||
    (source.length === quote + 1 &&
      projectFlow.forSource(closed, path)?.starts.has(quote + 1))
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
    projectFlow
      .syntax(closed, path)
      .calls.find((c) => c.key?.start === quote + 1);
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
    attributes = projectFlow.syntax(closed, path).attributes;
    current = attributes.find((a) => a.key.start === quote + 1);
  }
  if (!current) {
    return false;
  }
  if (completesValidationMessage(current, input, definedKeys)) {
    return "validation";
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
 * @param path Source file path.
 */
export function messagePatterns(
  source: string,
  definedKeys: Set<string>,
  path?: string,
): MessagePattern[] {
  const { calls, attributes } = projectFlow.syntax(source, path);
  const methods = methodTargets(calls, definedKeys);
  const fallback = "messageSource.getMessage";
  if (!calls.some((call) => call.target === fallback)) {
    methods.add(fallback);
  }
  const targets = [...methods, ...supportedTargets(attributes, definedKeys)];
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
 * @param path Source file path.
 * @param patterns Inferred targets for validation and navigation. Omit for a reference search.
 * @param syntax Parsed document shared with the implicit reference scan.
 * @param navigation Allow individual lookup candidates without inferring a diagnostic rule.
 */
export function* messageKeys(
  source: string,
  patterns?: MessagePattern[] | ReadonlySet<string>,
  path?: string,
  syntax = projectFlow.syntax(source, path),
  navigation = false,
): Generator<KeyLiteral & { allowMissing?: boolean; ambiguous?: boolean }> {
  const targets = Array.isArray(patterns)
    ? new Set(patterns.map((pattern) => pattern.target))
    : patterns;
  const { calls, attributes } = syntax;
  const flow = projectFlow.forSource(source, path, syntax);
  if (flow?.creations) {
    for (const { key, count } of flow.creations) {
      if (
        key.value &&
        (!targets ||
          count !== undefined ||
          (navigation && definitions.has(key.value)))
      ) {
        yield key;
      }
    }
  }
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
    if (!call.key?.value) {
      continue;
    }
    // A factory can return a MessageSource of unknown static type. A second
    // key family must not hide a lookup with an explicit argument array.
    if (
      recognized ||
      (navigation &&
        call.target.endsWith(".getMessage") &&
        "args" in call &&
        call.node.firstChild!.name === "MethodInvocation" &&
        (call.args.length === 3 || call.args.length === 4) &&
        call.args[1].getChild("ArrayInitializer") &&
        !call.args[1].getChild("PrimitiveType"))
    ) {
      yield call.key;
    }
  }
  for (const attribute of attributes) {
    const { target, key } = attribute;
    const validation = validationReference(attribute, source);
    if (
      validation &&
      !(targets && validation.ambiguous && definitions.has(key.value))
    ) {
      yield validation;
      continue;
    }
    if (target.endsWith("#message") && attribute.constraint !== false) {
      const standard = standardConstraint.test(attribute.name);
      // A composite message consumes keys but has no single destination.
      if (
        !targets &&
        (standard || attribute.constraint) &&
        key.value.includes("{")
      ) {
        for (const value of interpolationKeys(key.value)) {
          yield { ...key, value, allowMissing: true };
        }
      }
      if (standard) {
        continue;
      }
    }
    if (
      key.value &&
      (!targets || targets.has(target) || flow?.starts.has(key.start))
    ) {
      yield key;
    }
  }
}

/**
 * Collects possible references, including literals that might become
 * recognizable when a definition is added.
 *
 * @param text Current source text.
 * @param path Source file path.
 */
export function referencedKeys(text: string, path: string) {
  const syntax = projectFlow.syntax(text, path);
  let ordinary: Set<string> | undefined;
  let validation = syntax.defaultKeys && new Set(syntax.defaultKeys);
  let ambiguous: Set<string> | undefined;
  for (const key of messageKeys(text, undefined, path, syntax)) {
    // Keep uncertain references separate. A later save can introduce the
    // literal "{key}" without changing the source containing the attribute.
    if (key.ambiguous) {
      (ambiguous ??= new Set()).add(key.value);
    } else if ("allowMissing" in key) {
      (validation ??= new Set()).add(key.value);
    } else {
      (ordinary ??= new Set()).add(key.value);
    }
  }
  // Most sources use only one convention. Allocate two separate sets only
  // when the same file contains both ordinary and constraint references.
  if (ordinary && validation) {
    for (const key of validation) {
      ordinary.add(key);
    }
  }
  const symbols = "exports" in syntax ? syntax : undefined;
  let fields: Map<string, string> | undefined;
  if (symbols?.exports.size) {
    for (const [name, value] of symbols.exports) {
      if (typeof value === "string") {
        (fields ??= new Map()).set(name, value);
      }
    }
  }
  return {
    keys: ordinary ?? validation ?? new Set<string>(),
    ambiguous,
    validation,
    fields,
    unresolved: symbols?.unresolved,
  };
}

/**
 * Returns the first key at the cursor, including the position just after its
 * last character, or `undefined` when no key matches.
 *
 * @param source Java source text containing the cursor.
 * @param patterns Method and annotation patterns used to identify keys.
 * @param path Source file path.
 * @param offset UTF-16 cursor offset in the Java source.
 */
export function messageKeyAt(
  source: string,
  patterns: MessagePattern[],
  offset: number,
  path?: string,
): string | undefined {
  const syntax = projectFlow.syntax(source, path);
  for (const key of messageKeys(source, patterns, path, syntax, true)) {
    if (offset >= key.start && offset <= key.end) {
      return key.value;
    }
  }
  return undefined;
}
