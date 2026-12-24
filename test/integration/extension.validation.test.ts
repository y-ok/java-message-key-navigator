import {
  JAVA_INCLUDE_PATTERN,
  JAVA_EXCLUDE_PATTERN,
  showInformationMessage,
  openTextDocument,
  asRelativePath,
  createDiagnosticCollection,
  findFiles,
  getConfiguration,
  onOpenDocCb,
  onChangeDocCb,
  onSaveDocCb,
  onCloseDocCb,
  onConfigChangeCb,
  onActiveEditorCb,
  javaWatcher,
  mockWindow,
  mockWorkspace,
  flushMicrotasks,
  getCommandHandler,
  makeJavaDoc,
  context,
  describeExtension,
} from "../mocks/extension";

import { strict as assert } from "assert";
import * as path from "path";

import * as PropertyValidator from "../../src/validation/keyDiagnostics";
import * as diagnostic from "../../src/validation/placeholderDiagnostics";
import { activate } from "../../src/extension";
import * as utils from "../../src/workspace/catalog";

describeExtension(() => {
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
    assert.ok(javaWatcher.create);

    javaWatcher.create?.({ fsPath: "/src/New.java" });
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
    assert.ok(javaWatcher.create);
    assert.ok(javaWatcher.change);

    javaWatcher.create?.({ fsPath: "/src/New.java" });
    await flushMicrotasks(10);

    text = "class New { int v; }";
    javaWatcher.change?.({ fsPath: "/src/New.java" });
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
    assert.ok(javaWatcher.delete);
    const propDiagnostics = createDiagnosticCollection.mock.results[0].value;
    const phDiagnostics = createDiagnosticCollection.mock.results[1].value;

    javaWatcher.delete?.({ fsPath: "/src/Dead.java" });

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
    const output = require("../../src/workspace/outputChannel").outputChannel;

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
    assert.ok(javaWatcher.create);
    const output = require("../../src/workspace/outputChannel").outputChannel;

    javaWatcher.create?.({ fsPath: "/src/ErrorOnOpen.java" });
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
    const output = require("../../src/workspace/outputChannel").outputChannel;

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
    const output = require("../../src/workspace/outputChannel").outputChannel;

    const doc = makeJavaDoc("/src/ScheduleFail.java", () => "class S {}");
    onChangeDocCb?.({ document: doc });
    jest.advanceTimersByTime(500);
    await flushMicrotasks(12);

    expect(output.appendLine).toHaveBeenCalledWith(
      expect.stringContaining("Failed to validate /src/ScheduleFail.java"),
    );
  });
});
