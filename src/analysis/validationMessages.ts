import type { AnnotationAttribute } from "./model";

export const standardConstraint =
  /^(?:(?:javax|jakarta)\.validation\.constraints\.)?(AssertFalse|AssertTrue|DecimalMax|DecimalMin|Digits|Email|Future|FutureOrPresent|Max|Min|Negative|NegativeOrZero|NotBlank|NotEmpty|NotNull|Null|Past|PastOrPresent|Pattern|Positive|PositiveOrZero|Size)$/;

const parameters = new Map<string, readonly string[]>([
  ["Size", ["min", "max"]],
  ["Min", ["value"]],
  ["Max", ["value"]],
  ["DecimalMin", ["value", "inclusive"]],
  ["DecimalMax", ["value", "inclusive"]],
  ["Digits", ["integer", "fraction"]],
  ["Pattern", ["regexp", "flags"]],
  ["Email", ["regexp", "flags"]],
]);

const providerMessage = /^(?:\d+|groups|payload|message)$/;

/**
 * Recognizes the meta-annotation declaring a custom constraint.
 *
 * @param name Simple or fully qualified annotation name.
 */
export function isConstraintMarker(name: string) {
  return /^(?:(?:javax|jakarta)\.validation\.)?Constraint$/.test(name);
}

/**
 * Protects the provider's implicit key when a constraint omits message.
 * A simple name without an import may come from either API generation.
 *
 * @param syntax File summary to receive default references.
 * @param name Annotation type after resolving explicit imports.
 * @param wildcard Package supplying the unqualified constraints.
 */
export function recordConstraintDefault(
  syntax: { defaultKeys?: Set<string> },
  name: string,
  wildcard?: string,
) {
  if (!standardConstraint.test(name)) {
    return;
  }
  const keys = (syntax.defaultKeys ??= new Set());
  if (name.includes(".")) {
    keys.add(name + ".message");
  } else if (wildcard) {
    keys.add(wildcard + "." + name + ".message");
  } else {
    keys.add("jakarta.validation.constraints." + name + ".message");
    keys.add("javax.validation.constraints." + name + ".message");
  }
}

/**
 * Distinguishes a constraint message from similarly named ordinary attributes.
 *
 * @param attribute Attribute selected from the syntax tree.
 */
function isCandidate(attribute: AnnotationAttribute) {
  return (
    attribute.target.endsWith("#message") &&
    attribute.constraint !== false &&
    !/^(?:kotlin\.)?Deprecated$/.test(attribute.name)
  );
}

/**
 * Keeps an existing literal key spelling for ambiguous custom annotations.
 *
 * @param attribute Annotation attribute at the caret.
 * @param input Text between the opening quote and the caret, in lowercase.
 * @param keys Keys available for completion.
 */
export function completesValidationMessage(
  attribute: AnnotationAttribute,
  input: string,
  keys: ReadonlySet<string>,
) {
  if (!isCandidate(attribute)) {
    return false;
  }
  if (attribute.constraint || standardConstraint.test(attribute.name)) {
    return true;
  }
  if (!input.startsWith("{")) {
    return false;
  }
  for (const key of keys) {
    if (key.toLowerCase().startsWith(input)) {
      return false;
    }
  }
  return true;
}

/**
 * Returns the bare key for a single descriptor, excluding interpolated text.
 *
 * @param value Decoded message value.
 */
export function descriptorKey(value: string) {
  return /^\{([^{}\\\s]+(?: +[^{}\\\s]+)*)\}$/.exec(value)?.[1];
}

/**
 * Collects possible interpolation keys for usage tracking only. Escaped
 * braces and expression language blocks do not denote bundle references.
 *
 * @param value Decoded constraint message or resource value.
 */
export function interpolationKeys(value: string) {
  const keys: string[] = [];
  for (const token of value.matchAll(/\\.|(?:\$)?\{([^{}\\]+)\}/g)) {
    if (token[1] && token[0][0] !== "$") {
      keys.push(token[1]);
    }
  }
  return keys;
}

/**
 * A qualified standard constraint already has a known message contract.
 * Its descriptor is not an example for inferring ordinary annotation keys.
 *
 * @param name Annotation name after import resolution.
 * @param target Annotation attribute or its suffix.
 * @param value Decoded annotation value.
 */
export function isStandardDescriptor(
  name: string,
  target: string,
  value: string,
) {
  return (
    target.endsWith("#message") &&
    name.includes(".") &&
    standardConstraint.test(name) &&
    descriptorKey(value) !== undefined
  );
}

/**
 * Preserves the use-site range for constants and compound expressions.
 * A known literal key takes precedence for unverified annotations.
 *
 * @param attribute Literal attribute supplied by the Java or Kotlin parser.
 * @param source Source containing the expression.
 */
export function validationReference(
  attribute: AnnotationAttribute,
  source: string,
) {
  if (!isCandidate(attribute)) {
    return;
  }
  const { key, name } = attribute;
  const value = descriptorKey(key.value);
  if (!value) {
    return;
  }
  const constraint = standardConstraint.exec(name)?.[1];
  const braced = source[key.start] === "{" && source[key.end - 1] === "}";
  return {
    value,
    ambiguous: !constraint && !attribute.constraint,
    start: braced ? key.start + 1 : key.start,
    end: braced ? key.end - 1 : key.end,
    allowMissing:
      !constraint ||
      providerMessage.test(value) ||
      (value.endsWith(".message") &&
        value.includes(".validation.constraints.") &&
        standardConstraint.test(value.slice(0, -8))) ||
      parameters.get(constraint)?.includes(value),
  };
}
