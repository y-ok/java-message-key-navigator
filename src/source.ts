import * as vscode from "vscode";
import type { JavaCall, KeyLiteral } from "./javaAst";
import type { ArgumentCount } from "./javaFlow";
import { isYamlFile } from "./yamlMessages";

export { prepareKotlin } from "./kotlinRuntime";

/**
 * A lookup that can be validated without retaining syntax nodes.
 * An unknown count must not be treated as an empty argument list.
 */
export type ResolvedCall = {
  target: string;
  spring: boolean;
  key?: KeyLiteral;
  supplied: number | "unknown";
};

export type KotlinCall = ResolvedCall & {
  bindings: ArgumentCount[];
};
export type SourceCall = JavaCall | KotlinCall;

/**
 * Only the document operations needed to validate a source snapshot.
 */
export type SourceDocument = Pick<
  vscode.TextDocument,
  "uri" | "languageId" | "getText" | "positionAt"
>;

/**
 * Recognizes Kotlin by extension, including files opened as plain text.
 * Kotlin scripts do not share the application source set.
 *
 * @param document Editor or workspace document.
 */
export function isSource(document: SourceDocument) {
  return document.languageId === "java" || document.uri.fsPath.endsWith(".kt");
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
  return vscode.workspace.workspaceFolders?.length
    ? relativeSourcePath(vscode.Uri.file(filePath))
    : filePath.replace(/\\/g, "/");
}

/**
 * Normalizes a source search result relative to its own workspace folder.
 *
 * @param uri Source file found by a workspace search or watcher.
 */
export function relativeSourcePath(uri: vscode.Uri) {
  return vscode.workspace.asRelativePath(uri, false).replace(/\\/g, "/");
}

const buildDirectories = [
  ".git",
  "node_modules",
  "build",
  "target",
  "out",
  "dist",
];
const excludedDirectories = [
  ...buildDirectories,
  ".gradle",
  "generated",
  "generated-sources",
  "generated-test-sources",
];

// A package named "generated" under src/main/java is still eligible for
// diagnostics. Apply the broader generated directory exclusions only to
// files that are read exclusively for unused-key detection.
export const javaScanExcludes =
  "**/{" + buildDirectories.join(",") + ",src/generated}/**";
export const sourceExcludes = "**/{" + excludedDirectories.join(",") + "}/**";

// Check either path separator without allocating a list of path components.
const generatedPath = new RegExp(
  String.raw`(?:^|[\\/])(?:${excludedDirectories
    .map((name) => name.replaceAll(".", "\\."))
    .join("|")})(?:[\\/]|$)`,
);

/**
 * Matches application sources from the wider Java reference search.
 * Test directories may also appear inside a module or Java package.
 *
 * @param relative Workspace-relative path with forward slashes.
 */
export function isApplicationJava(relative: string) {
  return (
    /(?:^|\/)src\/main\/java\//.test(relative) &&
    !/(?:^|\/)tests?\//.test(relative)
  );
}

/**
 * Applies the same exclusions to individual file events as the workspace scan.
 *
 * @param path Source path using either directory separator.
 */
export function isGeneratedSource(path: string) {
  return generatedPath.test(path);
}
