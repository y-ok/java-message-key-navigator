import type { TextDocument } from "vscode";
import type { JavaCall, KeyLiteral } from "./javaAst";
import type { ArgumentCount } from "./javaFlow";

export type KotlinCall = {
  target: string;
  spring: boolean;
  key?: KeyLiteral;
  supplied: number | "unknown";
  bindings: ArgumentCount[];
};
export type SourceCall = JavaCall | KotlinCall;

/**
 * Recognizes Kotlin by extension, including files opened as plain text.
 * Kotlin scripts do not share the application source set.
 *
 * @param document Editor or workspace document.
 */
export function isSource(document: TextDocument) {
  return document.languageId === "java" || document.uri.fsPath.endsWith(".kt");
}

/**
 * Loads the grammar only when the first Kotlin source is encountered.
 * The runtime and grammar are both local to the extension.
 */
export function prepareKotlin(): Promise<void> {
  const kotlin: typeof import("./kotlin") = require("./kotlin");
  return kotlin.initialize();
}

const excludedDirectories = [
  ".git",
  ".gradle",
  "node_modules",
  "build",
  "target",
  "out",
  "dist",
  "generated",
  "generated-sources",
  "generated-test-sources",
];

export const sourceExcludes = "**/{" + excludedDirectories.join(",") + "}/**";

/**
 * Applies the same exclusions to individual file events as the workspace scan.
 *
 * @param path Source path with forward slashes.
 */
export function isGeneratedSource(path: string) {
  return path.split("/").some((part) => excludedDirectories.includes(part));
}
