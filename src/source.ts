import * as vscode from "vscode";
import type { JavaCall, KeyLiteral } from "./javaAst";
import type { ArgumentCount } from "./javaFlow";
import { isYamlFile } from "./yamlMessages";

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
export function isSource(document: vscode.TextDocument) {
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

/**
 * Accepts only message formats supported by the file reader and editor.
 *
 * @param filePath Path returned by a glob or passed to the add command.
 */
export function isMessagePath(filePath: string) {
  return filePath.endsWith(".properties") || isYamlFile(filePath);
}

/**
 * Limits source exclusions to the workspace folder containing this file.
 *
 * @param filePath Source path on disk.
 */
export function sourcePath(filePath: string) {
  const relative = vscode.workspace.workspaceFolders?.length
    ? vscode.workspace.asRelativePath(vscode.Uri.file(filePath), false)
    : filePath;
  return relative.replace(/\\/g, "/");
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
