const mockWorkspace = {
  workspaceFolders: [{ uri: { fsPath: "/project" } }],
  getConfiguration: jest.fn(),
  getWorkspaceFolder: jest.fn(),
  findFiles: jest.fn(),
  asRelativePath: (uri: { fsPath: string }) =>
    uri.fsPath.replace("/project/", ""),
};
const mockWindow = {
  onDidChangeActiveTextEditor: jest.fn(),
  activeTextEditor: { document: { languageId: "java" } },
  showInformationMessage: jest.fn(),
  showWarningMessage: jest.fn(),
  showErrorMessage: jest.fn(),
  showQuickPick: jest.fn(),
  showOpenDialog: jest.fn(),
};
const mockRegister = jest.fn();
jest.mock("vscode", () => ({
  __esModule: true,
  workspace: mockWorkspace,
  window: mockWindow,
  commands: { registerCommand: mockRegister },
  ConfigurationTarget: { Workspace: 2 },
}));
jest.mock("../src/utils", () => ({ isMessageFile: jest.fn() }));

import { registerMessageFiles } from "../src/messageFiles";
import { isMessageFile } from "../src/utils";

const update = jest.fn();
const state = { get: jest.fn(), update: jest.fn() };
const file = { fsPath: "/project/custom/ABC.properties" };
let patterns: string[];

function register() {
  registerMessageFiles(
    { subscriptions: [], workspaceState: state } as any,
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
    mockWindow.activeTextEditor.document.languageId = "java";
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

  it("初回案内から任意のファイル名を複数選択し、相対パスを保存する", async () => {
    mockWorkspace.findFiles.mockResolvedValue([
      file,
      file,
      { fsPath: "/project/[a]/ABC.properties" },
    ]);
    mockWindow.showInformationMessage.mockResolvedValueOnce("Select Files");
    mockWindow.showQuickPick.mockImplementationOnce(async (items) => items);
    register();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockWorkspace.findFiles).toHaveBeenCalledWith(
      "**/*.properties",
      expect.stringContaining("target"),
    );
    expect(mockWindow.showQuickPick).toHaveBeenCalledWith(
      [
        { label: "custom/ABC.properties", picked: false },
        { label: "[[]a[]]/ABC.properties", picked: false },
      ],
      expect.objectContaining({ canPickMany: true }),
    );
    expect(update).toHaveBeenCalledWith(
      "propertyFileGlobs",
      ["custom/ABC.properties", "[[]a[]]/ABC.properties"],
      2,
    );
  });

  it("今後表示しない選択をワークスペースに記憶する", async () => {
    mockWindow.showInformationMessage.mockResolvedValueOnce("Don't Show Again");
    register();
    await Promise.resolve();
    expect(state.update).toHaveBeenCalledWith("messageFiles.dismissed", true);
    state.get.mockReturnValueOnce(true);
    register();
    expect(mockWindow.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(mockWorkspace.findFiles).not.toHaveBeenCalled();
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
      expect.stringContaining("No .properties"),
    );
    expect(mockWindow.showQuickPick).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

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
});
