import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const mockCreateFile = jest.fn();
const mockWorkspace = {
  applyEdit: jest.fn(),
  workspaceFolders: [{ uri: { fsPath: "/project" } }],
  getConfiguration: jest.fn(),
  getWorkspaceFolder: jest.fn(),
  findFiles: jest.fn(),
  asRelativePath: (uri: { fsPath: string }) =>
    uri.fsPath.replace("/project/", ""),
};
const mockWindow = {
  onDidChangeActiveTextEditor: jest.fn(),
  activeTextEditor: {
    document: {
      languageId: "java",
      uri: { scheme: "file", fsPath: "/project/App.java" },
    },
  },
  showInformationMessage: jest.fn(),
  showWarningMessage: jest.fn(),
  showErrorMessage: jest.fn(),
  showQuickPick: jest.fn(),
  showOpenDialog: jest.fn(),
};
const mockRegister = jest.fn();
jest.mock("vscode", () => ({
  __esModule: true,
  Uri: { file: (fsPath: string) => ({ fsPath, scheme: "file" }) },
  WorkspaceEdit: class {
    createFile = mockCreateFile;
  },
  workspace: mockWorkspace,
  window: mockWindow,
  commands: { registerCommand: mockRegister },
  ConfigurationTarget: { Workspace: 2 },
}));
jest.mock("../../src/workspace/catalog", () => ({ isMessageFile: jest.fn() }));

import { registerMessageFiles } from "../../src/settings/messageFiles";
import { isMessageFile } from "../../src/workspace/catalog";

const update = jest.fn();
const state = { get: jest.fn(), update: jest.fn() };
const file = { fsPath: "/project/custom/ABC.properties" };
let patterns: string[];

function register(subscriptions: { dispose(): void }[] = []) {
  return registerMessageFiles(
    { subscriptions, workspaceState: state } as any,
    patterns.length > 0,
  );
}

function command(id: string, uri?: { fsPath: string }) {
  return mockRegister.mock.calls.find(
    ([name]) => name === "java-message-key-navigator." + id,
  )[1](uri);
}

describe("メッセージファイルの自動検索と登録", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    const saved = new Map<string, boolean>();
    state.get.mockImplementation((key: string) => saved.get(key));
    state.update.mockImplementation(async (key: string, value?: boolean) => {
      if (value === undefined) {
        saved.delete(key);
      } else {
        saved.set(key, value);
      }
    });
    mockWindow.activeTextEditor.document = {
      languageId: "java",
      uri: { scheme: "file", fsPath: "/project/App.java" },
    };
    patterns = [];
    mockWorkspace.workspaceFolders = [{ uri: { fsPath: "/project" } }];
    mockWorkspace.getConfiguration.mockReturnValue({
      get: () => patterns,
      update,
    });
    mockWorkspace.getWorkspaceFolder.mockReturnValue(
      mockWorkspace.workspaceFolders[0],
    );
    mockWorkspace.findFiles.mockResolvedValue([file]);
    mockWindow.showInformationMessage.mockResolvedValue(undefined);
    mockWindow.showQuickPick.mockResolvedValue(undefined);
    (isMessageFile as jest.Mock).mockReturnValue(false);
  });

  it.each([
    ["App.kt", "plaintext", 1],
    ["Page.kt", "kotlin", 1],
    ["build.gradle.kts", "kotlin", 0],
  ] as const)(
    "初期設定の案内を拡張子で判定する（%s）",
    (name, languageId, count) => {
      mockWindow.activeTextEditor.document = {
        languageId,
        uri: { scheme: "file", fsPath: "/project/" + name },
      };
      register();
      expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(count);
    },
  );

  it.each([true, false])(
    "起動後に Java が開かれた時点の設定で案内する (設定済み=%s)",
    (configured) => {
      const dispose = jest.fn();
      mockWindow.onDidChangeActiveTextEditor.mockReturnValueOnce({ dispose });
      mockWindow.activeTextEditor.document.languageId = "plaintext";
      register();
      mockWindow.activeTextEditor.document.languageId = "java";
      const changed = mockWindow.onDidChangeActiveTextEditor.mock.calls[0][0];
      changed(undefined);
      expect(dispose).not.toHaveBeenCalled();
      if (configured) {
        patterns = ["custom.properties"];
      }
      changed(mockWindow.activeTextEditor);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(
        configured ? 0 : 1,
      );
    },
  );

  it.each(["properties", "plaintext", "spring-boot-properties"])(
    "パターン削除後に .properties を開くと一度だけ案内する（言語モード %s）",
    async (languageId) => {
      patterns = ["src/main/resources/message/message4*.properties"];
      mockWindow.activeTextEditor.document = {
        languageId: "jsonc",
        uri: { scheme: "file", fsPath: "/project/.vscode/settings.json" },
      };
      const dispose = jest.fn();
      mockWindow.onDidChangeActiveTextEditor.mockReturnValueOnce({ dispose });
      mockWindow.showInformationMessage.mockResolvedValueOnce("Later");
      const updateSetup = register();
      patterns = [];
      updateSetup(false);
      const changed = mockWindow.onDidChangeActiveTextEditor.mock.calls[0][0];
      const fsPath =
        "/project/src/main/resources/message/message4010.properties";
      changed({ document: { languageId, uri: { scheme: "git", fsPath } } });
      changed({
        document: {
          languageId,
          uri: { scheme: "file", fsPath: fsPath + ".bak" },
        },
      });
      expect(mockWindow.showInformationMessage).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
      changed({ document: { languageId, uri: { scheme: "file", fsPath } } });
      await Promise.resolve();
      expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(state.update).not.toHaveBeenCalled();
      expect(mockWorkspace.findFiles).not.toHaveBeenCalled();
    },
  );

  it("設定削除時に .properties がアクティブならその場で案内し、選択したファイルを保存する", async () => {
    const resource = "src/main/resources/custom/ABC.properties";
    const uri = { scheme: "file", fsPath: "/project/" + resource };
    patterns = ["src/main/resources/custom/*.properties"];
    mockWorkspace.findFiles.mockResolvedValue([uri]);
    mockWindow.activeTextEditor.document = {
      languageId: "plaintext",
      uri,
    };
    mockWindow.showInformationMessage.mockResolvedValueOnce("Select Files");
    mockWindow.showQuickPick.mockImplementationOnce(async (items) => items);
    const updateSetup = register();
    expect(mockWindow.showInformationMessage).not.toHaveBeenCalled();
    patterns = [];
    updateSetup(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith("propertyFileGlobs", [resource], 2);
  });

  it("設定削除後に Java を開く前にパターンが戻れば案内を取り消す", () => {
    patterns = ["src/main/resources/message/message4*.properties"];
    mockWindow.activeTextEditor.document.languageId = "jsonc";
    const dispose = jest.fn();
    mockWindow.onDidChangeActiveTextEditor.mockReturnValueOnce({ dispose });
    const updateSetup = register();
    patterns = [];
    updateSetup(false);
    patterns = ["other.properties"];
    updateSetup(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(mockWindow.showInformationMessage).not.toHaveBeenCalled();
  });

  it("旧版で非表示にしていても設定済みで起動すれば解除し、削除後に再表示する", async () => {
    await state.update("messageFiles.dismissed", true);
    patterns = ["messages.properties"];
    const updateSetup = register();
    expect(state.update).toHaveBeenLastCalledWith(
      "messageFiles.dismissed",
      undefined,
    );
    expect(mockWindow.showInformationMessage).not.toHaveBeenCalled();
    patterns = [];
    updateSetup(false);
    expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(mockWindow.onDidChangeActiveTextEditor).not.toHaveBeenCalled();
  });

  it("設定を追加して削除した後に古い案内の非表示を選択しても、新しい案内には影響しない", async () => {
    mockWindow.showInformationMessage.mockResolvedValueOnce(
      "Don't Ask Until Configured",
    );
    const updateSetup = register();
    patterns = ["messages.properties"];
    updateSetup(true);
    patterns = [];
    updateSetup(false);
    await Promise.resolve();
    expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(2);
    expect(state.update).not.toHaveBeenCalled();
  });

  it("Java を待っている間に拡張機能を終了すると待機を解除する", () => {
    mockWindow.activeTextEditor.document.languageId = "jsonc";
    const dispose = jest.fn();
    mockWindow.onDidChangeActiveTextEditor.mockReturnValueOnce({ dispose });
    mockRegister.mockReturnValue({ dispose: jest.fn() });
    const subscriptions: { dispose(): void }[] = [];
    register(subscriptions);
    subscriptions.forEach((item) => item.dispose());
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(mockWindow.showInformationMessage).not.toHaveBeenCalled();
  });

  it("初回案内から任意のファイル名を複数選択し、相対パスを保存する", async () => {
    const root = "src/main/resources/";
    const first = { fsPath: "/project/" + root + "custom/ABC.properties" };
    mockWorkspace.findFiles.mockResolvedValue([
      first,
      first,
      { fsPath: "/project/" + root + "[a]/ABC.properties" },
    ]);
    mockWindow.showInformationMessage.mockResolvedValueOnce("Select Files");
    mockWindow.showQuickPick.mockImplementationOnce(async (items) => items);
    register();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockWorkspace.findFiles).toHaveBeenCalledWith(
      "**/src/main/resources/**/*.{properties,yml,yaml}",
      expect.stringContaining("target"),
    );
    expect(mockWindow.showQuickPick).toHaveBeenCalledWith(
      [
        { label: root + "custom/ABC.properties", picked: false },
        { label: root + "[[]a[]]/ABC.properties", picked: false },
      ],
      expect.objectContaining({ canPickMany: true }),
    );
    expect(update).toHaveBeenCalledWith(
      "propertyFileGlobs",
      [root + "custom/ABC.properties", root + "[[]a[]]/ABC.properties"],
      2,
    );
  });

  it("設定するまで非表示を選ぶと再起動や空配列の保存後も案内せず、管理コマンドは使える", async () => {
    mockWindow.showInformationMessage.mockResolvedValueOnce(
      "Don't Ask Until Configured",
    );
    register();
    await Promise.resolve();
    expect(state.update).toHaveBeenCalledWith("messageFiles.dismissed", true);
    const updateSetup = register();
    updateSetup(false);
    expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(mockWorkspace.findFiles).not.toHaveBeenCalled();
    await command("manageMessageFiles");
    expect(mockWindow.showQuickPick).toHaveBeenCalledTimes(1);
    expect(state.update).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it("Later を選ぶと空配列を保存してもその回は再表示せず、次の起動で案内する", async () => {
    mockWindow.showInformationMessage.mockResolvedValueOnce("Later");
    const updateSetup = register();
    await Promise.resolve();
    updateSetup(false);
    expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(state.update).not.toHaveBeenCalled();
    register();
    expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(2);
  });

  it("案内を閉じても自動登録せず、管理画面をキャンセルしても変更しない", async () => {
    register();
    await Promise.resolve();
    expect(mockWorkspace.findFiles).not.toHaveBeenCalled();
    await command("manageMessageFiles");
    expect(update).not.toHaveBeenCalled();
    expect(state.update).not.toHaveBeenCalled();
  });

  it("既存の glob と一時的に消えたファイルを維持し、対象を重複表示しない", async () => {
    patterns = ["i18n/**/*.properties", "old.properties"];
    register();
    expect(mockWindow.showInformationMessage).not.toHaveBeenCalled();
    mockWorkspace.findFiles.mockResolvedValue([
      { fsPath: "/project/i18n/a.properties" },
      { fsPath: "/project/old.properties" },
      file,
    ]);
    (isMessageFile as jest.Mock).mockReturnValueOnce(true);
    mockWindow.showQuickPick.mockImplementationOnce(async (items) => items);
    await command("manageMessageFiles");
    expect(mockWindow.showQuickPick.mock.calls[0][0]).toEqual([
      { label: patterns[0], picked: true },
      { label: patterns[1], picked: true },
      { label: "custom/ABC.properties", picked: false },
    ]);
    expect(update).toHaveBeenCalledWith(
      "propertyFileGlobs",
      [...patterns, "custom/ABC.properties"],
      2,
    );
  });

  it("全解除を確定すると空配列を保存する", async () => {
    patterns = ["old.properties"];
    register();
    mockWindow.showQuickPick.mockResolvedValueOnce([]);
    await command("manageMessageFiles");
    expect(update).toHaveBeenCalledWith("propertyFileGlobs", [], 2);
  });

  it("候補なしのときは通知し、設定を変更しない", async () => {
    register();
    mockWorkspace.findFiles.mockResolvedValue([]);
    await command("manageMessageFiles");
    expect(mockWindow.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining(
        "No .properties, .yml or .yaml files found under src/main/resources.",
      ),
    );
    expect(mockWindow.showQuickPick).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "初回のファイル選択で上書きせず設定を新規作成する (作成成功=%s)",
    async (success) => {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "jmk-settings-"));
      const relative = jest.spyOn(mockWorkspace, "asRelativePath");
      try {
        const uri = { scheme: "file", fsPath: folder };
        mockWorkspace.workspaceFolders = [{ uri }];
        mockWorkspace.getWorkspaceFolder.mockReturnValue({ uri });
        relative.mockImplementation((file) =>
          path.relative(folder, file.fsPath),
        );
        mockWorkspace.applyEdit.mockResolvedValue(success);
        register();
        await command("toggleMessageFile", {
          fsPath: path.join(folder, "custom.properties"),
        });
        const [target, options] = mockCreateFile.mock.calls[0];
        expect(target.fsPath).toBe(
          path.join(folder, ".vscode", "settings.json"),
        );
        expect(options.overwrite).toBe(false);
        expect(JSON.parse(options.contents.toString())).toEqual({
          "java-message-key-navigator.propertyFileGlobs": ["custom.properties"],
        });
        expect(mockWorkspace.applyEdit).toHaveBeenCalledTimes(1);
        expect(mockWindow.showErrorMessage).toHaveBeenCalledTimes(
          success ? 0 : 1,
        );
        expect(update).not.toHaveBeenCalled();
      } finally {
        relative.mockRestore();
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  it("エクスプローラーからファイルを登録・解除する", async () => {
    register();
    await command("toggleMessageFile", file);
    expect(update).toHaveBeenCalledWith(
      "propertyFileGlobs",
      ["custom/ABC.properties"],
      2,
    );
    patterns = ["custom/ABC.properties", "other.properties"];
    await command("toggleMessageFile", file);
    expect(update).toHaveBeenLastCalledWith(
      "propertyFileGlobs",
      ["other.properties"],
      2,
    );
  });

  it("既存のパターンに含まれるファイルを個別に追加しない", async () => {
    patterns = ["custom/**/*.properties"];
    register();
    (isMessageFile as jest.Mock).mockReturnValue(true);
    await command("toggleMessageFile", file);
    expect(mockWindow.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining("Already included"),
    );
    expect(update).not.toHaveBeenCalled();
  });

  it("フォルダ選択のキャンセルと再登録は無変更、ルートは相対 glob で保存する", async () => {
    register();
    mockWindow.showOpenDialog
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([{ fsPath: "/project/custom" }]);
    await command("addMessageFolder");
    expect(update).not.toHaveBeenCalled();
    await command("addMessageFolder");
    expect(update).toHaveBeenCalledWith(
      "propertyFileGlobs",
      ["custom/**/*.properties"],
      2,
    );
    patterns = ["custom/**/*.properties"];
    await command("addMessageFolder", { fsPath: "/project/custom" });
    expect(update).toHaveBeenCalledTimes(1);
    await command("addMessageFolder", { fsPath: "/project" });
    expect(update).toHaveBeenLastCalledWith(
      "propertyFileGlobs",
      [...patterns, "**/*.properties"],
      2,
    );
  });

  it("ワークスペース外のフォルダは保存しない", async () => {
    register();
    mockWorkspace.getWorkspaceFolder.mockReturnValueOnce(undefined);
    await command("addMessageFolder", { fsPath: "/outside" });
    expect(mockWindow.showWarningMessage).toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("複数ルートに誤って同一パターンを適用しない", async () => {
    mockWorkspace.workspaceFolders.push({ uri: { fsPath: "/other" } });
    register();
    await command("manageMessageFiles");
    expect(mockWindow.showInformationMessage).not.toHaveBeenCalled();
    expect(mockWindow.showWarningMessage).toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("選択中に変更された設定を上書きしない", async () => {
    register();
    mockWindow.showQuickPick.mockImplementationOnce(async (items) => {
      patterns = ["edited.properties"];
      return items;
    });
    await command("manageMessageFiles");
    expect(mockWindow.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining("changed"),
    );
    expect(update).not.toHaveBeenCalled();
  });

  it("保存失敗を通知する", async () => {
    register();
    update.mockRejectedValueOnce(new Error("read only"));
    await command("toggleMessageFile", file);
    expect(mockWindow.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("read only"),
    );
  });

  it("YAMLを開くと案内し、管理画面で選んだYAMLとpropertiesだけを保存する", async () => {
    const root = "src/main/resources/";
    mockWindow.activeTextEditor.document = {
      languageId: "yaml",
      uri: { scheme: "file", fsPath: "/project/" + root + "custom/text.yml" },
    };
    mockWorkspace.findFiles.mockResolvedValue(
      [
        "custom/ABC.properties",
        "custom/text.yml",
        "errors.yaml",
        "application.yml",
      ].map((name) => ({ fsPath: "/project/" + root + name })),
    );
    mockWindow.showInformationMessage.mockResolvedValue("Select Files");
    mockWindow.showQuickPick.mockImplementation(async (items) =>
      items.slice(0, 3),
    );
    register();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockWorkspace.findFiles).toHaveBeenCalledWith(
      "**/src/main/resources/**/*.{properties,yml,yaml}",
      expect.stringContaining("target"),
    );
    expect(update).toHaveBeenCalledWith(
      "propertyFileGlobs",
      [
        root + "custom/ABC.properties",
        root + "custom/text.yml",
        root + "errors.yaml",
      ],
      2,
    );
  });

  it("YAMLを含むフォルダでは種類を明示的に選択し、キャンセルなら無変更", async () => {
    patterns = ["labels.properties"];
    register();
    mockWorkspace.findFiles.mockResolvedValue([
      { fsPath: "/project/custom/ui.yml" },
    ]);
    const folder = { fsPath: "/project/custom" };
    await command("addMessageFolder", folder);
    expect(update).not.toHaveBeenCalled();
    mockWindow.showQuickPick.mockImplementationOnce(async (items) => items[1]);
    await command("addMessageFolder", folder);
    expect(update).toHaveBeenCalledWith(
      "propertyFileGlobs",
      ["labels.properties", "custom/**/*.{yml,yaml}"],
      2,
    );
  });

  it("各モジュールの src/main/resources だけを検索し、登録済みの独自パスは維持する", async () => {
    const included = [
      "src/main/resources/ABC.properties",
      "web/src/main/resources/messages.properties",
      "api/src/main/resources/i18n/labels.yaml",
      "services/ui/src/main/resources/messages/custom.yml",
    ];
    const skipped = [
      "compose.yml",
      ".github/workflows/ci.yml",
      "gradle.properties",
      "api/src/test/resources/messages.yaml",
      "api/src/main/resources-old/labels.yaml",
      "api/target/classes/ABC.properties",
      "build/resources/main/labels.yaml",
      "build/copy/src/main/resources/labels.yml",
      "src/main/resources/node_modules/example/messages.yml",
      "web/src/main/webapp/messages.properties",
      "services/ui/src/main/webapp/WEB-INF/classes/custom.yml",
      "src/main/webapp/messages.yaml",
      "src/main/resources/logback.xml",
    ];
    patterns = ["custom/text.yml", "other/**/*.properties"];
    mockWorkspace.findFiles.mockImplementation(async (include, exclude) =>
      [...included.slice(2), ...skipped, ...included.slice(0, 2)]
        .filter(
          (name) =>
            path.matchesGlob(name, include) && !path.matchesGlob(name, exclude),
        )
        .map((name) => ({ fsPath: "/project/" + name })),
    );
    register();
    await command("manageMessageFiles");
    expect(mockWorkspace.findFiles).toHaveBeenCalledTimes(1);
    const [include] = mockWorkspace.findFiles.mock.calls[0];
    const manifest = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8"),
    );
    expect(manifest.activationEvents).toContain("workspaceContains:" + include);
    expect(mockWindow.showQuickPick.mock.calls[0][0]).toEqual([
      ...patterns.map((label) => ({ label, picked: true })),
      ...included.map((label) => ({ label, picked: false })),
    ]);
    expect(update).not.toHaveBeenCalled();
  });

  it("webapp などの対象外ファイルでは案内せず、src/main/resources のファイルで案内する", () => {
    const editor = (fsPath: string) => ({
      document: { languageId: "plaintext", uri: { scheme: "file", fsPath } },
    });
    const dispose = jest.fn();
    mockWindow.onDidChangeActiveTextEditor.mockReturnValueOnce({ dispose });
    mockWindow.activeTextEditor = editor("/project/.github/workflows/ci.yml");
    register();
    const changed = mockWindow.onDidChangeActiveTextEditor.mock.calls[0][0];
    for (const file of [
      "/project/gradle.properties",
      "/project/compose.yaml",
      "/project/src/test/resources/test.properties",
      "/project/app/src/main/resources-old/messages.yaml",
      "/project/app/target/src/main/resources/messages.yml",
      "/project/app/src/main/resources/node_modules/example/messages.yml",
      "/project/src/main/webapp/messages.properties",
      "/project/ui/src/main/webapp/WEB-INF/messages.yaml",
      "/outside/src/main/resources/messages.yml",
    ]) {
      changed(editor(file));
    }
    expect(mockWindow.showInformationMessage).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    changed(editor("/project/ui/src/main/resources/i18n/messages.yaml"));
    expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(mockWorkspace.findFiles).not.toHaveBeenCalled();
  });

  it("webapp のファイルは起動時に案内せず、手動登録した場合は選択を維持する", async () => {
    const relative = "src/main/webapp/WEB-INF/messages.yml";
    const uri = { scheme: "file", fsPath: "/project/" + relative };
    mockWindow.activeTextEditor.document = { languageId: "yaml", uri };
    register();
    expect(mockWindow.showInformationMessage).not.toHaveBeenCalled();

    await command("toggleMessageFile", uri);
    expect(update).toHaveBeenCalledWith("propertyFileGlobs", [relative], 2);
    patterns = [relative];
    mockWorkspace.findFiles.mockResolvedValue([]);
    await command("manageMessageFiles");
    expect(mockWindow.showQuickPick.mock.calls[0][0]).toEqual([
      { label: relative, picked: true },
    ]);
  });

  it("Windows の区切り文字でも子モジュールのリソースを認識する", () => {
    mockWindow.activeTextEditor.document = {
      languageId: "yaml",
      uri: {
        scheme: "file",
        fsPath: "/project/api\\src\\main\\resources\\custom.yml",
      },
    };
    register();
    expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(1);
  });

  it("標準配置以外の YAML もエクスプローラーから手動登録できる", async () => {
    register();
    await command("toggleMessageFile", {
      fsPath: "/project/custom/labels.yaml",
    });
    expect(update).toHaveBeenCalledWith(
      "propertyFileGlobs",
      ["custom/labels.yaml"],
      2,
    );
    expect(mockWorkspace.findFiles).not.toHaveBeenCalled();
  });
});
