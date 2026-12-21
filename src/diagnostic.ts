import type { SyntaxNode } from "@lezer/common";
import * as vscode from "vscode";
import { inferMethodPatterns, type ValidationTargets } from "./inference";
import { elements, parseJava, type JavaCall, type KeyLiteral } from "./javaAst";
import { projectFlow, type PlaceholderUse } from "./projectFlow";
import { propertyKeyIndex } from "./propertyKeyIndex";
import { isSource, prepareKotlin } from "./source";
import { getAllPropertyKeys, getMessageValueForKey } from "./utils";

/**
 * Reads Java MessageFormat argument indices, ignoring quoted braces.
 * Two adjacent apostrophes represent one literal apostrophe.
 *
 * @param value Decoded message pattern.
 */
function placeholderIndices(value: string) {
  const indices = new Set<number>();
  let quoted = false;
  let depth = 0;
  const tokens =
    /''|'|(?<!\\)\{(?:(\d+)(?=\}|,\s*(?:number|date|time|choice)\s*[,}]))?|(?<!\\)\}/gi;
  for (const [token, index] of value.matchAll(tokens)) {
    if (token === "'") {
      quoted = !quoted;
    } else if (!quoted && token !== "''") {
      if (token === "}") {
        depth--;
      } else if (index) {
        indices.add(Number(index));
        depth++;
      } else {
        // An incomplete or unsupported format has no reliable argument count.
        return;
      }
    }
  }
  if (depth !== 0) {
    return;
  }
  return [...indices].sort((a, b) => a - b);
}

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
            document,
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
 * @param document Source document used to resolve exception types.
 * @param text Source text matching the argument offsets.
 * @param call Message invocation including the key argument.
 * @param returns Array lengths indexed by helper name and parameter count.
 * @param expected Required placeholder count used for the `join` heuristic.
 */
async function countArguments(
  document: vscode.TextDocument,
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
          (await isThrowableArgument(document, last.from)))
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

/**
 * Checks whether a trailing argument resolves to a throwable type. Returns
 * `false` if VS Code cannot resolve the type.
 *
 * @param document Source document containing the invocation.
 * @param queryOffset UTF-16 offset of the argument in the document.
 */
async function isThrowableArgument(
  document: vscode.TextDocument,
  queryOffset: number,
): Promise<boolean> {
  let locations: Array<vscode.Location | vscode.LocationLink> = [];
  try {
    locations =
      (await vscode.commands.executeCommand<
        Array<vscode.Location | vscode.LocationLink>
      >(
        "vscode.executeTypeDefinitionProvider",
        document.uri,
        document.positionAt(queryOffset),
      )) ?? [];
  } catch {
    return false;
  }

  for (const location of locations) {
    if (await locationResolvesToThrowable(location, new Set(), 0)) {
      return true;
    }
  }

  return false;
}

/**
 * Follows base types to identify a throwable, stopping at a repeated location
 * or after eight inheritance steps.
 *
 * @param location Type definition to inspect.
 * @param visited Locations already examined during this lookup.
 * @param depth Number of inheritance steps from the original type.
 */
async function locationResolvesToThrowable(
  location: vscode.Location | vscode.LocationLink,
  visited: Set<string>,
  depth: number,
): Promise<boolean> {
  if (depth > 8) {
    return false;
  }

  const targetUri = isLocationLink(location)
    ? location.targetUri
    : location.uri;
  const targetRange = isLocationLink(location)
    ? (location.targetSelectionRange ?? location.targetRange)
    : location.range;
  const visitKey = `${targetUri.toString()}:${targetRange.start.line}:${targetRange.start.character}`;
  if (visited.has(visitKey)) {
    return false;
  }
  visited.add(visitKey);

  let doc: vscode.TextDocument;
  try {
    doc = await vscode.workspace.openTextDocument(targetUri);
  } catch {
    return false;
  }
  const declaration = findTypeDeclaration(doc, targetRange.start.line);
  if (!declaration) {
    return false;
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

  const extendsIndex = declaration.lineText.indexOf(declaration.extendsName);

  let baseLocations: Array<vscode.Location | vscode.LocationLink> = [];
  try {
    baseLocations =
      (await vscode.commands.executeCommand<
        Array<vscode.Location | vscode.LocationLink>
      >(
        "vscode.executeTypeDefinitionProvider",
        doc.uri,
        new vscode.Position(declaration.line, extendsIndex),
      )) ?? [];
  } catch {
    return false;
  }

  for (const baseLocation of baseLocations) {
    if (await locationResolvesToThrowable(baseLocation, visited, depth + 1)) {
      return true;
    }
  }

  return false;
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
