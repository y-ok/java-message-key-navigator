import type { Node } from "web-tree-sitter";
import { argumentType, directTextType, factoryLookup } from "../constructors";
import { stringArguments } from "../literals";
import {
  localFacts,
  lookup,
  parameter,
  textOutput,
  type ArgumentCount,
  type KeyLiteral,
  type KotlinCall,
  type MethodCall,
} from "../model";
import type { SymbolValue } from "../SymbolIndex";
import {
  isStandardDescriptor,
  recordConstraintDefault,
  standardConstraint,
} from "../validationMessages";
import { declarations, type KotlinSyntax, type Scope } from "./declarations";
import { expressions } from "./expressions";

/**
 * Extracts Kotlin calls, annotations, typed receivers and forwarding edges.
 * All positions use the UTF-16 indices returned by web-tree-sitter.
 *
 * @param root Syntax tree for the current document.
 * @param source Original document text.
 * @param external Looks up a declaration in another workspace file.
 */
export function analyze(
  root: Node,
  source: string,
  external: (name: string) => SymbolValue | undefined,
): KotlinSyntax {
  const result: KotlinSyntax = {
    calls: [],
    attributes: [],
    dynamic: [],
    exports: new Map(),
    reads: new Set(),
    facts: { references: [], edges: [], imports: new Set() },
  };
  const { facts, exports: symbols } = result;
  const reader = expressions(source);
  const {
    text,
    child,
    readConstant,
    staticString,
    argsOf,
    variable,
    extent,
    varargCount,
  } = reader;
  const { pending, pkg, constants, wildcard, wildcards, imports, qualify } =
    declarations(root, source, result, reader);
  const find = (id: string, candidates?: string[]): SymbolValue | undefined => {
    const pendingValue = constants.get(id);
    if (pendingValue) {
      // Mark the declaration before following aliases, including cycles.
      constants.delete(id);
      symbols.set(id, null);
      const value = constantText(pendingValue.value, pendingValue.owner);
      if (value !== undefined) {
        symbols.set(id, value);
      }
    }
    if (symbols.has(id)) {
      return symbols.get(id);
    }
    candidates?.push(id);
    result.reads.add(id);
    return external(id);
  };
  const fromWildcard = (suffix: string, candidates?: string[], prefix = "") => {
    if (!wildcards.length) {
      return;
    }
    const matches = new Set<SymbolValue>();
    for (const pkg of wildcards) {
      const candidate = find(prefix + pkg + suffix, candidates);
      if (candidate !== undefined) {
        matches.add(candidate);
      }
    }
    return matches.size === 1 ? matches.values().next().value : undefined;
  };
  const resolveName = (name: string, owner: string, candidates?: string[]) => {
    const dot = name.lastIndexOf(".");
    if (dot >= 0) {
      const type = name.slice(0, dot).replace(/\.Companion$/, "");
      const suffix = "#" + name.slice(dot + 1);
      const qualified =
        type.includes(".") && /^[A-Z]/.test(type) && pkg
          ? pkg + "." + type
          : qualify(type);
      return (
        find(qualified + suffix, candidates) ??
        fromWildcard("." + type + suffix, candidates)
      );
    }
    const imported = imports.get(name);
    if (imported) {
      return find(imported.replace(/\.([^.]+)$/, "#$1"), candidates);
    }
    return (
      find(owner + "#" + name, candidates) ??
      (owner !== pkg ? find(pkg + "#" + name, candidates) : undefined) ??
      fromWildcard("#" + name, candidates)
    );
  };
  const constantText = (expr: Node, owner: string, candidates?: string[]) =>
    readConstant(expr, (name) => {
      const resolved = resolveName(name, owner, candidates);
      return typeof resolved === "string" || typeof resolved === "bigint"
        ? resolved
        : undefined;
    });
  for (const id of constants.keys()) {
    find(id);
  }
  const keyOf = (
    expr: Node,
    scope: Scope,
    track: boolean,
    descriptor = false,
  ): KeyLiteral | undefined => {
    const raw = text(expr);
    const width =
      expr.type === "string_literal" ? (raw.startsWith('"""') ? 3 : 1) : 0;
    let value = staticString(expr);
    const candidates =
      descriptor && value === undefined ? ([] as string[]) : undefined;
    if (
      descriptor &&
      value === undefined &&
      (width ||
        expr.type === "additive_expression" ||
        expr.type === "parenthesized_expression")
    ) {
      value = constantText(expr, scope.owner, candidates)?.toString();
    }
    if (
      expr.type === "simple_identifier" ||
      expr.type === "navigation_expression"
    ) {
      const binding = variable(raw, expr.startIndex);
      if (track && !descriptor && binding?.values) {
        for (const candidate of binding.values) {
          if (candidate.start <= expr.startIndex) {
            (facts.possibleKeys ??= new Set()).add(candidate.value);
          }
        }
      }
      // A local declaration shadows an exported constant of the same name.
      const constant = binding?.local
        ? undefined
        : resolveName(raw, scope.owner, candidates);
      if (typeof constant === "string" && !binding?.origin) {
        value = constant;
      }
    }
    if (value !== undefined) {
      return {
        value,
        start: expr.startIndex + width,
        end: expr.endIndex - width,
      };
    }
    // Only unresolved descriptor reads can legitimately have several owners.
    for (const id of candidates ?? []) {
      (result.unresolved ??= new Set()).add(id);
    }
    if (
      track &&
      expr.type === "additive_expression" &&
      expr.child(1)?.type === "+"
    ) {
      const prefix = staticString(expr.firstNamedChild!) ?? "";
      const suffix = staticString(expr.lastNamedChild!) ?? "";
      if (prefix || suffix) {
        result.dynamic.push({ prefix, suffix });
      }
    }
    if (track && width) {
      const first = expr.firstNamedChild!;
      const last = expr.lastNamedChild!;
      const prefix = first.type === "string_content" ? text(first) : "";
      const suffix = last.type === "string_content" ? text(last) : "";
      if (prefix || suffix) {
        result.dynamic.push({ prefix, suffix });
      }
    }
  };
  const methodCall = (node: Node, scope: Scope): MethodCall | undefined => {
    const list = child(node.lastNamedChild!, "value_arguments");
    if (!list) {
      return;
    }
    const path = text(node.firstNamedChild!).replace(/\s*\??\.\s*/g, ".");
    const dot = path.lastIndexOf(".");
    const name = path.slice(dot + 1);
    const receiver = path.substring(0, dot);
    const binding = variable(receiver, node.startIndex);
    const base = node.firstNamedChild!.firstNamedChild;
    const chained =
      base?.type === "call_expression" && !/^[A-Z]\w*\(\)$/.test(receiver)
        ? methodCall(base, scope)
        : undefined;
    const owner =
      receiver && receiver !== "this"
        ? qualify(
            binding?.type.replace(/\?$/, "") ?? receiver.replace(/\(\)$/, ""),
          )
        : scope.owner;
    const imported = !receiver && imports.get(name);
    const target = imported
      ? imported.replace(/\.([^.]+)$/, "#$1")
      : (chained ? "" : owner) + "#" + name;
    const types = argsOf(list).map(({ expr }) => {
      if (expr.type === "string_literal") {
        return "String";
      }
      if (expr.type === "integer_literal") {
        return "Int";
      }
      return argumentType(variable(text(expr), expr.startIndex)?.type ?? "");
    });
    const fallback =
      !receiver && !imported && owner !== pkg && !symbols.has(target)
        ? pkg + "#" + name
        : undefined;
    return { target, types, receiver: chained, fallback };
  };
  const originOf = (expr: Node, scope: Scope) => {
    const name = text(expr);
    if (expr.type === "simple_identifier") {
      const method = scope.method;
      const origin = variable(name, expr.startIndex)?.origin;
      if (
        origin?.includes("#<init>") ||
        (method && symbols.get(method.owner + "#" + method.name))
      ) {
        return origin;
      }
    }
    const attr = /^(?:this\.)?(\w+)\.(\w+)(?:\(\))?$/.exec(name);
    if (attr) {
      const type = variable(attr[1], expr.startIndex)?.type;
      if (type) {
        return qualify(type.replace(/\?$/, "")) + "#" + attr[2];
      }
    }
  };
  let nested: Set<number> | undefined;
  const readAnnotation = (
    name: string,
    list: Node,
    owner: number,
    scope: Scope,
  ) => {
    const type = imports.get(name) ?? name;
    // An explicit standard import is independent of workspace declarations.
    // Looking it up would invalidate the syntax cache on every full scan.
    const symbol =
      type.includes(".") && standardConstraint.test(type)
        ? undefined
        : (find("@" + qualify(name)) ??
          fromWildcard("." + name, undefined, "@"));
    const declaration =
      symbol && typeof symbol === "object" && "fields" in symbol
        ? symbol
        : undefined;
    let explicit = false;
    for (const [index, { label, expr }] of argsOf(list).entries()) {
      const suffix = "#" + (label || declaration?.fields[index] || "value");
      explicit ||= suffix === "#message";
      const key = keyOf(expr, scope, true, suffix === "#message");
      if (!key) {
        continue;
      }
      result.attributes.push({
        key,
        owner,
        name: type,
        constraint: declaration?.constraint,
        target: name.split(".").pop() + suffix,
      });
      if (!isStandardDescriptor(type, suffix, key.value)) {
        facts.references.push({ slot: qualify(name) + suffix, key });
      }
    }
    if (!explicit) {
      recordConstraintDefault(result, type, wildcard);
    }
  };
  // Associate each format count with the exact lookup expression.
  const formats = new Map<number, ArgumentCount>();
  for (const [node, scope] of pending) {
    if (node.type === "class_parameter") {
      const key = keyOf(node.lastNamedChild!, scope, false, true);
      if (key) {
        result.attributes.push({
          name: scope.owner,
          constraint: true,
          owner: scope.start,
          target: scope.owner + "#message",
          key,
        });
      }
      continue;
    }
    if (node.type === "annotation") {
      // A single use-site target can group several constraints in brackets.
      for (const ctor of node.namedChildren) {
        if (ctor.type === "user_type") {
          const name = text(ctor);
          recordConstraintDefault(result, imports.get(name) ?? name, wildcard);
          continue;
        }
        if (ctor.type !== "constructor_invocation") {
          continue;
        }
        const name = text(ctor.firstNamedChild!);
        const list = ctor.lastNamedChild!;
        const container = name.slice(0, -5);
        if (
          name.endsWith(".List") &&
          standardConstraint.test(imports.get(container) ?? container)
        ) {
          for (const { expr } of argsOf(list)) {
            for (const inner of expr.descendantsOfType("call_expression")) {
              const type = text(inner.firstNamedChild!);
              const innerType = imports.get(type) ?? type;
              const outerType = imports.get(container) ?? container;
              if (
                standardConstraint.test(innerType) &&
                innerType.split(".").pop() === outerType.split(".").pop()
              ) {
                (nested ??= new Set()).add(inner.startIndex);
                readAnnotation(
                  type,
                  inner.lastNamedChild!.lastNamedChild!,
                  inner.startIndex,
                  scope,
                );
              }
            }
          }
          continue;
        }
        readAnnotation(name, list, ctor.startIndex, scope);
      }
      continue;
    }
    if (nested?.has(node.startIndex)) {
      continue;
    }
    const delegation =
      node.type === "constructor_delegation_call" ||
      node.type === "constructor_invocation";
    const list = child(
      delegation ? node : node.lastNamedChild!,
      "value_arguments",
    );
    if (!list || list.hasError) {
      continue;
    }
    const args = argsOf(list);
    if (!args.length) {
      continue;
    }
    const target =
      node.type === "constructor_delegation_call"
        ? text(node.firstChild!)
        : text(node.firstNamedChild!).replace(/\s*\??\.\s*/g, ".");
    if (
      /^(?:kotlin\.)?(?:println|print|arrayOf|listOf|setOf|mapOf|emptyArray)$/.test(
        target,
      )
    ) {
      continue;
    }
    const dot = target.lastIndexOf(".");
    const name = target.slice(dot + 1);
    const receiver = target.substring(0, dot).replace(/^this\./, "");
    const declared = variable(receiver, node.startIndex);
    const type =
      declared?.type.replace(/\?$/, "") ?? receiver.replace(/\(\)$/, "");
    let owner = receiver && receiver !== "this" ? qualify(type) : scope.owner;
    const spring =
      name === "getMessage" &&
      (/^(?:org\.springframework\.context\.)?MessageSource$/.test(
        imports.get(type) ?? type,
      ) ||
        (!declared && receiver === "messageSource") ||
        factoryLookup(target, args.length, text(args[args.length - 1].expr)) ||
        (!receiver &&
          scope.method?.owner === "org.springframework.context.MessageSource"));
    if (name === "format" && owner === "java.text.MessageFormat") {
      const pattern = args[0].expr;
      const binding = variable(text(pattern), pattern.startIndex);
      const start = binding?.template ?? pattern.startIndex;
      const supplied = varargCount(args.slice(1));
      const previous = formats.get(start);
      const uncertain =
        (binding?.reassigned !== undefined &&
          binding.reassigned < pattern.startIndex) ||
        (previous !== undefined && previous !== supplied);
      formats.set(start, uncertain ? "unknown" : supplied);
      continue;
    }
    const bundle = name === "getString" && owner === "java.util.ResourceBundle";
    const stream = /^(?:java\.lang\.)?System\.(?:out|err)$/.test(receiver);
    const logger = /^(?:org\.slf4j|org\.apache\.logging\.log4j)\.Logger$/.test(
      owner,
    );
    if (stream || logger) {
      if (
        !(
          stream
            ? /^(?:printf|format)$/
            : /^(?:trace|debug|info|warn|error|fatal)$/
        ).test(name)
      ) {
        continue;
      }
      const values = args.map((a) => a.expr);
      const format = staticString(values[0]);
      const output =
        format === undefined
          ? [values[0]]
          : /^(printf|format)$/.test(name)
            ? stringArguments(format, values.slice(1))
            : values.slice(1, 1 + (format.match(/(?<!\\)\{\}/g)?.length ?? 0));
      for (const arg of output) {
        const origin = originOf(arg, scope);
        if (origin) {
          facts.edges.push([textOutput, origin]);
        }
      }
      continue;
    }
    // Standard lookups never forward the other arguments to a wrapper.
    // Keep just the key and count, including symbolic counts on outgoing edges.
    const formatted = formats.get(node.startIndex);
    if (spring || bundle) {
      const code = spring ? args.find((a) => a.label === "code") : undefined;
      const arg = (code ?? args[0]).expr;
      const array = args.find((a) => a.label === "args") ?? args[1];
      const provided = spring && array ? extent(array.expr) : undefined;
      const count =
        provided === 0
          ? (formatted ?? 0)
          : (provided ?? formatted ?? "unknown");
      const key = keyOf(arg, scope, true);
      result.calls.push({
        target,
        key,
        spring: true,
        supplied: typeof count === "number" ? count : "unknown",
      });
      if (!key) {
        const origin = originOf(arg, scope);
        if (origin) {
          facts.edges.push([lookup, origin, count]);
        }
      }
      continue;
    }
    const values = args.map((a) => a.expr);
    const signature = receiver
      ? find(owner + "#" + name)
      : resolveName(name, owner);
    const method =
      signature && typeof signature === "object" && "params" in signature
        ? signature
        : undefined;
    if (delegation || (!method && /^[A-Z]/.test(name) && !declared)) {
      const inputs = args.map(({ expr, label }) => {
        const key = keyOf(expr, scope, false);
        const raw = text(expr);
        const binding = variable(raw, expr.startIndex);
        const call =
          expr.type === "call_expression" ? expr : binding?.initializer;
        const type = key
          ? "String"
          : /^(?:arrayOf|emptyArray|Array)\b/.test(raw)
            ? "Array"
            : argumentType(binding?.type ?? "");
        return {
          label,
          key,
          type,
          spread: expr.type === "spread_expression",
          method: !type && call ? methodCall(call, scope) : undefined,
          count: extent(expr),
          origin: originOf(expr, scope),
        };
      });
      if (inputs.some((a) => a.key || a.origin)) {
        const base =
          target === "super" &&
          scope.enclosingClass &&
          child(scope.enclosingClass, "delegation_specifier");
        const name = base ? text(base.firstNamedChild!) : target;
        const owner =
          target === "this"
            ? scope.owner
            : directTextType.test(name) && !imports.has(name)
              ? name
              : qualify(name);
        (facts.creations ??= []).push({ owner, args: inputs });
      }
      continue;
    }
    const params = method?.params;
    const indexes = args.map(({ label }, i) =>
      label && params ? params.findIndex((p) => p.name === label) : i,
    );
    const keyIndex = indexes.indexOf(0);
    const bindings = params
      ? params.map((p, i) => {
          const actual = args.filter(
            (_, j) => indexes[j] === i || (p.rest && !args[j].label && j > i),
          );
          if (p.rest) {
            return varargCount(actual);
          }
          return actual.length ? extent(actual[0].expr) : p.fallback;
        })
      : values.map(extent);
    const arity =
      params?.length === 2 && params[1].rest ? "*" : bindings.length;
    const call: KotlinCall = {
      target,
      spring: false,
      bindings,
      supplied:
        typeof formatted === "number"
          ? formatted
          : method
            ? "unknown"
            : args.length - 1,
    };
    result.calls.push(call);
    if (method) {
      owner = method.owner;
    }
    for (const [i, arg] of values.entries()) {
      const key = keyOf(arg, scope, i === keyIndex);
      const slot = parameter(owner, method?.name ?? name, arity, indexes[i]);
      if (key) {
        if (i === keyIndex) {
          call.key = key;
        }
        facts.references.push({ slot, key, call });
      } else {
        const origin = originOf(arg, scope);
        if (origin) {
          facts.edges.push([slot, origin, ...bindings]);
        }
      }
    }
  }
  if (
    !facts.constructors &&
    !facts.creations &&
    !facts.possibleKeys &&
    !facts.edges.length &&
    !facts.references.length &&
    !facts.imports.size
  ) {
    result.facts = facts.methods
      ? { ...localFacts, methods: facts.methods }
      : localFacts;
  }
  return result;
}
