import type { SyntaxNode } from "@lezer/common";
import * as vscode from "vscode";
import {
  inferMethodPatterns,
  type ValidationTargets,
} from "../analysis/inference";
import {
  elements,
  isNullArgument,
  parseJava,
  springArgumentArray,
} from "../analysis/java/javaAst";
import type { JavaCall, KeyLiteral } from "../analysis/model";
import { projectFlow, type PlaceholderUse } from "../analysis/ProjectFlow";
import { propertyKeyIndex } from "../definitions/propertyKeyIndex";
import {
  getAllPropertyKeys,
  getMessageValueForKey,
  getPropertyValue,
} from "../workspace/catalog";
import {
  isSource,
  prepareKotlin,
  type SourceDocument,
} from "../workspace/sourceFiles";
import { ThrowableResolver } from "../workspace/ThrowableResolver";
import { placeholderIndices } from "./placeholders";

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
  document: SourceDocument,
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
  if (!inference && path?.endsWith(".kt")) {
    await prepareKotlin();
  }
  const text = inference?.text ?? document.getText();
  const keys = inference?.keys ?? propertyKeyIndex(getAllPropertyKeys);
  const methods =
    inference?.targets ?? new Set(inferMethodPatterns(text, keys, path));
  const ast = projectFlow.syntax(text, path);

  const flow = projectFlow.forSource(text, path, ast);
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
    const value = inference
      ? getPropertyValue(key.value)
      : await getMessageValueForKey(key.value);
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
  if (flow?.creations) {
    for (const { key, count } of flow.creations) {
      if (key.value && count !== undefined) {
        await check(key, count);
      }
    }
  }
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
  returns: Map<string, number> | undefined,
  expected: number,
): Promise<number | undefined> {
  const source = (node: SyntaxNode) => text.slice(node.from, node.to);
  const isJoin = (node: SyntaxNode) =>
    node.name === "MethodInvocation" &&
    source(node.getChild("MethodName")!) === "join";
  const spring = springArgumentArray(call);
  const args = spring ? [spring] : call.args.slice(1);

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
  if (isNullArgument(arg)) {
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
    return returns?.get(name + "/" + arity) ?? (spring ? undefined : arity);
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
