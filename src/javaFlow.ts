import type { SyntaxNode } from "@lezer/common";
import {
  declarationOf,
  elements,
  literal,
  parseJava,
  type JavaCall,
  type KeyLiteral,
} from "./javaAst";

/**
 * Edges run backwards from a message lookup to the parameter or attribute
 * supplying its key. Source and bytecode use the same qualified identifiers.
 */
export type Edge = [destination: string, origin: string];
export const lookup = "MessageSource.getMessage";
export type Reference = {
  slot: string;
  key: KeyLiteral;
  call?: JavaCall;
  index: number;
};
export type JavaFacts = {
  edges: Edge[];
  references: Reference[];
  imports: Set<string>;
};

/**
 * Identifies one parameter of a particular method, including its arity.
 *
 * @param owner Qualified class name.
 * @param name Method name.
 * @param count Number of arguments.
 * @param index Zero-based parameter position.
 */
export function parameter(
  owner: string,
  name: string,
  count: number | "*",
  index: number,
) {
  return owner + "#" + name + "/" + count + ":" + index;
}

/**
 * Finds a containing declaration without crossing another class boundary.
 *
 * @param node Syntax node in the current scope.
 * @param kind Declaration to find.
 */
function enclosing(node: SyntaxNode, kind: string) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === kind) {
      return parent;
    }
    if (parent.name === "ClassDeclaration") {
      break;
    }
  }
  return null;
}

const factsByTree = new WeakMap<object, JavaFacts>();

/**
 * Extracts literal references and parameter forwarding from the shared AST.
 * Resolves direct local aliases and fixed reflection targets without executing
 * any Java code. Computed strings do not give reliable argument mappings.
 *
 * @param source Full text of a Java compilation unit.
 */
export function javaFacts(source: string): JavaFacts {
  const ast = parseJava(source);
  const cached = factsByTree.get(ast);
  if (cached) {
    return cached;
  }
  const facts: JavaFacts = { edges: [], references: [], imports: new Set() };
  factsByTree.set(ast, facts);
  const text = (node: SyntaxNode | null) =>
    node ? source.slice(node.from, node.to) : "";
  const pkg = ast.root.getChild("PackageDeclaration");
  const prefix = pkg ? text(pkg).slice(7, -1).trim() + "." : "";
  const imports = new Map<string, string>();
  for (const imp of ast.root.getChildren("ImportDeclaration")) {
    const type = imp.getChild("ScopedIdentifier");
    if (type && !imp.getChild("Asterisk") && !imp.getChild("static")) {
      const path = text(type);
      imports.set(path.split(".").pop()!, path);
    }
  }
  const qualify = (name: string) => {
    const imported =
      imports.get(name) ??
      (/^[a-z][\w.]*\.[A-Z][\w$]*$/.test(name) ? name : undefined);
    if (imported) {
      if (!/^(java|javax|org\.springframework)\./.test(imported)) {
        facts.imports.add(imported);
      }
      return imported;
    }
    return name.includes(".") ? name : prefix + name;
  };
  const ownerOf = (node: SyntaxNode) => {
    const type = enclosing(node, "ClassDeclaration")?.getChild("Definition");
    return type ? qualify(text(type)) : "";
  };
  const receiverType = (node: SyntaxNode, receiver: string) => {
    if (!receiver || receiver === "this") {
      return ownerOf(node);
    }
    const decl = declarationOf(source, node, receiver);
    if (decl) {
      const type =
        decl.getChild("TypeName") ??
        decl.getChild("ScopedTypeName") ??
        decl.getChild("var");
      if (!type) {
        return "";
      }
      let name = text(type);
      if (name === "var") {
        const annotation =
          /\.get(?:Declared)?Annotation\(\s*([\w$.]+)\.class\s*\)/.exec(
            text(decl),
          );
        if (!annotation) {
          return "";
        }
        name = annotation[1];
      }
      if (/^(Object|String|Class|Method)$/.test(name)) {
        return "";
      }
      return qualify(name);
    }
    const instance = /^new\s+([\w$.]+)\(/.exec(receiver);
    if (instance) {
      return qualify(instance[1]);
    }
    if (/^[\w$.]+$/.test(receiver)) {
      return qualify(receiver);
    }
    return "";
  };
  const reassigned = (name: SyntaxNode, decl: SyntaxNode) =>
    ast.assignments.some(
      (target) =>
        target.from > decl.from &&
        target.from < name.from &&
        text(target) === text(name),
    );
  const resolveAlias = (node: SyntaxNode, depth = 0): SyntaxNode => {
    if (
      node.name === "CastExpression" ||
      node.name === "ParenthesizedExpression"
    ) {
      return resolveAlias(
        node.name === "CastExpression"
          ? node.lastChild!
          : node.lastChild!.prevSibling!,
        depth,
      );
    }
    if (node.name === "Identifier" && depth < 8) {
      const decl = declarationOf(source, node, text(node));
      if (decl?.name === "LocalVariableDeclaration") {
        const variable = decl
          .getChildren("VariableDeclarator")
          .find((item) => text(item.getChild("Definition")) === text(node))!;
        const init = variable.getChild("AssignOp")?.nextSibling;
        if (init && !reassigned(node, decl)) {
          return resolveAlias(init, depth + 1);
        }
      }
    }
    return node;
  };
  const fromExpression = (expression: SyntaxNode) => {
    const node = resolveAlias(expression);
    if (node.name === "Identifier") {
      const decl = declarationOf(source, node, text(node));
      if (decl?.name !== "FormalParameter" || reassigned(node, decl)) {
        return;
      }
      const method = enclosing(decl, "MethodDeclaration");
      const name = method?.getChild("Definition");
      if (!name) {
        return;
      }
      const params = elements(decl.parent!);
      const rest = params.length === 2 && params[1].name === "SpreadParameter";
      // Without overload resolution an ambiguous method cannot establish a role.
      if (
        method!
          .parent!.getChildren("MethodDeclaration")
          .some(
            (other) =>
              other.from !== method!.from &&
              text(other.getChild("Definition")) === text(name) &&
              (rest ||
                elements(other.getChild("FormalParameters")!).length ===
                  params.length),
          )
      ) {
        return;
      }
      return parameter(
        ownerOf(decl),
        text(name),
        rest ? "*" : params.length,
        params.findIndex((p) => p.from === decl.from),
      );
    }
    if (node.name !== "MethodInvocation") {
      return;
    }
    const method = text(node.getChild("MethodName")!);
    const receiver = node.firstChild!;
    if (method === "invoke") {
      const reflected = text(resolveAlias(receiver));
      const member =
        /^([\w$.]+)\.class\.get(?:Declared)?Method\(\s*"([\w$]+)"\s*\)$/.exec(
          reflected,
        );
      if (member) {
        return qualify(member[1]) + "#" + member[2];
      }
      return;
    }
    if (
      receiver.name === "MethodName" ||
      elements(node.getChild("ArgumentList")!).length
    ) {
      return;
    }
    const type = receiverType(node, text(receiver));
    if (type) {
      return type + "#" + method;
    }
  };
  for (const call of ast.calls) {
    if (
      !call.args.length ||
      /^(?:java\.lang\.)?System\.(out|err)\./.test(call.target)
    ) {
      continue;
    }
    const split = call.target.lastIndexOf(".");
    const name = call.target.slice(split + 1);
    const owner = call.spring
      ? ""
      : receiverType(call.node, call.target.substring(0, split));
    if (!call.spring && !owner) {
      continue;
    }
    for (const [index, arg] of call.args.entries()) {
      if (call.spring && index > 0) {
        break;
      }
      const slot = call.spring
        ? lookup
        : parameter(owner, name, call.args.length, index);
      const key = index === 0 ? call.key : literal(source, arg);
      if (key) {
        if (!call.spring) {
          facts.references.push({ slot, key, index, call });
        }
      } else {
        const origin = fromExpression(arg);
        if (origin) {
          facts.edges.push([slot, origin]);
        }
      }
    }
  }
  for (const { target, key, name } of ast.attributes) {
    facts.references.push({
      slot: qualify(name) + target.slice(target.indexOf("#")),
      key,
      index: 0,
    });
  }
  return facts;
}
