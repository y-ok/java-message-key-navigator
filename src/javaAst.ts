import type { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/java";
import type { ResolvedCall } from "./source";

/**
 * Represents a decoded property key and its UTF-16 range in the Java source.
 * The range excludes the surrounding quotes.
 */
export interface KeyLiteral {
  /**
   * Decoded property key used for lookup.
   */
  value: string;
  /**
   * UTF-16 offset immediately after the opening quote.
   */
  start: number;
  /**
   * UTF-16 offset of the closing quote.
   */
  end: number;
}

/**
 * Represents a Java invocation before message key inference.
 */
export interface JavaCall {
  /**
   * Invocation node used to resolve the receiver in its lexical scope.
   */
  node: SyntaxNode;
  /**
   * Case-sensitive method path, such as `this.messages.getMessage`.
   */
  target: string;
  /**
   * Direct argument expressions in source order, including the key if present.
   */
  args: SyntaxNode[];
  /**
   * Candidate key when the entire first argument is a quoted literal.
   */
  key?: KeyLiteral;
  /**
   * Whether the invocation was recognized as a Spring message lookup.
   */
  spring: boolean;
}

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
  /**
   * Invocations with a closing parenthesis, including nested helper calls.
   */
  calls: JavaCall[];
  /**
   * Literal attributes identified by `AnnotationName#attributeName` and the
   * offset of the owning annotation, so siblings can be distinguished from
   * attributes on a different occurrence of the same annotation.
   */
  attributes: {
    target: string;
    key: KeyLiteral;
    owner: number;
    name: string;
  }[];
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
  const value = decodeJavaString(source.slice(start, end));
  return { value, start, end };
}

/**
 * Decodes the contents of a Java literal for key lookup and insertion.
 *
 * @param raw Literal contents excluding the surrounding quotes.
 */
export function decodeJavaString(raw: string): string {
  if (!raw.includes("\\")) {
    return raw;
  }
  return raw.replace(
    /\\(?:u+([\da-fA-F]{4})|([0-3][0-7]{2}|[0-7]{1,2})|(.))/g,
    (_, unicode, octal, ch: string) => {
      if (unicode) {
        return String.fromCharCode(parseInt(unicode, 16));
      }
      if (octal) {
        return String.fromCharCode(parseInt(octal, 8));
      }
      const escapes: Record<string, string> = {
        n: "\n",
        r: "\r",
        t: "\t",
        b: "\b",
        f: "\f",
        s: " ",
      };
      return escapes[ch] ?? ch;
    },
  );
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
    } else if (scope.name === "Block" || scope.name === "Program") {
      declarations = scope
        .getChildren("LocalVariableDeclaration")
        .filter((d) => d.from < call.from);
    } else {
      declarations =
        scope.getChild("FormalParameters")?.getChildren("FormalParameter") ??
        [];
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
 * Records literal attributes by simple annotation name and attribute name.
 * Java permits the name of the sole value attribute to be omitted.
 *
 * @param source Java source text containing the annotation.
 * @param node Annotation node to inspect.
 * @param ast Java syntax receiving the extracted attributes.
 */
function readAnnotation(source: string, node: SyntaxNode, ast: JavaAst): void {
  const list = node.getChild("AnnotationArgumentList");
  const name = node.firstChild;
  if (!name || name.type.isError || !list?.getChild(")")) {
    return;
  }
  const fullName = source.slice(name.from, name.to);
  const annotation = fullName.split(".").pop();
  const shorthand = list.getChild("StringLiteral");
  if (shorthand && !list.getChild("⚠")) {
    ast.attributes.push({
      owner: node.from,
      name: fullName,
      target: annotation + "#value",
      key: literal(source, shorthand)!,
    });
  }
  for (const pair of list.getChildren("ElementValuePair")) {
    const key = pair.lastChild && literal(source, pair.lastChild);
    const attribute = pair.getChild("Identifier");
    if (attribute && key) {
      ast.attributes.push({
        owner: node.from,
        name: fullName,
        target: annotation + "#" + source.slice(attribute.from, attribute.to),
        key,
      });
    }
  }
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

type LocalSyntax = Pick<JavaAst, "attributes" | "arrayReturns"> & {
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
  tree.iterate({
    enter(ref) {
      switch (ref.name) {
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
        case "MethodInvocation": {
          const call = readCall(source, ref.node);
          if (call) {
            ast.calls.push(call);
          }
          break;
        }
        case "Annotation":
          readAnnotation(source, ref.node, ast);
          break;
        case "MethodDeclaration":
          readHelper(source, ref.node, ast);
          break;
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
  if (ast.fields || ast.attributes.length || source.includes("MessageFormat")) {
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
  return { calls, attributes: ast.attributes };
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
