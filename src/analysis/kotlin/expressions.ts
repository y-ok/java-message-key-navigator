import type { Node } from "web-tree-sitter";
import { addConstants, decodeString } from "../literals";
import type { ArgumentCount } from "../model";

type Binding = {
  start: number;
  end: number;
  type: string;
  origin?: string;
  initializer?: Node;
  local?: boolean;
  template?: number;
  reassigned?: number;
  values?: { start: number; value: string }[];
  count: ArgumentCount;
};
type Argument = { label: string; expr: Node };

/**
 * Reads expressions inside one tree and tracks variable bindings by scope.
 * Array lengths stay symbolic when a wrapper forwards one of its parameters.
 *
 * @param source Kotlin text being parsed.
 */
export function expressions(source: string) {
  const text = (n: Node) => source.slice(n.startIndex, n.endIndex);
  const child = (n: Node, type: string) =>
    n.namedChildren.find((c) => c.type === type);
  const names = new Map<string, Binding[]>();
  const register = (name: string, binding: Binding) => {
    const entries = names.get(name) ?? [];
    entries.unshift(binding);
    names.set(name, entries);
  };
  const variable = (name: string, pos: number) =>
    names.get(name)?.find((b) => b.start <= pos && pos < b.end);
  const argsOf = (list: Node) => {
    const args: Argument[] = [];
    for (const node of list.namedChildren) {
      // Tree-sitter caches the child list, including for incomplete arguments.
      if (node.type !== "value_argument" || !node.children.length) {
        continue;
      }
      const parts = node.children;
      const named = parts.length > 1 && parts.some((c) => c.type === "=");
      args.push({
        label: named ? text(parts[0]) : "",
        expr: parts[parts.length - 1],
      });
    }
    return args;
  };
  const extent = (expr: Node): ArgumentCount => {
    if (expr.type === "null") {
      return 0;
    }
    if (expr.type === "spread_expression") {
      return extent(expr.lastChild!);
    }
    if (expr.type === "simple_identifier") {
      return variable(text(expr), expr.startIndex)?.count ?? "unknown";
    }
    if (expr.type === "call_expression") {
      const target = text(expr.firstNamedChild!);
      if (target === "emptyArray") {
        return 0;
      }
      if (target === "arrayOf") {
        const args = argsOf(expr.lastNamedChild!.lastNamedChild!);
        return args.some((a) => a.expr.type === "spread_expression")
          ? "unknown"
          : args.length;
      }
    }
    return "unknown";
  };
  const readConstant = (
    node: Node,
    resolve?: (name: string) => string | bigint | undefined,
  ): string | bigint | undefined => {
    if (node.type === "parenthesized_expression") {
      return readConstant(node.firstNamedChild!, resolve);
    }
    if (resolve && node.type === "integer_literal") {
      return BigInt(text(node).replace(/_/g, ""));
    }
    if (
      resolve &&
      (node.type === "simple_identifier" ||
        node.type === "navigation_expression")
    ) {
      return resolve(text(node));
    }
    if (node.type === "additive_expression" && node.child(1)?.type === "+") {
      const left = readConstant(node.firstNamedChild!, resolve);
      const right = readConstant(node.lastNamedChild!, resolve);
      return addConstants(left, right);
    }
    if (node.type !== "string_literal") {
      return;
    }
    const raw = text(node);
    const triple = raw.startsWith('"""');
    const value = triple ? raw.slice(3, -3) : raw.slice(1, -1);
    if (!raw.includes("$")) {
      return triple ? value : decodeString(value);
    }
    if (
      resolve &&
      node.namedChildren.some((n) => n.type.startsWith("interpolated_"))
    ) {
      // Only substitute references to known constants, never run expressions.
      let result = "";
      for (const part of node.namedChildren) {
        const rawPart = text(part);
        if (!part.type.startsWith("interpolated_")) {
          result += triple ? rawPart : decodeString(rawPart);
          continue;
        }
        if (!/^[\w.]+$/.test(rawPart)) {
          return;
        }
        const constant = resolve(rawPart);
        if (constant === undefined) {
          return;
        }
        result += constant;
      }
      return result;
    }
    if (triple) {
      // Backslashes in a raw string do not escape a following dollar sign.
      // Only constant character templates emitted by completion are static.
      const characters = /\$\{'(\$|\\["nr])'\}/g;
      if (/\$[{_\x60\p{L}]/u.test(value.replace(characters, ""))) {
        return;
      }
      return value.replace(characters, (_, ch: string) => decodeString(ch));
    }
    return node.namedChildren.some((n) => n.type.startsWith("interpolated_"))
      ? undefined
      : decodeString(value);
  };

  const varargCount = (args: Argument[]): ArgumentCount => {
    let count = 0;
    for (const arg of args) {
      if (arg.expr.type === "spread_expression" || arg.label) {
        const n = extent(arg.expr);
        if (typeof n !== "number") {
          return args.length === 1 ? n : "unknown";
        }
        count += n;
      } else {
        count++;
      }
    }
    return count;
  };
  return {
    text,
    child,
    register,
    variable,
    argsOf,
    extent,
    readConstant,
    staticString: (node: Node) => readConstant(node)?.toString(),
    varargCount,
  };
}
