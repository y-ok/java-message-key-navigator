import type { SyntaxNode } from "@lezer/common";
import * as vscode from "vscode";
import type { JavaCall } from "../analysis/model";
import type { SourceDocument } from "./sourceFiles";

type TypeLocation = vscode.Location | vscode.LocationLink;

/**
 * Shares Java type definitions only during one validation of one source.
 * Each inheritance walk retains its own cycle detection and depth limit.
 */
export class ThrowableResolver {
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
    private readonly document: SourceDocument,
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
