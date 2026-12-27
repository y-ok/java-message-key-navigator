import { strict as assert } from "assert";
import type { Position, Range } from "vscode";

export const JAVA_INCLUDE_PATTERN = "**/src/main/java/**/*.java";
export const JAVA_EXCLUDE_PATTERN =
  "**/{test,tests,src/test/**,src/generated/**,build/**,out/**,target/**}/**";

export const showWarningMessage = jest.fn();
export const showErrorMessage = jest.fn();
export const showInformationMessage = jest.fn();
export const showQuickPick = jest.fn();
const showTextDocument = jest.fn();
export const applyEdit = jest.fn();
export const openTextDocument = jest.fn();
export const asRelativePath = jest.fn((uri) => uri.fsPath);
export const createDiagnosticCollection = jest.fn();
export const registerHoverProvider = jest.fn();
export const registerDefinitionProvider = jest.fn();
export const registerCodeActionsProvider = jest.fn();
export const registerCompletionItemProvider = jest.fn();
const registerCommand = jest.fn();
export const executeCommand = jest.fn();
export const getCommands = jest.fn();
export const findFiles = jest.fn();
export const getConfiguration = jest.fn();
const onDidOpenTextDocument = jest.fn();
const onDidChangeTextDocument = jest.fn();
const onDidSaveTextDocument = jest.fn();
const onDidCloseTextDocument = jest.fn();
const onDidChangeConfiguration = jest.fn();
const onDidChangeActiveTextEditor = jest.fn();
export const createFileSystemWatcher = jest.fn();

export let onOpenDocCb: ((doc: any) => void) | undefined;
export let onChangeDocCb:
  | ((e: { document: any; contentChanges?: { text: string }[] }) => void)
  | undefined;
export let onSaveDocCb: ((doc: any) => void) | undefined;
export let onCloseDocCb: ((doc: any) => void) | undefined;
export let onConfigChangeCb:
  | ((e: { affectsConfiguration: (key: string) => boolean }) => void)
  | undefined;
export let onActiveEditorCb:
  | ((ed: { document: any } | undefined) => void)
  | undefined;

type WatcherCallback = (uri: any) => void;
export const javaWatcher: {
  create?: WatcherCallback;
  change?: WatcherCallback;
  delete?: WatcherCallback;
} = {};

export const mockWindow: any = {
  showErrorMessage,
  showWarningMessage,
  showInformationMessage,
  showQuickPick,
  showTextDocument,
  activeTextEditor: undefined,
  onDidChangeActiveTextEditor,
};

export const mockWorkspace: any = {
  textDocuments: [],
  getConfiguration,
  findFiles,
  asRelativePath,
  openTextDocument,
  onDidOpenTextDocument,
  onDidChangeTextDocument,
  onDidSaveTextDocument,
  onDidCloseTextDocument,
  onDidChangeConfiguration,
  onDidChangeWorkspaceFolders: jest.fn(),
  createFileSystemWatcher,
  workspaceFolders: undefined,
  applyEdit,
};

const mockLanguages: any = {
  registerHoverProvider,
  registerDefinitionProvider,
  registerCodeActionsProvider,
  registerCompletionItemProvider,
  createDiagnosticCollection,
};

const mockCommands: any = {
  registerCommand,
  executeCommand,
  getCommands,
};

export const WorkspaceEdit = jest.fn().mockImplementation(() => ({
  insert: jest.fn(),
}));

jest.mock("vscode", () => ({
  __esModule: true,
  window: mockWindow,
  workspace: mockWorkspace,
  languages: mockLanguages,
  commands: mockCommands,
  ConfigurationTarget: { Workspace: 2 },
  Uri: { file: (p: string) => ({ fsPath: p }) },
  RelativePattern: class {
    readonly baseUri;
    constructor(
      folder: { uri: { fsPath: string } },
      readonly pattern: string,
    ) {
      this.baseUri = folder.uri;
    }
  },
  WorkspaceEdit,
  MarkdownString: class {
    constructor(public value: string) {}
  },
  Hover: class {
    public contents: unknown[];
    constructor(
      content: unknown,
      public range: Range,
    ) {
      this.contents = [content];
    }
  },
  CodeAction: class {
    constructor(
      public title: string,
      public kind: string,
    ) {}
  },
  CodeActionKind: {
    QuickFix: "quickfix",
  },
  DiagnosticSeverity: { Warning: 1 },
  Diagnostic: class {
    constructor(
      public range: Range,
      public message: string,
      public severity: number,
    ) {}
  },
  Position: class {
    constructor(
      public line: number,
      public character: number,
    ) {}
  },
  Selection: jest
    .fn()
    .mockImplementation((start: any, end: any) => ({ start, end })),
  Range: class {
    constructor(
      public start: Position,
      public end: Position,
    ) {}
    isEqual(other: Range) {
      return (
        this.start.line === other.start.line &&
        this.start.character === other.start.character &&
        this.end.line === other.end.line &&
        this.end.character === other.end.character
      );
    }
    contains(position: Position) {
      return (
        this.intersection({ start: position, end: position } as Range) !==
        undefined
      );
    }
    intersection(other: Range) {
      const before = (a: Position, b: Position) =>
        a.line < b.line || (a.line === b.line && a.character < b.character);
      return before(this.end, other.start) || before(other.end, this.start)
        ? undefined
        : this;
    }
  },
}));

jest.mock("../../src/workspace/outputChannel", () => ({
  __esModule: true,
  initializeOutputChannel: jest.fn(),
  outputChannel: { appendLine: jest.fn(), clear: jest.fn() },
}));

jest.mock("../../src/workspace/catalog", () => ({
  __esModule: true,
  ...jest.requireActual("../../src/workspace/catalog"),
  loadPropertyDefinitions: jest.fn(),
  isExcludedFile: jest.fn(),
  addPropertyKey: jest.fn(),
}));

jest.mock("../../src/validation/keyDiagnostics", () => ({
  __esModule: true,
  validateProperties: jest.fn(),
}));

jest.mock("../../src/validation/placeholderDiagnostics", () => ({
  __esModule: true,
  validatePlaceholders: jest.fn(),
}));

jest.mock("../../src/editor/MessageKeyCompletionProvider", () => ({
  __esModule: true,
  MessageKeyCompletionProvider: class {},
}));

jest.mock("../../src/editor/PropertiesHoverProvider", () => ({
  __esModule: true,
  PropertiesHoverProvider: class {},
}));

jest.mock("../../src/editor/PropertiesDefinitionProvider", () => ({
  __esModule: true,
  PropertiesDefinitionProvider: class {},
}));

jest.mock("../../src/editor/PropertiesQuickFixProvider", () => {
  class MockQuickFixProvider {
    public static readonly providedCodeActionKinds = ["quickfix"];
  }
  return {
    __esModule: true,
    PropertiesQuickFixProvider: MockQuickFixProvider,
  };
});

import * as PropertyValidator from "../../src/validation/keyDiagnostics";
import * as diagnostic from "../../src/validation/placeholderDiagnostics";
import * as utils from "../../src/workspace/catalog";

export function disposable() {
  return { dispose: jest.fn() };
}

export async function flushMicrotasks(count = 8): Promise<void> {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
}

export function getCommandHandler(
  name: string,
): (...args: any[]) => Promise<void> {
  const found = registerCommand.mock.calls.find((call) => call[0] === name);
  assert.ok(found, `Command not registered: ${name}`);
  return found[1];
}

export function makeJavaDoc(fsPath: string, getText: () => string) {
  return {
    uri: { fsPath, scheme: "file" },
    languageId: "java",
    getText,
  };
}

export let context: any;

export function describeExtension(tests: () => void) {
  describe("activate cache/index behavior (additional cases)", () => {
    beforeEach(() => {
      jest.resetAllMocks();
      createDiagnosticCollection.mockImplementation(() => ({
        clear: jest.fn(),
        set: jest.fn(),
        delete: jest.fn(),
        dispose: jest.fn(),
      }));
      jest.useRealTimers();

      context = {
        subscriptions: [],
        workspaceState: { get: jest.fn(), update: jest.fn() },
      };
      onOpenDocCb = undefined;
      onChangeDocCb = undefined;
      onSaveDocCb = undefined;
      onCloseDocCb = undefined;
      onConfigChangeCb = undefined;
      onActiveEditorCb = undefined;
      javaWatcher.create = undefined;
      javaWatcher.change = undefined;
      javaWatcher.delete = undefined;

      mockWorkspace.workspaceFolders = undefined;
      mockWindow.activeTextEditor = undefined;

      getConfiguration.mockReturnValue({
        get: (key: string, fallback: unknown) =>
          key === "propertyFileGlobs" ? ["messages.properties"] : fallback,
      });

      onDidOpenTextDocument.mockImplementation((fn: any) => {
        onOpenDocCb = fn;
        return disposable();
      });
      onDidChangeTextDocument.mockImplementation((fn: any) => {
        onChangeDocCb = fn;
        return disposable();
      });
      onDidSaveTextDocument.mockImplementation((fn: any) => {
        onSaveDocCb = fn;
        return disposable();
      });
      onDidCloseTextDocument.mockImplementation((fn: any) => {
        onCloseDocCb = fn;
        return disposable();
      });
      onDidChangeConfiguration.mockImplementation((fn: any) => {
        onConfigChangeCb = fn;
        return disposable();
      });
      onDidChangeActiveTextEditor.mockImplementation((fn: any) => {
        onActiveEditorCb = fn;
        return disposable();
      });

      createFileSystemWatcher.mockImplementation((pattern: string) => ({
        onDidCreate: jest.fn((fn: any) => {
          if (pattern === JAVA_INCLUDE_PATTERN) {
            javaWatcher.create = fn;
          }
          return disposable();
        }),
        onDidChange: jest.fn((fn: any) => {
          if (pattern === JAVA_INCLUDE_PATTERN) {
            javaWatcher.change = fn;
          }
          return disposable();
        }),
        onDidDelete: jest.fn((fn: any) => {
          if (pattern === JAVA_INCLUDE_PATTERN) {
            javaWatcher.delete = fn;
          }
          return disposable();
        }),
        dispose: jest.fn(),
      }));

      (utils.loadPropertyDefinitions as jest.Mock).mockResolvedValue(new Map());
      (utils.isExcludedFile as jest.Mock).mockReturnValue(false);
      (utils.addPropertyKey as jest.Mock).mockResolvedValue(undefined);
      (PropertyValidator.validateProperties as jest.Mock).mockResolvedValue(
        undefined,
      );
      (diagnostic.validatePlaceholders as jest.Mock).mockResolvedValue(
        undefined,
      );
    });

    tests();
  });
}
