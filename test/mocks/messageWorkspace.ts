import {
  applyEdit,
  asRelativePath,
  createDiagnosticCollection,
  registerHoverProvider,
  registerCodeActionsProvider,
  getCommands,
  findFiles,
  createFileSystemWatcher,
  mockWorkspace,
  WorkspaceEdit,
  getCommandHandler,
  describeExtension,
} from "./extension";

import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Diagnostic, Uri } from "vscode";

import * as utils from "../../src/workspace/catalog";

export let directory: string;
export let file: string;
export const warnings = new Map<string, Diagnostic[]>();
export const unused = new Map<string, Diagnostic[]>();
export const actualUtils = jest.requireActual<
  typeof import("../../src/workspace/catalog")
>("../../src/workspace/catalog");
export const command = "java-message-key-navigator.validateAll";
export let java: string;
export const workspaceFiles: { sources: string[]; properties: string[] } = {
  sources: [],
  properties: [],
};

export function sourceWatcher() {
  const index = createFileSystemWatcher.mock.calls.findIndex(
    ([pattern]) => pattern === "**/*.java",
  );
  return createFileSystemWatcher.mock.results[index].value;
}

export function propertiesDoc(text: string, fsPath = file) {
  const lines = text.split(/\r?\n/);
  return {
    uri: { fsPath, scheme: "file" },
    languageId: "properties",
    version: 1,
    getText: () => text,
    lineAt: (line: number) => ({
      range: { start: { line, character: 0 } },
      rangeIncludingLineBreak: {
        end:
          line + 1 < lines.length
            ? { line: line + 1, character: 0 }
            : { line, character: lines[line].length },
      },
    }),
  };
}

export function actions(
  text: string,
  warning: Diagnostic,
  range = warning.range,
) {
  const [, provider] = registerCodeActionsProvider.mock.calls.find(
    ([selector]) => selector.pattern === "**/*.properties",
  )!;
  return provider.provideCodeActions(propertiesDoc(text), range, {
    diagnostics: [{ ...warning }],
  });
}

export function propertyHover(
  document: ReturnType<typeof propertiesDoc>,
  line = 0,
  character = 1,
) {
  const [, provider] = registerHoverProvider.mock.calls.find(
    ([selector]) =>
      selector.scheme === "file" && selector.pattern === "**/*.properties",
  )!;
  return provider.provideHover(document, { line, character });
}

export function hoverLinks(
  document: ReturnType<typeof propertiesDoc>,
  line = 0,
  character = 1,
) {
  const hover = propertyHover(document, line, character);
  const [content] = hover.contents;
  const match =
    /^(.+)\u2003\[Delete\]\(command:([^?]+)\?([^)]+)\)\u2003\[Ignore\]\(command:([^?]+)\?([^)]+)\)$/.exec(
      content.value,
    );
  assert.ok(match, "警告にDeleteとIgnoreのリンクがありません");
  const [, label, name, query, ignoreName, ignoreQuery] = match;
  expect(name).toBe("java-message-key-navigator.deleteUnusedMessageKey");
  expect(ignoreName).toBe("java-message-key-navigator.ignoreUnusedMessageKey");
  expect(content.isTrusted).toEqual({
    enabledCommands: [name, ignoreName],
  });
  const args = JSON.parse(decodeURIComponent(query));
  const ignoreArgs = JSON.parse(decodeURIComponent(ignoreQuery));
  expect(args).toHaveLength(1);
  expect(ignoreArgs).toHaveLength(1);
  expect(args).not.toEqual(ignoreArgs);
  return {
    hover,
    label,
    args,
    click: () => getCommandHandler(name)(...args),
    ignore: () => getCommandHandler(ignoreName)(...ignoreArgs),
  };
}

export function describeMessageWarnings(tests: () => void) {
  describeExtension(() => {
    describe("メッセージファイルの警告", () => {
      beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), "jmk-warnings-"));
        file = path.join(directory, "messages.properties");
        warnings.clear();
        unused.clear();
        mockWorkspace.textDocuments = [];
        jest
          .mocked(utils.loadPropertyDefinitions)
          .mockImplementation(actualUtils.loadPropertyDefinitions);
        findFiles.mockImplementation(async (glob: string) =>
          glob === "messages.properties" && fs.existsSync(file)
            ? [{ fsPath: file }]
            : [],
        );
        createDiagnosticCollection.mockImplementation((name: string) => {
          const entries =
            name === "duplicatePropertyKeys"
              ? warnings
              : name === "unusedMessageKeys"
                ? unused
                : new Map();
          return {
            clear: () => entries.clear(),
            get: (uri: Uri) => entries.get(uri.fsPath),
            set: (uri: Uri, diagnostics: Diagnostic[]) =>
              entries.set(uri.fsPath, diagnostics),
            delete: (uri: Uri) => entries.delete(uri.fsPath),
            dispose: () => entries.clear(),
          };
        });
      });

      afterEach(() => {
        mockWorkspace.textDocuments = [];
        fs.rmSync(directory, { recursive: true, force: true });
      });

      tests();
    });
  });
}

export function describeUnusedKeys(tests: () => void) {
  describeMessageWarnings(() => {
    describe("未使用キーの自動検出", () => {
      beforeEach(() => {
        WorkspaceEdit.mockImplementation(() => ({ delete: jest.fn() }));
        applyEdit.mockResolvedValue(true);
        getCommands.mockResolvedValue(["editor.action.hideHover"]);
        asRelativePath.mockImplementation((uri) =>
          path.relative(directory, uri.fsPath),
        );
        java = path.join(directory, "Service.java");
        workspaceFiles.sources = [java];
        workspaceFiles.properties = [file];
        fs.writeFileSync(java, "class Service {}");
        fs.writeFileSync(file, "MSG001=Message\n");
        findFiles.mockImplementation(async (glob: string) => {
          if (glob === "**/*.java") {
            return workspaceFiles.sources.map((fsPath) => ({ fsPath }));
          }
          return glob === "messages.properties"
            ? workspaceFiles.properties.map((fsPath) => ({ fsPath }))
            : [];
        });
      });

      tests();
    });
  });
}
