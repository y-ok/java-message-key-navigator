import type { SyntaxNode } from "@lezer/common";
import {
  argumentType,
  constructorSlot,
  directTextType,
  factoryLookup,
} from "../constructors";
import {
  localFacts,
  lookup,
  parameter,
  textOutput,
  type ArgumentCount,
  type JavaCall,
  type MethodCall,
  type SourceFacts,
} from "../model";
import { isStandardDescriptor } from "../validationMessages";
import {
  constantString,
  declarationOf,
  elements,
  javaImports,
  literal,
  parseJava,
} from "./javaAst";
import { messageFormats, outputValues } from "./javaMessageApis";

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

const factsByTree = new WeakMap<object, SourceFacts>();

/**
 * Extracts literal references and parameter forwarding from the shared AST.
 * Resolves direct local aliases and fixed reflection targets without executing
 * any Java code. Computed strings do not give reliable argument mappings.
 *
 * @param source Full text of a Java compilation unit.
 */
export function javaFacts(source: string): SourceFacts {
  const ast = parseJava(source);
  if (!("root" in ast)) {
    return ast.summary;
  }
  const cached = factsByTree.get(ast);
  if (cached) {
    return cached;
  }
  const text = (node: SyntaxNode | null) =>
    node ? source.slice(node.from, node.to) : "";
  const pkg = ast.root.getChild("PackageDeclaration");
  const prefix = pkg ? text(pkg).slice(7, -1).trim() + "." : "";
  const { imports, staticImports } =
    ast.importNames ?? javaImports(source, ast.root);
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
  // Resolve only stable array lengths. A reference to a formal parameter
  // stays symbolic until its caller supplies an actual array or varargs.
  const argumentCount = (expression: SyntaxNode): ArgumentCount => {
    let node = resolveAlias(expression);
    if (node.name === "MethodInvocation") {
      // A name/arity match elsewhere in the file is insufficient evidence.
      // Only a single unconditional array return in this class is stable.
      if (!["MethodName", "this"].includes(node.firstChild!.name)) {
        return "unknown";
      }
      const body = enclosing(node, "ClassBody");
      const name = text(node.getChild("MethodName"));
      const arity = elements(node.getChild("ArgumentList")!).length;
      const methods = body
        ?.getChildren("MethodDeclaration")
        .filter(
          (method) =>
            text(method.getChild("Definition")) === name &&
            elements(method.getChild("FormalParameters")!).length === arity,
        );
      const block = methods?.length === 1 && methods[0].getChild("Block");
      const result =
        block &&
        elements(block).length === 1 &&
        block.getChild("ReturnStatement")?.getChild("ArrayCreationExpression");
      if (!result) {
        return "unknown";
      }
      node = result;
    }
    if (node.name === "null") {
      return 0;
    }
    const initializer =
      node.name === "ArrayInitializer"
        ? node
        : node.getChild("ArrayInitializer");
    if (initializer) {
      return elements(initializer).length;
    }
    if (node.name === "ArrayCreationExpression") {
      const length = /^\[\s*(0|[1-9]\d*)\s*\]$/.exec(
        text(node.getChild("Dimension")),
      );
      return length ? Number(length[1]) : "unknown";
    }
    if (node.name === "Identifier") {
      const declaration = declarationOf(source, node, text(node));
      if (declaration && reassigned(node, declaration)) {
        return "unknown";
      }
      if (declaration?.name === "FormalParameter") {
        if (!declaration.getChild("ArrayType")) {
          return 1;
        }
        const index = elements(declaration.parent!).findIndex(
          (p) => p.from === declaration.from,
        );
        return `param:${index}`;
      }
      const rest = (
        enclosing(node, "MethodDeclaration") ??
        enclosing(node, "ConstructorDeclaration")
      )
        ?.getChild("FormalParameters")
        ?.getChild("SpreadParameter");
      if (
        rest &&
        text(rest.getChild("VariableDeclarator")) === text(node) &&
        !reassigned(node, rest)
      ) {
        return rest.parent!.parent!.name === "ConstructorDeclaration"
          ? `param:${elements(rest.parent!).length - 1}`
          : "varargs";
      }
    }
    // A single scalar literal passed to a varargs method supplies one value.
    return node.name.endsWith("Literal") ? 1 : "unknown";
  };
  const argumentsOf = (call: JavaCall) => call.args.map(argumentCount);
  const facts: SourceFacts = {
    methods: ast.methods,
    edges: [],
    references: [],
    imports: new Set(),
  };
  const readConstant = (name: string) =>
    (facts.constantReads ??= new Set()).add(name);
  // Keep possible values separate from diagnostics. A reassigned variable
  // can reach the lookup along more than one control-flow path.
  const remember = (value: SyntaxNode) => {
    if (value.name === "StringLiteral") {
      (facts.possibleKeys ??= new Set()).add(literal(source, value)!.value);
    }
  };
  const collectKey = (arg: SyntaxNode) => {
    const node = resolveAlias(arg);
    if (node.name !== "Identifier" && node.name !== "FieldAccess") {
      remember(node);
      return;
    }
    const name = text(node).replace(/\s/g, "");
    const dot = name.lastIndexOf(".");
    const owner = name.substring(0, dot);
    const id = name.slice(dot + 1);
    if (owner && owner !== "this") {
      const type =
        imports.get(owner) ?? (owner.includes(".") ? owner : prefix + owner);
      readConstant(type + "#" + id);
      return;
    }
    const decl = declarationOf(source, node, name);
    if (!decl) {
      const imported = staticImports.get(id);
      if (imported) {
        readConstant(imported.replace(/\.([^.]+)$/, "#$1"));
      }
      return;
    }
    for (const variable of decl.getChildren("VariableDeclarator")) {
      if (text(variable.getChild("Definition")) === id) {
        remember(variable.lastChild!);
      }
    }
    for (const target of ast.assignments) {
      if (
        target.from < node.from &&
        text(target) === name &&
        declarationOf(source, target, name)?.from === decl.from
      ) {
        remember(target.parent!.lastChild!);
      }
    }
  };
  const parameters = ast.constructors && new Map<number, string>();
  const fromExpression = (expression: SyntaxNode) => {
    const node = resolveAlias(expression);
    if (node.name === "Identifier") {
      const decl = declarationOf(source, node, text(node));
      if (decl?.name !== "FormalParameter" || reassigned(node, decl)) {
        return;
      }
      const slot = parameters?.get(decl.from);
      if (slot) {
        return slot;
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
  const typeOf = (node: SyntaxNode) =>
    argumentType(
      text(
        node.getChild("ArrayType") ??
          node.getChild("TypeName") ??
          node.getChild("ScopedTypeName"),
      ),
    );
  const methodCall = (node: SyntaxNode): MethodCall => {
    const name = text(node.getChild("MethodName"));
    const receiver = node.firstChild!;
    const unqualified = receiver.name === "MethodName";
    const base = resolveAlias(receiver);
    const chained =
      receiver.name === "MethodInvocation" ? methodCall(receiver) : undefined;
    const owner =
      unqualified || chained
        ? ""
        : text(base.name === "ObjectCreationExpression" ? base : receiver);
    const target =
      unqualified && staticImports.has(name)
        ? staticImports.get(name)!.replace(/\.([^.]+)$/, "#$1")
        : (chained ? "" : receiverType(node, owner)) + "#" + name;
    const types = elements(node.getChild("ArgumentList")!).map((arg) => {
      if (arg.name === "StringLiteral") {
        return "String";
      }
      if (arg.name === "IntegerLiteral") {
        return "Int";
      }
      const decl =
        arg.name === "Identifier" && declarationOf(source, arg, text(arg));
      return typeOf(decl || arg);
    });
    return { target, types, receiver: chained };
  };
  const constructorOwner = (name: string) =>
    directTextType.test(name) && !imports.has(name) ? name : qualify(name);
  const construct = (owner: string, nodes: SyntaxNode[]) => {
    const args = nodes.map((arg) => {
      const expr = resolveAlias(arg);
      const declared =
        expr.name === "Identifier" && declarationOf(source, expr, text(expr));
      const value = constantString(source, expr, new Map());
      const key =
        typeof value === "string"
          ? {
              value,
              start: arg.from + Number(arg.name === "StringLiteral"),
              end: arg.to - Number(arg.name === "StringLiteral"),
            }
          : undefined;
      const type = key
        ? "String"
        : expr.name === "ArrayCreationExpression"
          ? "Array"
          : declared
            ? typeOf(declared)
            : typeOf(arg);
      return {
        type,
        key,
        method:
          expr.name === "MethodInvocation" && !type
            ? methodCall(expr)
            : undefined,
        origin: fromExpression(expr),
        count: argumentCount(expr),
      };
    });
    if (args.some((a) => a.key || a.origin)) {
      (facts.creations ??= []).push({ owner, args });
    }
  };
  for (const ctor of ast.constructors ?? []) {
    const owner = ownerOf(ctor);
    const list = ctor.getChild("FormalParameters")!;
    const fields = elements(list);
    const delegate = ctor
      .getChild("ConstructorBody")
      ?.getChild("ExplicitConstructorInvocation");
    const invocation = delegate?.getChild("ArgumentList");
    const inputs = invocation ? elements(invocation) : [];

    const params = fields.map((field) => {
      const rest = field.name === "SpreadParameter";
      const name = text(
        field.getChild(rest ? "VariableDeclarator" : "Definition"),
      );
      return { name, rest, type: rest ? "Array" : typeOf(field) };
    });
    const signature = { owner, params };
    (facts.constructors ??= []).push(signature);
    fields.forEach((field, i) =>
      parameters!.set(field.from, constructorSlot(signature, i)),
    );
    if (inputs.length) {
      const base = text(ctor.parent!.parent!.getChild("Superclass")).replace(
        /^extends\s+/,
        "",
      );
      const target = delegate!.getChild("this")
        ? owner
        : constructorOwner(base);
      construct(target, inputs);
    }
  }
  for (const creation of ast.creations ?? []) {
    const list = creation.getChild("ArgumentList");
    if (list?.getChild(")")) {
      const type = creation.getChild("GenericType") ?? creation;
      const name = text(
        type.getChild("ScopedTypeName") ?? type.getChild("TypeName"),
      );
      construct(constructorOwner(name), elements(list));
    }
  }
  const formats = source.includes("MessageFormat")
    ? messageFormats(ast.calls, text, qualify, resolveAlias, argumentCount)
    : undefined;
  const recordLookup = (call: JavaCall, count: ArgumentCount) => {
    if (call.key) {
      facts.references.push({
        slot: lookup,
        key: call.key,
        call,
        localCount: typeof count === "number" ? count : "unknown",
      });
    } else {
      const origin = fromExpression(call.args[0]);
      if (origin) {
        facts.edges.push(
          count === 0 ? [lookup, origin] : [lookup, origin, count],
        );
      }
    }
  };
  for (const call of ast.calls) {
    if (!call.args.length) {
      continue;
    }
    const first = call.args[0];
    if (
      (first.name === "Identifier" || first.name === "FieldAccess") &&
      !/^(?:java\.lang\.)?System\.(?:out|err)\./.test(call.target)
    ) {
      collectKey(first);
    }
    const formatCount = formats?.get(call.node.to);
    if (
      call.spring ||
      (!call.key &&
        factoryLookup(
          call.target,
          call.args.length,
          text(call.args[call.args.length - 1]),
        ))
    ) {
      // Direct Spring literals already have a call-site check. Only a later
      // formatting step can change the count for an unformatted lookup.
      if (call.key && formatCount === undefined) {
        continue;
      }
      let count: ArgumentCount = "unknown";
      if (call.args.length === 1) {
        count = 0;
      } else if (call.args.length === 3 || call.args.length === 4) {
        count = argumentCount(call.args[1]);
      }
      if (count === 0) {
        recordLookup(call, formatCount ?? 0);
      } else if (!call.key) {
        recordLookup(call, count);
      }
      continue;
    }
    const split = call.target.lastIndexOf(".");
    const name = call.target.slice(split + 1);
    const owner = receiverType(call.node, call.target.substring(0, split));
    if (name === "getString" && call.args.length === 1) {
      const factory = /^([\w$.]+)\.getBundle\(/.exec(
        text(resolveAlias(call.node.firstChild!)),
      );
      if (
        owner === "java.util.ResourceBundle" ||
        (factory && qualify(factory[1]) === "java.util.ResourceBundle")
      ) {
        recordLookup(call, formatCount ?? "unknown");
        continue;
      }
    }
    if (!owner) {
      continue;
    }
    const output = outputValues(source, call, owner, name);
    if (output) {
      for (const value of output) {
        const origin = fromExpression(value);
        if (origin) {
          facts.edges.push([textOutput, origin]);
        }
      }
      continue;
    }
    let bindings: ArgumentCount[] | undefined;
    for (const [index, arg] of call.args.entries()) {
      const slot = parameter(owner, name, call.args.length, index);
      const key = index === 0 ? call.key : literal(source, arg);
      if (key) {
        // Only a wrapper with a literal argument can need deferred binding.
        // Other snapshots need not keep the entire resolver closure alive.
        facts.argumentsOf = argumentsOf;
        facts.references.push({ slot, key, call, formatCount });
        continue;
      }
      const origin = fromExpression(arg);
      if (origin) {
        bindings ??= argumentsOf(call);
        facts.edges.push([slot, origin, ...bindings]);
      }
    }
  }
  for (const { target, key, name } of ast.attributes) {
    if (isStandardDescriptor(name, target, key.value)) {
      continue;
    }
    facts.references.push({
      slot: qualify(name) + target.slice(target.indexOf("#")),
      key,
    });
  }
  const summary =
    facts.methods ||
    facts.constructors ||
    facts.creations ||
    facts.references.length ||
    facts.edges.length ||
    facts.constantReads ||
    facts.possibleKeys ||
    facts.imports.size
      ? facts
      : localFacts;
  factsByTree.set(ast, summary);
  return summary;
}
