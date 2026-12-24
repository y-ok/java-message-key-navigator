import type { SyntaxNode } from "@lezer/common";
import type { AnnotationAttribute } from "../model";
import type { SymbolIndex, SourceSymbols } from "../SymbolIndex";
import { standardConstraint } from "../validationMessages";
import { constantString, javaImports, type JavaAst } from "./javaAst";

/**
 * Links a Java snapshot without writing workspace-dependent values into
 * the cached syntax tree. Only names and resolved values enter the index.
 *
 * @param ast Source-local syntax.
 * @param source Text for the node ranges.
 * @param path Current source path.
 * @param index Declarations from other files.
 */
export function linkJava(
  ast: JavaAst,
  source: string,
  path: string,
  index: SymbolIndex,
) {
  const symbols: SourceSymbols = { exports: new Map(), reads: new Set() };
  const text = (node: SyntaxNode) => source.slice(node.from, node.to);
  const pkg = ast.root.getChild("PackageDeclaration");
  const prefix = pkg ? text(pkg).slice(7, -1).trim() + "." : "";
  const { imports, staticImports, staticOwners, packages } =
    ast.importNames ?? javaImports(source, ast.root);
  const owners = (name: string) => {
    const [head] = name.split(".");
    const imported = imports.get(head);
    if (imported) {
      return [imported + name.slice(head.length)];
    }
    if (/^[a-z]\w*\./.test(name)) {
      return [name];
    }
    return [prefix + name, ...packages.map((p) => p + "." + name)];
  };
  const lookup = (name: string) => {
    if (symbols.exports.has(name)) {
      return symbols.exports.get(name);
    }
    symbols.reads.add(name);
    return index.lookup(path, name);
  };
  const ownerOf = (node: SyntaxNode) => {
    const names: string[] = [];
    for (let n: SyntaxNode | null = node; n; n = n.parent) {
      if (
        /^(?:Class|Interface|AnnotationType|Enum|Record)Declaration$/.test(
          n.name,
        )
      ) {
        names.unshift(
          text((n.getChild("Definition") ?? n.getChild("Identifier"))!),
        );
      }
    }
    return prefix + names.join(".");
  };

  // Publish the hierarchy, not copies of inherited constants. A later edit
  // to a parent then invalidates just the readers of that constant.
  const parents = new Map<string, string[]>();
  for (const base of ast.bases ?? []) {
    const owner = ownerOf(base.parent!);
    const list = parents.get(owner) ?? [];
    const types = base.getChild("InterfaceTypeList") ?? base;
    for (const type of types
      .getChildren("TypeName")
      .concat(types.getChildren("ScopedTypeName"))) {
      list.push(...owners(text(type)));
    }
    parents.set(owner, list);
    symbols.exports.set("^" + owner, { parents: list });
  }

  const fields = new Map<string, SyntaxNode>();
  for (const field of ast.fields ?? []) {
    const declaration = field.parent!.parent!;
    if (!declaration.name.endsWith("Declaration")) {
      continue;
    }
    const owner = ownerOf(declaration);
    for (const item of field.getChildren("VariableDeclarator")) {
      fields.set(
        owner + "#" + text(item.getChild("Definition")!),
        item.lastChild!,
      );
    }
  }
  const values = new Map<number, string | bigint | undefined>();
  let candidates: Set<string> | undefined;
  const evaluate = (name: string): string | bigint | undefined => {
    const expr = fields.get(name);
    if (expr) {
      // Resolve qualified forward references lazily. A cycle has no value.
      fields.delete(name);
      symbols.exports.set(name, null);
      const value = constantString(source, expr, values, external);
      if (value !== undefined) {
        symbols.exports.set(name, value);
      }
      return value;
    }
    const value = lookup(name);
    return typeof value === "string" || typeof value === "bigint"
      ? value
      : undefined;
  };
  const external = (node: SyntaxNode): string | bigint | undefined => {
    const name = text(node).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|\s/g, "");
    const qualified = staticImports.get(name) ?? name;
    const dot = qualified.lastIndexOf(".");
    const id = qualified.slice(dot + 1);
    const roots =
      dot >= 0
        ? owners(qualified.slice(0, dot))
        : [...staticOwners, ownerOf(node)];
    const remaining = new Set(roots);
    const matches = new Set<string | bigint>();
    for (const type of remaining) {
      const field = type + "#" + id;
      const value = evaluate(field);
      if (value !== undefined) {
        matches.add(value);
        continue;
      }
      candidates?.add(field);
      const base = lookup("^" + type);
      if (base && typeof base === "object" && "parents" in base) {
        for (const parent of base.parents) {
          remaining.add(parent);
        }
      }
    }
    return matches.size === 1 ? matches.values().next().value : undefined;
  };
  for (const name of fields.keys()) {
    evaluate(name);
  }

  for (const [name, constraint] of ast.types ?? []) {
    symbols.exports.set("@" + prefix + name, { constraint, fields: [] });
  }
  const resolveType = (attribute: AnnotationAttribute) => {
    const { name, target } = attribute;
    if (
      target.endsWith("#message") &&
      attribute.constraint === undefined &&
      !standardConstraint.test(name)
    ) {
      for (const owner of owners(name)) {
        const type = lookup("@" + owner);
        if (type && typeof type === "object" && "constraint" in type) {
          return { ...attribute, constraint: type.constraint };
        }
      }
    }
    return attribute;
  };
  const attributes = ast.attributes.map(resolveType);
  for (const { expr, ...attribute } of ast.pending ?? []) {
    candidates = new Set();
    const value = constantString(source, expr, values, external)?.toString();
    if (value !== undefined) {
      attributes.push(
        resolveType({
          ...attribute,
          constraint: ast.types?.get(attribute.name),
          key: { value, start: expr.from, end: expr.to },
        }),
      );
    } else {
      for (const name of candidates) {
        (symbols.unresolved ??= new Set()).add(name);
      }
    }
  }
  return { ...ast, attributes, ...symbols };
}
