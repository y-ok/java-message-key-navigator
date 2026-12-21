import type { SyntaxNode } from "@lezer/common";
import * as vscode from "vscode";
import { inferMethodPatterns, type ValidationTargets } from "./inference";
import { elements, parseJava, type JavaCall, type KeyLiteral } from "./javaAst";
import { placeholderIndices } from "./placeholders";
import { projectFlow, type PlaceholderUse } from "./projectFlow";
import { propertyKeyIndex } from "./propertyKeyIndex";
import { isSource, prepareKotlin } from "./source";
import { getAllPropertyKeys, getMessageValueForKey } from "./utils";

/**
 * Checks placeholder indices and counts at individual key literals.
 * For annotation attributes, distinguish a proven argument count from a key
 * printed as text. Unresolved calls retain the existing call-site checks.
 *
 * @param document Source document to validate.
 * @param collection Diagnostic collection receiving placeholder diagnostics.
 * @param inference Targets already inferred for this document and key index.
 */
export async function validatePlaceholders(
  document: vscode.TextDocument,
  collection: vscode.DiagnosticCollection,
  inference?: ValidationTargets,
) {
  if (!isSource(document)) {
    return;
  }
  const diagnostics: vscode.Diagnostic[] = [];
  // Workspace validation already searched the selected files. A standalone
  // check may still need to look up a key before the first load.
  if (inference && !inference.keys.size) {
    collection.set(document.uri, diagnostics);
    return;
  }
  const path = document.uri?.fsPath;
  if (path?.endsWith(".kt")) {
    await prepareKotlin();
  }
  const text = inference?.text ?? document.getText();
  const keys = inference?.keys ?? propertyKeyIndex(getAllPropertyKeys);
  const methods =
    inference?.targets ?? new Set(inferMethodPatterns(text, keys, path));
  const ast = projectFlow.syntax(text, path);

  const flow = projectFlow.forSource(text, path);
  let types: ThrowableResolver | undefined;
  const isThrowable = (call: JavaCall, last: SyntaxNode) =>
    (types ??= new ThrowableResolver(document, text)).check(call, last);
  const check = async (
    key: KeyLiteral,
    supplied: JavaCall | PlaceholderUse,
    severity = vscode.DiagnosticSeverity.Error,
  ) => {
    if (keys.size && !keys.has(key.value)) {
      return;
    }
    const value = await getMessageValueForKey(key.value);
    // Plain messages without arguments need neither parsing nor range lookups.
    if (!value || (supplied === 0 && !value.includes("{"))) {
      return;
    }

    const report = (message: string) => {
      const range = new vscode.Range(
        document.positionAt(key.start),
        document.positionAt(key.end),
      );
      diagnostics.push(new vscode.Diagnostic(range, message, severity));
    };
    const sorted = placeholderIndices(value);
    if (!sorted) {
      return;
    }
    if (supplied === "unexpanded") {
      if (sorted.length) {
        const label = sorted.length === 1 ? "placeholder" : "placeholders";
        report(
          `⚠️ Message key '${key.value}' is output directly, leaving ${sorted.length} ${label} unexpanded.`,
        );
      }
      return;
    }
    if (sorted.some((index, i) => index !== i)) {
      report(
        `⚠️ Placeholders must start at {0} and be contiguous, but found invalid ordering: {${sorted.join("}, {")}}`,
      );
    }

    const expected = sorted.length ? sorted[sorted.length - 1] + 1 : 0;
    const actual =
      typeof supplied === "object"
        ? await countArguments(
            isThrowable,
            text,
            supplied,
            parseJava(text).arrayReturns,
            expected,
          )
        : supplied;
    if (typeof actual === "number" && actual !== expected) {
      report(
        `⚠️ Placeholder count (${expected}) doesn’t match provided argument count (${actual}).`,
      );
    }
  };
  for (const call of ast.calls) {
    const matches = flow?.calls.get(call);
    const match = matches?.[0];
    const key = match?.key ?? call.key;
    if (!key?.value || (!match && !call.spring && !methods.has(call.target))) {
      continue;
    }
    // Separate keys in one wrapper do not share a predictable argument list.
    const supplied =
      matches && matches.length > 1 ? "unknown" : flow?.counts.get(key.start);
    await check(
      key,
      supplied ??
        ("supplied" in call
          ? call.supplied
          : call.args.length === 1
            ? 0
            : call),
    );
  }
  if (flow?.counts.size) {
    for (const { key } of ast.attributes) {
      const count = flow.counts.get(key.start);
      if (
        key.value &&
        (typeof count === "number" ||
          (count === "unexpanded" && keys.has(key.value)))
      ) {
        await check(key, count, vscode.DiagnosticSeverity.Warning);
      }
    }
  }
  collection.set(document.uri, diagnostics);
}

/**
 * Counts values supplied to placeholders or returns `undefined` when the count
 * is unknown. For Spring calls with three or four arguments, only the second
 * argument supplies values. A null array counts as zero.
 *
 * @param isThrowable Checks a trailing identifier in this validation pass.
 * @param text Source text matching the argument offsets.
 * @param call Message invocation including the key argument.
 * @param returns Array lengths indexed by helper name and parameter count.
 * @param expected Required placeholder count used for the `join` heuristic.
 */
async function countArguments(
  isThrowable: (call: JavaCall, last: SyntaxNode) => Promise<boolean>,
  text: string,
  call: JavaCall,
  returns: Map<string, number>,
  expected: number,
): Promise<number | undefined> {
  const source = (node: SyntaxNode) => text.slice(node.from, node.to);
  const isJoin = (node: SyntaxNode) =>
    node.name === "MethodInvocation" &&
    source(node.getChild("MethodName")!) === "join";
  const spring =
    call.spring && (call.args.length === 3 || call.args.length === 4);
  const args = spring ? [call.args[1]] : call.args.slice(1);

  if (
    !spring &&
    args.length &&
    isLikelyLocaleArg(source(args[args.length - 1]))
  ) {
    args.pop();
    if (!args.length) {
      return undefined;
    }
  }
  const last = args[args.length - 1];
  if (!spring && last?.name === "Identifier") {
    if (args.length === 1 && !expected && isLikelyExceptionArg(source(last))) {
      return 0;
    }
    if (args.length > 1) {
      const previous = args[args.length - 2];
      if (
        previous.getChild("ArrayInitializer") ||
        (!isJoin(previous) &&
          (args.length > 2 || expected === 1) &&
          (await isThrowable(call, last)))
      ) {
        args.pop();
      }
    }
  }

  if (args.length !== 1) {
    return args.length;
  }
  const arg = args[0];
  if (
    arg.name === "null" ||
    (arg.name === "CastExpression" && arg.getChild("null"))
  ) {
    return 0;
  }
  const initializer = arg.getChild("ArrayInitializer");
  if (initializer) {
    const values = elements(initializer);
    if (!spring && values.length === 1 && isJoin(values[0])) {
      return expected;
    }
    return values.length;
  }
  if (arg.name === "MethodInvocation") {
    if (isJoin(arg)) {
      return expected;
    }
    const name = source(arg.getChild("MethodName")!);
    const arity = elements(arg.getChild("ArgumentList")!).length;
    return returns.get(name + "/" + arity) ?? (spring ? undefined : arity);
  }
  // A variable holding a Spring argument array has no statically known length.
  return spring ? undefined : 1;
}

/**
 * Checks whether a trailing argument looks like a locale expression.
 *
 * @param arg Java argument text to inspect.
 */
function isLikelyLocaleArg(arg: string): boolean {
  return /locale/i.test(arg);
}

/**
 * Checks whether an identifier follows an exception naming convention.
 *
 * @param arg Java argument text to inspect.
 */
function isLikelyExceptionArg(arg: string): boolean {
  const trimmed = arg.trim();
  const isIdentifier = /^[A-Za-z_$][\w$]*$/.test(trimmed);
  if (!isIdentifier) {
    return false;
  }

  if (/^(e|ex|err)$/i.test(trimmed)) {
    return true;
  }

  return /(exception|throwable|cause|error)/i.test(trimmed);
}

type TypeLocation = vscode.Location | vscode.LocationLink;

/**
 * Shares Java type definitions only during one validation of one source.
 * Each inheritance walk retains its own cycle detection and depth limit.
 */
class ThrowableResolver {
  private readonly argumentsByBlock = new Map<
    string,
    { end: number; locations: TypeLocation[] }
  >();
  private readonly definitions = new Map<string, boolean | TypeLocation[]>();

  /**
   * Creates a lookup for the source revision being validated.
   *
   * @param document Source document passed to the type provider.
   * @param text Source matching the syntax tree offsets.
   */
  constructor(
    private readonly document: vscode.TextDocument,
    private readonly text: string,
  ) {}

  /**
   * Reuses an identifier only in direct statements of the same block.
   * An intervening mention could introduce a local shadowing a field.
   *
   * @param call Message invocation containing the identifier.
   * @param last Trailing argument to resolve.
   */
  async check(call: JavaCall, last: SyntaxNode) {
    const statement = call.node.parent!;
    const block = statement.parent!;
    const name = this.text.slice(last.from, last.to);
    const key = block.from + ":" + name;
    const direct =
      statement.name === "ExpressionStatement" &&
      (block.name === "Block" || block.name === "Program");
    const prior = direct && this.argumentsByBlock.get(key);
    const locations =
      prior && !this.text.slice(prior.end, statement.from).includes(name)
        ? prior.locations
        : await typeLocations(
            this.document.uri,
            this.document.positionAt(last.from),
          );
    if (direct && locations.length) {
      this.argumentsByBlock.set(key, { end: statement.to, locations });
    }
    for (const location of locations) {
      if (await this.resolve(location, new Set(), 0)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Caches direct type facts, never the outcome of a truncated walk.
   *
   * @param location Type definition to inspect.
   * @param visited Locations already examined during this lookup.
   * @param depth Number of inheritance steps from the original type.
   */
  private async resolve(
    location: TypeLocation,
    visited: Set<string>,
    depth: number,
  ): Promise<boolean> {
    if (depth > 8) {
      return false;
    }
    const uri = isLocationLink(location) ? location.targetUri : location.uri;
    const range = isLocationLink(location)
      ? (location.targetSelectionRange ?? location.targetRange)
      : location.range;
    const key =
      uri.toString() + ":" + range.start.line + ":" + range.start.character;
    if (visited.has(key)) {
      return false;
    }
    visited.add(key);
    let result = this.definitions.get(key);
    if (result === undefined) {
      result = await readTypeDefinition(uri, range.start.line);
      if (typeof result === "boolean" || result.length) {
        this.definitions.set(key, result);
      }
    }
    if (typeof result === "boolean") {
      return result;
    }
    for (const base of result) {
      if (await this.resolve(base, visited, depth + 1)) {
        return true;
      }
    }
    return false;
  }
}

/**
 * Returns candidate types, leaving unsuccessful lookups eligible for retry.
 *
 * @param uri Java source containing the type reference.
 * @param position Argument or base class to resolve.
 */
async function typeLocations(
  uri: vscode.Uri,
  position: vscode.Position,
): Promise<TypeLocation[]> {
  try {
    return (
      (await vscode.commands.executeCommand<TypeLocation[]>(
        "vscode.executeTypeDefinitionProvider",
        uri,
        position,
      )) ?? []
    );
  } catch {
    return [];
  }
}

/**
 * Identifies a throwable directly or returns the base types to examine.
 *
 * @param uri Java source containing the declaration.
 * @param line Zero-based line of the type definition.
 */
async function readTypeDefinition(
  uri: vscode.Uri,
  line: number,
): Promise<boolean | TypeLocation[]> {
  let doc: vscode.TextDocument;
  try {
    doc = await vscode.workspace.openTextDocument(uri);
  } catch {
    return [];
  }
  const declaration = findTypeDeclaration(doc, line);
  if (!declaration) {
    return [];
  }
  if (isThrowableTypeName(declaration.name)) {
    return true;
  }
  if (!declaration.extendsName) {
    return false;
  }
  if (isThrowableTypeName(declaration.extendsName)) {
    return true;
  }
  return typeLocations(
    doc.uri,
    new vscode.Position(
      declaration.line,
      declaration.lineText.indexOf(declaration.extendsName),
    ),
  );
}

/**
 * Narrows a VS Code definition result to a {@link vscode.LocationLink}.
 *
 * @param location Location result returned by VS Code APIs.
 */
function isLocationLink(
  location: vscode.Location | vscode.LocationLink,
): location is vscode.LocationLink {
  return "targetUri" in location;
}

/**
 * Finds the first class or record declaration within five lines of the type
 * definition location.
 *
 * @param document Source document containing the type definition.
 * @param aroundLine Zero-based line reported by the type definition provider.
 */
function findTypeDeclaration(
  document: vscode.TextDocument,
  aroundLine: number,
): {
  name: string;
  extendsName?: string;
  line: number;
  lineText: string;
} | null {
  const startLine = Math.max(0, aroundLine - 5);
  const endLine = Math.min(document.lineCount - 1, aroundLine + 5);

  for (let line = startLine; line <= endLine; line++) {
    const lineText = document.lineAt(line).text;
    const match = lineText.match(
      /\b(?:class|record)\s+([A-Za-z_$][\w$]*)(?:\s+extends\s+([A-Za-z_$][\w$.]*))?/,
    );
    if (match) {
      return {
        name: match[1],
        extendsName: match[2]?.split(".").pop(),
        line,
        lineText,
      };
    }
  }

  return null;
}

/**
 * Returns whether a simple or qualified type name is throwable-compatible.
 *
 * @param typeName Simple or qualified type name.
 */
function isThrowableTypeName(typeName: string): boolean {
  return /^(?:Throwable|Exception|RuntimeException|Error)$/.test(
    typeName.split(".").pop()!,
  );
}
