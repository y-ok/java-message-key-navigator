import { strict as assert } from "assert";
import * as fs from "fs";
import { parse, ParseError } from "jsonc-parser";
import * as os from "os";
import * as path from "path";
import type { Diagnostic, Position, Range, Uri } from "vscode";
import { projectFlow } from "../src/projectFlow";

const JAVA_INCLUDE_PATTERN = "**/src/main/java/**/*.java";
const JAVA_EXCLUDE_PATTERN =
  "**/{test,tests,src/test/**,src/generated/**,build/**,out/**,target/**}/**";

const showWarningMessage = jest.fn();
const showErrorMessage = jest.fn();
const showInformationMessage = jest.fn();
const showQuickPick = jest.fn();
const showTextDocument = jest.fn();
const applyEdit = jest.fn();
const openTextDocument = jest.fn();
const asRelativePath = jest.fn((uri) => uri.fsPath);
const createDiagnosticCollection = jest.fn();
const registerHoverProvider = jest.fn();
const registerDefinitionProvider = jest.fn();
const registerCodeActionsProvider = jest.fn();
const registerCompletionItemProvider = jest.fn();
const registerCommand = jest.fn();
const executeCommand = jest.fn();
const getCommands = jest.fn();
const findFiles = jest.fn();
const getConfiguration = jest.fn();
const onDidOpenTextDocument = jest.fn();
const onDidChangeTextDocument = jest.fn();
const onDidSaveTextDocument = jest.fn();
const onDidCloseTextDocument = jest.fn();
const onDidChangeConfiguration = jest.fn();
const onDidChangeActiveTextEditor = jest.fn();
const createFileSystemWatcher = jest.fn();

let onOpenDocCb: ((doc: any) => void) | undefined;
let onChangeDocCb:
  | ((e: { document: any; contentChanges?: { text: string }[] }) => void)
  | undefined;
let onSaveDocCb: ((doc: any) => void) | undefined;
let onCloseDocCb: ((doc: any) => void) | undefined;
let onConfigChangeCb:
  | ((e: { affectsConfiguration: (key: string) => boolean }) => void)
  | undefined;
let onActiveEditorCb: ((ed: { document: any } | undefined) => void) | undefined;
let watcherCreateCb: ((uri: any) => void) | undefined;
let watcherChangeCb: ((uri: any) => void) | undefined;
let watcherDeleteCb: ((uri: any) => void) | undefined;

const mockWindow: any = {
  showErrorMessage,
  showWarningMessage,
  showInformationMessage,
  showQuickPick,
  showTextDocument,
  activeTextEditor: undefined,
  onDidChangeActiveTextEditor,
};

const mockWorkspace: any = {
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

const WorkspaceEdit = jest.fn().mockImplementation(() => ({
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

jest.mock("../src/outputChannel", () => ({
  __esModule: true,
  initializeOutputChannel: jest.fn(),
  outputChannel: { appendLine: jest.fn(), clear: jest.fn() },
}));

jest.mock("../src/utils", () => ({
  __esModule: true,
  ...jest.requireActual("../src/utils"),
  loadPropertyDefinitions: jest.fn(),
  isExcludedFile: jest.fn(),
  addPropertyKey: jest.fn(),
}));

jest.mock("../src/PropertyValidator", () => ({
  __esModule: true,
  validateProperties: jest.fn(),
}));

jest.mock("../src/diagnostic", () => ({
  __esModule: true,
  validatePlaceholders: jest.fn(),
}));

jest.mock("../src/CompletionProvider", () => ({
  __esModule: true,
  MessageKeyCompletionProvider: class {},
}));

jest.mock("../src/HoverProvider", () => ({
  __esModule: true,
  PropertiesHoverProvider: class {},
}));

jest.mock("../src/DefinitionProvider", () => ({
  __esModule: true,
  PropertiesDefinitionProvider: class {},
}));

jest.mock("../src/PropertiesQuickFixProvider", () => {
  class MockQuickFixProvider {
    public static readonly providedCodeActionKinds = ["quickfix"];
  }
  return {
    __esModule: true,
    PropertiesQuickFixProvider: MockQuickFixProvider,
  };
});

import * as PropertyValidator from "../src/PropertyValidator";
import * as diagnostic from "../src/diagnostic";
import { activate } from "../src/extension";
import { libraryPaths } from "../src/javaLibraries";
import * as utils from "../src/utils";

function disposable() {
  return { dispose: jest.fn() };
}

async function flushMicrotasks(count = 8): Promise<void> {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
}

function getCommandHandler(name: string): (...args: any[]) => Promise<void> {
  const found = registerCommand.mock.calls.find((call) => call[0] === name);
  assert.ok(found, `Command not registered: ${name}`);
  return found[1];
}

function makeJavaDoc(fsPath: string, getText: () => string) {
  return {
    uri: { fsPath, scheme: "file" },
    languageId: "java",
    getText,
  };
}

describe("activate cache/index behavior (additional cases)", () => {
  let context: any;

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
    watcherCreateCb = undefined;
    watcherChangeCb = undefined;
    watcherDeleteCb = undefined;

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
          watcherCreateCb = fn;
        }
        return disposable();
      }),
      onDidChange: jest.fn((fn: any) => {
        if (pattern === JAVA_INCLUDE_PATTERN) {
          watcherChangeCb = fn;
        }
        return disposable();
      }),
      onDidDelete: jest.fn((fn: any) => {
        if (pattern === JAVA_INCLUDE_PATTERN) {
          watcherDeleteCb = fn;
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
    (diagnostic.validatePlaceholders as jest.Mock).mockResolvedValue(undefined);
  });

  describe("メッセージファイルの警告", () => {
    let directory: string;
    let file: string;
    const warnings = new Map<string, Diagnostic[]>();
    const unused = new Map<string, Diagnostic[]>();
    const actualUtils =
      jest.requireActual<typeof import("../src/utils")>("../src/utils");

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

    describe("未使用キーの自動検出", () => {
      const command = "java-message-key-navigator.validateAll";
      let java: string;
      let sources: string[];
      let properties: string[];

      beforeEach(() => {
        WorkspaceEdit.mockImplementation(() => ({ delete: jest.fn() }));
        applyEdit.mockResolvedValue(true);
        getCommands.mockResolvedValue(["editor.action.hideHover"]);
        asRelativePath.mockImplementation((uri) =>
          path.relative(directory, uri.fsPath),
        );
        java = path.join(directory, "Service.java");
        sources = [java];
        properties = [file];
        fs.writeFileSync(java, "class Service {}");
        fs.writeFileSync(file, "MSG001=Message\n");
        findFiles.mockImplementation(async (glob: string) => {
          if (glob === "**/*.java") {
            return sources.map((fsPath) => ({ fsPath }));
          }
          return glob === "messages.properties"
            ? properties.map((fsPath) => ({ fsPath }))
            : [];
        });
      });

      it("Java の検索結果を共有し、テストと独自配置の参照は未使用判定だけに反映する", async () => {
        const main = path.join(directory, "app/src/main/java/Main.java");
        const test = path.join(directory, "app/src/test/java/Spec.java");
        const fixture = path.join(
          directory,
          "app/src/main/java/tests/Data.java",
        );
        const generated = path.join(directory, "generated-sources/Auto.java");
        sources = [main, test, fixture, java, generated];
        asRelativePath.mockImplementation((uri) =>
          path.relative(directory, uri.fsPath).replace(/\//g, "\\"),
        );
        const read = jest.fn(() => 'log("MAIN");');
        openTextDocument.mockResolvedValue(makeJavaDoc(main, read));
        fs.writeFileSync(file, "MAIN=A\nTEST=B\nFIXTURE=C\nOTHER=D\nAUTO=E\n");
        fs.writeFileSync(java, 'log("OTHER");');
        mockWorkspace.textDocuments = [
          makeJavaDoc(test, () => 'log("TEST");'),
          makeJavaDoc(fixture, () => 'log("FIXTURE");'),
          makeJavaDoc(generated, () => 'log("AUTO");'),
        ];

        await activate(context);
        await getCommandHandler(command)();

        expect(
          findFiles.mock.calls.filter(([glob]) => glob.endsWith(".java")),
        ).toEqual([["**/*.java", expect.any(String)]]);
        expect(openTextDocument).toHaveBeenCalledTimes(1);
        expect(openTextDocument).toHaveBeenCalledWith({ fsPath: main });
        expect(read).toHaveBeenCalledTimes(1);
        expect(unused.get(file)?.map((d) => d.message)).toEqual([
          "Potentially unused message key: 'AUTO'",
        ]);
      });

      it("Java の検索結果が空でも再検索せず、次の検証では追加したファイルを検出する", async () => {
        sources = [];
        await activate(context);
        await getCommandHandler(command)();
        expect(
          findFiles.mock.calls.filter(([glob]) => glob.endsWith(".java")),
        ).toHaveLength(1);
        expect(unused.size).toBe(0);

        sources.push(java);
        findFiles.mockClear();
        await getCommandHandler(command)();
        expect(findFiles).toHaveBeenCalledTimes(1);
        expect(unused.get(file)?.[0].message).toContain("'MSG001'");
      });

      it("Java と Kotlin を一度ずつ検索し、モジュールごとの参照と診断を分ける", async () => {
        const app = path.join(
          directory,
          "api/src/main/java/generated/Client.java",
        );
        const page = path.join(directory, "ui/src/main/kotlin/Page.kt");
        sources = [app, java];
        fs.writeFileSync(file, "CLIENT=A\nPAGE=B\nOTHER=C\nUNUSED=D\n");
        fs.writeFileSync(java, 'log("OTHER");');
        const find = findFiles.getMockImplementation()!;
        findFiles.mockImplementation(async (glob: string) =>
          glob === "**/*.kt" ? [{ fsPath: page }] : find(glob),
        );
        openTextDocument.mockImplementation(async ({ fsPath }) =>
          fsPath === app
            ? makeJavaDoc(app, () => 'client.log("CLIENT");')
            : {
                uri: { fsPath, scheme: "file" },
                languageId: "kotlin",
                getText: () => 'fun show() = ui.log("PAGE")',
              },
        );
        await activate(context);
        mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
        findFiles.mockClear();
        await getCommandHandler(command)();
        expect(findFiles.mock.calls.map(([glob]) => glob).sort()).toEqual([
          "**/*.java",
          "**/*.kt",
        ]);
        expect(openTextDocument.mock.calls.map(([uri]) => uri.fsPath)).toEqual([
          app,
          page,
        ]);
        expect(showInformationMessage).toHaveBeenCalledWith(
          expect.stringContaining("2 source files"),
        );
        expect(unused.get(file)?.map((d) => d.message)).toEqual([
          "Potentially unused message key: 'UNUSED'",
        ]);
        const keys = jest.mocked(PropertyValidator.validateProperties);
        const counts = jest.mocked(diagnostic.validatePlaceholders);
        const kotlin = keys.mock.calls.findIndex(
          ([doc]) => doc.uri.fsPath === page,
        );
        const inference = keys.mock.calls[kotlin][3]?.inference;
        expect(inference?.targets).toContain("ui.log");
        expect(counts.mock.calls[kotlin][2]).toBe(inference);
      });

      it("Java が未変更でも定義の追加と削除を両方の診断に反映する", async () => {
        const main = path.join(directory, "src/main/java/Notice.java");
        sources = [main];
        const doc = makeJavaDoc(main, () => 'notice.show("NEW001");');
        openTextDocument.mockResolvedValue(doc);
        const keys = jest.mocked(PropertyValidator.validateProperties);
        const counts = jest.mocked(diagnostic.validatePlaceholders);
        const expectTarget = (recognized: boolean) => {
          const result = keys.mock.lastCall?.[3]?.inference;
          expect(result?.targets.has("notice.show")).toBe(recognized);
          expect(counts.mock.lastCall?.[2]).toBe(result);
          keys.mockClear();
          counts.mockClear();
        };
        await activate(context);
        await getCommandHandler(command)();
        expectTarget(false);
        findFiles.mockClear();
        const index = createFileSystemWatcher.mock.calls.findIndex(
          ([glob]) => glob === "messages.properties",
        );
        const watcher = createFileSystemWatcher.mock.results[index].value;
        const reload = watcher.onDidChange.mock.calls[0][0];
        fs.writeFileSync(file, "NEW001=Notice {0}\n");
        await reload();
        expectTarget(true);
        fs.writeFileSync(file, "MSG001=Message\n");
        await reload();
        expectTarget(false);
        expect(findFiles).not.toHaveBeenCalledWith(
          "**/*.java",
          expect.anything(),
        );
      });

      it("独自メソッドとアノテーションの推論結果を両方の診断で共有し、編集後は更新する", async () => {
        const main = path.join(directory, "src/main/java/Task.java");
        sources = [main];
        fs.writeFileSync(file, "START001=Start\nAUDIT001=Task {0}\n");
        let text = [
          '@Trace(start="START001", end="START002") class Task {',
          '  void run() { audit.write("AUDIT001"); audit.write("AUDIT002"); }',
          "}",
        ].join("\n");
        const read = jest.fn(() => text);
        const doc = {
          ...makeJavaDoc(main, read),
          positionAt: (character: number) => ({ line: 0, character }),
        };
        openTextDocument.mockResolvedValue(doc);
        const validate = jest.mocked(PropertyValidator.validateProperties);
        const placeholders = jest.mocked(diagnostic.validatePlaceholders);
        validate.mockImplementation(
          jest.requireActual("../src/PropertyValidator").validateProperties,
        );
        placeholders.mockImplementation(
          jest.requireActual("../src/diagnostic").validatePlaceholders,
        );
        await activate(context);
        const run = getCommandHandler(command);
        await run();

        const [, keys] = validate.mock.calls[0];
        const [, counts] = placeholders.mock.calls[0];
        // プロジェクト全体の推論で再診断する場合も、各回の読み取りは1回。
        expect(read).toHaveBeenCalledTimes(validate.mock.calls.length);
        expect(placeholders).toHaveBeenCalledTimes(validate.mock.calls.length);
        validate.mock.calls.forEach(([, , , options], pass) => {
          expect(options?.inference?.targets).toContain("audit.write");
          expect(options?.inference?.targets).toContain("Trace#end");
          expect(options?.inference).toBe(placeholders.mock.calls[pass][2]);
        });
        expect(keys.get(doc.uri as Uri)?.map((d) => d.message)).toEqual(
          expect.arrayContaining([
            expect.stringContaining("START002"),
            expect.stringContaining("AUDIT002"),
          ]),
        );
        expect(counts.get(doc.uri as Uri)).toMatchObject([
          { message: expect.stringContaining("Placeholder count (1)") },
        ]);

        text = 'class Task { void run() { audit.write("AUDIT001", id); } }';
        await run();
        expect(keys.get(doc.uri as Uri)).toEqual([]);
        expect(counts.get(doc.uri as Uri)).toEqual([]);
        expect(unused.get(file)?.map((d) => d.message)).toEqual([
          "Potentially unused message key: 'START001'",
        ]);
      });

      it("Kotlin 単独で検証し、編集・追加・削除とテストコードの参照を未使用判定に反映する", async () => {
        const app = path.join(directory, "src/main/kotlin/App.kt");
        const test = path.join(directory, "src/test/kotlin/Spec.kt");
        const extra = path.join(directory, "src/main/kotlin/Extra.kt");
        const uri = (fsPath: string) => ({ fsPath, scheme: "file" });
        let code = 'messageSource.getMessage("PLF${n}", null, locale)';
        const doc = {
          uri: uri(app),
          languageId: "plaintext",
          getText: () => code,
        };
        const tests = {
          uri: uri(test),
          languageId: "kotlin",
          getText: () => 'msg("TEST")',
        };
        mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
        mockWorkspace.textDocuments = [doc, tests];
        fs.writeFileSync(
          file,
          "PLF001=Start\nPLF002=End\nNEW=New\nTEST=Test\n",
        );
        sources = [];
        const find = findFiles.getMockImplementation()!;
        findFiles.mockImplementation(async (pattern: string) =>
          pattern === "**/*.kt" ? [doc.uri, tests.uri] : find(pattern),
        );
        (utils.isExcludedFile as jest.Mock).mockImplementation(
          (p) => p === test,
        );
        openTextDocument.mockImplementation(async (u) =>
          u.fsPath === app
            ? doc
            : {
                uri: u,
                languageId: "kotlin",
                getText: () => 'msg("NEW")',
              },
        );
        await activate(context);
        await getCommandHandler(command)();
        expect(registerCompletionItemProvider.mock.calls[0][0]).toContainEqual({
          scheme: "file",
          pattern: "**/*.kt",
        });
        expect(showInformationMessage).toHaveBeenCalledWith(
          expect.stringContaining("1 source file"),
        );
        expect(unused.get(file)?.map((d) => d.message)).toEqual([
          "Potentially unused message key: 'NEW'",
        ]);
        const watcher =
          createFileSystemWatcher.mock.results[
            createFileSystemWatcher.mock.calls.findIndex(
              ([g]) => g === "**/*.kt",
            )
          ].value;
        const sync = () =>
          onOpenDocCb?.(propertiesDoc(fs.readFileSync(file, "utf8")));
        const generated = uri(path.join(directory, "generated", "Output.kt"));
        watcher.onDidCreate.mock.calls[0][0](generated);
        await sync();
        expect(openTextDocument).not.toHaveBeenCalledWith(generated);
        watcher.onDidCreate.mock.calls[0][0](uri(extra));
        await sync();
        expect(unused.get(file)).toBeUndefined();
        watcher.onDidDelete.mock.calls[0][0](tests.uri);
        expect(unused.get(file)?.[0].message).toContain("'TEST'");
        watcher.onDidCreate.mock.calls[0][0](tests.uri);
        await sync();
        expect(unused.get(file)).toBeUndefined();
        tests.getText = () => 'println("TEST")';
        watcher.onDidChange.mock.calls[0][0](tests.uri);
        await sync();
        expect(unused.get(file)?.[0].message).toContain("'TEST'");
        code = 'msg("PLF001")';
        watcher.onDidChange.mock.calls[0][0](doc.uri);
        await sync();
        expect(unused.get(file)?.map((d) => d.message)).toEqual([
          "Potentially unused message key: 'PLF002'",
          "Potentially unused message key: 'TEST'",
        ]);
        watcher.onDidDelete.mock.calls[0][0](uri(extra));
        expect(unused.get(file)?.map((d) => d.message)).toContain(
          "Potentially unused message key: 'NEW'",
        );
      });

      it("Java と Kotlin のどちらか一方で参照していれば未使用にしない", async () => {
        const main = path.join(directory, "src/main/java/Service.java");
        const kt = path.join(directory, "Page.kt");
        sources = [main];
        const code = new Map([
          [main, 'class Service { void run() { log("JAVA"); } }'],
          [kt, 'fun run() = messageSource.getMessage("KOTLIN", null, locale)'],
        ]);
        mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
        fs.writeFileSync(file, "JAVA=Java\nKOTLIN=Kotlin\nUNUSED=Unused\n");
        const find = findFiles.getMockImplementation()!;
        findFiles.mockImplementation(async (pattern: string) =>
          pattern === "**/*.kt" ? [{ fsPath: kt }] : find(pattern),
        );
        openTextDocument.mockImplementation(async ({ fsPath }) => ({
          uri: { fsPath, scheme: "file" },
          languageId: fsPath === kt ? "kotlin" : "java",
          getText: () => code.get(fsPath),
        }));
        await activate(context);
        await getCommandHandler(command)();
        expect(showInformationMessage).toHaveBeenCalledWith(
          expect.stringContaining("2 source files"),
        );
        expect(unused.get(file)?.map((d) => d.message)).toEqual([
          "Potentially unused message key: 'UNUSED'",
        ]);
      });

      it("起動時に未参照の定義箇所に自動で警告し、ファイルを変更しない", async () => {
        const text = [
          "# commented=comment",
          "MSG001=Start",
          "MSG002=End",
          "  MSG003 : Not used",
          "MSG004=Exception",
          "MSG005=Logged",
          "MSG006=Spring",
        ].join("\r\n");
        fs.writeFileSync(file, text);
        fs.writeFileSync(
          java,
          [
            "class Service {",
            '  @LogStartEnd(start="MSG001", end="MSG002", exception="MSG004")',
            "  void run() {",
            '    audit.log("MSG005");',
            '    // audit.log("MSG003");',
            '    /* messageSource.getMessage("MSG003", null, locale); */',
            "  }",
            "}",
          ].join("\n"),
        );
        const other = path.join(directory, "Other.java");
        fs.writeFileSync(
          other,
          'messageSource.getMessage("MSG006", null, locale);',
        );
        sources.push(other);

        mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
        mockWorkspace.textDocuments = sources.map((source) =>
          makeJavaDoc(source, () => fs.readFileSync(source, "utf8")),
        );
        await activate(context);
        await flushMicrotasks(24);

        expect(unused.get(file)).toMatchObject([
          {
            code: "unusedMessageKey",
            source: "Java Message Key Navigator",
            severity: 1,
            message: "Potentially unused message key: 'MSG003'",
            range: {
              start: { line: 3, character: 2 },
              end: { line: 3, character: 8 },
            },
          },
        ]);
        expect(showInformationMessage).not.toHaveBeenCalled();
        expect(fs.readFileSync(file, "utf8")).toBe(text);
        expect(openTextDocument).not.toHaveBeenCalled();
        expect(findFiles).toHaveBeenCalledWith(
          "**/*.java",
          expect.stringContaining("generated"),
        );
      });

      it("複数ファイルの同名キーは使用状況を共有し、未使用ならファイルごとに警告する", async () => {
        const second = path.join(directory, "other.properties");
        fs.writeFileSync(file, "used=Used\nunused=First\nunused=Last\n");
        fs.writeFileSync(second, "unused=Other\nused=Also used\n");
        properties.push(second, file);
        fs.writeFileSync(java, 'log("used"); log("ordinary text");');
        await activate(context);
        await getCommandHandler(command)();

        expect(unused.get(file)).toMatchObject([
          {
            message: "Potentially unused message key: 'unused'",
            range: { start: { line: 2 } },
          },
        ]);
        expect(unused.get(second)).toMatchObject([
          {
            message: "Potentially unused message key: 'unused'",
            range: { start: { line: 0 } },
          },
        ]);
        expect(warnings.get(file)).toMatchObject([
          { code: "duplicatePropertyKey" },
        ]);
        fs.writeFileSync(
          java,
          '@Label("used") class App { void run() { log("unused"); } }',
        );
        await getCommandHandler(command)();
        expect(unused.size).toBe(0);
        expect(warnings.get(file)).toHaveLength(1);
      });

      it("通常の文字列・コンソール出力・第2引数・連結式は参照に含めない", async () => {
        fs.writeFileSync(
          java,
          [
            'String s = "MSG001";',
            'System.out.println("MSG001");',
            'log("other", "MSG001");',
            'log("MSG001" + suffix);',
            'log("msg001");',
          ].join("\n"),
        );
        await activate(context);
        await getCommandHandler(command)();
        expect(unused.get(file)).toMatchObject([
          { message: "Potentially unused message key: 'MSG001'" },
        ]);
      });

      it("未保存のJavaとpropertiesでエスケープや継続行を解釈し、元の範囲を示す", async () => {
        mockWorkspace.textDocuments = [
          makeJavaDoc(java, () => 'audit.write("user\\u002ename");'),
          {
            uri: { fsPath: file, scheme: "file" },
            getText: () => "user.name=User\n  unused\\:ke\\\n    y=\n",
          },
        ];
        await activate(context);
        await getCommandHandler(command)();
        expect(unused.get(file)).toMatchObject([
          {
            message: "Potentially unused message key: 'unused:key'",
            range: {
              start: { line: 1, character: 2 },
              end: { line: 2, character: 5 },
            },
          },
        ]);
        expect(fs.readFileSync(file, "utf8")).toBe("MSG001=Message\n");
      });

      it("Git差分の過去の参照と未選択ファイルのキーは対象外にする", async () => {
        mockWorkspace.textDocuments = [
          {
            uri: { scheme: "git", fsPath: java },
            getText: () => 'log("MSG001");',
          },
        ];
        fs.writeFileSync(
          path.join(directory, "unselected.properties"),
          "OTHER=Other",
        );
        const yaml = path.join(directory, "other.yaml");
        fs.writeFileSync(yaml, "label: Label");
        properties.push(yaml);
        await activate(context);
        await getCommandHandler(command)();
        expect([...unused.keys()]).toEqual([file]);
        expect(unused.get(file)).toMatchObject([
          { message: "Potentially unused message key: 'MSG001'" },
        ]);
      });

      it("対象のpropertiesがなければJavaは走査しない", async () => {
        properties = [];
        await activate(context);
        await getCommandHandler(command)();
        expect(showWarningMessage).not.toHaveBeenCalled();
        expect(unused.size).toBe(0);
        expect(findFiles).not.toHaveBeenCalledWith(
          "**/*.java",
          expect.anything(),
        );
      });

      it("Javaが見つからなければ全キーを未使用と判定しない", async () => {
        sources = [];
        await activate(context);
        await getCommandHandler(command)();
        expect(showWarningMessage).not.toHaveBeenCalled();
        expect(unused.size).toBe(0);
      });

      it("読み取りに失敗した場合は前回の警告を消し、不完全な検索結果を公開しない", async () => {
        await activate(context);
        const run = getCommandHandler(command);
        await run();
        expect(unused.get(file)).toHaveLength(1);
        sources.push(path.join(directory, "Deleted.java"));
        await run();
        expect(showWarningMessage).not.toHaveBeenCalled();
        expect(unused.size).toBe(0);
        fs.writeFileSync(sources[1], "class Restored {}");
        await sourceWatcher().onDidCreate.mock.calls[0][0]({
          fsPath: sources[1],
        });
        expect(unused.get(file)).toHaveLength(1);
      });

      it.each(["properties", "plaintext", "spring-boot-properties"])(
        "Javaを開かずに選択済みの.propertiesを開くと現在の定義を検査する（言語モード %s）",
        async (languageId) => {
          mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
          fs.writeFileSync(
            java,
            'class App { void run() { log("PLF4009"); } }',
          );
          fs.writeFileSync(file, "PLF4009=Used\n");
          await activate(context);
          const doc = propertiesDoc(
            "PLF4009=Used\nPLF4010=First\nPLF4011=Second\n",
          );
          doc.languageId = languageId;
          mockWorkspace.textDocuments = [doc];
          await onOpenDocCb?.(doc);
          expect(unused.get(file)).toMatchObject([
            { message: "Potentially unused message key: 'PLF4010'" },
            { message: "Potentially unused message key: 'PLF4011'" },
          ]);
          expect(openTextDocument).not.toHaveBeenCalled();
          findFiles.mockClear();
          doc.getText = () => "PLF4009=Used\nPLF4011=Second\n";
          await onActiveEditorCb?.({ document: doc });
          expect(unused.get(file)).toMatchObject([
            {
              message: "Potentially unused message key: 'PLF4011'",
              range: { start: { line: 1 } },
            },
          ]);
          expect(findFiles).not.toHaveBeenCalled();
        },
      );

      it("未選択の.propertiesやGitの差分を開いても選択済みファイルの警告を変更しない", async () => {
        await activate(context);
        await getCommandHandler(command)();
        findFiles.mockClear();
        const other = propertiesDoc(
          "OTHER=Other",
          path.join(directory, "other.properties"),
        );
        const history = propertiesDoc("OLD=History");
        history.uri.scheme = "git";
        await onOpenDocCb?.(other);
        await onActiveEditorCb?.({ document: history });
        expect(unused.get(file)).toMatchObject([
          { message: "Potentially unused message key: 'MSG001'" },
        ]);
        expect(unused.has(other.uri.fsPath)).toBe(false);
        expect(findFiles).not.toHaveBeenCalled();
      });

      it("エディタを切り替えても通常のJava検証だけを行い、未使用の警告を維持する", async () => {
        await activate(context);
        await getCommandHandler(command)();
        findFiles.mockClear();
        jest.useFakeTimers();
        try {
          assert.ok(onActiveEditorCb);
          onActiveEditorCb({
            document: makeJavaDoc(java, () => "class Service {}"),
          });
          await jest.advanceTimersByTimeAsync(501);
          expect(PropertyValidator.validateProperties).toHaveBeenCalledTimes(1);
          expect(findFiles).not.toHaveBeenCalled();
          expect(unused.get(file)).toHaveLength(1);
        } finally {
          jest.useRealTimers();
        }
      });

      function sourceWatcher() {
        const index = createFileSystemWatcher.mock.calls.findIndex(
          ([pattern]) => pattern === "**/*.java",
        );
        return createFileSystemWatcher.mock.results[index].value;
      }

      it.each([false, true])(
        "未保存の参照の追加・削除で警告を更新し、全体を再検索しない（通常の検証対象外 %s）",
        async (excluded) => {
          (utils.isExcludedFile as jest.Mock).mockReturnValue(excluded);
          await activate(context);
          await getCommandHandler(command)();
          expect(unused.get(file)).toHaveLength(1);
          let text = 'class Service { void run() { log("MSG001"); } }';
          const document = makeJavaDoc(java, () => text);
          findFiles.mockClear();
          jest.useFakeTimers();
          try {
            onChangeDocCb?.({ document, contentChanges: [{ text }] });
            await jest.advanceTimersByTimeAsync(501);
            expect(unused.size).toBe(0);
            text = "class Service {}";
            onChangeDocCb?.({ document, contentChanges: [{ text }] });
            await jest.advanceTimersByTimeAsync(501);
            expect(unused.get(file)).toHaveLength(1);
            expect(findFiles).not.toHaveBeenCalled();
            if (excluded) {
              expect(
                PropertyValidator.validateProperties,
              ).not.toHaveBeenCalled();
            }
          } finally {
            jest.useRealTimers();
          }
        },
      );

      it("Javaの変更で参照が残るキーは使用中のままとし、空のキーには削除警告を出さない", async () => {
        fs.writeFileSync(
          file,
          "=Empty\nMSG001=First\nMSG002=Second\nMSG003=Third\n",
        );
        fs.writeFileSync(java, 'log("MSG001"); log("MSG002");');
        await activate(context);
        await getCommandHandler(command)();
        expect(unused.get(file)).toMatchObject([
          { message: "Potentially unused message key: 'MSG003'" },
        ]);
        fs.writeFileSync(java, 'log("MSG001"); log("MSG003");');
        await sourceWatcher().onDidChange.mock.calls[0][0]({ fsPath: java });
        expect(unused.get(file)).toMatchObject([
          { message: "Potentially unused message key: 'MSG002'" },
        ]);
      });

      it("プロパティ追加時は既に参照されているキーを警告せず、削除と取り消しで警告を更新する", async () => {
        fs.writeFileSync(java, 'log("NEW");');
        await activate(context);
        await getCommandHandler(command)();
        const text = "NEW=Used\nMSG001=Message\n";
        findFiles.mockClear();
        const change = (value: string) =>
          onChangeDocCb?.({
            document: propertiesDoc(value),
            contentChanges: [{ text: value }],
          });
        change(text);
        expect(unused.get(file)).toMatchObject([
          {
            message: "Potentially unused message key: 'MSG001'",
            range: { start: { line: 1 } },
          },
        ]);
        change("NEW=Used\n");
        expect(unused.size).toBe(0);
        change(text);
        expect(unused.get(file)).toHaveLength(1);
        expect(findFiles).not.toHaveBeenCalled();
      });

      it("検証中にpropertiesが編集されたら、最新のキーに警告を表示する", async () => {
        await activate(context);
        const pending = getCommandHandler(command)();
        const text = "MSG002=Updated";
        onChangeDocCb?.({
          document: {
            languageId: "properties",
            uri: { fsPath: file, scheme: "file" },
            getText: () => text,
          },
          contentChanges: [{ text }],
        });
        await pending;
        expect(unused.get(file)).toMatchObject([
          { message: "Potentially unused message key: 'MSG002'" },
        ]);
      });

      it("通常の検証で読み込んだJavaは再読込せず、テストを含む最後の参照が消えた時だけ警告する", async () => {
        const main = path.join(directory, "src/main/java/Main.java");
        sources.push(main);
        const mainDoc = makeJavaDoc(main, () => 'log("MSG001");');
        const find = findFiles.getMockImplementation()!;
        findFiles.mockImplementation(async (glob: string) =>
          glob === JAVA_INCLUDE_PATTERN ? [mainDoc.uri] : find(glob),
        );
        openTextDocument.mockResolvedValue(mainDoc);
        fs.writeFileSync(java, 'log("MSG001"); log("MSG001");');
        await activate(context);
        await getCommandHandler(command)();
        expect(unused.size).toBe(0);
        expect(openTextDocument).toHaveBeenCalledTimes(1);
        const watcher = sourceWatcher();
        const remove = watcher.onDidDelete.mock.calls[0][0];
        await watcher.onDidChange.mock.calls[0][0](mainDoc.uri);
        await remove({ fsPath: java });
        expect(unused.size).toBe(0);
        const other = path.join(directory, "src/test/java/Test.java");
        mockWorkspace.textDocuments = [
          mainDoc,
          makeJavaDoc(other, () => 'log("MSG001");'),
        ];
        await watcher.onDidCreate.mock.calls[0][0]({ fsPath: other });
        await remove(mainDoc.uri);
        expect(unused.size).toBe(0);
        mockWorkspace.textDocuments = [];
        const replacement = path.join(directory, "Other.java");
        fs.writeFileSync(replacement, "class Other {}");
        await watcher.onDidCreate.mock.calls[0][0]({ fsPath: replacement });
        await remove({ fsPath: other });
        expect(unused.get(file)).toHaveLength(1);
        await watcher.onDidChange.mock.calls[0][0]({
          fsPath: path.join(directory, "build/Generated.java"),
        });
        expect(unused.get(file)).toHaveLength(1);
        await remove({ fsPath: replacement });
        expect(unused.size).toBe(0);
      });

      function propertiesDoc(text: string, fsPath = file) {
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

      function actions(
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

      function propertyHover(
        document: ReturnType<typeof propertiesDoc>,
        line = 0,
        character = 1,
      ) {
        const [, provider] = registerHoverProvider.mock.calls.find(
          ([selector]) =>
            selector.scheme === "file" &&
            selector.pattern === "**/*.properties",
        )!;
        return provider.provideHover(document, { line, character });
      }

      function hoverLinks(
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
        expect(ignoreName).toBe(
          "java-message-key-navigator.ignoreUnusedMessageKey",
        );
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

      describe("選択したYAMLの診断と編集", () => {
        let yaml: string;
        beforeEach(() => {
          yaml = path.join(directory, "labels.yaml");
          getConfiguration.mockReturnValue({
            get: (key: string, fallback: unknown) =>
              key === "propertyFileGlobs"
                ? ["labels.yaml", "messages.properties"]
                : fallback,
          });
          findFiles.mockImplementation(async (pattern: string) => {
            const paths: Record<string, string[]> = {
              "labels.yaml": [yaml],
              "messages.properties": [file],
              "**/*.java": sources,
            };
            return (paths[pattern] ?? []).map((fsPath) => ({ fsPath }));
          });
        });

        it("同一ファイル内で階層表現とドット表現の重複だけを警告し、最終値を使用する", async () => {
          fs.writeFileSync(
            yaml,
            "user:\n  name: First\nuser.name: Last\nMSG001: Message",
          );
          await activate(context);
          expect([...warnings.keys()]).toEqual([yaml]);
          expect(warnings.get(yaml)).toMatchObject([
            {
              code: "duplicatePropertyKey",
              message: expect.stringContaining(
                "'user.name'. First defined on line 2.",
              ),
              range: {
                start: { line: 2, character: 0 },
                end: { line: 2, character: 9 },
              },
            },
          ]);
          expect(actualUtils.getPropertyValue("user.name")).toBe("Last");
        });

        it.each(["broken: [", "name: One\n---\nname: Two"])(
          "構文エラーまたは複数文書 %j は部分的に読み込まず、保存後に診断を復旧する",
          async (text) => {
            fs.writeFileSync(yaml, text);
            await activate(context);
            await getCommandHandler(command)();
            expect(warnings.get(yaml)).toMatchObject([
              { code: "invalidMessageYaml", severity: 1 },
            ]);
            expect(unused.has(yaml)).toBe(false);
            expect(actualUtils.getPropertyValue("name")).toBeUndefined();
            fs.writeFileSync(yaml, "name: OK");
            onSaveDocCb!({
              uri: { fsPath: yaml, scheme: "file" },
              languageId: "yaml",
            });
            await flushMicrotasks(32);
            expect(warnings.has(yaml)).toBe(false);
            expect(actualUtils.getPropertyValue("name")).toBe("OK");
            expect(unused.get(yaml)).toHaveLength(1);
          },
        );

        it("未選択のアプリ設定の保存ではメッセージを再読込しない", async () => {
          fs.writeFileSync(yaml, "name: OK");
          await activate(context);
          await getCommandHandler(command)();
          jest.mocked(utils.loadPropertyDefinitions).mockClear();
          onSaveDocCb!({
            uri: {
              fsPath: path.join(directory, "application.yml"),
              scheme: "file",
            },
            languageId: "yaml",
          });
          await flushMicrotasks(20);
          expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
        });

        it("使用中の定義と前後の行を残し、未使用のブロック値をまとめて削除する", async () => {
          const text =
            "order:\r\n  # keep\r\n  old: |-\r\n    One\r\n    Two\r\n  ready: OK\r\n";
          fs.writeFileSync(yaml, text);
          fs.writeFileSync(
            java,
            'messageSource.getMessage("order.ready", null, locale);',
          );
          const document = propertiesDoc(text, yaml);
          document.languageId = "yaml";
          mockWorkspace.textDocuments = [document];
          await activate(context);
          await getCommandHandler(command)();
          expect(unused.get(yaml)).toMatchObject([
            {
              message: "Potentially unused message key: 'order.old'",
              range: {
                start: { line: 2, character: 2 },
                end: { line: 2, character: 5 },
              },
            },
          ]);
          const [, provider] = registerHoverProvider.mock.calls.find(
            ([selector]) => selector.pattern === "**/*.{yml,yaml}",
          )!;
          const hover = provider.provideHover(document, {
            line: 2,
            character: 3,
          });
          expect(hover.contents[0].value).toContain("[Ignore]");
          const query = hover.contents[0].value.match(
            /\[Delete\]\(command:([^?]+)\?([^)]+)\)/,
          );
          await getCommandHandler(query[1])(
            ...JSON.parse(decodeURIComponent(query[2])),
          );
          expect(applyEdit.mock.calls[0][0].delete).toHaveBeenCalledWith(
            document.uri,
            {
              start: { line: 2, character: 0 },
              end: { line: 5, character: 0 },
            },
          );
          const edited = propertiesDoc("order:\n  ready: OK", yaml);
          jest.useFakeTimers();
          const intermediate = { ...edited, getText: jest.fn(() => "order:") };
          onChangeDocCb!({
            document: intermediate,
            contentChanges: [{ text: "order:" }],
          });
          jest.advanceTimersByTime(250);
          onChangeDocCb!({ document: edited, contentChanges: [{ text: "" }] });
          jest.advanceTimersByTime(501);
          expect(intermediate.getText).not.toHaveBeenCalled();
          expect(unused.has(yaml)).toBe(false);
        });

        it("行末コメントを保つ範囲だけを削除し、ヘッダーにコメントがあるブロックは保護する", async () => {
          const text =
            "order:\n  old: 'A # B'  # keep\n  other: |- # header\n    content\n  empty: | # keep\n";
          fs.writeFileSync(yaml, text);
          const document = propertiesDoc(text, yaml);
          await activate(context);
          await getCommandHandler(command)();
          const [old, other, empty] = unused.get(yaml)!;
          const [, provider] = registerCodeActionsProvider.mock.calls.find(
            ([selector]) => selector.pattern === "**/*.{yml,yaml}",
          )!;
          const quickFix = (warning: Diagnostic) =>
            provider.provideCodeActions(document, warning.range, {
              diagnostics: [warning],
            });
          const [action] = quickFix(old);
          expect(action.edit.delete).toHaveBeenCalledWith(document.uri, {
            start: { line: 1, character: 2 },
            end: { line: 1, character: 16 },
          });
          expect(quickFix(other)).toEqual([]);
          expect(quickFix(empty)).toEqual([]);
        });

        it("同じ行に複数のキーがあるときは削除を提示せず、無視は可能にする", async () => {
          const text = "order: { old: Old, new: New }";
          fs.writeFileSync(yaml, text);
          const document = propertiesDoc(text, yaml);
          await activate(context);
          await getCommandHandler(command)();
          const warning = unused.get(yaml)![0];
          const [, actions] = registerCodeActionsProvider.mock.calls.find(
            ([selector]) => selector.pattern === "**/*.{yml,yaml}",
          )!;
          expect(
            actions.provideCodeActions(document, warning.range, {
              diagnostics: [warning],
            }),
          ).toEqual([]);
          const hover = propertyHover(document, 0, 10);
          expect(hover.contents[0].value).toContain("[Ignore]");
          expect(hover.contents[0].value).not.toContain("[Delete]");
        });
      });

      it.each([
        ["MSG001", "`MSG001`"],
        ["order.\\u767B\\u9332", "`order.登録`"],
        ["line\\nbreak", "`line\\nbreak`"],
        ["part`one``two", "```part`one``two```"],
        ["`name`", "`` `name` ``"],
      ])(
        "キー %s をコード表記にし、右隣にDeleteとIgnoreを表示する",
        async (key, expected) => {
          const document = propertiesDoc("FIRST=First\n" + key + "=Value\n");
          mockWorkspace.textDocuments = [document];
          await activate(context);
          await getCommandHandler(command)();

          const { label, hover } = hoverLinks(document, 1);
          expect(label).toBe(expected);
          expect(hover.contents).toHaveLength(1);
          expect(hover.range).toEqual(unused.get(file)![1].range);
          expect(applyEdit).not.toHaveBeenCalled();
        },
      );

      it("未使用キーの警告内の削除リンクから、対象ファイルの継続行を含む定義だけを一度削除する", async () => {
        const text =
          "# Keep\r\n  old\\:ke\\\r\n    y=first\\\r\n    second\r\n! Keep\r\nNEXT=Next\r\n";
        const other = path.join(directory, "other.properties");
        const document = propertiesDoc(text);
        const another = propertiesDoc(text, other);
        fs.writeFileSync(file, text);
        fs.writeFileSync(other, text);
        properties.push(other);
        mockWorkspace.textDocuments = [another, document];
        await activate(context);
        await getCommandHandler(command)();
        const { hover, label, click } = hoverLinks(document, 2, 4);
        expect(label).toBe("`old:key`");
        expect(hover.range).toEqual(unused.get(file)![0].range);
        expect(applyEdit).not.toHaveBeenCalled();
        await click();
        expect(applyEdit).toHaveBeenCalledTimes(1);
        const [edit] = applyEdit.mock.calls[0];
        expect(edit.delete).toHaveBeenCalledTimes(1);
        expect(edit.delete).toHaveBeenCalledWith(document.uri, {
          start: { line: 1, character: 0 },
          end: { line: 4, character: 0 },
        });
        await click();
        expect(applyEdit).toHaveBeenCalledTimes(1);
        expect(executeCommand).toHaveBeenCalledTimes(1);
        expect(fs.readFileSync(file, "utf8")).toBe(text);
        expect(fs.readFileSync(other, "utf8")).toBe(text);
      });

      it("削除の適用が完了した後に吹き出しを閉じる", async () => {
        const document = propertiesDoc("MSG001=Message\n");
        mockWorkspace.textDocuments = [document];
        await activate(context);
        await getCommandHandler(command)();

        let complete!: (success: boolean) => void;
        applyEdit.mockReturnValueOnce(
          new Promise<boolean>((resolve) => {
            complete = resolve;
          }),
        );
        const pending = hoverLinks(document).click();
        await flushMicrotasks();
        expect(applyEdit).toHaveBeenCalledTimes(1);
        expect(executeCommand).not.toHaveBeenCalled();

        complete(true);
        await pending;
        expect(executeCommand).toHaveBeenCalledTimes(1);
        expect(executeCommand).toHaveBeenCalledWith("editor.action.hideHover");
      });

      it("削除が適用されなかった場合は吹き出しを閉じない", async () => {
        const document = propertiesDoc("MSG001=Message\n");
        mockWorkspace.textDocuments = [document];
        await activate(context);
        await getCommandHandler(command)();
        applyEdit.mockResolvedValueOnce(false);
        await hoverLinks(document).click();
        expect(applyEdit).toHaveBeenCalledTimes(1);
        expect(executeCommand).not.toHaveBeenCalled();
      });

      it("吹き出しを閉じるコマンドのないVS Codeでも削除を適用する", async () => {
        const document = propertiesDoc("MSG001=Message\n");
        mockWorkspace.textDocuments = [document];
        await activate(context);
        await getCommandHandler(command)();
        getCommands.mockResolvedValueOnce(["editor.action.showHover"]);
        await hoverLinks(document).click();
        expect(applyEdit).toHaveBeenCalledTimes(1);
        expect(getCommands).toHaveBeenCalled();
        expect(executeCommand).not.toHaveBeenCalled();
      });

      it("使用中のキー、値、コメント、未選択のファイルに削除リンクを表示しない", async () => {
        const text = "MSG001=In use\nMSG002=Unused\n# comment\n";
        const doc = propertiesDoc(text);
        fs.writeFileSync(file, text);
        fs.writeFileSync(java, 'log("MSG001");');
        await activate(context);
        await getCommandHandler(command)();
        expect(propertyHover(doc)).toBeUndefined();
        expect(propertyHover(doc, 1, 9)).toBeUndefined();
        expect(propertyHover(doc, 2, 3)).toBeUndefined();
        expect(
          propertyHover(
            propertiesDoc(text, path.join(directory, "another.properties")),
            1,
          ),
        ).toBeUndefined();
        expect(propertyHover(doc, 1, 3)).toBeDefined();
      });

      it("リンクに似たキー名はコードとして表示し、別の警告や不正な引数で削除しない", async () => {
        const text = "ABC](command\\:other)=Original\nMSG002=Other";
        const document = propertiesDoc(text);
        mockWorkspace.textDocuments = [document];
        await activate(context);
        await getCommandHandler(command)();
        const first = hoverLinks(document);
        expect(first.label).toBe("`ABC](command:other)`");
        expect(first.args[0]).not.toContain("ABC");
        const second = hoverLinks(document, 1);
        await first.click();
        await getCommandHandler(
          "java-message-key-navigator.deleteUnusedMessageKey",
        )({ fsPath: file, line: 0 });
        expect(applyEdit).not.toHaveBeenCalled();
        await second.click();
        expect(applyEdit.mock.calls[0][0].delete).toHaveBeenCalledWith(
          document.uri,
          {
            start: { line: 1, character: 0 },
            end: { line: 1, character: 12 },
          },
        );
      });

      it("ホバー後に値を編集した場合も、同じファイルを開き直した場合も古いリンクでは削除しない", async () => {
        const document = propertiesDoc("MSG001=Message\n");
        mockWorkspace.textDocuments = [document];
        await activate(context);
        await getCommandHandler(command)();
        const original = hoverLinks(document);
        document.version++;
        document.getText = () => "MSG001=Edited\n";
        onChangeDocCb?.({ document, contentChanges: [{ text: "Edited" }] });
        await original.click();
        const edited = hoverLinks(document);
        mockWorkspace.textDocuments = [propertiesDoc(document.getText())];
        await edited.click();
        expect(applyEdit).not.toHaveBeenCalled();
        expect(executeCommand).not.toHaveBeenCalled();
      });

      it.each([true, false])(
        "削除候補を表示した後の Java の参照を実行時にも確認する（参照追加 %s）",
        async (added) => {
          const doc = propertiesDoc("MSG001=Message\n");
          let text = "class Service {}";
          const source = makeJavaDoc(java, () => text);
          mockWorkspace.textDocuments = [doc, source];
          await activate(context);
          await getCommandHandler(command)();
          const [warning] = unused.get(file)!;
          const [, provider] = registerCodeActionsProvider.mock.calls.find(
            ([selector]) => selector.pattern === "**/*.properties",
          )!;
          const [fix] = provider.provideCodeActions(doc, warning.range, {
            diagnostics: [warning],
          });
          expect(fix.edit).toBeUndefined();
          const execute = getCommandHandler(fix.command.command);
          jest.useFakeTimers();
          try {
            if (added) {
              text = 'class Service { void run() { log("MSG001"); } }';
              onChangeDocCb?.({ document: source, contentChanges: [{ text }] });
            }
            await execute(...fix.command.arguments);
            await execute(...fix.command.arguments);
            expect(applyEdit).toHaveBeenCalledTimes(added ? 0 : 1);
          } finally {
            jest.useRealTimers();
          }
        },
      );

      it("再検証待ちの Java で参照されたキーをクイック修正の削除候補から除く", async () => {
        const raw = "MSG001=First\nSECOND=Other\n";
        fs.writeFileSync(file, raw);
        let text = "class Service {}";
        const source = makeJavaDoc(java, () => text);
        mockWorkspace.textDocuments = [propertiesDoc(raw), source];
        await activate(context);
        await getCommandHandler(command)();
        const [first, second] = unused.get(file)!;
        findFiles.mockClear();
        jest.useFakeTimers();
        try {
          text = 'class Service { void run() { log("MSG001"); } }';
          onChangeDocCb?.({ document: source, contentChanges: [{ text }] });
          expect(actions(raw, first)).toEqual([]);
          expect(actions(raw, second)).toHaveLength(1);
          expect(unused.get(file)).toEqual([second]);
          expect(findFiles).not.toHaveBeenCalled();
          expect(applyEdit).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      });

      it("編集中の値を検索なしで更新し、未保存のまま閉じたらディスクの値を復元する", async () => {
        const other = path.join(directory, "fallback.properties");
        fs.writeFileSync(other, "MSG001=Fallback\nSECOND=Another\n");
        fs.writeFileSync(file, "MSG001=Original\nREMOVED=Old\n");
        const resolve = findFiles.getMockImplementation()!;
        findFiles.mockImplementation(async (pattern: string) =>
          pattern === "messages.properties"
            ? [{ fsPath: file }]
            : pattern === "fallback.properties"
              ? [{ fsPath: other }]
              : resolve(pattern),
        );
        getConfiguration.mockReturnValue({
          get: (key: string, fallback: unknown) =>
            key === "propertyFileGlobs"
              ? ["messages.properties", "fallback.properties"]
              : fallback,
        });
        await activate(context);
        await getCommandHandler(command)();
        const doc = {
          ...propertiesDoc("MSG001=Edit\nADDED=Pending\n"),
          isDirty: true,
        };
        mockWorkspace.textDocuments = [doc];
        findFiles.mockClear();
        onChangeDocCb?.({ document: doc, contentChanges: [{ text: "Edit" }] });
        expect(actualUtils.getPropertyValue("MSG001")).toBe("Edit");
        expect(actualUtils.getPropertyValue("ADDED")).toBe("Pending");
        expect(actualUtils.getPropertyValue("REMOVED")).toBeUndefined();
        expect(actualUtils.getPropertyValue("SECOND")).toBe("Another");
        doc.getText = () => "ADDED=Pending";
        onChangeDocCb?.({ document: doc, contentChanges: [{ text: "" }] });
        expect(actualUtils.getPropertyValue("MSG001")).toBe("Fallback");
        expect(findFiles).not.toHaveBeenCalled();
        mockWorkspace.textDocuments = [];
        onCloseDocCb?.(doc);
        await flushMicrotasks(20);
        expect(actualUtils.getPropertyValue("MSG001")).toBe("Original");
        expect(actualUtils.getPropertyValue("ADDED")).toBeUndefined();
      });

      it("未選択ファイルの編集で読み込み済みの文言を変更しない", async () => {
        await activate(context);
        await getCommandHandler(command)();
        const doc = propertiesDoc(
          "MSG001=Other",
          path.join(directory, "other.properties"),
        );
        onChangeDocCb?.({ document: doc, contentChanges: [{ text: "Other" }] });
        expect(actualUtils.getPropertyValue("MSG001")).toBe("Message");
      });

      it("ホバー後、Javaの自動検証を待つ間に参照を追加したキーは削除しない", async () => {
        const document = propertiesDoc("MSG001=Message\n");
        let text = "class Service {}";
        const source = makeJavaDoc(java, () => text);
        mockWorkspace.textDocuments = [document, source];
        await activate(context);
        await getCommandHandler(command)();
        const { click } = hoverLinks(document);
        findFiles.mockClear();
        jest.useFakeTimers();
        try {
          text = 'class Service { void run(){ log("MSG001"); } }';
          onChangeDocCb?.({ document: source, contentChanges: [{ text }] });
          await click();
          expect(applyEdit).not.toHaveBeenCalled();
          expect(executeCommand).not.toHaveBeenCalled();
          expect(unused.size).toBe(0);
          expect(findFiles).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      });

      it("クリック直前に別のJavaファイルが作成されたら、参照の反映を待ってから削除を判断する", async () => {
        const document = propertiesDoc("MSG001=Message\n");
        mockWorkspace.textDocuments = [document];
        await activate(context);
        await getCommandHandler(command)();
        const { click } = hoverLinks(document);
        const other = path.join(directory, "New.java");
        fs.writeFileSync(other, 'log("MSG001");');
        sourceWatcher().onDidCreate.mock.calls[0][0]({ fsPath: other });
        await click();
        expect(unused.size).toBe(0);
        expect(applyEdit).not.toHaveBeenCalled();
      });

      it("警告のクイック修正は継続行を含む定義だけを対象にし、コメントと他ファイルの同名キーを残す", async () => {
        const text =
          "# Keep\r\n  old\\:ke\\\r\n    y = Part\\\r\n   two\r\n! Keep\r\nnext=Next\r\n";
        const second = path.join(directory, "other.properties");
        fs.writeFileSync(file, text);
        fs.writeFileSync(second, "old\\:key=Other\n");
        properties.push(second);
        await activate(context);
        await getCommandHandler(command)();
        const [warning, next] = unused.get(file)!;
        const fixes = actions(text, warning);
        expect(fixes).toHaveLength(1);
        expect(fixes[0]).toMatchObject({
          kind: "quickfix",
          title: "Delete unused message key 'old:key'",
          diagnostics: [warning],
        });
        expect(fixes[0].edit.delete).toHaveBeenCalledTimes(1);
        expect(fixes[0].edit.delete).toHaveBeenCalledWith(
          { fsPath: file, scheme: "file" },
          { start: { line: 1, character: 0 }, end: { line: 4, character: 0 } },
        );
        expect(applyEdit).not.toHaveBeenCalled();
        expect(fs.readFileSync(file, "utf8")).toBe(text);
        expect(actions(text, warning, next.range)).toEqual([]);
        const updated = "# Keep\r\n! Keep\r\nnext=Next\r\n";
        onChangeDocCb?.({
          document: propertiesDoc(updated),
          contentChanges: [{ text: "" }],
        });
        expect(unused.get(file)).toMatchObject([
          { message: next.message, range: { start: { line: 2 } } },
        ]);
        expect(unused.get(second)).toHaveLength(1);
        expect(actions(updated, warning)).toEqual([]);
      });

      it("末尾に改行がなければ最終行の末尾まで削除し、重複キーの最初の定義は残す", async () => {
        const text = "MSG001=First\nMSG001=Last";
        fs.writeFileSync(file, text);
        await activate(context);
        await getCommandHandler(command)();
        const [warning] = unused.get(file)!;
        const [fix] = actions(text, warning);
        expect(fix.edit.delete).toHaveBeenCalledWith(expect.anything(), {
          start: { line: 1, character: 0 },
          end: { line: 1, character: 11 },
        });
        expect(actions(text, warnings.get(file)![0])).toEqual([]);
      });

      it("同じ位置の別キーや移動済みのキー、再び使われたキーには削除を提示しない", async () => {
        const text = "MSG001=Message\n";
        await activate(context);
        await getCommandHandler(command)();
        const [warning] = unused.get(file)!;
        expect(actions("MSG002=Changed", warning)).toEqual([]);
        expect(actions("\n" + text, warning)).toEqual([]);
        fs.writeFileSync(java, 'log("MSG001");');
        await sourceWatcher().onDidChange.mock.calls[0][0]({ fsPath: java });
        expect(actions(text, warning)).toEqual([]);
      });

      describe("未使用キー警告の無視設定", () => {
        const enabled = "enableUnusedKeyWarnings";
        const ignored = "ignoredUnusedKeys";
        const manage = "java-message-key-navigator.manageIgnoredKeys";
        const write = jest.fn();
        let settings: Record<string, unknown>;

        function change(name: string, value: unknown) {
          settings[name] = value;
          onConfigChangeCb?.({
            affectsConfiguration: (key) =>
              key === "java-message-key-navigator." + name,
          });
        }

        beforeEach(() => {
          settings = { propertyFileGlobs: ["messages.properties"] };
          write.mockImplementation(async (key: string, value: unknown) =>
            change(key, value),
          );
          getConfiguration.mockImplementation(() => ({
            get: (key: string, fallback: unknown) => settings[key] ?? fallback,
            update: write,
          }));
        });

        async function start(text = "MSG001=Message\nMSG002=Other\n") {
          fs.writeFileSync(file, text);
          const document = propertiesDoc(text);
          mockWorkspace.textDocuments = [
            document,
            ...mockWorkspace.textDocuments,
          ];
          await activate(context);
          await getCommandHandler(command)();
          showInformationMessage.mockClear();
          findFiles.mockClear();
          return document;
        }

        describe("ワークスペース設定ファイルへの保存", () => {
          const section = "java-message-key-navigator.";
          const globs = section + "propertyFileGlobs";
          const ignoreKey = section + ignored;
          const enableKey = section + enabled;

          afterEach(() => {
            mockWorkspace.workspaceFile = undefined;
          });

          function settingsFile(initial: string, nested = false) {
            const target = nested
              ? path.join(directory, "project.code-workspace")
              : path.join(directory, ".vscode", "settings.json");
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, initial);
            mockWorkspace.workspaceFolders = [
              { uri: { fsPath: directory, scheme: "file" } },
            ];
            if (nested) {
              mockWorkspace.workspaceFile = { fsPath: target, scheme: "file" };
            }
            write.mockRejectedValue(
              new Error("CodeExpectedError: not a registered configuration"),
            );
            let text = initial;
            const read = () => fs.readFileSync(target, "utf8");
            const doc = {
              isDirty: false,
              getText: () => text,
              positionAt: (offset: number) => ({ line: 0, character: offset }),
              save: jest.fn(async () => {
                fs.writeFileSync(target, text);
                const json = parse(text);
                const values = nested ? json.settings : json;
                for (const name of [ignored, enabled]) {
                  if (section + name in values) {
                    change(name, values[section + name]);
                  }
                }
                return true;
              }),
            };
            openTextDocument.mockImplementation(async (uri) => {
              expect(uri.fsPath).toBe(target);
              return doc;
            });
            WorkspaceEdit.mockImplementation(() => ({
              replace: jest.fn(),
            }));
            applyEdit.mockImplementation(async (edit) => {
              const [uri, range, content] = edit.replace.mock.calls[0];
              expect(uri.fsPath).toBe(target);
              text =
                text.slice(0, range.start.character) +
                content +
                text.slice(range.end.character);
              return true;
            });
            return { read, doc };
          }

          it("設定未登録でも個別無視と全体無視を保存し、他の設定・コメント・改行を維持する", async () => {
            const doc = await start();
            const lines = [
              "{",
              '  "editor.tabSize": 2, // spaces',
              '  "java.format.enabled": true,',
              "  // theme",
              '  "workbench.colorTheme": "Dark",',
              '  "' + globs + '": ["messages.properties"],',
              "}",
            ];
            const { read } = settingsFile(lines.join("\r\n"));
            showInformationMessage.mockResolvedValueOnce("Ignore This Key");
            await hoverLinks(doc).ignore();
            expect(Object.keys(parse(read()))).toEqual([
              "editor.tabSize",
              "java.format.enabled",
              ignoreKey,
              globs,
              "workbench.colorTheme",
            ]);
            expect(unused.get(file)).toMatchObject([
              { message: "Potentially unused message key: 'MSG002'" },
            ]);
            showInformationMessage.mockResolvedValueOnce("Ignore All");
            await hoverLinks(doc, 1).ignore();
            expect(read()).toBe(
              [
                ...lines.slice(0, 3),
                '  "' + enableKey + '": false,',
                '  "' + ignoreKey + '": ["MSG001"],',
                lines[5],
                lines[3],
                lines[4],
                lines[6],
              ].join("\r\n"),
            );
            expect(write).not.toHaveBeenCalled();
            expect(showErrorMessage).not.toHaveBeenCalled();
            expect(unused.size).toBe(0);
          });

          it("設定の初回追加は名前空間順とし、同名キーの追加や解除では配列だけを更新する", async () => {
            const doc = await start();
            const { read } = settingsFile(
              '{"java.format.enabled":true,"javascript.updateImportsOnFileMove.enabled":"always"}',
            );
            for (const line of [1, 0]) {
              showInformationMessage.mockResolvedValueOnce("Ignore This Key");
              await hoverLinks(doc, line).ignore();
            }
            expect(Object.keys(JSON.parse(read()))).toEqual([
              "java.format.enabled",
              ignoreKey,
              "javascript.updateImportsOnFileMove.enabled",
            ]);
            expect(JSON.parse(read())[ignoreKey]).toEqual(["MSG001", "MSG002"]);
            showQuickPick.mockImplementationOnce(async (items) => items[1]);
            await getCommandHandler(manage)();
            expect(read().split(ignoreKey)).toHaveLength(2);
            expect(JSON.parse(read())[ignoreKey]).toEqual(["MSG001"]);
            expect(unused.get(file)).toMatchObject([
              { message: "Potentially unused message key: 'MSG002'" },
            ]);
          });

          it.each([false, true])(
            "個別無視の追加時に既存キーも含めてアルファベット順に保存し、大文字小文字の違いを保持する (workspace=%s)",
            async (nested) => {
              settings[ignored] = ["Zulu", "alpha", "msg001"];
              const doc = await start();
              const values = {
                [ignoreKey]: settings[ignored],
                [globs]: ["z.properties", "a.properties"],
              };
              const { read } = settingsFile(
                JSON.stringify(nested ? { settings: values } : values),
                nested,
              );
              showInformationMessage.mockResolvedValueOnce("Ignore This Key");
              await hoverLinks(doc).ignore();
              const saved = JSON.parse(read());
              expect(nested ? saved.settings : saved).toEqual({
                [ignoreKey]: ["alpha", "msg001", "MSG001", "Zulu"],
                [globs]: ["z.properties", "a.properties"],
              });
            },
          );

          it("行末コメントのある設定が末尾に移っても閉じ括弧をコメントに含めない", async () => {
            const doc = await start();
            const { read } = settingsFile(
              '{"workbench.sideBar.location": "left", /* layout */ // keep\n\t"' +
                globs +
                '": ["messages.properties"]}',
            );
            showInformationMessage.mockResolvedValueOnce("Ignore This Key");
            await hoverLinks(doc).ignore();
            const errors: ParseError[] = [];
            const saved = parse(read(), errors);
            expect(errors).toEqual([]);
            expect(Object.keys(saved)).toEqual([
              ignoreKey,
              globs,
              "workbench.sideBar.location",
            ]);
            expect(read()).toMatch(/\/\* layout \*\/ \/\/ keep\n\s*}/);
          });

          it("既存の設定が分散していても他の拡張の順番を保ち対象の設定だけをまとめる", async () => {
            const doc = await start();
            const { read } = settingsFile(
              [
                '{"' + globs + '": ["z", "a"],',
                '  "files.trimTrailingWhitespace": true,',
                '  "editor.tabSize": 3,',
                '  "' + enableKey + '": true, // check',
                '  "workbench.sideBar.location": "left"',
                "}",
              ].join("\n"),
            );
            showInformationMessage.mockResolvedValueOnce("Ignore This Key");
            await hoverLinks(doc).ignore();
            expect(Object.keys(parse(read()))).toEqual([
              "files.trimTrailingWhitespace",
              "editor.tabSize",
              enableKey,
              ignoreKey,
              globs,
              "workbench.sideBar.location",
            ]);
            expect(parse(read())[globs]).toEqual(["z", "a"]);
            expect(read()).toContain("true, // check\n");
          });

          it.each([
            ['{"folders":[{"path":"."}]}'],
            ['{"folders":[{"path":"."}],"settings":{"editor.tabSize":2}}'],
          ])(
            "保存済みワークスペースの settings に追加してフォルダを保持する %s",
            async (initial) => {
              const doc = await start();
              const { read } = settingsFile(initial, true);
              showInformationMessage.mockResolvedValueOnce("Ignore All");
              await hoverLinks(doc).ignore();
              const original = JSON.parse(initial);
              expect(JSON.parse(read())).toEqual({
                folders: original.folders,
                settings: { ...original.settings, [enableKey]: false },
              });
              expect(
                fs.existsSync(path.join(directory, ".vscode/settings.json")),
              ).toBe(false);
            },
          );

          it.each([
            ["", false],
            ["// project settings", false],
            ["", true],
          ] as const)(
            "空の設定やコメントだけのファイルに追加する %s (workspace=%s)",
            async (initial, nested) => {
              const doc = await start();
              const { read } = settingsFile(initial, nested);
              showInformationMessage.mockResolvedValueOnce("Ignore This Key");
              await hoverLinks(doc).ignore();
              const expected = { [ignoreKey]: ["MSG001"] };
              expect(parse(read())).toEqual(
                nested ? { settings: expected } : expected,
              );
              expect(read().startsWith(initial)).toBe(true);
            },
          );

          it.each([
            [
              '{"' + ignoreKey + '":["KEEP"],"' + ignoreKey + '":["OTHER"]}',
              false,
            ],
            ['{"settings":{},"settings":{"editor.tabSize":4}}', true],
            ['{"editor.tabSize": }', false],
            ["[]", false],
            ['{"settings":[]}', true],
          ] as const)(
            "壊れた設定を上書きせず警告を維持する %s",
            async (initial, nested) => {
              const doc = await start();
              const { read } = settingsFile(initial, nested);
              showInformationMessage.mockResolvedValueOnce("Ignore This Key");
              await hoverLinks(doc).ignore();
              expect(read()).toBe(initial);
              expect(unused.get(file)).toHaveLength(2);
              expect(applyEdit).not.toHaveBeenCalled();
              expect(showErrorMessage).toHaveBeenCalledTimes(1);
            },
          );

          it.each(["未保存", "編集拒否", "保存拒否"])(
            "%sのときは既存ファイルと警告を維持する",
            async (reason) => {
              const doc = await start();
              const settings = settingsFile("{}");
              if (reason === "未保存") {
                settings.doc.isDirty = true;
              } else if (reason === "編集拒否") {
                applyEdit.mockResolvedValueOnce(false);
              } else {
                settings.doc.save.mockResolvedValueOnce(false);
              }
              showInformationMessage.mockResolvedValueOnce("Ignore All");
              await hoverLinks(doc).ignore();
              expect(settings.read()).toBe("{}");
              expect(unused.get(file)).toHaveLength(2);
              expect(showErrorMessage).toHaveBeenCalledTimes(1);
              expect(executeCommand).not.toHaveBeenCalled();
            },
          );
        });

        it("Ignoreを選んだ時だけ範囲を確認し、同名キーを全ファイルで除外する", async () => {
          const other = path.join(directory, "other.properties");
          properties.push(other);
          fs.writeFileSync(other, "MSG001=First\nMSG001=Last\nMSG002=Other\n");
          settings[ignored] = ["KEEP"];
          const document = await start(
            "MSG001=Message\nmsg001=Different\nMSG0010=Longer\nKEEP=Keep\n",
          );
          const { ignore } = hoverLinks(document);
          expect(showInformationMessage).not.toHaveBeenCalled();
          expect(unused.get(file)).toHaveLength(3);
          showInformationMessage.mockResolvedValueOnce("Ignore This Key");
          await ignore();
          expect(showInformationMessage).toHaveBeenCalledWith(
            expect.stringContaining("MSG001"),
            { modal: true },
            "Ignore This Key",
            "Ignore All",
          );
          expect(write).toHaveBeenCalledTimes(1);
          expect(write).toHaveBeenCalledWith(ignored, ["KEEP", "MSG001"], 2);
          expect(unused.get(file)).toMatchObject([
            { message: "Potentially unused message key: 'msg001'" },
            { message: "Potentially unused message key: 'MSG0010'" },
          ]);
          expect(unused.get(other)).toMatchObject([
            { message: "Potentially unused message key: 'MSG002'" },
          ]);
          expect(warnings.get(other)).toMatchObject([
            { code: "duplicatePropertyKey" },
          ]);
          expect(propertyHover(document)).toBeUndefined();
          expect(executeCommand).toHaveBeenCalledWith(
            "editor.action.hideHover",
          );
          expect(findFiles).not.toHaveBeenCalled();
          expect(applyEdit).not.toHaveBeenCalled();
          expect(fs.readFileSync(file, "utf8")).toBe(document.getText());
        });

        it("起動時の除外は完全一致とし、ワイルドカードと正規表現を展開しない", async () => {
          settings[ignored] = ["MSG*", "prefix.*", "a:b", "MSG001"];
          await start(
            "MSG*=Literal\nMSG002=Warn\nprefix.*=Literal\nprefix.name=Warn\na\\:b=Key\nMSG001=One\n",
          );
          expect(unused.get(file)).toMatchObject([
            { message: "Potentially unused message key: 'MSG002'" },
            { message: "Potentially unused message key: 'prefix.name'" },
          ]);
          change(ignored, []);
          expect(unused.get(file)).toHaveLength(6);
          expect(findFiles).not.toHaveBeenCalled();
        });

        it("配列でない不正な除外設定を文字単位で適用しない", async () => {
          settings[ignored] = "ABC";
          await start("A=First\nABC=Second\n");
          expect(unused.get(file)).toHaveLength(2);
        });

        it("エスケープしたキーは復元した名前で保存し、確認中に追加された除外を保持する", async () => {
          const doc = await start("user\\:na\\\n  me=Value\nMSG002=Other\n");
          showInformationMessage.mockImplementationOnce(async () => {
            change(ignored, ["MSG002"]);
            return "Ignore This Key";
          });
          await hoverLinks(doc, 1).ignore();
          expect(write).toHaveBeenCalledWith(
            ignored,
            ["MSG002", "user:name"],
            2,
          );
          expect(unused.size).toBe(0);
        });

        it("確認をキャンセルすると設定も定義も警告も変更しない", async () => {
          const document = await start();
          showInformationMessage.mockResolvedValueOnce(undefined);
          await hoverLinks(document).ignore();
          expect(showInformationMessage).toHaveBeenCalledTimes(1);
          expect(write).not.toHaveBeenCalled();
          expect(applyEdit).not.toHaveBeenCalled();
          expect(unused.get(file)).toHaveLength(2);
        });

        it("削除用の引数で無視を実行せず、警告が消えた後も古いリンクを受け付けない", async () => {
          const document = await start();
          const { ignore, args } = hoverLinks(document);
          await getCommandHandler(
            "java-message-key-navigator.ignoreUnusedMessageKey",
          )(...args);
          change(ignored, ["MSG001"]);
          await ignore();
          expect(showInformationMessage).not.toHaveBeenCalled();
          expect(write).not.toHaveBeenCalled();
        });

        it("確認中に対象の定義が変更されても別のキーを無視しない", async () => {
          const document = await start();
          showInformationMessage.mockImplementationOnce(async () => {
            document.version++;
            document.getText = () => "NEW=New";
            onChangeDocCb?.({
              document,
              contentChanges: [{ text: "NEW=New" }],
            });
            return "Ignore This Key";
          });
          await hoverLinks(document).ignore();
          expect(write).not.toHaveBeenCalled();
          expect(unused.get(file)).toMatchObject([
            { message: "Potentially unused message key: 'NEW'" },
          ]);
        });

        it("保存に失敗した場合は警告を残し、設定エラーを通知する", async () => {
          const document = await start();
          showInformationMessage.mockResolvedValueOnce("Ignore All");
          write.mockRejectedValueOnce(new Error("read only"));
          await hoverLinks(document).ignore();
          expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("read only"),
          );
          expect(unused.get(file)).toHaveLength(2);
          expect(executeCommand).not.toHaveBeenCalled();
        });

        it("Ignore Allで個別の除外を残して警告と削除候補を消し、再開すると自動検出する", async () => {
          settings[ignored] = ["MSG002"];
          mockWorkspace.textDocuments = [
            makeJavaDoc(java, () => "class Service {}"),
          ];
          const doc = await start(
            "MSG001=Message\nMSG002=Other\nMSG002=Duplicate\n",
          );
          const warning = unused.get(file)![0];
          showInformationMessage.mockResolvedValueOnce("Ignore All");
          await hoverLinks(doc).ignore();
          expect(write).toHaveBeenCalledTimes(1);
          expect(write).toHaveBeenCalledWith(enabled, false, 2);
          expect(settings[ignored]).toEqual(["MSG002"]);
          expect(unused.size).toBe(0);
          expect(warnings.get(file)).toHaveLength(1);
          expect(propertyHover(doc)).toBeUndefined();
          expect(actions(doc.getText(), warning)).toEqual([]);
          await getCommandHandler(command)();
          expect(findFiles).not.toHaveBeenCalledWith(
            "**/*.java",
            expect.anything(),
          );
          expect(unused.size).toBe(0);
          showQuickPick.mockImplementationOnce(async (items) =>
            items.find(
              (i: { label: string }) =>
                i.label === "Enable Unused Key Warnings",
            ),
          );
          await getCommandHandler(manage)();
          await flushMicrotasks(16);
          expect(write).toHaveBeenLastCalledWith(enabled, true, 2);
          expect(settings[ignored]).toEqual(["MSG002"]);
          expect(unused.get(file)).toMatchObject([
            { message: warning.message },
          ]);
          expect(findFiles).toHaveBeenCalledWith(
            "**/*.java",
            expect.anything(),
          );
        });

        it.each(["有効化して除外を削除", "両方の設定を削除"])(
          "全体停止中に.propertiesを開き、設定を一度に変更すると警告が戻る（%s）",
          async (operation) => {
            settings[enabled] = false;
            settings[ignored] = ["PLF4010", "PLF4011"];
            const doc = await start("PLF4010=First\nPLF4011=Second\n");
            await onOpenDocCb?.(doc);
            expect(unused.size).toBe(0);
            expect(findFiles).not.toHaveBeenCalled();
            if (operation === "両方の設定を削除") {
              delete settings[enabled];
            } else {
              settings[enabled] = true;
            }
            delete settings[ignored];
            onConfigChangeCb?.({
              affectsConfiguration: (name) =>
                [enabled, ignored].some(
                  (key) => name === "java-message-key-navigator." + key,
                ),
            });
            await onActiveEditorCb?.({ document: doc });
            expect(unused.get(file)).toMatchObject([
              { message: "Potentially unused message key: 'PLF4010'" },
              { message: "Potentially unused message key: 'PLF4011'" },
            ]);
            expect(findFiles).toHaveBeenCalledTimes(1);
            expect(openTextDocument).not.toHaveBeenCalled();
          },
        );

        it("起動時にメッセージファイルを検索している間に解除した無視設定を反映する", async () => {
          settings[enabled] = false;
          settings[ignored] = ["PLF4010", "PLF4011"];
          const doc = propertiesDoc("PLF4010=First\nPLF4011=Second\n");
          mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
          mockWorkspace.textDocuments = [doc];
          mockWindow.activeTextEditor = { document: doc };
          findFiles.mockImplementationOnce(async () => {
            delete settings[enabled];
            delete settings[ignored];
            return [doc.uri];
          });
          await activate(context);
          await onActiveEditorCb?.({ document: doc });
          expect(unused.get(file)).toMatchObject([
            { message: "Potentially unused message key: 'PLF4010'" },
            { message: "Potentially unused message key: 'PLF4011'" },
          ]);
        });

        it("初期設定が無効なら未使用の走査だけを停止し、他の検証を継続する", async () => {
          settings[enabled] = false;
          const main = makeJavaDoc(
            path.join(directory, "src/main/java/Main.java"),
            () => 'log("MSG001");',
          );
          const find = findFiles.getMockImplementation()!;
          findFiles.mockImplementation(async (glob: string) =>
            glob === JAVA_INCLUDE_PATTERN ? [main.uri] : find(glob),
          );
          openTextDocument.mockResolvedValue(main);
          fs.writeFileSync(file, "MSG001=First\nMSG002=One\nMSG002=Two\n");
          await activate(context);
          await getCommandHandler(command)();
          expect(PropertyValidator.validateProperties).toHaveBeenCalledTimes(1);
          expect(diagnostic.validatePlaceholders).toHaveBeenCalledTimes(1);
          expect(warnings.get(file)).toHaveLength(1);
          expect(findFiles).not.toHaveBeenCalledWith(
            "**/*.java",
            expect.anything(),
          );
          expect(unused.size).toBe(0);
          expect(showWarningMessage).not.toHaveBeenCalled();
        });

        it("全体停止中に変更した個別除外と未保存ファイルを再開時に反映する", async () => {
          settings[enabled] = false;
          settings[ignored] = ["MSG001"];
          let source = 'log("MSG002");';
          mockWorkspace.textDocuments = [makeJavaDoc(java, () => source)];
          const doc = await start();
          change(ignored, ["MSG003"]);
          doc.getText = () =>
            "MSG001=First\nMSG002=Second\nMSG003=Third\nMSG004=Fourth";
          onChangeDocCb?.({
            document: doc,
            contentChanges: [{ text: doc.getText() }],
          });
          source = 'log("MSG001");';
          await sourceWatcher().onDidChange.mock.calls[0][0]({ fsPath: java });
          expect(unused.size).toBe(0);
          expect(findFiles).not.toHaveBeenCalled();
          change(enabled, true);
          await flushMicrotasks(18);
          expect(unused.get(file)).toMatchObject([
            { message: "Potentially unused message key: 'MSG002'" },
            { message: "Potentially unused message key: 'MSG004'" },
          ]);
        });

        it("管理画面で個別解除し、選択中に追加した設定を保持する", async () => {
          settings[ignored] = ["MSG001", "MSG002"];
          await start();
          expect(unused.size).toBe(0);
          showQuickPick.mockImplementationOnce(async (items) => {
            expect(items.map((item: { key: string }) => item.key)).toEqual([
              "MSG001",
              "MSG002",
            ]);
            change(ignored, ["MSG001", "MSG002", "NEW"]);
            return items[1];
          });
          await getCommandHandler(manage)();
          expect(write).toHaveBeenCalledWith(ignored, ["MSG001", "NEW"], 2);
          expect(unused.get(file)).toMatchObject([
            { message: "Potentially unused message key: 'MSG002'" },
          ]);
          expect(findFiles).not.toHaveBeenCalled();
        });

        it("管理画面でキャンセルした場合と既に解除された場合は設定を上書きしない", async () => {
          settings[ignored] = ["MSG001"];
          await start();
          showQuickPick.mockResolvedValueOnce(undefined);
          await getCommandHandler(manage)();
          showQuickPick.mockImplementationOnce(async (items) => {
            change(ignored, []);
            return items[0];
          });
          await getCommandHandler(manage)();
          expect(write).not.toHaveBeenCalled();
          expect(unused.get(file)).toHaveLength(2);
        });

        it("無視したキーがなければ管理画面を開いた時に案内する", async () => {
          await start();
          await getCommandHandler(manage)();
          expect(showInformationMessage).toHaveBeenCalledWith(
            "No unused message keys are ignored in this workspace.",
          );
          expect(showQuickPick).not.toHaveBeenCalled();
        });

        it("プロパティを開いた単独検索中に警告を停止したら参照を読み込まない", async () => {
          const read = jest.fn(() => 'log("MSG001");');
          mockWorkspace.textDocuments = [makeJavaDoc(java, read)];
          await activate(context);
          findFiles.mockImplementationOnce(async () => {
            change(enabled, false);
            return [{ fsPath: java }];
          });
          await onOpenDocCb?.(propertiesDoc("MSG001=Message\n"));
          expect(findFiles).toHaveBeenLastCalledWith(
            "**/*.java",
            expect.anything(),
          );
          expect(read).not.toHaveBeenCalled();
          expect(unused.size).toBe(0);
        });

        it("Javaファイルの検索中に停止したら取得結果を使用しない", async () => {
          await activate(context);
          const read = jest.fn(() => "class Service {}");
          mockWorkspace.textDocuments = [makeJavaDoc(java, read)];
          const find = findFiles.getMockImplementation()!;
          findFiles.mockImplementation(async (glob: string) => {
            if (glob === "**/*.java") {
              change(enabled, false);
            }
            return find(glob);
          });
          await getCommandHandler(command)();
          expect(read).not.toHaveBeenCalled();
          expect(unused.size).toBe(0);
        });

        it("Javaを読み込んでいる途中で無効にしたら後続ファイルを読み込まない", async () => {
          const other = path.join(directory, "Other.java");
          sources.push(other);
          const read = jest.fn(() => "class Other {}");
          mockWorkspace.textDocuments = [makeJavaDoc(other, read)];
          await activate(context);
          const pending = getCommandHandler(command)();
          await flushMicrotasks(20);
          expect(findFiles).toHaveBeenCalledWith(
            "**/*.java",
            expect.anything(),
          );
          change(enabled, false);
          await pending;
          expect(read).not.toHaveBeenCalled();
          expect(unused.size).toBe(0);
        });
      });

      it("設定を空にしたら古い未使用警告を消し、Javaを再走査しない", async () => {
        await activate(context);
        await getCommandHandler(command)();
        expect(unused.get(file)).toHaveLength(1);
        findFiles.mockClear();
        getConfiguration.mockReturnValue({ get: () => [] });
        onConfigChangeCb?.({ affectsConfiguration: () => true });
        await getCommandHandler("java-message-key-navigator.validateAll")();
        expect(unused.size).toBe(0);
        expect(findFiles).not.toHaveBeenCalled();
      });
    });

    it("起動時に2回目以降のキーだけに警告し、最初の定義行を示す", async () => {
      fs.writeFileSync(
        file,
        [
          "# title=comment",
          "title=First",
          "  ! title=ignored",
          "",
          "  title = First",
          "Title=Different key",
          "\ttitle=Last=Value",
        ].join("\r\n"),
      );
      await activate(context);

      expect(warnings.get(file)).toMatchObject(
        [4, 6].map((line, index) => ({
          code: "duplicatePropertyKey",
          severity: 1,
          message: "Duplicate property key 'title'. First defined on line 2.",
          range: {
            start: { line, character: index === 0 ? 2 : 1 },
            end: { line, character: index === 0 ? 7 : 6 },
          },
        })),
      );
      expect(actualUtils.getPropertyValue("title")).toBe("Last=Value");
      await getCommandHandler("java-message-key-navigator.validateAll")();
      expect(warnings.get(file)).toHaveLength(2);
    });

    it("別ファイルの同名キーと、複数パターンで見つかる同じファイルには警告しない", async () => {
      const other = path.join(directory, "other.properties");
      fs.writeFileSync(file, "title=First\n");
      fs.writeFileSync(other, "title=Second\n");
      getConfiguration.mockReturnValue({
        get: () => ["messages.properties", "*.properties"],
      });
      findFiles.mockImplementation(async (glob: string) =>
        (glob === "*.properties" ? [file, other] : [file]).map((fsPath) => ({
          fsPath,
        })),
      );
      await activate(context);

      expect(warnings.size).toBe(0);
      expect(actualUtils.getPropertyValue("title")).toBe("First");
    });

    it("区切り記号が異なる定義とエスケープされた同じキーの重複を検出する", async () => {
      fs.writeFileSync(
        file,
        [
          "title:First",
          "title Second",
          "title=Third",
          "user.name=Name",
          "  user\\u002ename = Display name",
        ].join("\n"),
      );
      await activate(context);

      expect(warnings.get(file)).toMatchObject([
        {
          message: "Duplicate property key 'title'. First defined on line 1.",
          range: { start: { line: 1 } },
        },
        {
          message: "Duplicate property key 'title'. First defined on line 1.",
          range: { start: { line: 2 } },
        },
        {
          message:
            "Duplicate property key 'user.name'. First defined on line 4.",
          range: {
            start: { line: 4, character: 2 },
            end: { line: 4, character: 16 },
          },
        },
      ]);
    });

    it("値の続きと、等号を含む異なるキーを重複扱いしない", async () => {
      fs.writeFileSync(
        file,
        [
          "title=First",
          "description=Part one\\",
          "  title=Part two",
          "option\\=a=First",
          "option\\=b=Second",
        ].join("\n"),
      );
      await activate(context);

      expect(warnings.size).toBe(0);
      expect(actualUtils.getPropertyValue("title")).toBe("First");
      expect(actualUtils.getPropertyValue("description")).toBe(
        "Part onetitle=Part two",
      );
      expect(actualUtils.getPropertyValue("option=a")).toBe("First");
      expect(actualUtils.getPropertyValue("option=b")).toBe("Second");
    });

    it("キーの末尾1文字が次の行にある場合は続きの文字まで警告範囲に含める", async () => {
      fs.writeFileSync(file, "name=First\n  nam\\\n    e=Second");
      await activate(context);

      expect(warnings.get(file)).toMatchObject([
        {
          message: "Duplicate property key 'name'. First defined on line 1.",
          range: {
            start: { line: 1, character: 2 },
            end: { line: 2, character: 5 },
          },
        },
      ]);
    });

    it("保存時に重複したキーを再検証し、解消した警告だけを消す", async () => {
      fs.writeFileSync(file, "name=\nname=Name\n");
      await activate(context);
      expect(warnings.get(file)).toHaveLength(1);

      const doc = { languageId: "properties", uri: { fsPath: file } };
      fs.writeFileSync(file, "name=Name\ncode=100\ncode=200\n");
      onSaveDocCb?.(doc);
      await getCommandHandler("java-message-key-navigator.validateAll")();
      expect(warnings.get(file)).toMatchObject([
        {
          message: "Duplicate property key 'code'. First defined on line 2.",
        },
      ]);

      fs.writeFileSync(file, "name=Name\ncode=200\n");
      onSaveDocCb?.(doc);
      await getCommandHandler("java-message-key-navigator.validateAll")();
      expect(warnings.has(file)).toBe(false);
    });

    it("ファイルを削除すると警告を消し、再作成したら再検証する", async () => {
      fs.writeFileSync(file, "key=one\nkey=two");
      await activate(context);
      expect(warnings.get(file)).toHaveLength(1);
      const index = createFileSystemWatcher.mock.calls.findIndex(
        ([glob]) => glob === "messages.properties",
      );
      const watcher = createFileSystemWatcher.mock.results[index].value;

      fs.unlinkSync(file);
      await watcher.onDidDelete.mock.calls[0][0]({ fsPath: file });
      expect(warnings.has(file)).toBe(false);

      fs.writeFileSync(file, "key=one\nkey=two");
      await watcher.onDidCreate.mock.calls[0][0]({ fsPath: file });
      expect(warnings.get(file)).toHaveLength(1);
    });

    it("検索対象から外したファイルの警告を消す", async () => {
      fs.writeFileSync(file, "key=one\nkey=two");
      await activate(context);
      expect(warnings.get(file)).toHaveLength(1);

      getConfiguration.mockReturnValue({ get: () => [] });
      onConfigChangeCb?.({ affectsConfiguration: () => true });
      await getCommandHandler("java-message-key-navigator.validateAll")();
      expect(warnings.has(file)).toBe(false);
    });
  });

  it("workspaceFolders がある場合は初回ウォームアップで全 Java を走査する", async () => {
    mockWorkspace.workspaceFolders = [{ uri: { fsPath: "/project" } }];
    findFiles.mockResolvedValueOnce([{ fsPath: "/project/src/Foo.java" }]);
    openTextDocument.mockResolvedValue(
      makeJavaDoc("/project/src/Foo.java", () => "class Foo {}"),
    );

    await activate(context);
    await flushMicrotasks(12);

    expect(findFiles).toHaveBeenCalledWith(
      JAVA_INCLUDE_PATTERN,
      JAVA_EXCLUDE_PATTERN,
    );
    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(1);
    expect(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
    ).toBe(1);
  });

  it("workspaceFolders がない場合は初回ウォームアップを実行しない", async () => {
    mockWorkspace.workspaceFolders = undefined;

    await activate(context);
    await flushMicrotasks(4);

    expect(findFiles).not.toHaveBeenCalled();
    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(0);
  });

  it("同一内容の Java は差分キャッシュで再検証をスキップする", async () => {
    jest.useFakeTimers();
    await activate(context);
    assert.ok(onChangeDocCb);

    const doc = makeJavaDoc("/src/A.java", () => "class A {}");
    onChangeDocCb?.({ document: doc });
    jest.advanceTimersByTime(500);
    await flushMicrotasks(6);

    onChangeDocCb?.({ document: doc });
    jest.advanceTimersByTime(500);
    await flushMicrotasks(6);

    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(1);
    expect(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
    ).toBe(1);
  });

  it("Java 内容が変わった場合は差分キャッシュで再検証される", async () => {
    jest.useFakeTimers();
    await activate(context);
    assert.ok(onChangeDocCb);

    let text = "class A {}";
    const doc = makeJavaDoc("/src/A.java", () => text);

    onChangeDocCb?.({ document: doc });
    jest.advanceTimersByTime(500);
    await flushMicrotasks(6);

    text = "class A { int n; }";
    onChangeDocCb?.({ document: doc });
    jest.advanceTimersByTime(500);
    await flushMicrotasks(6);

    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(2);
    expect(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
    ).toBe(2);
  });

  it("validateAll はキャッシュ済みでも強制再検証する", async () => {
    findFiles.mockResolvedValue([{ fsPath: "/src/A.java" }]);
    openTextDocument.mockResolvedValue(
      makeJavaDoc("/src/A.java", () => "class A {}"),
    );

    await activate(context);
    const validateAll = getCommandHandler(
      "java-message-key-navigator.validateAll",
    );

    await validateAll();
    await validateAll();

    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(2);
    expect(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
    ).toBe(2);
  });

  it("validateAll 再実行時に消えた Java ファイルの診断を削除する", async () => {
    findFiles
      .mockResolvedValueOnce([
        { fsPath: "/src/A.java" },
        { fsPath: "/src/B.java" },
      ])
      .mockResolvedValueOnce([{ fsPath: "/src/A.java" }]);
    openTextDocument.mockImplementation((uri: { fsPath: string }) => {
      if (uri.fsPath === "/src/A.java") {
        return Promise.resolve(makeJavaDoc("/src/A.java", () => "class A {}"));
      }
      if (uri.fsPath === "/src/B.java") {
        return Promise.resolve(makeJavaDoc("/src/B.java", () => "class B {}"));
      }
      return Promise.reject(new Error(`Unexpected file: ${uri.fsPath}`));
    });

    await activate(context);
    const validateAll = getCommandHandler(
      "java-message-key-navigator.validateAll",
    );
    const propDiagnostics = createDiagnosticCollection.mock.results[0].value;
    const phDiagnostics = createDiagnosticCollection.mock.results[1].value;

    await validateAll();
    await validateAll();

    expect(propDiagnostics.delete).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: "/src/B.java" }),
    );
    expect(phDiagnostics.delete).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: "/src/B.java" }),
    );
  });

  it(".properties 保存時はキャッシュ済み Java のみ再検証する", async () => {
    findFiles.mockResolvedValueOnce([
      { fsPath: "/src/A.java" },
      { fsPath: "/src/B.java" },
    ]);
    openTextDocument.mockImplementation((uri: { fsPath: string }) => {
      if (uri.fsPath === "/src/A.java") {
        return Promise.resolve(makeJavaDoc("/src/A.java", () => "class A {}"));
      }
      if (uri.fsPath === "/src/B.java") {
        return Promise.resolve(makeJavaDoc("/src/B.java", () => "class B {}"));
      }
      return Promise.reject(new Error(`Unexpected file: ${uri.fsPath}`));
    });

    await activate(context);
    const validateAll = getCommandHandler(
      "java-message-key-navigator.validateAll",
    );
    await validateAll();
    assert.ok(onSaveDocCb);

    onSaveDocCb?.({
      languageId: "properties",
      uri: { fsPath: "/src/main/resources/messages.properties" },
    });
    await flushMicrotasks(12);

    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(4);
    expect(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
    ).toBe(4);
  });

  it("Java 保存時は対象ファイルのみ再検証する", async () => {
    jest.useFakeTimers();
    findFiles.mockResolvedValueOnce([
      { fsPath: "/src/A.java" },
      { fsPath: "/src/B.java" },
    ]);
    openTextDocument.mockImplementation((uri: { fsPath: string }) => {
      if (uri.fsPath === "/src/A.java") {
        return Promise.resolve(makeJavaDoc("/src/A.java", () => "class A {}"));
      }
      if (uri.fsPath === "/src/B.java") {
        return Promise.resolve(makeJavaDoc("/src/B.java", () => "class B {}"));
      }
      return Promise.reject(new Error(`Unexpected file: ${uri.fsPath}`));
    });

    await activate(context);
    const validateAll = getCommandHandler(
      "java-message-key-navigator.validateAll",
    );
    await validateAll();
    assert.ok(onSaveDocCb);

    let currentText = "class A { int x; }";
    onSaveDocCb?.({
      languageId: "java",
      uri: { fsPath: "/src/A.java" },
      getText: () => currentText,
    });
    jest.advanceTimersByTime(500);
    await flushMicrotasks(8);

    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(3);
    expect(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
    ).toBe(3);
  });

  it("設定済みで起動し、パターン削除後に Java を開くと再読み込みなしで一度だけ案内する", async () => {
    mockWorkspace.workspaceFolders = [{ uri: { fsPath: "/project" } }];
    const setting = "java-message-key-navigator.propertyFileGlobs";
    let patterns = ["src/main/resources/message/message4*.properties"];
    getConfiguration.mockReturnValue({
      get: (name: string, fallback: unknown) =>
        name === "propertyFileGlobs" ? patterns : fallback,
    });
    mockWindow.activeTextEditor = {
      document: {
        languageId: "jsonc",
        uri: { scheme: "file", fsPath: "/project/.vscode/settings.json" },
      },
    };
    showInformationMessage.mockResolvedValue("Later");
    await activate(context);
    await flushMicrotasks(12);
    expect(showInformationMessage).not.toHaveBeenCalled();
    patterns = [];
    onConfigChangeCb?.({ affectsConfiguration: (name) => name === setting });
    await flushMicrotasks(12);
    expect(showInformationMessage).not.toHaveBeenCalled();
    const editor = {
      document: makeJavaDoc(
        "/project/src/main/java/App.java",
        () => "class App {}",
      ),
    };
    mockWindow.activeTextEditor = editor;
    onActiveEditorCb?.(editor);
    expect(showInformationMessage).toHaveBeenCalledTimes(1);
    expect(showInformationMessage).toHaveBeenCalledWith(
      "Select message files to enable Java message previews and validation.",
      "Select Files",
      "Later",
      "Don't Ask Until Configured",
    );
    expect(context.workspaceState.update).not.toHaveBeenCalled();
  });

  it("非表示を選択後、パターンを設定して削除すると .properties で再び案内する", async () => {
    mockWorkspace.workspaceFolders = [{ uri: { fsPath: "/project" } }];
    const resource = "src/main/resources/messages.properties";
    asRelativePath.mockImplementation((uri) =>
      path.relative("/project", uri.fsPath),
    );
    let patterns: string[] = [];
    getConfiguration.mockReturnValue({
      get: (name: string, fallback: unknown) =>
        name === "propertyFileGlobs" ? patterns : fallback,
    });
    const changePatterns = async (next: string[]) => {
      patterns = next;
      onConfigChangeCb?.({
        affectsConfiguration: (name) =>
          name === "java-message-key-navigator.propertyFileGlobs",
      });
      await flushMicrotasks(12);
    };
    let hidden: boolean | undefined;
    context.workspaceState.get.mockImplementation(() => hidden);
    context.workspaceState.update.mockImplementation(
      async (_key: string, value?: boolean) => {
        hidden = value;
      },
    );
    mockWindow.activeTextEditor = {
      document: {
        languageId: "plaintext",
        uri: { scheme: "file", fsPath: "/project/" + resource },
      },
    };
    showInformationMessage
      .mockResolvedValueOnce("Don't Ask Until Configured")
      .mockResolvedValueOnce("Later");
    await activate(context);
    await flushMicrotasks(12);
    expect(hidden).toBe(true);
    await changePatterns([resource]);
    expect(context.workspaceState.update).toHaveBeenLastCalledWith(
      "messageFiles.dismissed",
      undefined,
    );
    expect(showInformationMessage).toHaveBeenCalledTimes(1);
    await changePatterns([]);
    expect(showInformationMessage).toHaveBeenCalledTimes(2);
    expect(hidden).toBeUndefined();
  });

  it("propertyFileGlobs 設定変更で全 Java 強制再検証する", async () => {
    findFiles.mockResolvedValueOnce([{ fsPath: "/src/A.java" }]);
    openTextDocument.mockResolvedValue(
      makeJavaDoc("/src/A.java", () => "class A {}"),
    );

    await activate(context);
    assert.ok(onConfigChangeCb);

    onConfigChangeCb?.({
      affectsConfiguration: (key: string) =>
        key === "java-message-key-navigator.propertyFileGlobs",
    });
    await flushMicrotasks(12);

    expect(findFiles).toHaveBeenCalledWith(
      JAVA_INCLUDE_PATTERN,
      JAVA_EXCLUDE_PATTERN,
    );
    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(1);
  });

  it("削除済み抽出設定の変更は再検証トリガーにならない", async () => {
    await activate(context);
    assert.ok(onConfigChangeCb);

    onConfigChangeCb?.({
      affectsConfiguration: (key: string) =>
        key === "java-message-key-navigator.legacyRemovedSettingA",
    });
    await flushMicrotasks(12);

    expect(findFiles).not.toHaveBeenCalled();
    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(0);
  });

  it("無関係な設定変更では再検証しない", async () => {
    await activate(context);
    assert.ok(onConfigChangeCb);

    onConfigChangeCb?.({
      affectsConfiguration: () => false,
    });
    await flushMicrotasks(6);

    expect(findFiles).not.toHaveBeenCalled();
    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(0);
  });

  it("Watcher onDidCreate で Java 追加時に検証する", async () => {
    openTextDocument.mockResolvedValue(
      makeJavaDoc("/src/New.java", () => "class New {}"),
    );
    await activate(context);
    assert.ok(watcherCreateCb);

    watcherCreateCb?.({ fsPath: "/src/New.java" });
    await flushMicrotasks(10);

    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(1);
    expect(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
    ).toBe(1);
  });

  it("Watcher onDidChange で Java 更新時に差分検証する", async () => {
    let text = "class New {}";
    openTextDocument.mockImplementation(() =>
      Promise.resolve(makeJavaDoc("/src/New.java", () => text)),
    );
    await activate(context);
    assert.ok(watcherCreateCb);
    assert.ok(watcherChangeCb);

    watcherCreateCb?.({ fsPath: "/src/New.java" });
    await flushMicrotasks(10);

    text = "class New { int v; }";
    watcherChangeCb?.({ fsPath: "/src/New.java" });
    await flushMicrotasks(10);

    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(2);
    expect(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
    ).toBe(2);
  });

  it("Watcher onDidDelete で診断を削除する", async () => {
    await activate(context);
    assert.ok(watcherDeleteCb);
    const propDiagnostics = createDiagnosticCollection.mock.results[0].value;
    const phDiagnostics = createDiagnosticCollection.mock.results[1].value;

    watcherDeleteCb?.({ fsPath: "/src/Dead.java" });

    expect(propDiagnostics.delete).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: "/src/Dead.java" }),
    );
    expect(phDiagnostics.delete).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: "/src/Dead.java" }),
    );
  });

  it("queueValidation のタスク失敗時にエラーログを出す", async () => {
    findFiles.mockRejectedValueOnce(new Error("queue boom"));
    await activate(context);
    const validateAll = getCommandHandler(
      "java-message-key-navigator.validateAll",
    );
    const output = require("../src/outputChannel").outputChannel;

    await validateAll();
    await flushMicrotasks(8);

    expect(output.appendLine).toHaveBeenCalledWith(
      expect.stringContaining("Validation queue failed"),
    );
  });

  it("onDidCloseTextDocument で保留タイマーをクリアして再検証を止める", async () => {
    jest.useFakeTimers();
    await activate(context);
    assert.ok(onOpenDocCb);
    assert.ok(onCloseDocCb);

    const doc = makeJavaDoc(
      "/src/CloseTarget.java",
      () => "class CloseTarget {}",
    );
    onOpenDocCb?.(doc);
    onCloseDocCb?.(doc);
    jest.advanceTimersByTime(500);
    await flushMicrotasks(8);

    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(0);
    expect(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
    ).toBe(0);
  });

  it("propertyFileGlobs シグネチャ変更時は再ロードして検証する", async () => {
    jest.useFakeTimers();
    let currentGlobs: string[] = [];
    getConfiguration.mockImplementation(() => ({
      get: jest.fn((key: string, def: any) => {
        if (key === "propertyFileGlobs") {
          return currentGlobs;
        }
        return def;
      }),
    }));
    await activate(context);
    assert.ok(onChangeDocCb);
    (utils.loadPropertyDefinitions as jest.Mock).mockClear();

    currentGlobs = ["src/main/resources/**/*.properties"];
    const doc = makeJavaDoc("/src/WithChangedGlobs.java", () => "class C {}");
    onChangeDocCb?.({ document: doc });
    jest.advanceTimersByTime(500);
    await flushMicrotasks(8);

    expect(utils.loadPropertyDefinitions).toHaveBeenCalledWith(
      currentGlobs,
      createDiagnosticCollection.mock.results[2].value,
    );
    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(1);
  });

  it.each(["Untitled-1", "/src/Example.txt"])(
    "Java モードでも properties 保存時に %s は再度開かない",
    async (file) => {
      jest.useFakeTimers();
      await activate(context);
      const doc = makeJavaDoc(file, () => "class Draft {}");
      onOpenDocCb?.(doc);
      await jest.advanceTimersByTimeAsync(500);
      expect(PropertyValidator.validateProperties).toHaveBeenCalledTimes(1);

      onSaveDocCb?.({
        languageId: "properties",
        uri: { fsPath: "/src/messages.properties" },
      });
      await flushMicrotasks(10);

      expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(2);
      expect(openTextDocument).not.toHaveBeenCalled();
      expect(PropertyValidator.validateProperties).toHaveBeenCalledTimes(1);
      expect(diagnostic.validatePlaceholders).toHaveBeenCalledTimes(1);
    },
  );

  it("validateJavaUri の openTextDocument 失敗時は false 扱いで継続する", async () => {
    openTextDocument.mockRejectedValueOnce(new Error("open failed"));
    await activate(context);
    assert.ok(watcherCreateCb);
    const output = require("../src/outputChannel").outputChannel;

    watcherCreateCb?.({ fsPath: "/src/ErrorOnOpen.java" });
    await flushMicrotasks(10);

    expect(output.appendLine).toHaveBeenCalledWith(
      expect.stringContaining("Failed to validate /src/ErrorOnOpen.java"),
    );
    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(0);
  });

  it("validateAll で open したドキュメントが java 以外なら unchanged に入る", async () => {
    findFiles.mockResolvedValueOnce([{ fsPath: "/src/LooksJava.java" }]);
    openTextDocument.mockResolvedValue({
      uri: { fsPath: "/src/LooksJava.java" },
      languageId: "xml",
      getText: () => "<a/>",
    });
    await activate(context);
    const validateAll = getCommandHandler(
      "java-message-key-navigator.validateAll",
    );
    const output = require("../src/outputChannel").outputChannel;

    await validateAll();

    expect(output.appendLine).toHaveBeenCalledWith(
      expect.stringContaining("0 updated, 1 unchanged"),
    );
    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(0);
  });

  it("scheduleAll 内で検証関数が例外を投げても catch でログする", async () => {
    jest.useFakeTimers();
    (PropertyValidator.validateProperties as jest.Mock).mockRejectedValueOnce(
      new Error("validate failed"),
    );
    await activate(context);
    assert.ok(onChangeDocCb);
    const output = require("../src/outputChannel").outputChannel;

    const doc = makeJavaDoc("/src/ScheduleFail.java", () => "class S {}");
    onChangeDocCb?.({ document: doc });
    jest.advanceTimersByTime(500);
    await flushMicrotasks(12);

    expect(output.appendLine).toHaveBeenCalledWith(
      expect.stringContaining("Failed to validate /src/ScheduleFail.java"),
    );
  });

  it("Watcher の create/change は除外ファイルなら処理しない", async () => {
    (utils.isExcludedFile as jest.Mock).mockReturnValue(true);
    await activate(context);
    assert.ok(watcherCreateCb);
    assert.ok(watcherChangeCb);

    watcherCreateCb?.({ fsPath: "/src/Excluded.java" });
    watcherChangeCb?.({ fsPath: "/src/Excluded.java" });
    await flushMicrotasks(8);

    expect(openTextDocument).not.toHaveBeenCalled();
    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(0);
  });

  it.each([5000, 10000])(
    "負荷試験(%i): validateAll は多数 Java ファイルを全件検証できる",
    async (fileCount) => {
      const files = Array.from({ length: fileCount }, (_, i) => ({
        fsPath: `/project/src/main/java/p${i}/C${i}.java`,
      }));
      const texts = new Map<string, string>(
        files.map((f, i) => [f.fsPath, `class C${i} {}`]),
      );

      findFiles.mockResolvedValueOnce(files);
      openTextDocument.mockImplementation((uri: { fsPath: string }) => {
        const text = texts.get(uri.fsPath);
        if (!text) {
          return Promise.reject(new Error(`Unexpected file: ${uri.fsPath}`));
        }
        return Promise.resolve(makeJavaDoc(uri.fsPath, () => text));
      });

      await activate(context);
      const validateAll = getCommandHandler(
        "java-message-key-navigator.validateAll",
      );

      await validateAll();

      expect(
        (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
      ).toBe(fileCount);
      expect(
        (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
      ).toBe(fileCount);
      expect(openTextDocument.mock.calls.length).toBe(fileCount);
    },
  );

  it.each([5000, 10000])(
    "負荷試験(%i): 多数ファイルをキャッシュ後、単一ファイル変更は 1 件だけ再検証する",
    async (fileCount) => {
      const files = Array.from({ length: fileCount }, (_, i) => ({
        fsPath: `/project/src/main/java/p${i}/C${i}.java`,
      }));
      const texts = new Map<string, string>(
        files.map((f, i) => [f.fsPath, `class C${i} {}`]),
      );

      findFiles.mockResolvedValueOnce(files);
      openTextDocument.mockImplementation((uri: { fsPath: string }) => {
        const text = texts.get(uri.fsPath);
        if (!text) {
          return Promise.reject(new Error(`Unexpected file: ${uri.fsPath}`));
        }
        return Promise.resolve(makeJavaDoc(uri.fsPath, () => text));
      });

      await activate(context);
      const validateAll = getCommandHandler(
        "java-message-key-navigator.validateAll",
      );
      await validateAll();

      const targetIndex = Math.floor(fileCount / 2);
      const target = files[targetIndex].fsPath;
      texts.set(target, `class C${targetIndex} { int updated; }`);
      assert.ok(watcherChangeCb);

      watcherChangeCb?.({ fsPath: target });
      await flushMicrotasks(16);

      expect(
        (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
      ).toBe(fileCount + 1);
      expect(
        (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
      ).toBe(fileCount + 1);
      expect(openTextDocument.mock.calls.length).toBe(fileCount + 1);
    },
  );

  it("削除済み argBuilder 設定の変更は再検証トリガーにならない", async () => {
    await activate(context);
    assert.ok(onConfigChangeCb);

    onConfigChangeCb?.({
      affectsConfiguration: (key: string) =>
        key === "java-message-key-navigator.legacyRemovedSettingB",
    });
    await flushMicrotasks(12);

    expect(findFiles).not.toHaveBeenCalled();
    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBe(0);
  });

  it("activate 時に propertyFileGlobs の FileSystemWatcher が作成される", async () => {
    getConfiguration.mockReturnValue({
      get: jest.fn((key: string) =>
        key === "propertyFileGlobs" ? ["src/**/*.properties"] : [],
      ),
    });

    await activate(context);

    const patterns = createFileSystemWatcher.mock.calls.map(
      (call: any[]) => call[0],
    );
    assert.ok(
      patterns.includes("src/**/*.properties"),
      `propertyFileGlobs の watcher が登録されていない。登録済み: ${JSON.stringify(patterns)}`,
    );
  });

  it("propertyFileGlobs のファイルがディスク変更で再バリデーションが走る", async () => {
    let propChangeCb: ((uri: any) => void) | undefined;
    getConfiguration.mockReturnValue({
      get: jest.fn((key: string) =>
        key === "propertyFileGlobs" ? ["src/**/*.properties"] : [],
      ),
    });
    createFileSystemWatcher.mockImplementation((pattern: string) => ({
      onDidCreate: jest.fn((fn: any) => {
        if (pattern === JAVA_INCLUDE_PATTERN) {
          watcherCreateCb = fn;
        }
        return disposable();
      }),
      onDidChange: jest.fn((fn: any) => {
        if (pattern !== JAVA_INCLUDE_PATTERN) {
          propChangeCb = fn;
        } else {
          watcherChangeCb = fn;
        }
        return disposable();
      }),
      onDidDelete: jest.fn(() => disposable()),
      dispose: jest.fn(),
    }));

    mockWorkspace.workspaceFolders = [{ uri: { fsPath: "/project" } }];
    findFiles.mockResolvedValue([{ fsPath: "/project/src/Foo.java" }]);
    openTextDocument.mockResolvedValue(
      makeJavaDoc("/project/src/Foo.java", () => "class Foo {}"),
    );

    await activate(context);
    await flushMicrotasks(12);
    assert.ok(
      watcherCreateCb,
      "Java watcher の onDidCreate が登録されていない",
    );
    watcherCreateCb?.({ fsPath: "/project/src/Foo.java" });
    await flushMicrotasks(12);

    (PropertyValidator.validateProperties as jest.Mock).mockClear();
    (diagnostic.validatePlaceholders as jest.Mock).mockClear();

    assert.ok(
      propChangeCb,
      "propertyFileGlobs 用の onDidChange が登録されていない",
    );
    propChangeCb?.({
      fsPath: "/project/src/main/resources/messages.properties",
    });
    await flushMicrotasks(12);

    expect(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("propertyFileGlobs 変更後に新しい glob で watcher が再作成される", async () => {
    getConfiguration.mockReturnValue({
      get: jest.fn((key: string) =>
        key === "propertyFileGlobs" ? ["src/**/messages.yaml"] : [],
      ),
    });

    await activate(context);
    assert.ok(onConfigChangeCb);

    const watcherCallsBefore = createFileSystemWatcher.mock.calls.length;

    getConfiguration.mockReturnValue({
      get: jest.fn((key: string) =>
        key === "propertyFileGlobs"
          ? ["src/**/messages.yaml", "src/**/errors.json"]
          : [],
      ),
    });
    findFiles.mockResolvedValueOnce([{ fsPath: "/src/A.java" }]);
    openTextDocument.mockResolvedValue(
      makeJavaDoc("/src/A.java", () => "class A {}"),
    );

    onConfigChangeCb?.({
      affectsConfiguration: (key: string) =>
        key === "java-message-key-navigator.propertyFileGlobs",
    });
    await flushMicrotasks(12);

    const newPatterns = createFileSystemWatcher.mock.calls
      .slice(watcherCallsBefore)
      .map((call: any[]) => call[0]);
    const hasNewWatcher = newPatterns.some((p: string) =>
      p.includes("errors.json"),
    );
    assert.ok(
      hasNewWatcher,
      `propertyFileGlobs 変更後に新 glob の watcher が作成されていない。新規パターン: ${JSON.stringify(newPatterns)}`,
    );
  });

  it("呼び出し元を先に検証してもハンドラを反映し、削除・再作成時も関係するファイルだけ更新する", async () => {
    const caller = "/src/App.java",
      handler = "/src/Aspect.java",
      other = "/src/Unrelated.java";
    const source = 'import demo.Trace; @Trace(code="UNKNOWN") class App {}';
    const body =
      "package demo; class Aspect {void trace(Trace a){messageSource.getMessage(a.code(),null,null);}}";
    const docs = new Map([
      [caller, source],
      [handler, body],
      [other, "class Unrelated {}"],
    ]);
    const sourceFiles = [...docs.keys()].map((fsPath) => ({ fsPath }));
    findFiles.mockImplementation(async (pattern: string) =>
      pattern === JAVA_INCLUDE_PATTERN ? sourceFiles : [],
    );
    openTextDocument.mockImplementation(async ({ fsPath }) =>
      makeJavaDoc(fsPath, () => docs.get(fsPath)!),
    );
    await activate(context);
    await getCommandHandler("java-message-key-navigator.validateAll")();
    const hasKey = () =>
      projectFlow.forSource(source)?.starts.has(source.indexOf("UNKNOWN")) ??
      false;
    expect(hasKey()).toBe(true);
    expect(openTextDocument).toHaveBeenCalledTimes(3);
    expect(
      findFiles.mock.calls.filter(([glob]) => glob === "**/*.jar"),
    ).toHaveLength(1);
    openTextDocument.mockClear();
    watcherDeleteCb!({ fsPath: handler });
    await flushMicrotasks(40);
    expect(hasKey()).toBe(false);
    expect(openTextDocument.mock.calls.map(([uri]) => uri.fsPath)).toEqual([
      caller,
    ]);
    watcherCreateCb!({ fsPath: handler });
    await flushMicrotasks(40);
    expect(hasKey()).toBe(true);
    docs.set(handler, "class Aspect {}");
    watcherChangeCb!({ fsPath: handler });
    await flushMicrotasks(40);
    expect(hasKey()).toBe(false);
    expect(
      openTextDocument.mock.calls.some(([uri]) => uri.fsPath === other),
    ).toBe(false);
    onSaveDocCb!({
      languageId: "properties",
      uri: { fsPath: "/src/messages.properties" },
    });
    await flushMicrotasks(60);
    expect(hasKey()).toBe(false);
  });

  it("変更ファイル自身がメッセージ取得処理を追加した場合に二重検証しない", async () => {
    const file = "/src/App.java";
    const text =
      'import demo.Trace; @Trace(code="FIRST") class App { void run(Trace a){messageSource.getMessage(a.code(),null,null);} }';
    openTextDocument.mockResolvedValue(makeJavaDoc(file, () => text));
    findFiles.mockResolvedValue([]);
    await activate(context);
    watcherChangeCb!({ fsPath: file });
    await flushMicrotasks(40);
    expect(projectFlow.forSource(text)?.starts.has(text.indexOf("FIRST"))).toBe(
      true,
    );
    expect(PropertyValidator.validateProperties).toHaveBeenCalledTimes(1);
  });

  it("起動済みの Java 拡張から依存 JAR を取得し、取得に失敗してもローカル JAR を利用できる", async () => {
    const api = jest.requireMock("vscode");
    api.extensions = { getExtension: () => ({ isActive: true }) };
    try {
      findFiles.mockResolvedValue([{ fsPath: "/project/lib/local.jar" }]);
      executeCommand.mockResolvedValueOnce({
        classpaths: [
          "/workspace/bin",
          "/repo/demo.jar",
          "/project/lib/local.jar",
        ],
      });
      const uri = api.Uri.file("/project/Use.java");
      expect(await libraryPaths(uri)).toEqual([
        "/project/lib/local.jar",
        "/repo/demo.jar",
      ]);
      executeCommand.mockRejectedValueOnce(new Error("Java server starting"));
      expect(await libraryPaths(uri)).toEqual(["/project/lib/local.jar"]);
      findFiles.mockRejectedValueOnce(new Error("search unavailable"));
      executeCommand.mockResolvedValueOnce({ classpaths: ["/repo/demo.jar"] });
      expect(await libraryPaths(uri)).toEqual(["/repo/demo.jar"]);
    } finally {
      delete api.extensions;
    }
  });
});
