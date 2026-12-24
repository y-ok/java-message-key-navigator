export const executeCommand = jest.fn();
export const openTextDocument = jest.fn();
export const getMessageValueForKey = jest.fn();
export const getAllPropertyKeys = jest.fn();

jest.mock("../../src/workspace/catalog", () => ({
  __esModule: true,
  getMessageValueForKey,
  getAllPropertyKeys,
}));

jest.mock("vscode", () => ({
  __esModule: true,
  workspace: { getConfiguration: jest.fn(), openTextDocument },
  commands: { executeCommand },
  Diagnostic: class {
    constructor(
      public range: any,
      public message: string,
      public severity: any,
    ) {}
  },
  DiagnosticSeverity: { Error: 0 },
  Range: class {
    constructor(
      public start: any,
      public end: any,
    ) {}
  },
  Position: class {
    constructor(
      public line: number,
      public character: number,
    ) {}
  },
}));

import type { DiagnosticCollection, TextDocument } from "vscode";
import { invalidatePropertyKeyIndex } from "../../src/definitions/propertyKeyIndex";

function findIdentifierAtOffset(source: string, offset: number): string | null {
  if (offset < 0 || offset >= source.length) {
    return null;
  }

  const isIdentChar = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
  let start = offset;
  while (start > 0 && isIdentChar(source[start - 1])) {
    start--;
  }

  let end = offset;
  while (end < source.length && isIdentChar(source[end])) {
    end++;
  }

  const ident = source.slice(start, end);
  return ident || null;
}

function isThrowableLikeIdentifier(name: string): boolean {
  return (
    /^(e|ex|err|error|exception|throwable|cause)$/i.test(name) ||
    /(exception|throwable|cause|error)/i.test(name)
  );
}

export function makeLocationLink(fsPath: string, line = 0, character = 0) {
  const position = { line, character };
  const range = { start: position, end: position };
  return {
    targetUri: { fsPath, toString: () => fsPath },
    targetRange: range,
    targetSelectionRange: range,
  };
}

export function makeLocation(fsPath: string, line = 0, character = 0) {
  const { targetUri, targetRange } = makeLocationLink(fsPath, line, character);
  return { uri: targetUri, range: targetRange };
}

export let doc: TextDocument;
export let collection: DiagnosticCollection;
export let seen: any[][];

export function setupPlaceholderDiagnostics(getText: () => string) {
  beforeEach(() => {
    jest.resetAllMocks();
    seen = [];
    invalidatePropertyKeyIndex();
    getAllPropertyKeys.mockReturnValue([
      "key",
      "MSG",
      "MSG1",
      "MSG2",
      "PLF1003",
      "PLF1031",
      "UNKNOWN_SIZE",
      "EMPTY",
      "email.verification.subject",
    ]);

    doc = {
      languageId: "java",
      getText,
      positionAt: (off: number) => ({
        line: 0,
        character: off,
        translate: (_l: number, c: number) => ({ line: 0, character: off + c }),
      }),
      uri: { fsPath: "/fake/Doc.java" },
    } as any;

    collection = {
      set: (_uri: any, diags: any[]) => seen.push(diags),
    } as any;

    executeCommand.mockImplementation(
      async (_command: string, uri: any, position: any) => {
        if (uri?.fsPath !== "/fake/Doc.java") {
          return [];
        }
        const ident = findIdentifierAtOffset(
          getText(),
          position?.character ?? -1,
        );
        if (!ident || !isThrowableLikeIdentifier(ident)) {
          return [];
        }

        const typeName = `${ident}Type`;
        return [makeLocationLink("/fake/" + typeName + ".java")];
      },
    );

    openTextDocument.mockImplementation(async (uri: any) => {
      const fileName =
        (uri?.fsPath ?? "ThrowableType")
          .split("/")
          .pop()
          ?.replace(/\.java$/, "") || "ThrowableType";
      return {
        uri,
        lineCount: 1,
        lineAt: () => ({
          text: `class ${fileName} extends RuntimeException {`,
        }),
      };
    });
  });
}
