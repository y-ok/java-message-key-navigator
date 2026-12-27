import type { Node } from "web-tree-sitter";
import { argumentType, constructorSlot } from "../constructors";
import {
  parameter,
  type AnnotationAttribute,
  type ArgumentCount,
  type ResolvedCall,
  type SourceFacts,
} from "../model";
import type { Signature, SourceSymbols, SymbolValue } from "../SymbolIndex";
import { isConstraintMarker } from "../validationMessages";
import type { expressions } from "./expressions";

export type Scope = {
  owner: string;
  start: number;
  end: number;
  method?: Signature;
  enclosingClass?: Node;
};
export type KotlinSyntax = SourceSymbols & {
  calls: ResolvedCall[];
  attributes: AnnotationAttribute[];
  defaultKeys?: Set<string>;
  dynamic: { prefix: string; suffix: string }[];
  facts: Omit<SourceFacts, "argumentsOf">;
};

/**
 * Collects file declarations before examining their uses, including functions
 * declared below a caller. Only names and parameter metadata are exported.
 *
 * @param root Root node of this source file.
 * @param source Kotlin source text.
 * @param result File summary that receives imports and exported symbols.
 * @param reader Helpers scoped to this syntax tree.
 */
export function declarations(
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
    ...(root.hasError ? ["class", "object"] : []),
    "class_declaration",
    "object_declaration",
    "function_declaration",
    ...(source.includes("constructor") ? ["secondary_constructor"] : []),
    "property_declaration",
    "assignment",
    "call_expression",
    "annotation",
  ]);
  const imports = new Map<string, string>();
  const wildcards: string[] = [];
  let pkg = "";
  let wildcard: string | undefined;
  const scopes: Scope[] = [];
  const pending: [Node, Scope][] = [];
  const constants = new Map<string, { value: Node; owner: string }>();
  const formatters: [Node, Scope][] = [];
  const hasFormatter = source.includes("MessageFormat");
  const qualify = (name: string) =>
    imports.get(name) ?? (pkg && !name.includes(".") ? pkg + "." + name : name);
  const define = (id: string, value: SymbolValue) =>
    symbols.set(id, symbols.has(id) ? null : value);
  const registerConstructor = (
    node: Node,
    owner: string,
    fields: Node[],
    delegate?: Node,
  ) => {
    const list = delegate && child(delegate, "value_arguments");
    const params = fields.map((field) => {
      const name = text(child(field, "simple_identifier")!);
      const type = argumentType(
        text(child(field, "user_type") ?? field.lastNamedChild!),
      );
      const fallback = field.children.some((c) => c.type === "=")
        ? extent(field.lastNamedChild!)
        : undefined;
      const rest =
        /^\s*vararg\b/.test(text(field)) ||
        (field.previousNamedSibling?.type === "parameter_modifiers" &&
          text(field.previousNamedSibling).includes("vararg"));
      return { name, type: rest ? "Array" : type, fallback, rest };
    });
    const signature = { owner, params };
    (facts.constructors ??= []).push(signature);
    for (const [index, param] of params.entries()) {
      register(param.name, {
        start: node.startIndex,
        end: node.endIndex,
        type: param.type,
        origin: constructorSlot(signature, index),
        count: param.type === "Array" ? `param:${index}` : 1,
      });
    }
    if (list) {
      pending.push([delegate!, scopes[scopes.length - 1]]);
    }
  };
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
      if (child(node, "wildcard_import")) {
        if (/^(javax|jakarta)\.validation\.constraints$/.test(name)) {
          wildcard = name;
        } else {
          wildcards.push(name);
        }
        continue;
      }
      const alias = child(node, "import_alias");
      imports.set(
        alias ? text(alias.lastNamedChild!) : name.split(".").pop()!,
        name,
      );
      if (!/^(?:java|kotlin|org\.springframework)\./.test(name)) {
        facts.imports.add(name);
      }
    } else if (kind === "class" || kind === "object") {
      // Compact classes can share a recovery node. Bind the constructor
      // and its companion to the same owner, up to the matching brace.
      const parent = node.parent!;
      const name = node.nextSibling;
      if (parent.type === "ERROR" && name?.type === "simple_identifier") {
        const owner = scope.owner ? scope.owner + "." + text(name) : text(name);
        const recovered = {
          owner,
          start: name.startIndex,
          end: parent.endIndex,
        };
        let depth = 0;
        for (const brace of parent.descendantsOfType(
          ["{", "}"],
          name.endPosition,
        )) {
          depth += brace.type === "{" ? 1 : -1;
          if (depth === 0) {
            recovered.end = brace.endIndex;
            break;
          }
        }
        scopes.push(recovered);
      }
    } else if (kind === "class_declaration" || kind === "object_declaration") {
      const type = text(child(node, "type_identifier")!);
      const owner =
        scope.owner === pkg ? qualify(type) : scope.owner + "." + type;
      scopes.push({
        owner,
        start: node.startIndex,
        end: node.endIndex,
        enclosingClass: node,
      });
      const ctor = child(node, "primary_constructor");
      if (ctor) {
        const modifiers = node.firstNamedChild!;
        const annotation =
          modifiers.type === "modifiers" &&
          /\bannotation\b/.test(text(modifiers));
        const constraint =
          annotation &&
          modifiers.namedChildren.some((mod) => {
            if (mod.type !== "annotation") {
              return false;
            }
            const ref = mod.lastNamedChild!;
            const type =
              ref.type === "constructor_invocation"
                ? ref.firstNamedChild!
                : ref;
            const name = text(type);
            return isConstraintMarker(imports.get(name) ?? name);
          });
        const fields = ctor.namedChildren.filter(
          (c) => c.type === "class_parameter",
        );
        if (!annotation) {
          const base = child(node, "delegation_specifier");
          registerConstructor(
            node,
            owner,
            fields,
            base && child(base, "constructor_invocation"),
          );
          continue;
        }
        const attributes: string[] = [];
        for (const field of fields) {
          const fieldName = text(child(field, "simple_identifier")!);
          attributes.push(fieldName);
          if (fieldName === "message" && constraint) {
            // Resolve defaults after constants have been collected.
            pending.push([field, scopes[scopes.length - 1]]);
          }
          register(fieldName, {
            start: node.startIndex,
            end: node.endIndex,
            type: text(field.lastNamedChild!),
            count: "unknown",
          });
        }
        define("@" + owner, { fields: attributes, constraint });
      }
    } else if (kind === "secondary_constructor") {
      scopes.push({
        owner: scope.owner,
        start: node.startIndex,
        end: node.endIndex,
        enclosingClass: scope.enclosingClass,
      });
      const fields = child(
        node,
        "function_value_parameters",
      )!.namedChildren.filter((c) => c.type === "parameter");
      registerConstructor(
        node,
        scope.owner,
        fields,
        child(node, "constructor_delegation_call"),
      );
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
        : /^(?:arrayOf|emptyArray)\b/.test(text(value))
          ? "Array"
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
        origin:
          stable && local && value.type === "simple_identifier"
            ? variable(text(value), value.startIndex)?.origin
            : undefined,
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
        const owner = scope.owner;
        const id = owner + "#" + name;
        if (literal !== undefined) {
          define(id, literal);
        } else {
          constants.set(id, { value, owner });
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
    constants,
    wildcard,
    wildcards,
    imports,
    qualify,
  };
}
