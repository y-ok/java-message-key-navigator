import { strict as assert } from "assert";

const showWarningMessage = jest.fn();
const showInformationMessage = jest.fn();
const showQuickPick = jest.fn();
const openTextDocument = jest.fn();
const createDiagnosticCollection = jest.fn();
const registerHoverProvider = jest.fn();
const registerDefinitionProvider = jest.fn();
const registerCodeActionsProvider = jest.fn();
const registerCompletionItemProvider = jest.fn();
const registerCommand = jest.fn();
const findFiles = jest.fn();

const mockWindow: any = {
  showWarningMessage,
  showInformationMessage,
  showQuickPick,
  activeTextEditor: undefined,
  onDidChangeActiveTextEditor: jest.fn(() => ({ dispose: jest.fn() })),
};
const mockWorkspace: any = {
  getConfiguration: jest.fn(),
  findFiles,
  asRelativePath: (uri: { fsPath: string }) => uri.fsPath,
  openTextDocument,
  onDidOpenTextDocument: jest.fn(() => ({ dispose: jest.fn() })),
  onDidChangeTextDocument: jest.fn(() => ({ dispose: jest.fn() })),
  onDidSaveTextDocument: jest.fn(() => ({ dispose: jest.fn() })),
  onDidCloseTextDocument: jest.fn(),
  onDidChangeConfiguration: jest.fn(),
  createFileSystemWatcher: jest.fn(),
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
};
jest.mock("vscode", () => ({
  __esModule: true,
  window: mockWindow,
  workspace: mockWorkspace,
  languages: mockLanguages,
  commands: mockCommands,
  Uri: { file: (p: string) => ({ fsPath: p }) },
  CodeActionKind: {
    QuickFix: "quickfix",
  },
  Position: jest.fn().mockImplementation((line: number, character: number) => ({
    line,
    character,
  })),
  Selection: jest
    .fn()
    .mockImplementation((start: any, end: any) => ({ start, end })),
  Range: jest
    .fn()
    .mockImplementation((start: any, end: any) => ({ start, end })),
}));

jest.mock("../../src/workspace/outputChannel", () => ({
  __esModule: true,
  initializeOutputChannel: jest.fn(),
  outputChannel: { appendLine: jest.fn(), clear: jest.fn() },
}));
jest.mock("../../src/workspace/catalog");
jest.mock("../../src/validation/keyDiagnostics");
jest.mock("../../src/validation/placeholderDiagnostics");
jest.mock("../../src/editor/MessageKeyCompletionProvider");
jest.mock("../../src/editor/PropertiesQuickFixProvider");
jest.mock("../../src/editor/PropertiesHoverProvider");
jest.mock("../../src/editor/PropertiesDefinitionProvider");

import * as PropertyValidator from "../../src/validation/keyDiagnostics";
import * as diagnostic from "../../src/validation/placeholderDiagnostics";
import { activate } from "../../src/extension";
import * as utils from "../../src/workspace/catalog";

describe("activate", () => {
  let context: any;
  beforeEach(() => {
    jest.resetAllMocks();
    context = { subscriptions: [] };
    mockWindow.activeTextEditor = undefined;
    showQuickPick.mockResolvedValue(undefined);
    createDiagnosticCollection.mockImplementation(() => ({
      clear: jest.fn(),
      set: jest.fn(),
      delete: jest.fn(),
      dispose: jest.fn(),
    }));
    mockWorkspace.createFileSystemWatcher.mockImplementation(() => ({
      onDidCreate: jest.fn(),
      onDidChange: jest.fn(),
      onDidDelete: jest.fn(),
      dispose: jest.fn(),
    }));
    mockWorkspace.getConfiguration.mockReturnValue({
      get: jest.fn().mockReturnValue(["messages.properties"]),
    });
    (utils.loadPropertyDefinitions as jest.Mock).mockResolvedValue(new Map());
    (utils.isExcludedFile as jest.Mock).mockReturnValue(false);
    (PropertyValidator.validateProperties as jest.Mock).mockResolvedValue(
      undefined,
    );
    (diagnostic.validatePlaceholders as jest.Mock).mockResolvedValue(undefined);
  });

  it("キー追加の候補も一括検索し、重複した指定を除いて設定順に表示する", async () => {
    const first = { fsPath: "src/messages.properties" };
    const last = { fsPath: "src/labels.yml" };
    mockWorkspace.getConfiguration.mockReturnValue({
      get: () => [first.fsPath, last.fsPath, first.fsPath],
    });
    findFiles.mockResolvedValue([last, first]);
    await activate(context);
    const handler = registerCommand.mock.calls.find(([name]) =>
      name.endsWith(".addPropertyKey"),
    )[1];
    await handler("NEWKEY");
    expect(findFiles).toHaveBeenCalledTimes(1);
    expect(findFiles).toHaveBeenCalledWith(
      "{src/messages.properties,src/labels.yml}",
    );
    expect(showQuickPick).toHaveBeenCalledWith(
      [
        { label: first.fsPath, uri: first },
        { label: last.fsPath, uri: last },
      ],
      expect.anything(),
    );
  });

  it("複数のパターンに一致したファイルを選択肢に一度だけ表示する", async () => {
    const uri = { fsPath: "/dir/bar.properties" };
    mockWorkspace.getConfiguration.mockReturnValue({
      get: () => ["**/*.properties", "dir/bar.properties"],
    });
    findFiles.mockResolvedValue([uri]);

    await activate(context);
    const handler = registerCommand.mock.calls.find(([name]) =>
      name.endsWith(".addPropertyKey"),
    )[1];
    await handler("NEWKEY");

    expect(showQuickPick).toHaveBeenCalledWith(
      [{ label: uri.fsPath, uri }],
      expect.anything(),
    );
    expect(utils.addPropertyKey).not.toHaveBeenCalled();
  });

  it("手動 glob に一致した JSON をキー追加の候補に含めない", async () => {
    mockWorkspace.getConfiguration.mockReturnValue({
      get: () => ["src/main/resources/messages.*"],
    });
    const allowed = { fsPath: "/project/src/main/resources/messages.yml" };
    findFiles.mockResolvedValue([
      { fsPath: "/project/src/main/resources/messages.json" },
      allowed,
    ]);
    await activate(context);
    const handler = registerCommand.mock.calls.find(([name]) =>
      name.endsWith(".addPropertyKey"),
    )[1];
    await handler("NEW");
    expect(showQuickPick).toHaveBeenCalledWith(
      [{ label: allowed.fsPath, uri: allowed }],
      expect.anything(),
    );
  });

  it("プロバイダとコマンドがすべて登録される", async () => {
    await activate(context);
    assert.strictEqual(registerHoverProvider.mock.calls.length > 0, true);
    assert.strictEqual(registerDefinitionProvider.mock.calls.length > 0, true);
    assert.strictEqual(registerCodeActionsProvider.mock.calls.length > 0, true);
    assert.strictEqual(
      registerCompletionItemProvider.mock.calls.length > 0,
      true,
    );
    expect(registerCommand).not.toHaveBeenCalledWith(
      "java-message-key-navigator.findUnusedMessageKeys",
      expect.any(Function),
    );
    expect(createDiagnosticCollection.mock.calls).toEqual([
      ["messages"],
      ["placeholders"],
      ["duplicatePropertyKeys"],
      ["unusedMessageKeys"],
    ]);
    for (const { value } of createDiagnosticCollection.mock.results) {
      expect(context.subscriptions).toContain(value);
    }
  });

  it("プロパティファイル追加: globsが未設定なら警告", async () => {
    mockWorkspace.getConfiguration.mockReturnValue({
      get: (_key: string, defaultValue: string[]) => defaultValue,
    });
    await activate(context);
    const handler = registerCommand.mock.calls[0][1];
    await handler("KEY_XYZ");
    assert.deepStrictEqual(
      showWarningMessage.mock.calls[0][0],
      "No propertyFileGlobs defined in settings.",
    );
  });

  it("プロパティファイル追加: マッチなしで警告", async () => {
    mockWorkspace.getConfiguration.mockReturnValue({
      get: () => ["src/**/foo.properties"],
    });
    findFiles.mockResolvedValueOnce([]);
    await activate(context);
    const handler = registerCommand.mock.calls[0][1];
    await handler("KEY_ABC");
    assert.deepStrictEqual(
      showWarningMessage.mock.calls[0][0],
      "No properties files found matching propertyFileGlobs.",
    );
  });

  it("プロパティファイル追加: 選択キャンセルで情報", async () => {
    mockWorkspace.getConfiguration.mockReturnValue({
      get: () => ["src/foo.properties"],
    });
    findFiles.mockResolvedValueOnce([{ fsPath: "/hoge/foo.properties" }]);
    showQuickPick.mockResolvedValueOnce(undefined);
    await activate(context);
    const handler = registerCommand.mock.calls[0][1];
    await handler("CANCEL_KEY");
    assert.deepStrictEqual(
      showInformationMessage.mock.calls[0][0],
      "Key addition canceled.",
    );
  });

  it("プロパティファイル追加: 正常系でkey追加", async () => {
    mockWorkspace.getConfiguration.mockReturnValue({
      get: () => ["src/bar.yaml"],
    });
    findFiles.mockResolvedValueOnce([{ fsPath: "/dir/bar.yaml" }]);
    showQuickPick.mockResolvedValueOnce({
      label: "bar.yaml",
      uri: { fsPath: "/dir/bar.yaml" },
    });

    await activate(context);
    const handler = registerCommand.mock.calls[0][1];
    await handler("NEWKEY");
    assert.strictEqual(
      (utils.addPropertyKey as jest.Mock).mock.calls.length > 0,
      true,
    );
    expect(utils.addPropertyKey).toHaveBeenCalledWith(
      "NEWKEY",
      "/dir/bar.yaml",
    );
  });

  it("未設定で Java を開いても未定義キーや引数の警告を出さない", async () => {
    mockWorkspace.getConfiguration.mockReturnValue({ get: () => [] });
    await activate(context);
    jest.useFakeTimers();
    try {
      mockWorkspace.onDidOpenTextDocument.mock.calls[0][0]({
        languageId: "java",
        uri: { fsPath: "/src/User.java" },
        getText: () => "class User {}",
      });
      await jest.advanceTimersByTimeAsync(500);
      expect(PropertyValidator.validateProperties).not.toHaveBeenCalled();
      expect(diagnostic.validatePlaceholders).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("一括検証では除外対象の Java ファイルを開かない", async () => {
    await activate(context);
    findFiles.mockResolvedValueOnce([{ fsPath: "/target/Gen.java" }]);
    (utils.isExcludedFile as jest.Mock).mockReturnValue(true);
    await registerCommand.mock.calls.find(([name]) =>
      name.endsWith(".validateAll"),
    )[1]();
    expect(openTextDocument).not.toHaveBeenCalled();
  });

  it("バリデーション: Java以外や除外パスは実行されない", async () => {
    (utils.isExcludedFile as jest.Mock).mockReturnValue(true);
    await activate(context);
    const cb = mockWorkspace.onDidOpenTextDocument.mock.calls[0][0];
    const doc = { languageId: "xml", uri: { fsPath: "foo" } };
    cb(doc);
    assert.strictEqual(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
      0,
    );
    assert.strictEqual(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
      0,
    );
  });

  it("activate: activeTextEditor があるとき scheduleAll が呼ばれる", async () => {
    // タイマーをモック化
    jest.useFakeTimers();

    // 1) mockWindow に activeTextEditor を仕込む
    const fakeDoc = {
      languageId: "java",
      uri: { fsPath: "/foo/Bar.java" },
      getText: jest.fn().mockReturnValue(""), // scheduleAll内のsplit用
    } as any;
    mockWindow.activeTextEditor = { document: fakeDoc } as any;

    // 2) 除外ファイルフィルタを通過させる
    (utils.isExcludedFile as jest.Mock).mockReturnValue(false);

    // 3) activate を実行
    await activate(context);

    // まだタイマー前なのでバリデータは呼ばれていない
    assert.strictEqual(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
      0,
    );
    assert.strictEqual(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
      0,
    );

    // 4) 500ms 経過させてコールバックを即時実行
    await jest.advanceTimersByTimeAsync(500);

    // 5) scheduleAll 経由でバリデータが呼ばれているはず
    assert.strictEqual(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length > 0,
      true,
    );
    assert.strictEqual(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length > 0,
      true,
    );

    // 後片付け
    mockWindow.activeTextEditor = undefined;
    jest.useRealTimers();
  });

  it("バリデーション: Javaかつ対象パスなら両バリデーションが呼ばれる", async () => {
    (utils.isExcludedFile as jest.Mock).mockReturnValue(false);
    await activate(context);

    // Jestのタイマーを使って500ms進める
    jest.useFakeTimers();

    const cb = mockWorkspace.onDidOpenTextDocument.mock.calls[0][0];
    const doc = {
      languageId: "java",
      uri: { fsPath: "/src/Foo.java" },
      getText: () => "class Foo {}",
    };
    cb(doc);

    // 500ms進めて、全setTimeoutコールバックを即座に実行
    await jest.advanceTimersByTimeAsync(501);

    assert.strictEqual(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length > 0,
      true,
    );
    assert.strictEqual(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length > 0,
      true,
    );

    // テスト終了後にタイマーをリセット
    jest.useRealTimers();
  });

  describe("activate → subscription callbacks のスケジュール動作", () => {
    beforeAll(() => {
      jest.useFakeTimers();
    });
    afterAll(() => {
      jest.useRealTimers();
    });
    beforeEach(() => {
      jest.clearAllMocks();
      // 除外フィルタは通す
      (utils.isExcludedFile as jest.Mock).mockReturnValue(false);
    });

    it.each([
      ["java", "src/main/java/Example.java"],
      ["kotlin", "src/main/kotlin/Example.kt"],
      ["properties", "messages.properties"],
      ["yaml", "messages.yml"],
    ])("拡張の終了時に %s の入力待ちを取り消す", async (languageId, fsPath) => {
      await activate(context);
      jest.mocked(utils.isMessageFile).mockReturnValue(true);
      const document = {
        languageId,
        uri: { scheme: "file", fsPath },
        getText: () => "",
      };
      const change = mockWorkspace.onDidChangeTextDocument.mock.calls[0][0];
      change({ document, contentChanges: [{ text: "a", range: {} }] });
      expect(jest.getTimerCount()).toBeGreaterThan(0);
      for (const subscription of context.subscriptions) {
        subscription?.dispose?.();
      }
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(501);
      expect(utils.updateMessageDocument).not.toHaveBeenCalled();
      expect(PropertyValidator.validateProperties).not.toHaveBeenCalled();
      expect(diagnostic.validatePlaceholders).not.toHaveBeenCalled();
    });

    it("onDidChangeTextDocument: Javaドキュメントなら scheduleAll が呼ばれる", async () => {
      await activate(context);
      const changeCb = mockWorkspace.onDidChangeTextDocument.mock.calls[0][0];
      const doc = {
        languageId: "java",
        uri: { fsPath: "foo" },
        getText: jest.fn().mockReturnValue(""),
      } as any;
      changeCb({ document: doc });
      await jest.advanceTimersByTimeAsync(500);
      assert.ok(
        (PropertyValidator.validateProperties as jest.Mock).mock.calls.length >
          0,
        "validateProperties が呼ばれる",
      );
      assert.ok(
        (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length > 0,
        "validatePlaceholders が呼ばれる",
      );
    });

    it("onDidChangeTextDocument: Java以外や除外ファイルでは何も起きない", async () => {
      (utils.isExcludedFile as jest.Mock).mockReturnValue(true);
      await activate(context);
      const changeCb = mockWorkspace.onDidChangeTextDocument.mock.calls[0][0];
      const doc = { languageId: "xml", uri: { fsPath: "foo" } } as any;
      changeCb({ document: doc });
      await jest.advanceTimersByTimeAsync(500);
      assert.strictEqual(
        (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
        0,
      );
      assert.strictEqual(
        (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
        0,
      );
    });

    it("onDidSaveTextDocument: Javaドキュメントなら scheduleAll が呼ばれる", async () => {
      await activate(context);
      const saveCb = mockWorkspace.onDidSaveTextDocument.mock.calls[0][0];
      const doc = {
        languageId: "java",
        uri: { fsPath: "foo" },
        getText: jest.fn().mockReturnValue(""),
      } as any;
      saveCb(doc);
      await jest.advanceTimersByTimeAsync(500);
      assert.ok(
        (PropertyValidator.validateProperties as jest.Mock).mock.calls.length >
          0,
        "validateProperties が呼ばれる",
      );
      assert.ok(
        (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length > 0,
        "validatePlaceholders が呼ばれる",
      );
    });

    it("onDidSaveTextDocument: Java以外や除外ファイルでは何も起きない", async () => {
      (utils.isExcludedFile as jest.Mock).mockReturnValue(true);
      await activate(context);
      const saveCb = mockWorkspace.onDidSaveTextDocument.mock.calls[0][0];
      const doc = { languageId: "xml", uri: { fsPath: "foo" } } as any;
      saveCb(doc);
      await jest.advanceTimersByTimeAsync(500);
      assert.strictEqual(
        (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
        0,
      );
      assert.strictEqual(
        (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
        0,
      );
    });

    it("onDidChangeActiveTextEditor: editor.document があれば scheduleAll が呼ばれる", async () => {
      await activate(context);
      const activeCb = mockWindow.onDidChangeActiveTextEditor.mock.calls[0][0];
      const doc = {
        languageId: "java",
        uri: { fsPath: "foo" },
        getText: jest.fn().mockReturnValue(""),
      } as any;
      activeCb({ document: doc });
      await jest.advanceTimersByTimeAsync(500);
      assert.ok(
        (PropertyValidator.validateProperties as jest.Mock).mock.calls.length >
          0,
        "validateProperties が呼ばれる",
      );
      assert.ok(
        (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length > 0,
        "validatePlaceholders が呼ばれる",
      );
    });

    it("onDidChangeActiveTextEditor: undefined が渡されると何も起きない", async () => {
      await activate(context);
      const activeCb = mockWindow.onDidChangeActiveTextEditor.mock.calls[0][0];
      activeCb(undefined);
      await jest.advanceTimersByTimeAsync(500);
      assert.strictEqual(
        (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
        0,
      );
      assert.strictEqual(
        (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
        0,
      );
    });
  });

  it("全Javaファイル検証コマンド: validateAll が全ファイルを走査してバリデータが呼ばれる", async () => {
    const globs = ["i18n/*.properties"];
    mockWorkspace.getConfiguration.mockImplementation((section: string) => ({
      get: (key: string, defaultValue: string[]) =>
        section === "java-message-key-navigator" && key === "propertyFileGlobs"
          ? globs
          : defaultValue,
    }));
    (utils.isExcludedFile as jest.Mock).mockReturnValue(false);
    findFiles.mockResolvedValueOnce([
      { fsPath: "/project/src/Foo.java" },
      { fsPath: "/project/src/Bar.java" },
    ]);

    const fakeDoc1 = {
      uri: { fsPath: "/project/src/Foo.java" },
      languageId: "java",
      getText: () => "class Foo {}",
    };
    const fakeDoc2 = {
      uri: { fsPath: "/project/src/Bar.java" },
      languageId: "java",
      getText: () => "class Bar {}",
    };
    await activate(context);

    const validateAllHandler = registerCommand.mock.calls.find(
      (c: any) => c[0] === "java-message-key-navigator.validateAll",
    )[1];

    openTextDocument.mockImplementation((uri: any) => {
      const fsPath = uri?.fsPath ?? uri;
      if (fsPath === "/project/src/Foo.java") {
        return Promise.resolve(fakeDoc1);
      }
      if (fsPath === "/project/src/Bar.java") {
        return Promise.resolve(fakeDoc2);
      }
      return Promise.resolve({ uri: { fsPath }, languageId: "unknown" });
    });

    await validateAllHandler();

    expect(utils.loadPropertyDefinitions).toHaveBeenCalledWith(
      globs,
      createDiagnosticCollection.mock.results[2].value,
    );
    assert.strictEqual(openTextDocument.mock.calls.length, 2);
    assert.strictEqual(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
      2,
    );
    assert.strictEqual(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
      2,
    );
    assert.ok(
      showInformationMessage.mock.calls.some(([msg]) =>
        msg.includes("Validation completed"),
      ),
      "Validation completion message should be shown",
    );
  });

  it("全Javaファイル検証コマンド: isExcludedFile=true のファイルはスキップされる", async () => {
    findFiles.mockResolvedValueOnce([
      { fsPath: "/src/Skip.java" },
      { fsPath: "/src/Target.java" },
    ]);
    (utils.isExcludedFile as jest.Mock)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);

    const fakeDoc = {
      uri: { fsPath: "/src/Target.java" },
      languageId: "java",
      getText: () => "class Target {}",
    };
    openTextDocument.mockResolvedValueOnce(fakeDoc);

    await activate(context);
    const validateAllHandler = registerCommand.mock.calls.find(
      (c) => c[0] === "java-message-key-navigator.validateAll",
    )[1];
    await validateAllHandler();

    assert.strictEqual(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
      1,
    );
    assert.strictEqual(
      (diagnostic.validatePlaceholders as jest.Mock).mock.calls.length,
      1,
    );
  });

  it("全Javaファイル検証コマンド: openTextDocumentで例外が発生しても処理が継続する", async () => {
    findFiles.mockResolvedValueOnce([
      { fsPath: "/src/ErrorFile.java" },
      { fsPath: "/src/OkFile.java" },
    ]);
    openTextDocument
      .mockRejectedValueOnce(new Error("Mock open error"))
      .mockResolvedValueOnce({
        uri: { fsPath: "/src/OkFile.java" },
        languageId: "java",
        getText: () => "class OkFile {}",
      });
    (utils.isExcludedFile as jest.Mock).mockReturnValue(false);

    await activate(context);
    const validateAllHandler = registerCommand.mock.calls.find(
      (c) => c[0] === "java-message-key-navigator.validateAll",
    )[1];
    await validateAllHandler();

    assert.strictEqual(openTextDocument.mock.calls.length, 2);
    assert.strictEqual(
      (PropertyValidator.validateProperties as jest.Mock).mock.calls.length,
      1,
    );
    assert.ok(
      (
        require("../../src/workspace/outputChannel").outputChannel.appendLine as jest.Mock
      ).mock.calls.some(([msg]: [string]) =>
        msg.includes("[Error] Failed to validate"),
      ),
    );
  });

  describe("Filtered*Provider classes", () => {
    const fakeDoc = { uri: { fsPath: "/any/file" }, languageId: "java" } as any;
    const pos = {} as any;
    const token = {} as any;

    beforeEach(async () => {
      mockWorkspace.getConfiguration.mockReturnValue({
        get: jest.fn().mockReturnValue([]),
      });
      await activate(context);
    });

    it("FilteredHoverProvider: isExcludedFile=true → undefined を返す", () => {
      (utils.isExcludedFile as jest.Mock).mockReturnValue(true);
      const provider = registerHoverProvider.mock.calls[0][1] as any;
      const result = provider.provideHover(fakeDoc, pos, token);
      assert.strictEqual(result, undefined);
    });

    it("FilteredHoverProvider: isExcludedFile=false → base.provideHover が呼ばれる", () => {
      (utils.isExcludedFile as jest.Mock).mockReturnValue(false);
      const provider = registerHoverProvider.mock.calls[0][1] as any;
      // base をモックに差し替え
      const baseMock = { provideHover: jest.fn().mockReturnValue("HOVERED") };
      provider.base = baseMock;
      const result = provider.provideHover(fakeDoc, pos, token);
      assert.strictEqual(result, "HOVERED");
      assert.ok(baseMock.provideHover.mock.calls.length > 0);
    });

    it("FilteredDefinitionProvider: isExcludedFile=true → undefined を返す", () => {
      (utils.isExcludedFile as jest.Mock).mockReturnValue(true);
      const provider = registerDefinitionProvider.mock.calls[0][1] as any;
      const result = provider.provideDefinition(fakeDoc, pos, token);
      assert.strictEqual(result, undefined);
    });

    it("FilteredDefinitionProvider: isExcludedFile=false → base.provideDefinition が呼ばれる", () => {
      (utils.isExcludedFile as jest.Mock).mockReturnValue(false);
      const provider = registerDefinitionProvider.mock.calls[0][1] as any;
      const baseMock = {
        provideDefinition: jest.fn().mockReturnValue(["DEF"]),
      };
      provider.base = baseMock;
      const result = provider.provideDefinition(fakeDoc, pos, token);
      assert.deepStrictEqual(result, ["DEF"]);
      assert.ok(baseMock.provideDefinition.mock.calls.length > 0);
    });

    it("FilteredQuickFixProvider: isExcludedFile=true → 空配列を返す", () => {
      (utils.isExcludedFile as jest.Mock).mockReturnValue(true);
      const provider = registerCodeActionsProvider.mock.calls[0][1] as any;
      const result = provider.provideCodeActions(
        fakeDoc,
        {} as any,
        {} as any,
        token,
      );
      assert.deepStrictEqual(result, []);
    });

    it("FilteredQuickFixProvider: isExcludedFile=false → base.provideCodeActions が呼ばれる", () => {
      (utils.isExcludedFile as jest.Mock).mockReturnValue(false);
      const provider = registerCodeActionsProvider.mock.calls[0][1] as any;
      const baseMock = {
        provideCodeActions: jest.fn().mockReturnValue(["ACTION"]),
      };
      provider.base = baseMock;
      const result = provider.provideCodeActions(
        fakeDoc,
        {} as any,
        {} as any,
        token,
      );
      assert.deepStrictEqual(result, ["ACTION"]);
      assert.ok(baseMock.provideCodeActions.mock.calls.length > 0);
    });

    it("FilteredCompletionProvider: isExcludedFile=true → undefined を返す", () => {
      (utils.isExcludedFile as jest.Mock).mockReturnValue(true);
      const provider = registerCompletionItemProvider.mock.calls[0][1] as any;
      const result = provider.provideCompletionItems(
        fakeDoc,
        pos,
        token,
        {} as any,
      );
      assert.strictEqual(result, undefined);
    });

    it("FilteredCompletionProvider: isExcludedFile=false → base.provideCompletionItems が呼ばれる", () => {
      (utils.isExcludedFile as jest.Mock).mockReturnValue(false);
      const provider = registerCompletionItemProvider.mock.calls[0][1] as any;
      const baseMock = {
        provideCompletionItems: jest.fn().mockReturnValue("COMP"),
      };
      provider.base = baseMock;
      const result = provider.provideCompletionItems(
        fakeDoc,
        pos,
        token,
        {} as any,
      );
      assert.strictEqual(result, "COMP");
      assert.ok(baseMock.provideCompletionItems.mock.calls.length > 0);
    });
  });

  it("全Javaファイル検証コマンド: 未設定なら全件検索も診断も行わない", async () => {
    mockWorkspace.getConfiguration.mockReturnValue({
      get: (_key: string, defaultValue: string[]) => defaultValue,
    });

    await activate(context);
    const validateAllHandler = registerCommand.mock.calls.find(([name]) =>
      name.endsWith(".validateAll"),
    )[1];
    await validateAllHandler();

    expect(findFiles).not.toHaveBeenCalled();
    expect(PropertyValidator.validateProperties).not.toHaveBeenCalled();
    expect(diagnostic.validatePlaceholders).not.toHaveBeenCalled();
  });
});
