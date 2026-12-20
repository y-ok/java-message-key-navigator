import type { SyntaxNode } from "@lezer/common";
import { declarationOf, elements, literal, type JavaCall } from "./javaAst";
import type { ArgumentCount } from "./javaFlow";

/**
 * Selects only arguments rendered as strings by a Java Formatter pattern.
 * Explicit indices and reuse do not advance the implicit argument index.
 * Escaped percent signs and platform line breaks consume no arguments.
 *
 * @param format Decoded format string.
 * @param values Expressions following the pattern.
 */
function stringArguments(format: string, values: SyntaxNode[]): SyntaxNode[] {
  const selected = new Set<SyntaxNode>();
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

/**
 * Models standard text output APIs separately from application code. Only
 * actual text operands can carry a key to an output. Ordinary print calls,
 * dynamic templates and unused arguments do not provide that evidence.
 *
 * @param source Java text containing the call.
 * @param call Invocation with arguments in source order.
 * @param owner Declared receiver type or standard stream.
 * @param name Invoked method.
 */
export function outputValues(
  source: string,
  call: JavaCall,
  owner: string,
  name: string,
): SyntaxNode[] | undefined {
  if (
    /^(?:java\.lang\.)?System\.(?:out|err)$/.test(owner) ||
    owner === "java.io.PrintStream" ||
    owner === "java.io.PrintWriter"
  ) {
    if (name !== "printf" && name !== "format") {
      return [];
    }
    if (!call.key && !isLocale(source, call.args[0])) {
      return [];
    }
    const index = call.key ? 0 : 1;
    const format = call.args[index] && literal(source, call.args[index]);
    return format
      ? stringArguments(format.value, call.args.slice(index + 1))
      : [];
  }
  if (
    (owner === "org.slf4j.Logger" ||
      owner === "org.apache.logging.log4j.Logger") &&
    /^(trace|debug|info|warn|error|fatal)$/.test(name)
  ) {
    if (!call.key) {
      return [call.args[0]];
    }
    const slots = call.key.value.match(/(?<!\\)\{\}/g);
    return slots ? call.args.slice(1, 1 + slots.length) : [];
  }
  if (
    owner === "java.util.logging.Logger" &&
    /^(info|warning|severe|fine|finer|finest|config)$/.test(name)
  ) {
    return [call.args[0]];
  }
}

/**
 * Distinguishes the locale overload from a dynamic formatting pattern.
 *
 * @param source Source containing the call.
 * @param first First operand of the print method.
 */
function isLocale(source: string, first: SyntaxNode): boolean {
  const value = source.slice(first.from, first.to);
  if (/^(?:java\.util\.)?Locale\./.test(value)) {
    return true;
  }
  const declaration = declarationOf(source, first, value);
  const type =
    declaration?.getChild("TypeName") ??
    declaration?.getChild("ScopedTypeName");
  return (
    !!type && /^(?:java\.util\.)?Locale$/.test(source.slice(type.from, type.to))
  );
}

/**
 * Links a ResourceBundle lookup to its MessageFormat consumers, including
 * a pattern or formatter held in a local variable. A lookup can have several
 * consumers. Only a consistent count is safe to propagate to the key.
 *
 * @param calls Invocations in the shared Java syntax tree.
 * @param text Source text of a syntax node.
 * @param qualify Resolves type names in this compilation unit.
 * @param resolve Follows stable local aliases and casts.
 * @param count Resolves a single array or vararg expression.
 */
export function bundleFormats(
  calls: JavaCall[],
  text: (node: SyntaxNode | null) => string,
  qualify: (name: string) => string,
  resolve: (node: SyntaxNode) => SyntaxNode,
  count: (node: SyntaxNode) => ArgumentCount,
) {
  const formats = new Map<number, ArgumentCount>();
  for (const { node, target, args } of calls) {
    if (!target.endsWith(".format") || !args.length) {
      continue;
    }
    let template: SyntaxNode;
    let supplied: ArgumentCount;
    if (
      qualify(target.slice(0, -".format".length)) === "java.text.MessageFormat"
    ) {
      template = args[0];
      supplied = args.length === 2 ? count(args[1]) : args.length - 1;
    } else {
      const formatter = resolve(node.firstChild!);
      if (formatter.name !== "ObjectCreationExpression") {
        continue;
      }
      const type = text(
        formatter.getChild("TypeName") ?? formatter.getChild("ScopedTypeName"),
      );
      const params = formatter.getChild("ArgumentList");
      if (
        qualify(type) !== "java.text.MessageFormat" ||
        !params ||
        !elements(params).length
      ) {
        continue;
      }
      template = elements(params)[0];
      supplied = count(args[0]);
    }
    const pattern = resolve(template);
    if (text(pattern.getChild("MethodName")) !== "getString") {
      continue;
    }
    const previous = formats.get(pattern.to);
    formats.set(
      pattern.to,
      previous === undefined || previous === supplied ? supplied : "unknown",
    );
  }
  return formats;
}
