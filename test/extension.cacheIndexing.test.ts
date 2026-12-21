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
import { outputChannel } from "../src/outputChannel";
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

      describe("メッセージ保存時の差分検証", () => {
        let main: string;
        let page: string;
        let other: string;
        let code: Map<string, string>;
        const validate = jest.mocked(PropertyValidator.validateProperties);
        const placeholders = jest.mocked(diagnostic.validatePlaceholders);

        beforeEach(() => {
          main = path.join(directory, "src/main/java/Service.java");
          other = path.join(directory, "src/main/java/Other.java");
          page = path.join(directory, "src/main/kotlin/Page.kt");
          code = new Map([
            [main, 'messageSource.getMessage("MSG001", null, locale);'],
            [
              page,
              'fun run() = messageSource.getMessage("MSG001", null, locale)',
            ],
            [other, 'messageSource.getMessage("OTHER", null, locale);'],
          ]);
          openTextDocument.mockImplementation(async ({ fsPath }) => ({
            uri: { fsPath, scheme: "file" },
            languageId: fsPath === page ? "kotlin" : "java",
            getText: () => code.get(fsPath),
            positionAt: (character: number) => ({ line: 0, character }),
          }));
          validate.mockImplementation(
            jest.requireActual("../src/PropertyValidator").validateProperties,
          );
          placeholders.mockImplementation(
            jest.requireActual("../src/diagnostic").validatePlaceholders,
          );
        });

        async function index(paths = [file], enabled = true) {
          const globs = paths.map((p) => path.basename(p));
          getConfiguration.mockReturnValue({
            get: (name: string, fallback: unknown) =>
              name === "propertyFileGlobs"
                ? globs
                : name === "enableUnusedKeyWarnings"
                  ? enabled
                  : fallback,
          });
          findFiles.mockImplementation(async (glob: string) => {
            const files =
              glob === "**/*.kt"
                ? [page]
                : glob.endsWith(".java")
                  ? [main, other]
                  : paths.filter((p) => path.basename(p) === glob);
            return files.map((fsPath) => ({ fsPath }));
          });
          await activate(context);
          mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
          await getCommandHandler(command)();
          const keys = validate.mock.calls[0][1];
          const counts = placeholders.mock.calls[0][1];
          openTextDocument.mockClear();
          findFiles.mockClear();
          jest.mocked(utils.loadPropertyDefinitions).mockClear();
          return { keys, counts };
        }

        function watcher(target: string) {
          const index = createFileSystemWatcher.mock.calls.findIndex(
            ([glob]) => glob === path.basename(target),
          );
          return createFileSystemWatcher.mock.results[index].value;
        }

        function opened() {
          return openTextDocument.mock.calls.map(([uri]) => uri.fsPath);
        }

        describe("一括検証でのソースの再利用", () => {
          const uri = (fsPath: string) => ({ fsPath, scheme: "file" }) as Uri;
          const scan = () => getCommandHandler(command)();

          async function start() {
            for (const [name, text] of code) {
              fs.mkdirSync(path.dirname(name), { recursive: true });
              fs.writeFileSync(name, text);
            }
            findFiles.mockImplementation(async (glob: string) => {
              if (glob === "messages.properties") {
                return [uri(file)];
              }
              return [...code.keys()]
                .filter((name) => glob.endsWith(path.extname(name)))
                .map(uri);
            });
            openTextDocument.mockImplementation(async ({ fsPath }) => {
              const text = fs.readFileSync(fsPath, "utf8");
              return {
                ...makeJavaDoc(fsPath, () => text),
                languageId: fsPath.endsWith(".kt") ? "kotlin" : "java",
                positionAt: (offset: number) => {
                  const lines = text.slice(0, offset).split(/\r\n|\n|\r/);
                  return {
                    line: lines.length - 1,
                    character: lines.at(-1)!.length,
                  };
                },
              };
            });
            await activate(context);
            mockWorkspace.workspaceFolders = [{ uri: uri(directory) }];
            await scan();
            openTextDocument.mockClear();
            return {
              keys: validate.mock.calls[0][1],
              counts: placeholders.mock.calls[0][1],
            };
          }

          it.each(["java", "kt"])(
            "%s の編集破棄直後に閉じても保存済みの参照に戻し、古い削除リンクを拒否する",
            async (ext) => {
              const target = ext === "java" ? main : page;
              code.delete(target === main ? page : main);
              const saved = code.get(target)!;
              const { keys } = await start();
              const props = propertiesDoc(fs.readFileSync(file, "utf8"));
              let text = saved.replace("MSG001", "DRAFT");
              const source = {
                ...makeJavaDoc(target, () => text),
                languageId: target === page ? "kotlin" : "java",
                isDirty: true,
                positionAt: (character: number) => ({ line: 0, character }),
              };
              mockWorkspace.textDocuments = [props, source];
              jest.useFakeTimers();
              try {
                onChangeDocCb!({
                  document: source,
                  contentChanges: [{ text }],
                });
                await jest.advanceTimersByTimeAsync(500);
                expect(keys.get(uri(target))?.[0].message).toContain("DRAFT");
                const warning = unused.get(file)![0];
                const link = hoverLinks(props);
                text = saved;
                source.isDirty = false;
                onChangeDocCb!({
                  document: source,
                  contentChanges: [{ text }],
                });
                mockWorkspace.textDocuments = [props];
                const closed = onCloseDocCb!(source);
                const pending = actions(props.getText(), warning);
                await Promise.all([closed, link.click()]);
                expect(applyEdit).not.toHaveBeenCalled();
                expect(pending).toEqual([]);
                expect(unused.get(file) ?? []).toEqual([]);
                expect(propertyHover(props)).toBeUndefined();
                expect(keys.get(uri(target))).toEqual([]);
                expect(opened().filter((name) => name !== target)).toEqual([]);
              } finally {
                jest.useRealTimers();
              }
            },
          );

          it.each([
            [
              "Java の static final",
              'class Service { static final String ID = "MSG001"; void run() { messageSource.getMessage(ID, null, locale); } }',
            ],
            [
              "Java のローカル final",
              'class Service { void run() { final String key = "MSG001"; messageSource.getMessage(key, null, locale); } }',
            ],
            [
              "Kotlin のローカル val",
              'fun run() { val key = "MSG001"; messageSource.getMessage(key, null, locale) }',
            ],
          ])(
            "%s 経由の使用中キーに未使用警告と削除操作を出さない",
            async (label, text) => {
              code.clear();
              code.set(label.startsWith("Java") ? main : page, text);
              await start();
              expect(unused.get(file) ?? []).toEqual([]);
              expect(
                propertyHover(propertiesDoc("MSG001=Message\n")),
              ).toBeUndefined();
              await scan();
              expect(unused.get(file) ?? []).toEqual([]);
              expect(opened()).toEqual([]);
            },
          );

          it("別クラスの定数を後から読み込んでも解決し、定数の値の変更と参照の削除を反映する", async () => {
            const fields =
              'package labels; public class Other { public static final String ID = "MSG001"; }';
            code.delete(page);
            code.set(
              main,
              "package app; import labels.Other; class Service { void run(){ messageSource.getMessage(Other.ID, null, locale); } }",
            );
            code.set(other, fields);
            fs.writeFileSync(file, "MSG001=First\nMSG002=Second\n");
            await start();
            const warnings = () => unused.get(file)?.map((d) => d.message);
            expect(warnings()).toEqual([expect.stringContaining("MSG002")]);
            fs.writeFileSync(other, fields.replace("MSG001", "MSG002"));
            await scan();
            expect(warnings()).toEqual([expect.stringContaining("MSG001")]);
            expect(opened()).toEqual([other]);
            fs.writeFileSync(main, "package app; class Service {}");
            await scan();
            expect(warnings()).toHaveLength(2);
          });

          it("定数の宣言だけ、同名の引数、通常の出力はメッセージ参照にしない", async () => {
            code.set(
              main,
              'class A { static final String ID = "MSG001"; void run(String ID){ messageSource.getMessage(ID, null, locale); } }',
            );
            code.set(page, 'fun run() { val id = "MSG001"; println(id) }');
            await start();
            expect(unused.get(file)).toMatchObject([
              { message: expect.stringContaining("MSG001") },
            ]);
          });

          function messageSearch(pattern: string, paths: string[]) {
            const find = findFiles.getMockImplementation()!;
            getConfiguration.mockReturnValue({
              get: (key: string, fallback: unknown) =>
                key === "propertyFileGlobs" ? [pattern] : fallback,
            });
            findFiles.mockImplementation(async (glob: string) => {
              if (glob === pattern) {
                return paths.filter((name) => fs.existsSync(name)).map(uri);
              }
              if (glob === "**/*.{java,kt}") {
                return [
                  ...code.keys(),
                  path.join(directory, "generated/Extra.kt"),
                ].map(uri);
              }
              return find(glob);
            });
          }

          it.each(["properties", "yml", "yaml"])(
            "監視通知のない %s の追加・改名・削除を一括検証で反映して未変更ソースを再利用する",
            async (ext) => {
              const { keys } = await start();
              const pattern = "**/*." + ext;
              const first = path.join(directory, "first." + ext);
              const second = path.join(directory, "second." + ext);
              messageSearch(pattern, [first, second]);
              await scan();
              expect(keys.get(uri(main))?.[0].message).toContain("MSG001");
              fs.writeFileSync(first, "MSG001: First\n");
              findFiles.mockClear();
              await scan();
              expect(findFiles).toHaveBeenCalledTimes(2);
              expect(keys.get(uri(main))).toEqual([]);
              expect(keys.get(uri(page))).toEqual([]);
              expect(actualUtils.getPropertyValue("MSG001")).toBe("First");
              fs.renameSync(first, second);
              fs.writeFileSync(second, "MSG001: Second\n");
              await scan();
              expect(
                (await actualUtils.findPropertyLocation("MSG001", true))
                  ?.filePath,
              ).toBe(second);
              expect(actualUtils.getPropertyValue("MSG001")).toBe("Second");
              fs.unlinkSync(second);
              await scan();
              expect(keys.get(uri(main))?.[0].message).toContain("MSG001");
              expect(opened()).toEqual([]);
            },
          );

          it("未保存のまま閉じた場合はディスクの参照を復元し、通常の保存後は再検証を繰り返さない", async () => {
            code.delete(page);
            const { keys } = await start();
            const saved = code.get(main)!;
            const text = saved.replace("MSG001", "DRAFT");
            const document = {
              ...makeJavaDoc(main, () => text),
              isDirty: true,
              positionAt: (character: number) => ({ line: 0, character }),
            };
            jest.useFakeTimers();
            try {
              onChangeDocCb!({ document, contentChanges: [{ text }] });
              await jest.advanceTimersByTimeAsync(500);
              expect(unused.get(file)).toHaveLength(1);
              await onCloseDocCb!(document);
              expect(keys.get(uri(main))).toEqual([]);
              expect(unused.get(file) ?? []).toEqual([]);
              expect(opened()).toEqual([]);

              onChangeDocCb!({ document, contentChanges: [{ text }] });
              fs.writeFileSync(main, text);
              document.isDirty = false;
              await onSaveDocCb!(document);
              await jest.advanceTimersByTimeAsync(500);
              expect(keys.get(uri(main))?.[0].message).toContain("DRAFT");
              validate.mockClear();
              await onCloseDocCb!(document);
              expect(unused.get(file)).toHaveLength(1);
              expect(validate).not.toHaveBeenCalled();
              expect(opened()).toEqual([]);
            } finally {
              jest.useRealTimers();
            }
          });

          it("テストソースの編集破棄では保存済みの参照だけを復元する", async () => {
            const spec = path.join(directory, "src/test/java/Spec.java");
            code.clear();
            code.set(main, "class Service {}");
            code.set(spec, 'log("MSG001");');
            jest
              .mocked(utils.isExcludedFile)
              .mockImplementation((name) => name === spec);
            await start();
            expect(unused.get(file) ?? []).toEqual([]);
            const doc = {
              ...makeJavaDoc(spec, () => "class Spec {}"),
              isDirty: true,
            };
            jest.useFakeTimers();
            try {
              onChangeDocCb!({
                document: doc,
                contentChanges: [{ text: doc.getText() }],
              });
              await jest.advanceTimersByTimeAsync(500);
              expect(unused.get(file)).toHaveLength(1);
              await onCloseDocCb!(doc);
              expect(unused.get(file) ?? []).toEqual([]);
              expect(opened()).toEqual([]);
            } finally {
              jest.useRealTimers();
            }
          });

          it("まだ索引にないソースの保存直後に閉じても保存済みの診断を反映する", async () => {
            const { keys } = await start();
            const name = path.join(directory, "src/main/java/New.java");
            const text = 'messageSource.getMessage("MISSING", null, locale);';
            const document = {
              ...makeJavaDoc(name, () => text),
              positionAt: (character: number) => ({ line: 0, character }),
            };
            onChangeDocCb!({ document, contentChanges: [{ text }] });
            await onSaveDocCb!(document);
            await onCloseDocCb!(document);
            expect(keys.get(uri(name))?.[0].message).toContain("MISSING");
            expect(opened()).toEqual([]);
          });

          it("同一パッケージ、完全修飾名、static import の参照を区別し、宣言だけのキーを残す", async () => {
            code.delete(page);
            code.set(
              main,
              "package labels; import static labels.Other.STATIC; class Service { void run(){ messageSource.getMessage(Other.LOCAL, null, locale); messageSource.getMessage(labels.Other.QUALIFIED, null, locale); messageSource.getMessage(STATIC, null, locale); } }",
            );
            code.set(
              other,
              'package labels; interface Other { String LOCAL="MSG001", QUALIFIED="MSG002"; String STATIC="MSG003"; String UNUSED="MSG004"; int SIZE=4; }',
            );
            fs.writeFileSync(file, "MSG001=1\nMSG002=2\nMSG003=3\nMSG004=4\n");
            await start();
            expect(unused.get(file)).toMatchObject([
              { message: expect.stringContaining("MSG004") },
            ]);
          });

          it("Java の同じ宣言の別名と出力専用の定数は使用済みにしない", async () => {
            code.clear();
            code.set(
              main,
              'class A { final String ID="MSG001", OTHER="MSG002"; void show(String ID){ messageSource.getMessage(this.ID, null, locale); System.out.println(OTHER); } }',
            );
            fs.writeFileSync(file, "MSG001=1\nMSG002=2\n");
            await start();
            expect(unused.get(file)).toMatchObject([
              { message: expect.stringContaining("MSG002") },
            ]);
          });

          it.each([
            [
              "java",
              'class A { void show(boolean flag){ String id="MSG001"; if(flag) id="MSG002"; messageSource.getMessage(id,null,locale); } }',
            ],
            [
              "kt",
              'fun show(flag:Boolean) { var id="MSG001"; if(flag) id="MSG002"; messageSource.getMessage(id,null,locale); var count=1; count=2 }',
            ],
          ])(
            "%s で条件付き代入の候補を誤って削除させない",
            async (extension, text) => {
              code.clear();
              code.set(extension === "java" ? main : page, text);
              fs.writeFileSync(file, "MSG001=1\nMSG002=2\nMSG003=3\n");
              await start();
              expect(unused.get(file)).toMatchObject([
                { message: expect.stringContaining("MSG003") },
              ]);
            },
          );

          it("Kotlin の内側の同名変数が外側のメッセージ参照を隠さない", async () => {
            code.clear();
            code.set(
              page,
              'fun show(flag:Boolean) { val id="MSG001"; if(flag) { val id="MSG002"; println(id) }; messageSource.getMessage(id,null,locale) }',
            );
            fs.writeFileSync(file, "MSG001=1\nMSG002=2\n");
            await start();
            expect(unused.get(file)).toMatchObject([
              { message: expect.stringContaining("MSG002") },
            ]);
          });

          it("明示したパスのファイルが未作成なら、作成通知がなくても一括検証で回収する", async () => {
            const { keys } = await start();
            const labels = path.join(directory, "new.properties");
            messageSearch("new.properties", [labels]);
            await scan();
            expect(keys.get(uri(page))?.[0].message).toContain("MSG001");
            fs.writeFileSync(labels, "MSG001=New\n");
            await scan();
            expect(keys.get(uri(page))).toEqual([]);
            expect(actualUtils.getPropertyValue("MSG001")).toBe("New");
            expect(opened()).toEqual([]);
          });

          it.each([
            'const val id = "MSG002"\nfun show() { val id = "MSG001"; messageSource.getMessage(id, null, locale) }',
            'fun show() { var id = "MSG001"; messageSource.getMessage(id, null, locale); id = "MSG002"; println(id) }',
          ])(
            "Kotlin で参照されない同名定数や呼び出し後の代入を使用済みにしない（%#）",
            async (text) => {
              code.clear();
              code.set(page, text);
              fs.writeFileSync(file, "MSG001=1\nMSG002=2\n");
              await start();
              expect(unused.get(file)).toMatchObject([
                { message: expect.stringContaining("MSG002") },
              ]);
            },
          );

          it("CR 改行の未使用キーは継続行を含めてその定義だけを削除する", async () => {
            const raw = "MSG001=First\rOLD=Line\\\r  Two\rOTHER=Third\r";
            fs.writeFileSync(file, raw);
            await start();
            const document = {
              ...propertiesDoc(raw.replaceAll("\r", "\n")),
              getText: () => raw,
            };
            mockWorkspace.textDocuments = [document];
            expect(unused.get(file)).toMatchObject([
              { message: expect.stringContaining("OLD") },
            ]);
            await hoverLinks(document, 1).click();
            expect(applyEdit.mock.calls[0][0].delete).toHaveBeenCalledWith(
              document.uri,
              {
                start: { line: 1, character: 0 },
                end: { line: 3, character: 0 },
              },
            );
          });

          it("手動の再検索は一致するファイルが同じなら未保存の文言を維持し、優先度の高い追加ファイルだけを読む", async () => {
            const { keys } = await start();
            const pattern = "**/*.properties";
            const first = path.join(directory, "first.properties");
            messageSearch(pattern, [file, first]);
            await scan();
            const props = {
              ...propertiesDoc("MSG001=Unsaved\n"),
              isDirty: true,
            };
            mockWorkspace.textDocuments = [props];
            onChangeDocCb!({
              document: props,
              contentChanges: [{ text: props.getText() }],
            });
            jest.mocked(utils.loadPropertyDefinitions).mockClear();
            await scan();
            expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
            expect(actualUtils.getPropertyValue("MSG001")).toBe("Unsaved");
            fs.writeFileSync(first, "MSG001=New\n");
            await scan();
            expect(actualUtils.getPropertyValue("MSG001")).toBe("New");
            expect(
              (await actualUtils.findPropertyLocation("MSG001", true))
                ?.filePath,
            ).toBe(first);
            fs.unlinkSync(first);
            await scan();
            expect(actualUtils.getPropertyValue("MSG001")).toBe("Unsaved");
            expect(keys.get(uri(main))).toEqual([]);
            expect(opened()).toEqual([]);
          });

          it.each(["java", "kt"])(
            "%s の保存で長さと旧ハッシュが同じ別キーに変えても診断と参照を更新する",
            async (ext) => {
              const target = ext === "java" ? main : page;
              const saved = code.get(target)!.replace("MSG001", "order.Aa");
              code.clear();
              code.set(target, saved);
              fs.writeFileSync(file, "order.Aa=Done {0}\n");
              const { keys, counts } = await start();
              expect(keys.get(uri(target))).toEqual([]);
              expect(counts.get(uri(target))).toHaveLength(1);
              const update = async (text: string) => {
                fs.writeFileSync(target, text);
                const doc = {
                  ...makeJavaDoc(target, () => text),
                  languageId: ext === "java" ? "java" : "kotlin",
                  version: 1,
                  positionAt: (character: number) => ({ line: 0, character }),
                };
                mockWorkspace.textDocuments = [doc];
                onChangeDocCb!({ document: doc, contentChanges: [{ text }] });
                await onSaveDocCb!(doc);
                await jest.advanceTimersByTimeAsync(500);
              };
              jest.useFakeTimers();
              try {
                await update(saved.replace("order.Aa", "order.BB"));
                expect(keys.get(uri(target))).toMatchObject([
                  { message: expect.stringContaining("order.BB") },
                ]);
                expect(counts.get(uri(target))).toEqual([]);
                expect(unused.get(file)).toMatchObject([
                  { message: expect.stringContaining("order.Aa") },
                ]);
                await update(saved);
                expect(keys.get(uri(target))).toEqual([]);
                expect(counts.get(uri(target))).toHaveLength(1);
                expect(unused.get(file) ?? []).toEqual([]);
                expect(opened()).toEqual([]);
              } finally {
                jest.useRealTimers();
              }
            },
          );

          it("未変更の Java を再解析せず、両言語の警告と未使用判定は再構築する", async () => {
            const { parser } =
              jest.requireActual<typeof import("@lezer/java")>("@lezer/java");
            const parse = jest.spyOn(parser, "parse");
            try {
              const { keys, counts } = await start();
              expect(parse).toHaveBeenCalledTimes(2);
              expect(keys.get(uri(other))?.[0].message).toContain("OTHER");
              const original = keys.get(uri(other));
              parse.mockClear();
              validate.mockClear();
              placeholders.mockClear();
              await scan();
              expect(opened()).toEqual([]);
              expect(parse).not.toHaveBeenCalled();
              expect(validate).toHaveBeenCalledTimes(3);
              expect(placeholders).toHaveBeenCalledTimes(3);
              expect(keys.get(uri(other))).toEqual(original);
              expect(keys.get(uri(other))).not.toBe(original);
              expect(counts.get(uri(page))).toEqual([]);
              expect(unused.get(file) ?? []).toEqual([]);
            } finally {
              parse.mockRestore();
            }
          });

          it("他のファイルを参照しない Kotlin は再解析せず、編集したら解析し直す", async () => {
            const { Parser } =
              jest.requireActual<typeof import("web-tree-sitter")>(
                "web-tree-sitter",
              );
            const parse = jest.spyOn(Parser.prototype, "parse");
            try {
              const { keys } = await start();
              expect(parse).toHaveBeenCalledTimes(1);
              parse.mockClear();
              await scan();
              expect(parse).not.toHaveBeenCalled();
              fs.writeFileSync(
                page,
                code.get(page)!.replace("MSG001", "UNKNOWN"),
              );
              await scan();
              expect(parse).toHaveBeenCalledTimes(1);
              expect(keys.get(uri(page))?.[0].message).toContain("UNKNOWN");
            } finally {
              parse.mockRestore();
            }
          });

          it.each([
            "files.encoding",
            "files.autoGuessEncoding",
            "files.associations",
          ])(
            "%s の変更後は同じファイルでも VS Code の読み込み結果を使う",
            async (setting) => {
              const { keys } = await start();
              onConfigChangeCb!({
                affectsConfiguration: (name) => name === setting,
              });
              openTextDocument.mockImplementationOnce(async () =>
                makeJavaDoc(
                  main,
                  () => 'messageSource.getMessage("NEW", null, locale);',
                ),
              );
              await scan();
              expect(opened()).toEqual([main, other, page]);
              expect(keys.get(uri(main))?.[0].message).toContain("NEW");
            },
          );

          it("定義ファイルを切り替えると再利用した Java と Kotlin の警告も更新する", async () => {
            const { keys, counts } = await start();
            const yaml = path.join(directory, "replacement.yaml");
            fs.writeFileSync(
              yaml,
              "MSG001: Updated {0}\nOTHER: Other\nFREE: Free\n",
            );
            getConfiguration.mockReturnValue({
              get: (name: string, fallback: unknown) =>
                name === "propertyFileGlobs" ? ["replacement.yaml"] : fallback,
            });
            const find = findFiles.getMockImplementation()!;
            findFiles.mockImplementation((glob) =>
              glob === "replacement.yaml" ? [uri(yaml)] : find(glob),
            );
            await scan();
            expect(opened()).toEqual([]);
            expect(keys.get(uri(other))).toEqual([]);
            for (const name of [main, page]) {
              expect(counts.get(uri(name))?.[0].message).toContain(
                "Placeholder count (1)",
              );
            }
            expect(unused.get(yaml)?.map((d) => d.message)).toEqual([
              expect.stringContaining("FREE"),
            ]);
          });

          it.each(["java", "kt"])(
            "監視通知のない同サイズの %s ファイル差し替えも検出し、変更分だけ読み直す",
            async (ext) => {
              const { keys } = await start();
              const target = ext === "java" ? main : page;
              const changed = code.get(target)!.replace("MSG001", "MSG002");
              fs.writeFileSync(target + ".tmp", changed);
              fs.renameSync(target + ".tmp", target);
              await scan();
              expect(opened()).toEqual([target]);
              expect(keys.get(uri(target))?.[0].message).toContain("MSG002");
              openTextDocument.mockClear();
              await scan();
              expect(opened()).toEqual([]);
              expect(keys.get(uri(target))?.[0].message).toContain("MSG002");
            },
          );

          it("未保存の編集を優先し、破棄後はディスクの本文に戻す", async () => {
            const { keys } = await start();
            const draft = {
              ...makeJavaDoc(main, () =>
                code.get(main)!.replace("MSG001", "DRAFT"),
              ),
              isDirty: true,
              isClosed: false,
            };
            mockWorkspace.textDocuments = [draft];
            await scan();
            expect(opened()).toEqual([]);
            expect(keys.get(uri(main))?.[0].message).toContain("DRAFT");
            draft.isClosed = true;
            await scan();
            expect(opened()).toEqual([main]);
            expect(keys.get(uri(main))).toEqual([]);
          });

          it("読み込み中に編集された文書はディスクの版として扱わない", async () => {
            openTextDocument.mockImplementationOnce(async () => ({
              ...makeJavaDoc(
                main,
                () => 'messageSource.getMessage("DRAFT", null, locale);',
              ),
              isDirty: true,
            }));
            const { keys } = await start();
            expect(keys.get(uri(main))?.[0].message).toContain("DRAFT");
            await scan();
            expect(opened()).toEqual([main]);
            expect(keys.get(uri(main))).toEqual([]);
          });

          it("Java の言語モードが変わると古い警告を外し、元に戻すと再検証する", async () => {
            const { keys } = await start();
            mockWorkspace.textDocuments = [
              {
                ...makeJavaDoc(other, () => code.get(other)!),
                languageId: "plaintext",
              },
            ];
            await scan();
            expect(keys.get(uri(other))).toBeUndefined();
            mockWorkspace.textDocuments = [];
            await scan();
            expect(opened()).toEqual([other]);
            expect(keys.get(uri(other))?.[0].message).toContain("OTHER");
          });

          it("複数の改行形式とサロゲートペアを含む行でキーの警告範囲を保つ", async () => {
            const prefix = '/* 🌸 */ messageSource.getMessage("';
            code.set(
              main,
              "class A {\r\n  void f() {\r" +
                prefix +
                'BAD", null, locale);\n  }\n}',
            );
            const { keys } = await start();
            await scan();
            expect(keys.get(uri(main))?.[0].range).toMatchObject({
              start: { line: 2, character: prefix.length },
              end: { line: 2, character: prefix.length + 3 },
            });
          });

          it("Kotlin の外部定数を追加・変更・削除すると未変更の参照元にも反映する", async () => {
            const constants = path.join(path.dirname(page), "Keys.kt");
            code.set(
              page,
              "package api\nfun show() = messageSource.getMessage(Keys.TITLE, null, locale)",
            );
            const { keys } = await start();
            const declaration =
              'package api\nobject Keys { const val TITLE = "MISSING" }';
            code.set(constants, declaration);
            fs.writeFileSync(constants, declaration);
            await scan();
            expect(opened()).toEqual([constants]);
            expect(keys.get(uri(page))?.[0].message).toContain("MISSING");
            fs.writeFileSync(
              constants,
              declaration.replace("MISSING", "OTHER_KEY"),
            );
            await scan();
            expect(keys.get(uri(page))?.[0].message).toContain("OTHER_KEY");
            code.delete(constants);
            fs.unlinkSync(constants);
            await scan();
            expect(keys.get(uri(page))).toEqual([]);
          });

          it("推論に使う Java の呼び出し例が消えたら別ファイルの警告を取り消す", async () => {
            code.set(main, 'class A { void f(Audit a){ a.write("MSG001"); } }');
            code.set(
              other,
              'class B { void f(Audit a){ a.write("MSG999"); } }',
            );
            const { keys } = await start();
            expect(keys.get(uri(other))?.[0].message).toContain("MSG999");
            fs.writeFileSync(main, "class A {}");
            await scan();
            expect(opened()).toEqual([main]);
            expect(keys.get(uri(other))).toEqual([]);
          });

          it("検索対象から外れた Java を再度検出したらディスクから読み直す", async () => {
            const { keys } = await start();
            const prior = code.get(other)!;
            code.delete(other);
            await scan();
            expect(keys.get(uri(other))).toBeUndefined();
            code.set(other, prior);
            await scan();
            expect(opened()).toEqual([other]);
            expect(keys.get(uri(other))?.[0].message).toContain("OTHER");
          });

          it("ファイル情報の取得に失敗しても VS Code 経由で再検証する", async () => {
            const { keys } = await start();
            const stat = jest
              .spyOn(utils, "diskRevision")
              .mockImplementationOnce(() => {
                throw new Error("EACCES");
              });
            try {
              await scan();
              expect(opened()).toEqual([main]);
              expect(keys.get(uri(main))).toEqual([]);
            } finally {
              stat.mockRestore();
            }
          });

          it.each(["java", "kt"])(
            "同じサイズで上書きして更新時刻を戻した %s も変更分だけ再検証する",
            async (ext) => {
              const target = ext === "java" ? main : page;
              const time = new Date("2024-01-01T00:00:00Z");
              const { keys } = await start();
              fs.utimesSync(target, time, time);
              await scan();
              openTextDocument.mockClear();
              fs.writeFileSync(
                target,
                code.get(target)!.replace("MSG001", "NEW001"),
              );
              fs.utimesSync(target, time, time);
              await scan();
              expect(opened()).toEqual([target]);
              expect(keys.get(uri(target))?.[0].message).toContain("NEW001");
              openTextDocument.mockClear();
              await scan();
              expect(opened()).toEqual([]);
              expect(keys.get(uri(target))?.[0].message).toContain("NEW001");
            },
          );

          it("同一キーの配列・キャストした null・長さが不明な引数を Java の呼び出しごとに再検証する", async () => {
            code.set(
              main,
              [
                "class A { void show(Object[] args) {",
                '  messageSource.getMessage("MSG001", new Object[]{a, b}, Locale.getDefault());',
                '  messageSource.getMessage("MSG001", (Object[]) null, "default", locale);',
                '  messageSource.getMessage("MSG001", args, locale);',
                "}}",
              ].join("\n"),
            );
            const { counts } = await start();
            expect(counts.get(uri(main))).toMatchObject([
              {
                range: { start: { line: 1 } },
                message: expect.stringContaining("provided argument count (2)"),
              },
            ]);
            fs.writeFileSync(file, "MSG001=Message {0} {1}\n");
            await scan();
            expect(opened()).toEqual([]);
            expect(counts.get(uri(main))).toMatchObject([
              {
                range: { start: { line: 2 } },
                message: expect.stringContaining("provided argument count (0)"),
              },
            ]);
          });

          it("Java で直接取得と取得後に整形する呼び出しが混在しても引数の数を区別する", async () => {
            code.set(
              main,
              [
                "import java.text.MessageFormat;",
                "class A { void run() {",
                '  messageSource.getMessage("MSG001", null, locale);',
                '  String template = messageSource.getMessage("MSG001", null, locale);',
                "  MessageFormat.format(template, value);",
                "}}",
              ].join("\n"),
            );
            fs.writeFileSync(file, "MSG001=Message {0}\n");
            const { counts } = await start();
            await scan();
            expect(opened()).toEqual([]);
            expect(counts.get(uri(main))).toMatchObject([
              {
                range: { start: { line: 2 } },
                message: expect.stringContaining("provided argument count (0)"),
              },
            ]);
          });

          it("Kotlin で名前付き引数の順序が異なってもキーの位置と引数の数を保持する", async () => {
            code.set(
              page,
              [
                "fun show() {",
                '  messageSource.getMessage(locale = locale, /* values */ args = arrayOf(1), code = "MSG001")',
                '  messageSource.getMessage(args = null, code = "UNKNOWN", locale = locale)',
                "}",
              ].join("\n"),
            );
            const { counts, keys } = await start();
            expect(counts.get(uri(page))?.[0].message).toContain(
              "provided argument count (1)",
            );
            fs.writeFileSync(file, "MSG001=Message {0}\n");
            await scan();
            expect(opened()).toEqual([]);
            expect(counts.get(uri(page))).toEqual([]);
            expect(keys.get(uri(page))).toMatchObject([
              {
                range: {
                  start: {
                    line: 2,
                    character: code
                      .get(page)!
                      .split("\n")[2]
                      .indexOf("UNKNOWN"),
                  },
                },
                message: expect.stringContaining("UNKNOWN"),
              },
            ]);
          });

          it("保持上限を超えたファイルも検証し、他のソースの再利用を妨げない", async () => {
            code.set(
              main,
              "/*" +
                " ".repeat(4 * 1024 * 1024) +
                "*/\n" +
                'messageSource.getMessage("LARGE", null, locale);',
            );
            const { keys } = await start();
            await scan();
            expect(opened()).toEqual([main]);
            expect(keys.get(uri(main))?.[0].message).toContain("LARGE");
          });
        });

        it.each(["properties", "yml", "yaml"])(
          "%s の文言だけを変更したときは Java と Kotlin を開き直さず、番号が変われば両方の診断を更新する",
          async (ext) => {
            const target = path.join(directory, "wording." + ext);
            fs.writeFileSync(target, "MSG001: From {0} to {1}\n");
            const { counts } = await index([target]);
            const before = counts.get({ fsPath: page } as Uri);
            expect(before?.[0].message).toContain("Placeholder count (2)");
            const save = async (message: string) => {
              const next = "MSG001: " + message + "\n";
              fs.writeFileSync(target, next);
              await onSaveDocCb!(propertiesDoc(next, target));
            };
            await save("To {1} from {0,number} ({1})");
            expect(opened()).toEqual([]);
            expect(counts.get({ fsPath: page } as Uri)).toBe(before);
            expect(actualUtils.getPropertyValue("MSG001")).toBe(
              "To {1} from {0,number} ({1})",
            );

            await save("To {2} from {0}");
            expect(opened()).toEqual([main, page]);
            for (const fsPath of [main, page]) {
              expect(counts.get({ fsPath } as Uri)?.[0].message).toContain(
                "invalid ordering",
              );
            }
            openTextDocument.mockClear();
            await save("Invalid {0");
            expect(opened()).toEqual([main, page]);
            expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
            await save("Valid {0}");
            expect(counts.get({ fsPath: page } as Uri)?.[0].message).toContain(
              "Placeholder count (1)",
            );
          },
        );

        it("文言変更と引数変更を同時に保存しても、引数変更を参照するソースだけを再検証する", async () => {
          code.set(
            main,
            'class Service { void run(){ messageSource.getMessage("MSG001", null, locale); messageSource.getMessage("OTHER", null, locale); } }',
          );
          fs.writeFileSync(file, "MSG001=First\nOTHER=Second\n");
          const { counts } = await index();
          const text = "MSG001=Changed\nOTHER=Second {0}\n";
          fs.writeFileSync(file, text);
          await onSaveDocCb!(propertiesDoc(text));
          expect(opened().sort()).toEqual([main, other].sort());
          expect(counts.get({ fsPath: main } as Uri)).toHaveLength(1);
          expect(counts.get({ fsPath: other } as Uri)).toHaveLength(1);
          expect(counts.get({ fsPath: page } as Uri)).toEqual([]);
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Changed");
        });

        it("プレースホルダーのない文言は再検証せず、空文字への変更や引用符の解除を区別する", async () => {
          code.set(
            main,
            'messageSource.getMessage("MSG001", new Object[]{name}, locale);',
          );
          const { counts } = await index();
          const save = async (value: string) => {
            const text = "MSG001=" + value + "\n";
            fs.writeFileSync(file, text);
            await onSaveDocCb!(propertiesDoc(text));
          };
          await save("Plain text");
          await save("Quoted '{0}'");
          expect(opened()).toEqual([]);
          expect(counts.get({ fsPath: main } as Uri)).toHaveLength(1);
          await save("");
          expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
          await save("No arguments");
          expect(counts.get({ fsPath: main } as Uri)).toHaveLength(1);
          await save("Hello {0}");
          expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
          expect(counts.get({ fsPath: page } as Uri)).toHaveLength(1);
        });

        it("文言と同時に編集した Java の検証を先に行い、変更のない Kotlin の診断を維持する", async () => {
          const { keys } = await index();
          jest.useFakeTimers();
          try {
            const edited = 'messageSource.getMessage("MISSING", null, locale);';
            code.set(main, edited);
            onChangeDocCb!({
              document: makeJavaDoc(main, () => edited),
              contentChanges: [{ text: edited }],
            });
            const text = "MSG001=Updated\n";
            fs.writeFileSync(file, text);
            await onSaveDocCb!(propertiesDoc(text));
            expect(opened()).toEqual([main]);
            expect(keys.get({ fsPath: main } as Uri)?.[0].message).toContain(
              "MISSING",
            );
            expect(keys.get({ fsPath: page } as Uri)).toEqual([]);
            validate.mockClear();
            await jest.advanceTimersByTimeAsync(500);
            expect(validate).not.toHaveBeenCalled();
          } finally {
            jest.useRealTimers();
          }
        });

        it("文言保存の後に届いた外部の Java 変更通知で新しい参照を検証する", async () => {
          const { keys } = await index();
          code.set(main, 'messageSource.getMessage("MISSING", null, locale);');
          fs.writeFileSync(file, "MSG001=Updated\n");
          await onSaveDocCb!(propertiesDoc("MSG001=Updated\n"));
          expect(opened()).toEqual([]);
          watcherChangeCb!({ fsPath: main, scheme: "file" });
          await flushMicrotasks(40);
          expect(opened()).toEqual([main]);
          expect(keys.get({ fsPath: main } as Uri)?.[0].message).toContain(
            "MISSING",
          );
        });

        it.each(["java", "kotlin"])(
          "%s の参照変更は同名キーを持つファイルだけ更新し、最後の参照を外すと警告を戻す",
          async (language) => {
            const lower = path.join(directory, "lower.yaml");
            const stable = path.join(directory, "other.yml");
            fs.writeFileSync(file, "MSG001=Message\nNEXT=Next\nKEEP=Keep\n");
            fs.writeFileSync(lower, "NEXT: Fallback\n");
            fs.writeFileSync(stable, "UNRELATED: Other\n");
            await index([file, lower, stable]);
            const previous = unused.get(stable);
            const keep = unused.get(file)![1];
            const write = jest.spyOn(unused, "set");
            const clear = jest.spyOn(unused, "clear");
            const remove = jest.spyOn(unused, "delete");
            try {
              const kotlin = language === "kotlin";
              const source = kotlin ? page : main;
              const initial = code.get(source)!;
              const watcherIndex = createFileSystemWatcher.mock.calls.findIndex(
                ([glob]) =>
                  glob === (kotlin ? "**/*.kt" : JAVA_INCLUDE_PATTERN),
              );
              const event =
                createFileSystemWatcher.mock.results[watcherIndex].value
                  .onDidChange.mock.calls[0][0];
              const update = async (text: string) => {
                code.set(source, text);
                event({ fsPath: source, scheme: "file" });
                await flushMicrotasks(40);
              };
              await update(initial.replace("MSG001", "NEXT"));
              expect(write.mock.calls.map(([path]) => path)).toEqual([file]);
              expect(remove.mock.calls).toEqual([[lower]]);
              expect(unused.get(file)).toEqual([keep]);
              expect(unused.get(file)![0]).toBe(keep);
              expect(unused.has(lower)).toBe(false);

              write.mockClear();
              await update(initial);
              expect(write.mock.calls.map(([path]) => path)).toEqual([
                file,
                lower,
              ]);
              expect(unused.get(file)![0].message).toContain("'NEXT'");
              expect(unused.get(lower)![0].message).toContain("'NEXT'");
              expect(unused.get(stable)).toBe(previous);
              expect(clear).not.toHaveBeenCalled();
            } finally {
              write.mockRestore();
              remove.mockRestore();
              clear.mockRestore();
            }
          },
        );

        it("Kotlin の動的キーの接頭辞を変更しても対象外の警告は再設定しない", async () => {
          const lower = path.join(directory, "lower.yml");
          fs.writeFileSync(file, "OLD.1=Old\nNEW.1=New\n");
          fs.writeFileSync(lower, "KEEP: Stable\n");
          code.set(
            page,
            'fun run(n:Int) = messageSource.getMessage("OLD.$n", null, locale)',
          );
          await index([file, lower]);
          const previous = unused.get(lower);
          expect(unused.get(file)?.map((d) => d.message)).toEqual([
            expect.stringContaining("'NEW.1'"),
          ]);
          const watcherIndex = createFileSystemWatcher.mock.calls.findIndex(
            ([glob]) => glob === "**/*.kt",
          );
          const change =
            createFileSystemWatcher.mock.results[watcherIndex].value.onDidChange
              .mock.calls[0][0];
          for (const text of [
            'fun run(n:Int) = messageSource.getMessage("NEW.$n", null, locale)',
            'fun run(id:Int) = messageSource.getMessage("NEW.$id", null, locale)',
          ]) {
            code.set(page, text);
            change({ fsPath: page, scheme: "file" });
            await flushMicrotasks(40);
            expect(unused.get(file)?.map((d) => d.message)).toEqual([
              expect.stringContaining("'OLD.1'"),
            ]);
            expect(unused.get(lower)).toBe(previous);
          }
        });

        it.each(["properties", "yml", "yaml"])(
          "優先する %s の追加と削除では新規ファイルだけを読み、Java と Kotlin の診断を切り替える",
          async (ext) => {
            const preferred = path.join(directory, "preferred." + ext);
            const fallback = path.join(directory, "fallback.yaml");
            fs.writeFileSync(fallback, "OTHER: Stable\n");
            const { counts } = await index([preferred, file, fallback]);
            const read = jest.spyOn(require("fs"), "readFileSync");
            const filesRead = () =>
              read.mock.calls
                .map(([name]) => name)
                .filter((name) =>
                  [preferred, file, fallback].includes(String(name)),
                );
            try {
              fs.writeFileSync(preferred, "MSG001: Hello {0}\nNEW: New\n");
              await watcher(preferred).onDidCreate.mock.calls[0][0]({
                fsPath: preferred,
              });
              expect(filesRead()).toEqual([preferred]);
              expect(actualUtils.getPropertyValue("MSG001")).toBe("Hello {0}");
              expect(unused.get(preferred)![0].message).toContain("'NEW'");
              expect(opened()).toEqual([main, page]);
              for (const fsPath of [main, page]) {
                expect(counts.get({ fsPath } as Uri)?.[0].message).toContain(
                  "Placeholder count (1)",
                );
              }
              read.mockClear();
              openTextDocument.mockClear();
              fs.unlinkSync(preferred);
              await watcher(preferred).onDidDelete.mock.calls[0][0]({
                fsPath: preferred,
              });
              expect(filesRead()).toEqual([]);
              expect(actualUtils.getPropertyValue("MSG001")).toBe("Message");
              expect(unused.has(preferred)).toBe(false);
              expect(opened()).toEqual([main, page]);
              for (const fsPath of [main, page]) {
                expect(counts.get({ fsPath } as Uri)).toEqual([]);
              }
            } finally {
              read.mockRestore();
            }
          },
        );

        it("再検索で未保存の内容と同時に差し替えたファイルを反映し、編集破棄後はディスクの値に戻す", async () => {
          const yaml = path.join(directory, "labels.yml");
          const added = path.join(directory, "new.properties");
          fs.writeFileSync(yaml, "OTHER: First\n");
          const { counts } = await index([file, yaml, added]);
          mockWorkspace.textDocuments = [
            { ...propertiesDoc("MSG001=Editing {0}\n"), isDirty: true },
          ];
          fs.writeFileSync(yaml + ".tmp", "OTHER: Later\n");
          fs.renameSync(yaml + ".tmp", yaml);
          fs.writeFileSync(added, "EXTRA=Extra\n");
          await watcher(added).onDidCreate.mock.calls[0][0]({ fsPath: added });
          expect(actualUtils.getPropertyValue("OTHER")).toBe("Later");
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Editing {0}");
          expect(counts.get({ fsPath: main } as Uri)).toHaveLength(1);
          mockWorkspace.textDocuments = [];
          fs.unlinkSync(added);
          await watcher(added).onDidDelete.mock.calls[0][0]({ fsPath: added });
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Message");
          expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
        });

        it("警告付きの定義ファイルを削除しても別のファイルの未使用警告を保持する", async () => {
          const yaml = path.join(directory, "archive.yaml");
          fs.writeFileSync(file, "MSG001=Message\nKEEP=Keep\n");
          fs.writeFileSync(yaml, "OLD: Previous\n");
          await index([file, yaml]);
          const previous = unused.get(file);
          expect(unused.get(yaml)![0].message).toContain("'OLD'");
          fs.unlinkSync(yaml);
          await watcher(yaml).onDidDelete.mock.calls[0][0]({ fsPath: yaml });
          expect(unused.has(yaml)).toBe(false);
          expect(unused.get(file)).toBe(previous);
          expect(unused.get(file)![0].message).toContain("'KEEP'");
        });

        it.each(["properties", "yml", "yaml"])(
          "%s の保存と監視通知が前後しても同じ版は一度だけ読み、同じ長さの外部更新を反映する",
          async (ext) => {
            const target = path.join(directory, "labels." + ext);
            fs.writeFileSync(target, "MSG001: First\n");
            const { counts } = await index([target]);
            const change = watcher(target).onDidChange.mock.calls[0][0];
            const read = jest.spyOn(require("fs"), "readFileSync");
            const reads = () =>
              read.mock.calls.filter(([name]) => name === target).length;
            try {
              const saved = propertiesDoc("MSG001: Hello {0}\n", target);
              fs.writeFileSync(target, saved.getText());
              await onSaveDocCb!(saved);
              await change(saved.uri);
              expect(reads()).toBe(1);
              expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(1);
              expect(counts.get({ fsPath: page } as Uri)).toHaveLength(1);

              const updated = propertiesDoc("MSG001: Hello all\n", target);
              const temp = target + ".tmp";
              fs.writeFileSync(temp, updated.getText());
              fs.renameSync(temp, target);
              await change(updated.uri);
              await onSaveDocCb!(updated);
              expect(reads()).toBe(2);
              expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(2);
              expect(actualUtils.getPropertyValue("MSG001")).toBe("Hello all");
              expect(counts.get({ fsPath: page } as Uri)).toEqual([]);
              expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
            } finally {
              read.mockRestore();
            }
          },
        );

        it("同時に届いた監視通知から読込済みの保存分だけを除き、別ファイルの変更を反映する", async () => {
          const yaml = path.join(directory, "labels.yml");
          fs.writeFileSync(yaml, "OTHER: Old\n");
          await index([file, yaml]);
          const saved = propertiesDoc("MSG001=Saved {0}\n");
          fs.writeFileSync(file, saved.getText());
          await onSaveDocCb!(saved);
          openTextDocument.mockClear();
          fs.writeFileSync(yaml, "OTHER: Updated {0}\n");
          const read = jest.spyOn(require("fs"), "readFileSync");
          try {
            await Promise.all([
              watcher(file).onDidChange.mock.calls[0][0](saved.uri),
              watcher(yaml).onDidChange.mock.calls[0][0]({ fsPath: yaml }),
            ]);
            expect(
              read.mock.calls.filter(([name]) => name === file),
            ).toHaveLength(0);
            expect(
              read.mock.calls.filter(([name]) => name === yaml),
            ).toHaveLength(1);
            expect(actualUtils.getPropertyValue("OTHER")).toBe("Updated {0}");
            expect(opened()).toEqual([other]);
          } finally {
            read.mockRestore();
          }
        });

        it("一括検証は推論後の再検証まで設定を共有し、開始・未定義キー・完了だけを記録する", async () => {
          fs.writeFileSync(file, "MSG001=Message\nAUDIT001=Start\n");
          code.set(
            main,
            'class A { void f(Audit audit){ audit.write("AUDIT001"); } }',
          );
          code.set(
            other,
            'class B { void f(Audit log){ log.write("AUDIT999"); } }',
          );
          const { keys } = await index();
          getConfiguration.mockClear();
          validate.mockClear();
          const log = jest.mocked(outputChannel.appendLine);
          log.mockClear();

          await getCommandHandler(command)();

          expect(getConfiguration).toHaveBeenCalledTimes(1);
          expect(opened()).toEqual([main, other, page]);
          expect(
            validate.mock.calls.filter(([doc]) => doc.uri.fsPath === other),
          ).toHaveLength(2);
          expect(keys.get({ fsPath: other } as Uri)).toMatchObject([
            { message: expect.stringContaining("AUDIT999") },
          ]);
          expect(keys.get({ fsPath: page } as Uri)).toEqual([]);
          expect(log.mock.calls.map(([message]) => message)).toEqual([
            expect.stringContaining("Starting full project validation"),
            expect.stringContaining("Undefined key detected: AUDIT999"),
            expect.stringContaining("Validation completed: 3 updated"),
          ]);
        });

        it("一括検証は通知前の YAML の変更だけを読み込み、編集中の properties は保持する", async () => {
          const yaml = path.join(directory, "labels.yaml");
          fs.writeFileSync(yaml, "OTHER: Text\n");
          const { counts } = await index([file, yaml]);
          const draft = propertiesDoc("MSG001=Preview {0}\n");
          onChangeDocCb!({
            document: draft,
            contentChanges: [{ text: draft.getText() }],
          });
          fs.writeFileSync(yaml, "OTHER: Text {0} {1}\n");
          await getCommandHandler(command)();
          expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(1);
          expect(utils.loadPropertyDefinitions).toHaveBeenCalledWith(
            expect.any(Array),
            expect.anything(),
            expect.objectContaining({ paths: new Set([yaml]) }),
          );
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Preview {0}");
          expect(counts.get({ fsPath: main } as Uri)?.[0].message).toContain(
            "Placeholder count (1)",
          );
          expect(counts.get({ fsPath: other } as Uri)?.[0].message).toContain(
            "Placeholder count (2)",
          );
          await watcher(yaml).onDidChange.mock.calls[0][0]({ fsPath: yaml });
          await getCommandHandler(command)();
          expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(1);
        });

        it("次の一括検証で選択ファイルを取得し直し、Java と Kotlin の診断を更新する", async () => {
          const yaml = path.join(directory, "new.yaml");
          fs.writeFileSync(yaml, "OTHER: Other\n");
          const { keys } = await index([file, yaml]);
          expect(keys.get({ fsPath: main } as Uri)).toEqual([]);
          getConfiguration.mockReturnValue({
            get: (name: string, fallback: unknown) =>
              name === "propertyFileGlobs" ? ["new.yaml"] : fallback,
          });

          await getCommandHandler(command)();

          expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(1);
          for (const fsPath of [main, page]) {
            expect(keys.get({ fsPath } as Uri)).toMatchObject([
              { message: expect.stringContaining("MSG001") },
            ]);
          }
          expect(keys.get({ fsPath: other } as Uri)).toEqual([]);
        });

        it.each(["properties", "yml", "yaml"])(
          "%s の保存と複数の監視通知で参照元の Java と Kotlin だけを一度ずつ再検証する",
          async (ext) => {
            const target = path.join(directory, "labels." + ext);
            const first = "MSG001: Hello\n";
            const next = "MSG001: Hello {0}\n";
            fs.writeFileSync(target, first);
            fs.writeFileSync(file, "OTHER=Other\n");
            const { counts } = await index([target, file]);
            const change = watcher(target).onDidChange.mock.calls[0][0];
            const doc = propertiesDoc(next, target);
            fs.writeFileSync(target, next);
            const saved = onSaveDocCb!(doc);
            await Promise.all([saved, change(doc.uri), change(doc.uri)]);
            expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(1);
            expect(findFiles).not.toHaveBeenCalled();
            expect(opened()).toEqual([main, page]);
            for (const fsPath of [main, page]) {
              expect(counts.get({ fsPath } as Uri)).toMatchObject([
                { message: expect.stringContaining("Placeholder count (1)") },
              ]);
            }
            await change(doc.uri);
            expect(opened()).toEqual([main, page]);

            openTextDocument.mockClear();
            fs.writeFileSync(target, first);
            await change(doc.uri);
            expect(opened()).toEqual([main, page]);
            expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
            expect(counts.get({ fsPath: page } as Uri)).toEqual([]);
          },
        );

        it("選択外の properties と YAML を保存しても検索や検証をしない", async () => {
          await index();
          for (const name of ["app.properties", "app.yml", "app.yaml"]) {
            await onSaveDocCb!(
              propertiesDoc("a: b", path.join(directory, name)),
            );
          }
          expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
          expect(findFiles).not.toHaveBeenCalled();
          expect(opened()).toEqual([]);
        });

        it("コメントと重複の変更では警告位置を更新し、未参照のキー追加でもソースを開かない", async () => {
          fs.writeFileSync(file, "MSG001=Message\nOLD=Old\n");
          await index();
          const text = "# note\nMSG001=Message\nOLD=Old\nOLD=Old\n";
          fs.writeFileSync(file, text);
          await onSaveDocCb!(propertiesDoc(text));
          expect(warnings.get(file)?.[0].range.start.line).toBe(3);
          expect(unused.get(file)?.[0].range.start.line).toBe(3);

          const clean = "# note\nMSG001=Message\nOLD=Old\nNEW=New\n";
          fs.writeFileSync(file, clean);
          await onSaveDocCb!(propertiesDoc(clean));
          expect(warnings.has(file)).toBe(false);
          expect(unused.get(file)?.map((d) => d.range.start.line)).toEqual([
            2, 3,
          ]);
          expect(opened()).toEqual([]);
        });

        it("未使用警告が無効でも定義の削除と再追加で未定義警告を更新する", async () => {
          const { keys } = await index([file], false);
          const doc = propertiesDoc("");
          fs.writeFileSync(file, "");
          await onSaveDocCb!(doc);
          expect(opened()).toEqual([main, page]);
          for (const fsPath of [main, page]) {
            expect(keys.get({ fsPath } as Uri)).toMatchObject([
              {
                message: expect.stringContaining(
                  "Undefined message key: 'MSG001'",
                ),
              },
            ]);
          }
          fs.writeFileSync(file, "MSG001=\n");
          await onSaveDocCb!(propertiesDoc("MSG001=\n"));
          expect(opened()).toEqual([main, page, main, page]);
          expect(keys.get({ fsPath: main } as Uri)).toEqual([]);
          expect(keys.get({ fsPath: page } as Uri)).toEqual([]);
          expect(unused.size).toBe(0);
        });

        it("最後の定義ファイルの削除と再作成でも無関係なソースは開かない", async () => {
          const { keys } = await index();
          const events = watcher(file);
          fs.unlinkSync(file);
          await events.onDidDelete.mock.calls[0][0]({ fsPath: file });
          expect(opened()).toEqual([main, page]);
          expect(keys.get({ fsPath: page } as Uri)).toHaveLength(1);
          openTextDocument.mockClear();
          fs.writeFileSync(file, "MSG001=Restored\n");
          await events.onDidCreate.mock.calls[0][0]({ fsPath: file });
          expect(opened()).toEqual([main, page]);
          expect(keys.get({ fsPath: page } as Uri)).toEqual([]);
        });

        it("定義の追加で独自メソッドの推論が変わる別ファイルの警告も更新する", async () => {
          code.set(
            main,
            'class A { void f(Audit audit){ audit.write("AUDIT001"); } }',
          );
          code.set(
            other,
            'class B { void f(Audit log){ log.write("AUDIT999"); } }',
          );
          const { keys } = await index();
          expect(keys.get({ fsPath: other } as Uri)).toEqual([]);
          const text = "MSG001=Message\nAUDIT001=Start\n";
          fs.writeFileSync(file, text);
          await onSaveDocCb!(propertiesDoc(text));
          expect(opened().sort()).toEqual([main, other].sort());
          expect(keys.get({ fsPath: other } as Uri)).toMatchObject([
            { message: expect.stringContaining("AUDIT999") },
          ]);
          openTextDocument.mockClear();
          fs.writeFileSync(file, "MSG001=Message\n");
          await onSaveDocCb!(propertiesDoc("MSG001=Message\n"));
          expect(opened().sort()).toEqual([main, other].sort());
          expect(keys.get({ fsPath: other } as Uri)).toEqual([]);
        });

        it("優先順位の低い定義は保存しても再検証せず、上位の削除時に最新値へ切り替える", async () => {
          const lower = path.join(directory, "fallback.yml");
          fs.writeFileSync(lower, "MSG001: Previous\n");
          const { counts } = await index([file, lower]);
          fs.writeFileSync(lower, "MSG001: 'Fallback {0}'\n");
          await watcher(lower).onDidChange.mock.calls[0][0]({ fsPath: lower });
          expect(opened()).toEqual([]);
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Message");
          fs.writeFileSync(file, "# fallback\n");
          await onSaveDocCb!(propertiesDoc("# fallback\n"));
          expect(opened()).toEqual([main, page]);
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Fallback {0}");
          expect(counts.get({ fsPath: main } as Uri)).toHaveLength(1);
        });

        it("編集中のプレビューと保存前の診断を区別し、変更の破棄でも診断を戻す", async () => {
          const { counts } = await index();
          const edit = propertiesDoc("MSG001=Message {0}\n");
          onChangeDocCb!({
            document: edit,
            contentChanges: [{ text: edit.getText() }],
          });
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Message {0}");
          fs.writeFileSync(file, edit.getText());
          await onSaveDocCb!(edit);
          expect(opened()).toEqual([main, page]);
          const draft = propertiesDoc("MSG001=Draft\n");
          onChangeDocCb!({
            document: draft,
            contentChanges: [{ text: draft.getText() }],
          });
          await getCommandHandler(command)();
          expect(counts.get({ fsPath: page } as Uri)).toEqual([]);
          await onCloseDocCb!(draft);
          expect(counts.get({ fsPath: page } as Uri)).toHaveLength(1);
        });

        it("YAML の構文エラーの発生と解消では他のキーの未定義判定も更新する", async () => {
          const yaml = path.join(directory, "empty.yaml");
          fs.writeFileSync(yaml, "# empty\n");
          const { keys } = await index([file, yaml]);
          const uri = { fsPath: other } as Uri;
          const warnings = keys.get(uri);
          expect(warnings).toMatchObject([
            {
              message: expect.stringContaining(
                "Undefined message key: 'OTHER'",
              ),
            },
          ]);
          for (const text of ["broken: [", "# fixed\n"]) {
            fs.writeFileSync(yaml, text);
            await onSaveDocCb!(propertiesDoc(text, yaml));
            expect(opened()).toEqual([]);
            expect(keys.get(uri)).toEqual(text === "broken: [" ? [] : warnings);
            expect(actualUtils.hasInvalidMessageFile).toBe(
              text === "broken: [",
            );
            openTextDocument.mockClear();
          }
        });

        it("構文エラー中に追加した参照を復旧時に反映し、修正済みの警告は復活させない", async () => {
          const yaml = path.join(directory, "more.yml");
          fs.writeFileSync(yaml, "# empty\n");
          const { keys } = await index([file, yaml]);
          const save = async (text: string) => {
            fs.writeFileSync(yaml, text);
            await onSaveDocCb!(propertiesDoc(text, yaml));
          };
          await save("broken: [");
          code.set(other, 'messageSource.getMessage("MSG001", null, locale);');
          code.set(
            page,
            'fun run() = messageSource.getMessage("NEW", null, locale)',
          );
          await getCommandHandler(command)();
          expect(keys.get({ fsPath: page } as Uri)).toEqual([]);
          openTextDocument.mockClear();
          await save("# fixed\n");
          expect(opened()).toEqual([]);
          expect(keys.get({ fsPath: other } as Uri)).toEqual([]);
          expect(keys.get({ fsPath: page } as Uri)).toMatchObject([
            {
              message: expect.stringContaining("Undefined message key: 'NEW'"),
            },
          ]);
        });

        it("YAML 修復時に編集待ちの Java だけを確認し、修正前の未定義警告を戻さない", async () => {
          const yaml = path.join(directory, "broken.yml");
          fs.writeFileSync(yaml, "broken: [");
          const { keys } = await index([file, yaml]);
          jest.useFakeTimers();
          const text = 'messageSource.getMessage("MSG001", null, locale);';
          code.set(other, text);
          onChangeDocCb!({
            document: makeJavaDoc(other, () => text),
            contentChanges: [{ text }],
          });
          fs.writeFileSync(yaml, "# fixed\n");
          await onSaveDocCb!(propertiesDoc("# fixed\n", yaml));
          expect(opened()).toEqual([other]);
          expect(keys.get({ fsPath: other } as Uri)).toEqual([]);
          await jest.advanceTimersByTimeAsync(500);
          expect(opened()).toEqual([other]);
        });

        it("複数のYAMLが壊れても最後の修復まで未定義警告を抑制し、変更した定義の参照元だけを開く", async () => {
          const a = path.join(directory, "a.yaml");
          const b = path.join(directory, "b.yml");
          fs.writeFileSync(a, "broken: [");
          fs.writeFileSync(b, "broken: [");
          const { keys, counts } = await index([a, b, file]);
          const uri = { fsPath: other } as Uri;
          expect(keys.get(uri)).toEqual([]);
          fs.writeFileSync(a, "MSG001: Updated {0}\n");
          await watcher(a).onDidChange.mock.calls[0][0]({ fsPath: a });
          expect(opened()).toEqual([main, page]);
          expect(counts.get({ fsPath: page } as Uri)).toHaveLength(1);
          expect(keys.get(uri)).toEqual([]);
          openTextDocument.mockClear();
          fs.writeFileSync(b, "OTHER: Now defined\n");
          await watcher(b).onDidChange.mock.calls[0][0]({ fsPath: b });
          expect(opened()).toEqual([other]);
          expect(keys.get(uri)).toEqual([]);
          expect(counts.get({ fsPath: page } as Uri)).toHaveLength(1);
        });

        function editLine(
          doc: ReturnType<typeof propertiesDoc>,
          line: number,
          at: number,
          text: string,
        ) {
          const document = {
            ...doc,
            lineAt: () => ({ text: doc.getText().split("\n")[line] }),
          };
          const start = { line, character: at };
          const change = { text, range: { start, end: start } };
          onChangeDocCb!({ document, contentChanges: [change] });
        }

        it("properties の値を編集して破棄したときも、編集中と保存済みの末尾空白を保持する", async () => {
          fs.writeFileSync(file, "MSG001=Message  \n");
          await index();
          const draft = propertiesDoc("MSG001=Message  \\ \n");
          editLine(draft, 0, 16, "\\ ");
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Message   ");
          await onCloseDocCb!(draft);
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Message  ");
          expect(opened()).toEqual([]);
          expect(findFiles).not.toHaveBeenCalled();
        });

        it("値だけの連続入力は変更行だけを読み、未使用警告の再生成も全体検索もしない", async () => {
          const text = "MSG001=Message\nUNUSED=Initial\n";
          fs.writeFileSync(file, text);
          await index();
          const previous = unused.get(file);
          expect(previous).toHaveLength(1);
          let value = "Initial";
          const doc = {
            ...propertiesDoc(text),
            lineAt: jest.fn(() => ({ text: "UNUSED=" + value })),
            getText: jest.fn(() => "MSG001=Message\nUNUSED=" + value + "\n"),
          };
          for (const char of "abc") {
            value += char;
            const start = { line: 1, character: 7 + value.length - 1 };
            const change = { text: char, range: { start, end: start } };
            onChangeDocCb!({ document: doc, contentChanges: [change] });
            expect(actualUtils.getPropertyValue("UNUSED")).toBe(value);
          }
          expect(doc.getText).not.toHaveBeenCalled();
          expect(doc.lineAt).toHaveBeenCalledTimes(3);
          expect(unused.get(file)).toBe(previous);
          expect(findFiles).not.toHaveBeenCalled();
          expect(opened()).toEqual([]);
          await onCloseDocCb!(doc);
          expect(actualUtils.getPropertyValue("UNUSED")).toBe("Initial");
        });

        it("キー名の連続編集をまとめ、変わらない未使用警告は再利用する", async () => {
          fs.writeFileSync(file, "OLD=Message\nSTABLE=Stable\n");
          await index();
          const previous = unused.get(file)![1];
          jest.useFakeTimers();
          const draft = propertiesDoc("OLD1=Message\nSTABLE=Stable\n");
          const edited = propertiesDoc("OLD12=Message\nSTABLE=Stable\n");
          const readDraft = jest.spyOn(draft, "getText");
          const read = jest.spyOn(edited, "getText");
          editLine(draft, 0, 3, "1");
          readDraft.mockClear();
          jest.advanceTimersByTime(100);
          editLine(edited, 0, 4, "2");
          jest.advanceTimersByTime(100);
          expect(read).not.toHaveBeenCalled();
          jest.advanceTimersByTime(50);
          expect(readDraft).not.toHaveBeenCalled();
          expect(read).toHaveBeenCalledTimes(1);
          expect(actualUtils.getPropertyValue("OLD")).toBeUndefined();
          expect(actualUtils.getPropertyValue("OLD12")).toBe("Message");
          expect(unused.get(file)![0].message).toContain("OLD12");
          expect(unused.get(file)![1]).toBe(previous);
        });

        it("編集の待機中に保存または破棄した場合は古いタイマーで上書きしない", async () => {
          await index();
          jest.useFakeTimers();
          const saved = propertiesDoc("MSG002=New\n");
          editLine(saved, 0, 0, "MSG002");
          fs.writeFileSync(file, saved.getText());
          await onSaveDocCb!(saved);
          const discarded = propertiesDoc("MSG003=Draft\n");
          editLine(discarded, 0, 0, "MSG003");
          await onCloseDocCb!(discarded);
          jest.advanceTimersByTime(600);
          expect(actualUtils.getPropertyValue("MSG002")).toBe("New");
          expect(actualUtils.getPropertyValue("MSG003")).toBeUndefined();
          expect(opened()).toEqual([main, page]);
        });

        it("編集中にファイルを削除しても保留された編集で定義を復活させない", async () => {
          await index();
          jest.useFakeTimers();
          editLine(propertiesDoc("NEW=New\n"), 0, 0, "NEW");
          fs.unlinkSync(file);
          await watcher(file).onDidDelete.mock.calls[0][0]({ fsPath: file });
          jest.advanceTimersByTime(500);
          expect(actualUtils.isMessageFile({ fsPath: file } as Uri)).toBe(
            false,
          );
          expect(actualUtils.getAllPropertyKeys()).toEqual([]);
          expect(unused.has(file)).toBe(false);
        });

        it("改行と継続行の変更ではキーの有効範囲も再計算する", async () => {
          fs.writeFileSync(file, "FIRST=One\nNEXT=Two\n");
          await index();
          jest.useFakeTimers();
          editLine(propertiesDoc("FIRST=One\\\nNEXT=Two\n"), 0, 9, "\\");
          jest.advanceTimersByTime(150);
          expect(actualUtils.getPropertyValue("FIRST")).toBe("OneNEXT=Two");
          expect(actualUtils.getPropertyValue("NEXT")).toBeUndefined();
          editLine(
            propertiesDoc("FIRST=One\\\n  More\nNEXT=Two\n"),
            1,
            0,
            "  More\n",
          );
          jest.advanceTimersByTime(150);
          expect(actualUtils.getPropertyValue("FIRST")).toBe("OneMore");
          expect(unused.get(file)?.map((d) => d.range.start.line)).toEqual([
            0, 2,
          ]);
          editLine(propertiesDoc("FIRST=One\n  More\nNEXT=Two\n"), 0, 9, "");
          jest.advanceTimersByTime(150);
          expect(actualUtils.getPropertyValue("FIRST")).toBe("One");
          expect(actualUtils.getPropertyValue("More")).toBe("");
        });

        it("下位のファイルを編集しても上位の値を保ち、同じファイル内では最後の定義を使う", async () => {
          const fallback = path.join(directory, "second.properties");
          fs.writeFileSync(fallback, "MSG001=Lower\nCODE=Old\nCODE=New\n");
          await index([file, fallback]);
          jest.useFakeTimers();
          const text = "MSG001=Lower2\nCODE=Old\nCODE=New\n";
          editLine(propertiesDoc(text, fallback), 0, 12, "2");
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Message");
          const last = text.replace("New", "New\\u0021");
          editLine(propertiesDoc(last, fallback), 2, 8, "\\u0021");
          expect(actualUtils.getPropertyValue("CODE")).toBe("New!");
          editLine(
            propertiesDoc(last.replace("Old", "Older"), fallback),
            1,
            8,
            "er",
          );
          jest.advanceTimersByTime(150);
          expect(actualUtils.getPropertyValue("CODE")).toBe("New!");
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Message");
        });

        it.each(["properties", "yml", "yaml"])(
          "F12 は %s の未保存の移動・破棄・外部変更を Java と Kotlin に反映し検索を繰り返さない",
          async (ext) => {
            const providers = jest.requireMock("../src/DefinitionProvider");
            const api = jest.requireMock("vscode");
            const original = providers.PropertiesDefinitionProvider;
            providers.PropertiesDefinitionProvider = jest.requireActual(
              "../src/DefinitionProvider",
            ).PropertiesDefinitionProvider;
            api.Location = class {
              constructor(
                public uri: Uri,
                public range: Range,
              ) {}
            };
            try {
              const target = path.join(directory, "labels." + ext);
              const initial = "MSG001: Initial\n";
              fs.writeFileSync(target, initial);
              await index([target]);
              const provider = registerDefinitionProvider.mock.calls[0][1];
              const jump = (
                fsPath: string,
                offset = code.get(fsPath)!.indexOf("MSG001"),
              ) =>
                provider.provideDefinition(
                  {
                    uri: { fsPath },
                    getText: () => code.get(fsPath),
                    offsetAt: (pos: Position) => pos.character,
                  },
                  { line: 0, character: offset },
                );
              expect((await jump(main)).range.start.line).toBe(0);
              expect(await jump(main, 0)).toBeNull();
              expect((await jump(page)).range.start.line).toBe(0);
              expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
              jest.useFakeTimers();
              const edited = propertiesDoc(
                "# header\nMSG001: Pending\n",
                target,
              );
              editLine(edited, 0, 0, "# header\n");
              expect((await jump(page)).range.start.line).toBe(1);
              expect(actualUtils.getPropertyValue("MSG001")).toBe("Pending");
              expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
              await onCloseDocCb!(edited);
              expect((await jump(main)).range.start.line).toBe(0);
              fs.writeFileSync(target, "# external\n# lines\n" + initial);
              const refresh = watcher(target).onDidChange.mock.calls[0][0]({
                fsPath: target,
              });
              expect((await jump(main)).range.start.line).toBe(2);
              await refresh;
              jest.advanceTimersByTime(500);
              expect((await jump(page)).range.start.line).toBe(2);
              expect(findFiles).not.toHaveBeenCalled();
              expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(2);
            } finally {
              providers.PropertiesDefinitionProvider = original;
              delete api.Location;
            }
          },
        );

        it("続けて変更された複数ファイルをまとめて読み、更新中に変わった Java の参照も追跡する", async () => {
          const second = path.join(directory, "more.yml");
          fs.writeFileSync(file, "MSG001=Message {0}\n");
          fs.writeFileSync(second, "OTHER: Initial {0}\n");
          await index([file, second]);
          code.set(
            main,
            'class Service { void run(){ notice.show("OTHER"); } }',
          );
          fs.writeFileSync(file, "MSG001=Changed\n");
          fs.writeFileSync(second, "OTHER: Updated\n");
          await Promise.all([
            onSaveDocCb!(propertiesDoc("MSG001=Changed\n")),
            watcher(second).onDidChange.mock.calls[0][0]({ fsPath: second }),
          ]);
          expect(actualUtils.getPropertyValue("MSG001")).toBe("Changed");
          expect(actualUtils.getPropertyValue("OTHER")).toBe("Updated");
          expect(opened().sort()).toEqual([main, page, other].sort());
          openTextDocument.mockClear();
          fs.writeFileSync(file, "MSG001=Again {0}\n");
          await onSaveDocCb!(propertiesDoc("MSG001=Again {0}\n"));
          expect(opened()).toEqual([page]);
        });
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

        it.each([
          ["order:\n  sent: Sent\norder:\n  new: New", "order", 0, 2, 0, 5],
          [
            "order:\n  status: Ready\n  status: true",
            "order.status",
            1,
            2,
            2,
            8,
          ],
          ["sent: false\nsent: Sent", "sent", 0, 1, 0, 4],
          ["order:\n  id: 1\n  id: [2]", "order.id", 1, 2, 2, 4],
          ['order:\n  sent: Yes\n"order": false', "order", 0, 2, 0, 7],
          ["order: {sent: Sent, sent: false}", "order.sent", 0, 0, 20, 24],
        ] as const)(
          "YAML の親キーや非文字列の重複を正しい位置に一度だけ警告する（%s）",
          async (text, key, first, line, start, end) => {
            fs.writeFileSync(yaml, text);
            await activate(context);
            expect(warnings.get(yaml)).toMatchObject([
              {
                code: "duplicatePropertyKey",
                message: expect.stringContaining(
                  "'" + key + "'. First defined on line " + (first + 1) + ".",
                ),
                range: {
                  start: { line, character: start },
                  end: { line, character: end },
                },
              },
            ]);
          },
        );

        it("同じ親の重複と展開後の重複を区別し、修正後は別の親の同名キーを許可する", async () => {
          fs.writeFileSync(
            yaml,
            "order:\n  sent: First\norder:\n  sent: Next\n  sent: Last",
          );
          await activate(context);
          expect(warnings.get(yaml)?.map((d) => d.range.start.line)).toEqual([
            2, 3, 4,
          ]);
          expect(actualUtils.getPropertyValue("order.sent")).toBe("Last");
          fs.writeFileSync(yaml, "order:\n  sent: First\nmail:\n  sent: Next");
          await onSaveDocCb!({
            uri: { fsPath: yaml, scheme: "file" },
            languageId: "yaml",
          });
          expect(warnings.has(yaml)).toBe(false);
        });

        describe("補完したキーの参照", () => {
          const api = jest.requireMock("vscode");
          const { MessageKeyCompletionProvider } = jest.requireActual(
            "../src/CompletionProvider",
          );
          const { PropertiesHoverProvider } = jest.requireActual(
            "../src/HoverProvider",
          );
          const { PropertiesDefinitionProvider } = jest.requireActual(
            "../src/DefinitionProvider",
          );
          beforeEach(() => {
            api.CompletionItemKind = { Value: 1 };
            api.CompletionItem = class {
              constructor(public label: string) {}
            };
            api.Location = class {
              constructor(
                public uri: Uri,
                public range: Range,
              ) {}
            };
          });
          afterEach(() => {
            delete api.CompletionItem;
            delete api.CompletionItemKind;
            delete api.Location;
          });

          it.each(["java", "kt"])(
            "%s で YAML と properties を併用しても補完とホバーに properties の前後の空白を残す",
            async (ext) => {
              fs.writeFileSync(yaml, "OTHER: Other");
              fs.writeFileSync(file, "MSG001=　注文しました\\ \n");
              await activate(context);
              const text = 'messageSource.getMessage("MSG001", null, locale)';
              const document = {
                uri: { fsPath: "/src/App." + ext, scheme: "file" },
                getText: () => text,
                lineAt: () => ({ text }),
                offsetAt: (p: Position) => p.character,
              };
              const pos = new api.Position(0, text.indexOf("MSG001") + 3);
              const items =
                await new MessageKeyCompletionProvider().provideCompletionItems(
                  document,
                  pos,
                );
              const hover = await new PropertiesHoverProvider().provideHover(
                document,
                pos,
              );
              expect(items).toMatchObject([
                {
                  label: "MSG001 - 　注文しました ",
                  documentation: { value: "**MSG001**\n\n　注文しました " },
                },
              ]);
              expect(hover).toMatchObject({
                contents: [{ value: "　注文しました " }],
              });
            },
          );

          it.each([
            ["kt", '"""', "path\\$price", "path\\$" + "{'$'}price"],
            ["kt", '"""', 'item"user', "item$" + "{'\\\"'}user"],
            ["kt", '"""', "one\nline", "one$" + "{'\\n'}line"],
            ["kt", '"', "page\fbreak", "page\\u000cbreak"],
            ["java", '"', 'item"user', 'item\\"user'],
            ["kt", '"', 'item"user', 'item\\"user'],
            ["java", '"', "err\\path", "err\\\\path"],
            ["kt", '"', "err\\path", "err\\\\path"],
            ["kt", '"', "price.$amount", "price.\\$amount"],
            ["kt", '"""', "price.$amount", "price.$" + "{'$'}amount"],
            ["kt", '"""', "err\\path", "err\\path"],
            ["java", '"', "price.$amount", "price.$amount"],
          ])(
            "%s の %s 内で %s を安全に挿入し、ホバーと F12 から元の定義に戻れる",
            async (ext, quote, key, expected) => {
              fs.writeFileSync(yaml, JSON.stringify(key) + ": Found");
              await activate(context);
              const prefix = "messageSource.getMessage(" + quote;
              const suffix = quote + ", null, locale)";
              let text = prefix + suffix;
              const document = {
                uri: { fsPath: "/src/App." + ext, scheme: "file" },
                getText: () => text,
                lineAt: () => ({ text }),
                offsetAt: (p: Position) => p.character,
              };
              const pos = new api.Position(0, prefix.length);
              const items =
                await new MessageKeyCompletionProvider().provideCompletionItems(
                  document,
                  pos,
                );
              const choice = items.find(
                (item: { label: string }) => item.label === key + " - Found",
              );
              expect(choice.insertText).toBe(expected);
              text = prefix + choice.insertText + suffix;
              expect(
                await new PropertiesHoverProvider().provideHover(document, pos),
              ).toMatchObject({ contents: [{ value: "Found" }] });
              const location =
                await new PropertiesDefinitionProvider().provideDefinition(
                  document,
                  pos,
                );
              expect(location).toMatchObject({
                uri: { fsPath: yaml },
                range: { start: { line: 0, character: 0 } },
              });
            },
          );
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
