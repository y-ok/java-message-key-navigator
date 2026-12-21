import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { Node, Parser } from "web-tree-sitter";
import { decodeJavaString, type KeyLiteral } from "./javaAst";
import {
  localFacts,
  lookup,
  parameter,
  textOutput,
  type ArgumentCount,
  type JavaFacts,
} from "./javaFlow";
import { stringArguments } from "./javaMessageApis";
import type { KotlinCall, ResolvedCall } from "./source";

let parser: Parser;

/**
 * Instantiates the bundled Tree-sitter runtime. Explicitly loading bytes
 * also works in extension hosts without a browser or network connection.
 */
export async function initialize() {
  const ts: typeof import("web-tree-sitter") = require("web-tree-sitter");
  await ts.Parser.init();
  const grammar = await readFile(
    require.resolve("@lumis-sh/wasm-kotlin/tree-sitter-kotlin.wasm"),
  );
  const language = await ts.Language.load(grammar);
  parser = new ts.Parser();
  parser.setLanguage(language);
}

type Param = { name: string; rest: boolean; fallback: ArgumentCount };
type Signature = { owner: string; name: string; params: Param[] };
type SymbolValue = Signature | string | string[] | null;
type Symbols = Map<string, SymbolValue>;
type Scope = { owner: string; start: number; end: number; method?: Signature };
type Binding = {
  start: number;
  end: number;
  type: string;
  origin?: string;
  local?: boolean;
  template?: number;
  reassigned?: number;
  values?: { start: number; value: string }[];
  count: ArgumentCount;
};
type Attribute = {
  target: string;
  key: KeyLiteral;
  owner: number;
  name: string;
};
type Argument = { label: string; expr: Node };
type KotlinSyntax = {
  calls: ResolvedCall[];
  attributes: Attribute[];
  dynamic: { prefix: string; suffix: string }[];
  facts: Omit<JavaFacts, "argumentsOf">;
  exports: Symbols;
  reads: Set<string>;
};

/**
 * Indexes exported Kotlin signatures and constants separately from the flow
 * graph. Changes invalidate readers of the affected symbols only. Tree-sitter
 * nodes never escape the lifetime of a single parse.
 */
export class KotlinIndex {
  readonly affected = new Set<string>();
  private files = new Map<string, Pick<KotlinSyntax, "exports" | "reads">>();
  private symbols = new Map<string, Map<string, SymbolValue>>();
  private readers = new Map<string, Set<string>>();
  private last?: { path: string; source: string; result: KotlinSyntax };

  /**
   * Primes the scan with facts from the same immutable source. An external
   * lookup, even an unsuccessful one, must be resolved against the new index.
   *
   * @param path Source path for the current validation.
   * @param source Text of the snapshot being validated.
   * @param local Previous self-contained result for this snapshot.
   */
  localSyntax(path: string, source: string, local?: KotlinSyntax) {
    if (local) {
      this.last = { path, source, result: local };
      return local;
    }
    const result = this.read(path, source);
    return result.reads.size ? undefined : result;
  }

  /**
   * Parses an editor snapshot without publishing incomplete completion text.
   *
   * @param path Absolute document path.
   * @param source Current UTF-16 document text.
   */
  read(path: string, source: string) {
    if (this.last?.path === path && this.last.source === source) {
      return this.last.result;
    }
    const tree = parser.parse(source)!;
    try {
      const result = analyze(tree.rootNode, source, (name) => {
        const definitions = this.symbols.get(name);
        if (definitions?.size === 1 && !definitions.has(path)) {
          return definitions.values().next().value;
        }
      });
      this.last = { path, source, result };
      return result;
    } finally {
      tree.delete();
    }
  }

  /**
   * Updates dependencies independently of file enumeration order. Only compact
   * values and names survive a workspace scan.
   *
   * @param path Kotlin source path.
   * @param source New text, omitted for a deleted file.
   */
  update(path: string, source?: string) {
    const previous = this.files.get(path);
    const next = source && this.read(path, source);
    this.affected.delete(path);
    if (previous) {
      for (const symbol of previous.reads) {
        const readers = this.readers.get(symbol)!;
        readers.delete(path);
        if (!readers.size) {
          this.readers.delete(symbol);
        }
      }
      this.files.delete(path);
    }
    // The first visit can iterate exports directly. Only edits need the
    // union of previous and current names to discover removals.
    const names = previous && new Set(previous.exports.keys());
    if (next) {
      this.files.set(path, { exports: next.exports, reads: next.reads });
      if (names) {
        for (const name of next.exports.keys()) {
          names.add(name);
        }
      }
      for (const symbol of next.reads) {
        const readers = this.readers.get(symbol) ?? new Set();
        readers.add(path);
        this.readers.set(symbol, readers);
      }
    }
    for (const name of names ?? (next ? next.exports.keys() : [])) {
      const value = next ? next.exports.get(name) : undefined;
      if (previous && isDeepStrictEqual(previous.exports.get(name), value)) {
        continue;
      }
      const definitions = this.symbols.get(name) ?? new Map();
      if (value === undefined) {
        definitions.delete(path);
        if (!definitions.size) {
          this.symbols.delete(name);
        }
      } else {
        definitions.set(path, value);
        this.symbols.set(name, definitions);
      }
      for (const reader of this.readers.get(name) ?? []) {
        this.affected.add(reader);
      }
    }
    if (!next) {
      this.last = undefined;
    }
  }
}

/**
 * Reads expressions inside one tree and tracks variable bindings by scope.
 * Array lengths stay symbolic when a wrapper forwards one of its parameters.
 *
 * @param source Kotlin text being parsed.
 */
function expressions(source: string) {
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
  const staticString = (node: Node): string | undefined => {
    if (node.type === "additive_expression" && node.child(1)?.type === "+") {
      const left = staticString(node.firstNamedChild!);
      const right = staticString(node.lastNamedChild!);
      if (left !== undefined && right !== undefined) {
        return left + right;
      }
    }
    if (node.type !== "string_literal") {
      return;
    }
    const raw = text(node);
    const triple = raw.startsWith('"""');
    const value = triple ? raw.slice(3, -3) : raw.slice(1, -1);
    if (!raw.includes("$")) {
      return triple ? value : decodeJavaString(value);
    }
    if (triple) {
      // Backslashes in a raw string do not escape a following dollar sign.
      // Only constant character templates emitted by completion are static.
      const characters = /\$\{'(\$|\\["nr])'\}/g;
      if (/\$[{_\x60\p{L}]/u.test(value.replace(characters, ""))) {
        return;
      }
      return value.replace(characters, (_, ch: string) => decodeJavaString(ch));
    }
    return node.namedChildren.some((n) => n.type.startsWith("interpolated_"))
      ? undefined
      : decodeJavaString(value);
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
    staticString,
    varargCount,
  };
}

/**
 * Collects file declarations before examining their uses, including functions
 * declared below a caller. Only names and parameter metadata are exported.
 *
 * @param root Root node of this source file.
 * @param source Kotlin source text.
 * @param result File summary that receives imports and exported symbols.
 * @param reader Helpers scoped to this syntax tree.
 */
function declarations(
  root: Node,
  source: string,
  result: KotlinSyntax,
  reader: ReturnType<typeof expressions>,
) {
  const { text, child, register, variable, extent, staticString } = reader;
  const { facts, exports: symbols } = result;
  const nodes = root.descendantsOfType([
    "package_header",
    "import_header",
    "class_declaration",
    "object_declaration",
    "function_declaration",
    "property_declaration",
    "assignment",
    "call_expression",
    "annotation",
  ]);
  const imports = new Map<string, string>();
  let pkg = "";
  const scopes: Scope[] = [];
  const pending: [Node, Scope][] = [];
  const formatters: [Node, Scope][] = [];
  const hasFormatter = source.includes("MessageFormat");
  const qualify = (name: string) =>
    imports.get(name) ?? (pkg && !name.includes(".") ? pkg + "." + name : name);
  const define = (id: string, value: SymbolValue) =>
    symbols.set(id, symbols.has(id) ? null : value);
  // Collect declarations first so a method or constant can follow its use.
  for (const node of nodes) {
    while (scopes.length && scopes[scopes.length - 1].end <= node.startIndex) {
      scopes.pop();
    }
    const scope: Scope = scopes[scopes.length - 1] ?? {
      owner: pkg,
      start: 0,
      end: source.length,
    };
    const kind = node.type;
    if (kind === "package_header") {
      pkg = text(node.lastNamedChild!);
    } else if (kind === "import_header") {
      const name = text(node.firstNamedChild!);
      const alias = child(node, "import_alias");
      imports.set(
        alias ? text(alias.lastNamedChild!) : name.split(".").pop()!,
        name,
      );
      if (!/^(?:java|kotlin|org\.springframework)\./.test(name)) {
        facts.imports.add(name);
      }
    } else if (kind === "class_declaration" || kind === "object_declaration") {
      const owner = qualify(text(child(node, "type_identifier")!));
      scopes.push({ owner, start: node.startIndex, end: node.endIndex });
      const ctor = child(node, "primary_constructor");
      if (ctor) {
        const attributes: string[] = [];
        for (const field of ctor.namedChildren.filter(
          (c) => c.type === "class_parameter",
        )) {
          const fieldName = text(child(field, "simple_identifier")!);
          attributes.push(fieldName);
          register(fieldName, {
            start: node.startIndex,
            end: node.endIndex,
            type: text(field.lastNamedChild!),
            count: "unknown",
          });
        }
        if (
          node.firstNamedChild!.type === "modifiers" &&
          /\bannotation\b/.test(text(node.firstNamedChild!))
        ) {
          define("@" + owner, attributes);
        }
      }
    } else if (kind === "function_declaration") {
      const id = child(node, "simple_identifier")!;
      const list = child(node, "function_value_parameters")!;
      const name = text(id);
      const receiver = node.namedChildren.find(
        (n) => n.type === "user_type" && n.endIndex <= id.startIndex,
      );
      const owner = receiver ? qualify(text(receiver)) : scope.owner;
      const entries = list.namedChildren.filter((n) => n.type === "parameter");
      const params = entries.map((n) => ({
        name: text(n.firstNamedChild!),
        rest:
          n.previousNamedSibling?.type === "parameter_modifiers" &&
          text(n.previousNamedSibling).includes("vararg"),
        fallback:
          n.nextSibling?.type === "="
            ? extent(n.nextSibling.nextSibling!)
            : ("unknown" as ArgumentCount),
      }));
      const method = { owner, name, params };
      define(owner + "#" + name, method);
      scopes.push({
        owner: scope.owner,
        start: node.startIndex,
        end: node.endIndex,
        method,
      });
      for (const [i, p] of params.entries()) {
        const type = text(entries[i].lastNamedChild!);
        const arity =
          params.length === 2 && params[1].rest ? "*" : params.length;
        register(p.name, {
          start: node.startIndex,
          end: node.endIndex,
          type,
          origin: parameter(owner, name, arity, i),
          count:
            p.rest && arity === "*"
              ? "varargs"
              : p.rest || type.startsWith("Array<")
                ? `param:${i}`
                : 1,
        });
      }
    } else if (kind === "assignment") {
      const binding = variable(text(node.firstNamedChild!), node.startIndex);
      if (binding) {
        binding.reassigned ??= node.startIndex;
      }
      const value = staticString(node.lastNamedChild!);
      if (binding && value !== undefined) {
        (binding.values ??= []).push({ start: node.endIndex, value });
      }
    } else if (kind === "property_declaration") {
      const decl = child(node, "variable_declaration");
      if (!decl) {
        continue;
      }
      const name = text(decl.firstNamedChild!);
      const value = node.lastNamedChild!;
      const explicit = decl.namedChild(1);
      const inferred =
        /\.get(?:Declared)?Annotation\(([\w.]+)::class\.java\)|^((?:\w+\.)*[A-Z]\w*)\(/.exec(
          text(value),
        );
      const type = explicit
        ? text(explicit)
        : (inferred?.[1] ?? inferred?.[2] ?? "");
      const fixed = child(node, "binding_pattern_kind")!;
      const stable = text(fixed) === "val";
      const literal = staticString(value);
      const local = !!scope.method;
      const start = local ? node.endIndex : scope.start;
      register(name, {
        start,
        end: local ? node.parent!.endIndex : scope.end,
        local,
        template:
          hasFormatter && local && value.type === "call_expression"
            ? value.startIndex
            : undefined,
        values: literal === undefined ? undefined : [{ start, value: literal }],
        type,
        count: stable ? extent(value) : "unknown",
      });
      if (
        stable &&
        node.firstNamedChild!.type === "modifiers" &&
        /\bconst\b/.test(text(node.firstNamedChild!))
      ) {
        if (literal !== undefined) {
          define(scope.owner + "#" + name, literal);
        }
      }
    } else if (
      hasFormatter &&
      kind === "call_expression" &&
      /\.\s*format$/.test(text(node.firstNamedChild!))
    ) {
      // A formatter can read a local initialized by an earlier lookup.
      formatters.push([node, scope]);
    } else {
      pending.push([node, scope]);
    }
  }
  return {
    pending: formatters.length ? formatters.concat(pending) : pending,
    pkg,
    imports,
    qualify,
  };
}

/**
 * Extracts Kotlin calls, annotations, typed receivers and forwarding edges.
 * All positions use the UTF-16 indices returned by web-tree-sitter.
 *
 * @param root Syntax tree for the current document.
 * @param source Original document text.
 * @param external Looks up a declaration in another workspace file.
 */
function analyze(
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
  const { text, child, staticString, argsOf, variable, extent, varargCount } =
    reader;
  const { pending, pkg, imports, qualify } = declarations(
    root,
    source,
    result,
    reader,
  );
  const find = (id: string) => {
    if (symbols.has(id)) {
      return symbols.get(id);
    }
    result.reads.add(id);
    return external(id);
  };
  const resolveName = (name: string, owner: string) => {
    const dot = name.lastIndexOf(".");
    if (dot >= 0) {
      return find(qualify(name.slice(0, dot)) + "#" + name.slice(dot + 1));
    }
    const imported = imports.get(name);
    if (imported) {
      return find(imported.replace(/\.([^.]+)$/, "#$1"));
    }
    return (
      find(owner + "#" + name) ??
      (owner !== pkg ? find(pkg + "#" + name) : undefined)
    );
  };
  const keyOf = (
    expr: Node,
    scope: Scope,
    track: boolean,
  ): KeyLiteral | undefined => {
    const raw = text(expr);
    const width =
      expr.type === "string_literal" ? (raw.startsWith('"""') ? 3 : 1) : 0;
    let value = staticString(expr);
    if (
      expr.type === "simple_identifier" ||
      expr.type === "navigation_expression"
    ) {
      const binding = variable(raw, expr.startIndex);
      if (track && binding?.values) {
        for (const candidate of binding.values) {
          if (candidate.start <= expr.startIndex) {
            (facts.possibleKeys ??= new Set()).add(candidate.value);
          }
        }
      }
      // A local declaration shadows an exported constant of the same name.
      const constant = binding?.local
        ? undefined
        : resolveName(raw, scope.owner);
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
  const originOf = (expr: Node, scope: Scope) => {
    const name = text(expr);
    if (expr.type === "simple_identifier") {
      const method = scope.method;
      if (method && symbols.get(method.owner + "#" + method.name)) {
        return variable(name, expr.startIndex)?.origin;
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
  // Associate each format count with the exact lookup expression.
  const formats = new Map<number, ArgumentCount>();
  for (const [node, scope] of pending) {
    if (node.type === "annotation") {
      const ctor = child(node, "constructor_invocation");
      if (!ctor) {
        continue;
      }
      const name = text(ctor.firstNamedChild!);
      const fields = find("@" + qualify(name));
      for (const [index, { label, expr }] of argsOf(
        ctor.lastNamedChild!,
      ).entries()) {
        const key = keyOf(expr, scope, true);
        if (!key) {
          continue;
        }
        const suffix =
          "#" + (label || (Array.isArray(fields) && fields[index]) || "value");
        result.attributes.push({
          key,
          owner: node.startIndex,
          name,
          target: name.split(".").pop() + suffix,
        });
        facts.references.push({ slot: qualify(name) + suffix, key });
      }
      continue;
    }
    const list = child(node.lastNamedChild!, "value_arguments");
    if (!list || list.hasError) {
      continue;
    }
    const args = argsOf(list);
    if (!args.length) {
      continue;
    }
    const target = text(node.firstNamedChild!).replace(/\s*\??\.\s*/g, ".");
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
    !facts.possibleKeys &&
    !facts.edges.length &&
    !facts.references.length &&
    !facts.imports.size
  ) {
    result.facts = localFacts;
  }
  return result;
}
