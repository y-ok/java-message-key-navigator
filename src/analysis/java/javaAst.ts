import type { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/java";
import { argumentType } from "../constructors";
import { addConstants, decodeString } from "../literals";
import {
  localFacts,
  type AnnotationAttribute,
  type JavaCall,
  type KeyLiteral,
  type MethodResult,
  type ResolvedCall,
  type SourceFacts,
} from "../model";
import {
  isConstraintMarker,
  recordConstraintDefault,
  standardConstraint,
} from "../validationMessages";

/**
 * Collects Java syntax shared by the message key providers.
 */
export interface JavaAst {
  /**
   * Compilation unit containing imports and package declarations.
   */
  root: SyntaxNode;
  /**
   * Assignments that can invalidate a parameter or local alias.
   */
  assignments: SyntaxNode[];
  /**
   * Class and interface constants potentially referenced by another file.
   */
  fields?: SyntaxNode[];
  bases?: SyntaxNode[];
  constructors?: SyntaxNode[];
  methods?: MethodResult[];
  creations?: SyntaxNode[];
  /**
   * Invocations with a closing parenthesis, including nested helper calls.
   */
  calls: JavaCall[];
  /**
   * Literal attributes identified by `AnnotationName#attributeName` and the
   * offset of the owning annotation, so siblings can be distinguished from
   * attributes on a different occurrence of the same annotation.
   */
  attributes: AnnotationAttribute[];
  /**
   * Provider defaults referenced without a message attribute.
   */
  defaultKeys?: Set<string>;
  /**
   * Constants read through an annotation, resolved by the workspace index.
   */
  pending?: (Omit<AnnotationAttribute, "key"> & { expr: SyntaxNode })[];
  types?: Map<string, boolean>;
  externalType?: boolean;
  /**
   * Imports already resolved for annotation attributes during this parse.
   */
  importNames?: ReturnType<typeof javaImports>;
  /**
   * Array lengths indexed by helper name and parameter count, such as
   * `buildArgs/2`.
   */
  arrayReturns?: Map<string, number>;
}

/**
 * Returns direct list elements in source order, skipping delimiters, comments,
 * and error nodes. Nested expressions count as single elements.
 *
 * @param list Argument list, formal parameter list, or array initializer.
 */
export function elements(list: SyntaxNode): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  for (let n = list.firstChild; n; n = n.nextSibling) {
    if (
      !n.type.isError &&
      !/^(?:[(){},]|BlockComment|LineComment)$/.test(n.name)
    ) {
      result.push(n);
    }
  }
  return result;
}

/**
 * Decodes a string or character literal and preserves its source range. Returns
 * `undefined` for other expressions, including concatenations.
 *
 * @param source Java source text containing the expression.
 * @param node Argument or annotation value to inspect.
 */
export function literal(
  source: string,
  node: SyntaxNode,
): KeyLiteral | undefined {
  if (node.name !== "StringLiteral" && node.name !== "CharacterLiteral") {
    return undefined;
  }
  const start = node.from + 1;
  const end = node.to - 1;
  const value = decodeString(source.slice(start, end));
  return { value, start, end };
}

/**
 * Finds the nearest variable declaration. An explicit this qualifier limits
 * the search to fields.
 *
 * @param source Java source text containing the reference.
 * @param call Node whose enclosing scopes are searched.
 * @param receiver Name of the reference, optionally qualified by this.
 */
export function declarationOf(
  source: string,
  call: SyntaxNode,
  receiver: string,
): SyntaxNode | undefined {
  const name = receiver.replace(/^this\./, "");
  for (let scope = call.parent; scope; scope = scope.parent) {
    const fields = scope.name === "ClassBody";
    if (!fields && receiver !== name) {
      continue;
    }
    let declarations: SyntaxNode[];
    if (fields) {
      declarations = scope.getChildren("FieldDeclaration");
    } else if (
      scope.name === "AnnotationTypeBody" ||
      scope.name === "InterfaceBody"
    ) {
      declarations = scope.getChildren("ConstantDeclaration");
    } else if (
      scope.name === "Block" ||
      scope.name === "Program" ||
      scope.name === "ConstructorBody"
    ) {
      declarations = scope
        .getChildren("LocalVariableDeclaration")
        .filter((d) => d.from < call.from);
    } else if (
      scope.name === "MethodDeclaration" ||
      scope.name === "ConstructorDeclaration" ||
      scope.name === "LambdaExpression"
    ) {
      declarations =
        scope.getChild("FormalParameters")?.getChildren("FormalParameter") ??
        [];
    } else {
      continue;
    }
    for (const declaration of declarations) {
      const variables =
        declaration.name === "FormalParameter"
          ? [declaration]
          : declaration.getChildren("VariableDeclarator");
      if (
        !variables.some((variable) => {
          const id = variable.getChild("Definition");
          return id && source.slice(id.from, id.to) === name;
        })
      ) {
        continue;
      }
      return declaration;
    }
  }
}

/**
 * Checks for a Spring MessageSource, falling back to the conventional name
 * only when the receiver has no local declaration.
 *
 * @param source Source containing the invocation.
 * @param call Invocation to inspect.
 * @param receiver Receiver before getMessage.
 */
function isMessageSource(source: string, call: SyntaxNode, receiver: string) {
  const declaration = declarationOf(source, call, receiver);
  if (!declaration) {
    return receiver.replace(/^this\./, "") === "messageSource";
  }
  const type =
    declaration.getChild("TypeName") ?? declaration.getChild("ScopedTypeName");
  return (
    !!type &&
    /^(?:org\.springframework\.context\.)?MessageSource$/.test(
      source.slice(type.from, type.to),
    )
  );
}

/**
 * Builds the method path from the receiver and method name, ignoring whitespace
 * and comments around dots.
 *
 * @param source Java source text containing the invocation.
 * @param method Method invocation node.
 */
function methodPath(source: string, method: SyntaxNode): string {
  const parts: string[] = [];
  let receiver = method.firstChild;
  while (receiver?.name === "FieldAccess") {
    const field = receiver.lastChild!;
    parts.unshift(source.slice(field.from, field.to));
    receiver = receiver.firstChild;
  }
  if (receiver && receiver.name !== "MethodName") {
    parts.unshift(source.slice(receiver.from, receiver.to));
  }
  const name = method.getChild("MethodName")!;
  parts.push(source.slice(name.from, name.to));
  return parts.join(".");
}

/**
 * Parses a method invocation and its optional literal key. Returns `undefined`
 * when the closing parenthesis is missing.
 *
 * @param source Java source text containing the invocation.
 * @param node Method invocation node.
 */
function readCall(source: string, node: SyntaxNode): JavaCall | undefined {
  const list = node.getChild("ArgumentList");
  if (!list?.getChild(")")) {
    return undefined;
  }
  const target = methodPath(source, node);
  const args = elements(list);
  let key = args.length ? literal(source, args[0]) : undefined;
  // Older callers accept single-quoted keys longer than a Java char. Recover
  // only an entire quoted argument in an otherwise recognized invocation.
  if (!key && list.firstChild?.nextSibling?.type.isError) {
    const quoted = /^\s*'([^'\r\n]+)'\s*(?=[,)])/.exec(
      source.slice(list.from + 1, list.to),
    );
    if (quoted) {
      const start = list.from + 2 + quoted[0].indexOf("'");
      key = { value: quoted[1], start, end: start + quoted[1].length };
    }
  }
  const spring =
    target.endsWith(".getMessage") &&
    isMessageSource(source, node, target.slice(0, -".getMessage".length));
  return { node, target, args, key, spring };
}

/**
 * Reads explicit imports for annotation lookup and parameter flow analysis.
 *
 * @param source Java source containing the imports.
 * @param root Root of this compilation unit.
 */
export function javaImports(source: string, root: SyntaxNode) {
  const imports = new Map<string, string>();
  const staticImports = new Map<string, string>();
  let wildcard: string | undefined;
  const staticOwners: string[] = [];
  const packages: string[] = [];
  for (const imp of root.getChildren("ImportDeclaration")) {
    const type = imp.getChild("ScopedIdentifier") ?? imp.getChild("Identifier");
    if (type) {
      const path = source.slice(type.from, type.to);
      if (imp.getChild("Asterisk")) {
        if (imp.getChild("static")) {
          staticOwners.push(path);
        } else if (/^(javax|jakarta)\.validation\.constraints$/.test(path)) {
          wildcard = path;
        } else {
          packages.push(path);
        }
        continue;
      }
      const names = imp.getChild("static") ? staticImports : imports;
      names.set(path.split(".").pop()!, path);
    }
  }
  return { imports, staticImports, staticOwners, wildcard, packages };
}

/**
 * Folds constant string expressions without evaluating Java code. Resolve
 * each declaration once, marking it unresolved while visiting its initializer
 * so that cyclic aliases cannot recurse indefinitely.
 *
 * @param source Current compilation unit.
 * @param node Message expression or constant initializer.
 * @param values Values by declaration offset for the current expression.
 * @param external Resolves references to constants declared in another file.
 */
export function constantString(
  source: string,
  node: SyntaxNode,
  values: Map<number, string | bigint | undefined>,
  external?: (node: SyntaxNode) => string | bigint | undefined,
): string | bigint | undefined {
  if (node.name === "StringLiteral" || node.name === "CharacterLiteral") {
    return literal(source, node)!.value;
  }
  if (node.name === "TextBlock") {
    const block = source.slice(node.from + 3, node.to - 3);
    const content = block
      .slice(block.indexOf("\n") + 1)
      .replace(/\\\r?\n[ \t]*/g, "");
    return decodeString(content.trimStart());
  }
  if (node.name === "IntegerLiteral") {
    const raw = source.slice(node.from, node.to).replace(/_/g, "");
    const value = raw.replace(/[lL]$/, "").replace(/^0(?=\d)/, "0o");
    try {
      return BigInt.asIntN(/[lL]$/.test(raw) ? 64 : 32, BigInt(value));
    } catch {
      // The incremental parser also accepts unfinished octal literals.
      return;
    }
  }
  if (node.name === "ParenthesizedExpression") {
    const [inner] = elements(node);
    return inner && constantString(source, inner, values, external);
  }
  if (node.name === "BinaryExpression") {
    const [left, op, right] = elements(node);
    if (!right || source.slice(op.from, op.to) !== "+") {
      return;
    }
    const first = constantString(source, left, values, external);
    const last = constantString(source, right, values, external);
    return addConstants(first, last);
  }
  if (node.name === "FieldAccess") {
    return external?.(node);
  }
  if (node.name !== "Identifier") {
    return;
  }
  const id = source.slice(node.from, node.to);
  const declaration = declarationOf(source, node, id);
  if (!declaration) {
    return external?.(node);
  }
  if (
    declaration.name !== "ConstantDeclaration" &&
    (!declaration.getChild("Modifiers")?.getChild("final") ||
      declaration.name === "FormalParameter")
  ) {
    return;
  }
  const item = declaration.getChildren("VariableDeclarator").find((field) => {
    const name = field.getChild("Definition")!;
    return source.slice(name.from, name.to) === id;
  })!;
  if (values.has(item.from)) {
    return values.get(item.from);
  }
  values.set(item.from, undefined);
  const value = constantString(source, item.lastChild!, values, external);
  values.set(item.from, value);
  return value;
}

/**
 * Retains the use-site range for compound values. Only unresolved expressions
 * need to be linked with declarations from the workspace.
 *
 * @param source Java compilation unit.
 * @param ast Summary being built.
 * @param expr Message attribute or default value.
 * @param attribute Owner and name of the attribute.
 */
function readMessage(
  source: string,
  ast: JavaAst,
  expr: SyntaxNode,
  attribute: Omit<AnnotationAttribute, "key">,
) {
  let key = literal(source, expr);
  if (!key) {
    const value = constantString(source, expr, new Map())?.toString();
    if (value === undefined) {
      (ast.pending ??= []).push({ ...attribute, expr });
      return;
    }
    key = { value, start: expr.from, end: expr.to };
  }
  if (key.value.includes("{") && !standardConstraint.test(attribute.name)) {
    ast.externalType = true;
  }
  ast.attributes.push({
    owner: attribute.owner,
    name: attribute.name,
    target: attribute.target,
    key,
  });
}

/**
 * Collects a default message declared by a Bean Validation constraint.
 *
 * @param source Java compilation unit.
 * @param node Annotation type declaration.
 * @param ast File receiving the declared key and its literal range.
 * @param types Annotation declarations in this compilation unit.
 */
function readConstraint(
  source: string,
  node: SyntaxNode,
  ast: JavaAst,
  types: Map<string, boolean>,
) {
  const type = node.getChild("Identifier");
  if (!type) {
    return;
  }
  const name = source.slice(type.from, type.to);
  const modifiers = node.getChild("Modifiers");
  const constraint = modifiers?.getChildren("Annotation").some((annotation) => {
    const type = annotation.firstChild!;
    return isConstraintMarker(source.slice(type.from, type.to));
  });
  types.set(name, !!constraint);
  if (!constraint) {
    return;
  }
  const body = node.getChild("AnnotationTypeBody");
  for (const member of body?.getChildren("AnnotationTypeElementDeclaration") ??
    []) {
    const id = member.getChild("Identifier")!;
    const expr = member.getChild("default")?.nextSibling;
    if (!expr || source.slice(id.from, id.to) !== "message") {
      continue;
    }
    readMessage(source, ast, expr, {
      owner: node.from,
      name,
      target: name + "#message",
    });
  }
}

/**
 * Records named attributes, shorthand values and implicit constraint keys.
 *
 * @param source Java compilation unit.
 * @param node Annotation or marker annotation.
 * @param ast Syntax summary to populate.
 */
function readAnnotation(source: string, node: SyntaxNode, ast: JavaAst): void {
  const list = node.getChild("AnnotationArgumentList");
  const name = node.firstChild;
  if (!name || name.type.isError || (list && !list.getChild(")"))) {
    return;
  }
  const fullName = source.slice(name.from, name.to);
  const annotation = fullName.split(".").pop();
  const shorthand = list?.getChild("StringLiteral");
  if (shorthand && !list!.getChild("⚠")) {
    ast.attributes.push({
      owner: node.from,
      name: fullName,
      target: annotation + "#value",
      key: literal(source, shorthand)!,
    });
  }
  let explicit = false;
  for (const pair of list?.getChildren("ElementValuePair") ?? []) {
    const attribute = pair.getChild("Identifier")!;
    const field = source.slice(attribute.from, attribute.to);
    const expr = pair.lastChild!;
    const target = annotation + "#" + field;
    if (field === "message") {
      explicit = true;
      ast.importNames ??= javaImports(source, ast.root);
      const name = ast.importNames.imports.get(fullName) ?? fullName;
      readMessage(source, ast, expr, { owner: node.from, name, target });
      continue;
    }
    const key = literal(source, expr);
    if (key) {
      ast.attributes.push({
        owner: node.from,
        name: fullName,
        target,
        key,
      });
    }
  }
  if (!explicit && standardConstraint.test(fullName)) {
    const names = (ast.importNames ??= javaImports(source, ast.root));
    recordConstraintDefault(
      ast,
      names.imports.get(fullName) ?? fullName,
      names.wildcard,
    );
  }
}

/**
 * Captures return types even for abstract methods and compact snapshots.
 * Only the declaration, never the body, determines the Java return type.
 *
 * @param source Java compilation unit.
 * @param node Method declaration.
 * @param ast File-local summaries.
 */
function readMethod(source: string, node: SyntaxNode, ast: JavaAst) {
  const name = node.getChild("Definition");
  const result = name?.prevSibling;
  const list = node.getChild("FormalParameters");
  const owner = node.parent?.parent?.getChild("Definition");
  if (!result || !list || !owner || result.name === "void") {
    return;
  }
  const text = (n: SyntaxNode) => source.slice(n.from, n.to);
  const pkg = ast.root.getChild("PackageDeclaration");
  const prefix = pkg ? text(pkg).slice(7, -1).trim() + "." : "";
  const types =
    list.to - list.from === 2
      ? []
      : elements(list).map((field) => {
          const type =
            field.getChild("ArrayType") ??
            field.getChild("TypeName") ??
            field.getChild("ScopedTypeName") ??
            field.getChild("PrimitiveType");
          return type ? argumentType(text(type)) : "";
        });
  let type =
    result.name === "TypeName" ? text(result) : argumentType(text(result));
  if (result.name === "TypeName" && type !== "String") {
    const names = (ast.importNames ??= javaImports(source, ast.root));
    type = names.imports.get(type) ?? prefix + type;
  }
  (ast.methods ??= []).push({
    target: prefix + text(owner) + "#" + text(name),
    types,
    result: type,
  });
}

/**
 * Records the length of an array initializer returned directly by a helper.
 * Overloads with the same name and parameter count share an entry.
 *
 * @param source Java source text containing the declaration.
 * @param node Method declaration to inspect.
 * @param ast Java syntax receiving the inferred array length.
 */
function readHelper(source: string, node: SyntaxNode, ast: JavaAst): void {
  if (!node.getChild("ArrayType")) {
    return;
  }
  const name = node.getChild("Definition");
  let params = node.getChild("FormalParameters");
  const result = node
    .getChild("Block")
    ?.getChild("ReturnStatement")
    ?.getChild("ArrayCreationExpression")
    ?.getChild("ArrayInitializer");
  if (name && params && result) {
    // Lezer can tokenize adjacent generic closers as a shift. Reparse only
    // the parameter list, leaving all document offsets and expressions intact.
    const raw = source.slice(params.from, params.to);
    if (raw.includes(">>")) {
      const signature =
        "class T { void f" + raw.replace(/>(?=>)/g, "> ") + " {} }";
      params = parser
        .parse(signature)
        .topNode.getChild("ClassDeclaration")!
        .getChild("ClassBody")!
        .getChild("MethodDeclaration")!
        .getChild("FormalParameters")!;
    }
    const signature =
      source.slice(name.from, name.to) + "/" + elements(params).length;
    ast.arrayReturns ??= new Map();
    ast.arrayReturns.set(signature, elements(result).length);
  }
}

type LocalSyntax = Pick<
  JavaAst,
  "attributes" | "arrayReturns" | "defaultKeys"
> & {
  summary: SourceFacts;
  calls: ResolvedCall[];
};
type JavaSnapshot = { source: string; ast: JavaAst | LocalSyntax };
let previous: JavaSnapshot | undefined;

/**
 * Shares syntax across the providers processing a document. A workspace
 * scan can reuse a snapshot only for exactly the same source text.
 *
 * @param source Current Java document text.
 * @param cached Snapshot retained for this file by the workspace scan.
 */
export function javaSnapshot(source: string, cached?: JavaSnapshot) {
  if (cached?.source === source) {
    previous = cached;
  } else if (previous?.source !== source) {
    previous = { source, ast: buildJavaAst(source) };
  }
  return previous;
}

/**
 * Extracts calls, annotation attributes, and array lengths from the Java syntax
 * tree. Consecutive calls with identical text share the result, which callers
 * must treat as read-only.
 *
 * @param source Java document or source fragment to parse.
 */
export function parseJava(source: string) {
  return javaSnapshot(source).ast;
}

/**
 * Extracts the source-local facts used by inference and diagnostics.
 *
 * @param source Java document or source fragment to parse.
 */
function buildJavaAst(source: string): JavaAst | LocalSyntax {
  const tree = parser.parse(source);
  const ast: JavaAst = {
    root: tree.topNode,
    assignments: [],
    calls: [],
    attributes: [],
  };
  let types: Map<string, boolean> | undefined;
  tree.iterate({
    enter(ref) {
      switch (ref.name) {
        case "ExtendsInterfaces":
        case "Superclass":
        case "SuperInterfaces":
          (ast.bases ??= []).push(ref.node);
          break;
        case "FieldDeclaration":
        case "ConstantDeclaration": {
          const field = ref.node;
          const modifiers = field.getChild("Modifiers");
          if (
            field.name === "ConstantDeclaration" ||
            (modifiers?.getChild("static") && modifiers.getChild("final"))
          ) {
            (ast.fields ??= []).push(field);
          }
          break;
        }
        case "AssignmentExpression":
          ast.assignments.push(ref.node.firstChild!);
          break;
        case "ConstructorDeclaration":
          (ast.constructors ??= []).push(ref.node);
          break;
        case "ObjectCreationExpression":
          (ast.creations ??= []).push(ref.node);
          break;
        case "MethodInvocation": {
          const call = readCall(source, ref.node);
          if (call) {
            ast.calls.push(call);
          }
          break;
        }
        case "AnnotationTypeDeclaration":
          readConstraint(source, ref.node, ast, (types ??= new Map()));
          break;
        case "MarkerAnnotation":
        case "Annotation":
          readAnnotation(source, ref.node, ast);
          break;
        case "MethodDeclaration": {
          const method = ref.node;
          readMethod(source, method, ast);
          readHelper(source, method, ast);
          break;
        }
        case "LocalVariableDeclaration": {
          // A pasted member outside a class is parsed as an incomplete local.
          // Reparse just the member section in a class context.
          const node = ref.node;
          if (
            node.parent?.name === "Program" &&
            node.getChild("ArrayType") &&
            node.lastChild?.type.isError
          ) {
            const fragment = "class Fragment {" + source.slice(node.from) + "}";
            const body = parser
              .parse(fragment)
              .topNode.getChild("ClassDeclaration")!
              .getChild("ClassBody")!;
            for (const method of body.getChildren("MethodDeclaration")) {
              readHelper(fragment, method, ast);
            }
          }
        }
      }
    },
  });
  if (types) {
    ast.types = types;
    // Declarations can follow their use in the same compilation unit.
    for (const attribute of ast.attributes) {
      attribute.constraint = types.get(attribute.name);
    }
  }
  return compactSyntax(source, ast);
}

/**
 * Keeps only source ranges and supplied argument counts for independent
 * lookups. Retains the full tree if any call needs lexical scope, helper
 * resolution or a later formatting step.
 *
 * @param source Original program text.
 * @param ast Invocations and attributes extracted from the complete tree.
 */
function compactSyntax(source: string, ast: JavaAst): JavaAst | LocalSyntax {
  if (
    ast.fields ||
    ast.constructors ||
    ast.creations ||
    ast.bases ||
    ast.attributes.length ||
    ast.pending ||
    ast.types ||
    source.includes("MessageFormat")
  ) {
    return ast;
  }
  const calls: ResolvedCall[] = [];
  for (const call of ast.calls) {
    const { spring, target, key, args } = call;
    // A nested call such as Locale.getDefault() cannot forward a key.
    if (!args.length && !key) {
      calls.push({ target, spring, supplied: 0 });
      continue;
    }
    if (!spring || !key) {
      return ast;
    }
    let supplied: number | "unknown" = 0;
    if (args.length !== 1) {
      const arg = springArgumentArray(call);
      if (!arg || arg.name === "MethodInvocation") {
        return ast;
      }
      if (!isNullArgument(arg)) {
        const initializer = arg.getChild("ArrayInitializer");
        supplied = initializer ? elements(initializer).length : "unknown";
      }
    }
    calls.push({ target, key, spring, supplied });
  }
  return {
    calls,
    attributes: ast.attributes,
    defaultKeys: ast.defaultKeys,
    summary: ast.methods ? { ...localFacts, methods: ast.methods } : localFacts,
  };
}

/**
 * Identifies the argument supplying values for both Spring string overloads.
 *
 * @param call Invocation with its original argument list.
 */
export function springArgumentArray(call: JavaCall) {
  return call.spring && (call.args.length === 3 || call.args.length === 4)
    ? call.args[1]
    : undefined;
}

/**
 * Recognizes a missing argument array, including an explicit Java cast.
 *
 * @param arg Argument expression from the invocation.
 */
export function isNullArgument(arg: SyntaxNode) {
  return (
    arg.name === "null" ||
    (arg.name === "CastExpression" && !!arg.getChild("null"))
  );
}
