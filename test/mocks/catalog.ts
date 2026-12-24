import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

jest.mock("vscode", () => ({
  __esModule: true,
  workspace: {
    getConfiguration: jest.fn(),
    findFiles: jest.fn(),
    openTextDocument: jest.fn(),
  },
  window: {
    showErrorMessage: jest.fn(),
    showWarningMessage: jest.fn(),
    showInformationMessage: jest.fn(),
    showTextDocument: jest.fn(),
  },
  Selection: class {
    constructor(
      public start: any,
      public end: any,
    ) {}
  },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  Position: class {
    constructor(
      public line: number,
      public character: number,
    ) {}
  },
  Range: class {
    constructor(
      public start: any,
      public end: any,
    ) {}
  },
  ViewColumn: { One: 1 },
}));

jest.mock("../../src/workspace/outputChannel", () => ({
  __esModule: true,
  outputChannel: { appendLine: jest.fn(), clear: jest.fn() },
}));

import { loadPropertyDefinitions } from "../../src/workspace/catalog";

export let directory: string;
export const editor = { selection: undefined, revealRange: jest.fn() };

export function writeFile(name: string, text: string) {
  const file = path.join(directory, name);
  fs.writeFileSync(file, text);
  return file;
}

export function findFiles(...files: string[]) {
  (vscode.workspace.findFiles as jest.Mock).mockResolvedValue(
    files.map(vscode.Uri.file),
  );
}

export function setupCatalog(getGlobs: () => string[]) {
  beforeEach(async () => {
    jest.resetAllMocks();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "jmk-utils-"));

    (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: (key: string, defaultValue: string[]) =>
        key === "propertyFileGlobs" && getGlobs().length
          ? getGlobs()
          : defaultValue,
    });
    findFiles();
    (vscode.workspace.openTextDocument as jest.Mock).mockImplementation(
      async (target: string | vscode.Uri) => {
        const file = typeof target === "string" ? target : target.fsPath;
        const text = fs.readFileSync(file, "utf8");
        const lines = text.split(/\r?\n/);
        return {
          getText: () => text,
          lineAt: (index: number) => ({ text: lines[index] }),
        };
      },
    );
    editor.selection = undefined;
    (vscode.window.showTextDocument as jest.Mock).mockResolvedValue(editor);
    await loadPropertyDefinitions();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });
}
