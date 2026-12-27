import {
  context,
  createFileSystemWatcher,
  describeExtension,
  disposable,
  executeCommand,
  findFiles,
  flushMicrotasks,
  getCommandHandler,
  getConfiguration,
  JAVA_INCLUDE_PATTERN,
  javaWatcher,
  makeJavaDoc,
  mockWorkspace,
  onConfigChangeCb,
  onSaveDocCb,
  openTextDocument,
} from "../mocks/extension";

import { strict as assert } from "assert";
import { projectFlow } from "../../src/analysis/ProjectFlow";

import { activate } from "../../src/extension";
import * as PropertyValidator from "../../src/validation/keyDiagnostics";
import * as diagnostic from "../../src/validation/placeholderDiagnostics";
import * as utils from "../../src/workspace/catalog";
import { libraryPaths } from "../../src/workspace/javaLibraries";

describeExtension(() => {
  it("複数ルートの追加・削除や設定変更で相対パスの監視を重複なく張り替える", async () => {
    const first = { uri: { fsPath: "/project" } };
    const second = { uri: { fsPath: "/module" } };
    mockWorkspace.workspaceFolders = [first];
    let pattern = "src/messages.properties";
    getConfiguration.mockReturnValue({
      get: (key: string, fallback: unknown) =>
        key === "propertyFileGlobs" ? [pattern, pattern] : fallback,
    });
    findFiles.mockResolvedValue([]);
    const active = () =>
      createFileSystemWatcher.mock.calls.flatMap(([glob], i) =>
        typeof glob === "string" ||
        createFileSystemWatcher.mock.results[i].value.dispose.mock.calls.length
          ? []
          : [[glob.baseUri.fsPath, glob.pattern]],
      );

    await activate(context);
    await flushMicrotasks(30);
    expect(active()).toEqual([["/project", pattern]]);
    const foldersChanged =
      mockWorkspace.onDidChangeWorkspaceFolders.mock.calls[0][0];
    mockWorkspace.workspaceFolders = [first, second];
    await foldersChanged({ added: [second], removed: [] });
    await flushMicrotasks(30);
    expect(active()).toEqual([
      ["/project", pattern],
      ["/module", pattern],
    ]);
    pattern = "i18n/*.yaml";
    onConfigChangeCb!({
      affectsConfiguration: (key) =>
        key === "java-message-key-navigator.propertyFileGlobs",
    });
    await flushMicrotasks(30);
    expect(active()).toEqual([
      ["/project", pattern],
      ["/module", pattern],
    ]);
    mockWorkspace.workspaceFolders = [first];
    await foldersChanged({ added: [], removed: [second] });
    await flushMicrotasks(30);
    expect(active()).toEqual([["/project", pattern]]);
    for (const subscription of context.subscriptions) {
      subscription?.dispose?.();
    }
    expect(active()).toEqual([]);
    for (const { value } of createFileSystemWatcher.mock.results) {
      expect(value.dispose).toHaveBeenCalledTimes(1);
    }
  });

  it("Watcher の create/change は除外ファイルなら処理しない", async () => {
    (utils.isExcludedFile as jest.Mock).mockReturnValue(true);
    await activate(context);
    assert.ok(javaWatcher.create);
    assert.ok(javaWatcher.change);

    javaWatcher.create?.({ fsPath: "/src/Excluded.java" });
    javaWatcher.change?.({ fsPath: "/src/Excluded.java" });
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
      assert.ok(javaWatcher.change);

      javaWatcher.change?.({ fsPath: target });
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
          javaWatcher.create = fn;
        }
        return disposable();
      }),
      onDidChange: jest.fn((fn: any) => {
        if (pattern !== JAVA_INCLUDE_PATTERN) {
          propChangeCb = fn;
        } else {
          javaWatcher.change = fn;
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
      javaWatcher.create,
      "Java watcher の onDidCreate が登録されていない",
    );
    javaWatcher.create?.({ fsPath: "/project/src/Foo.java" });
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

  it("対象を繰り返し変更しても、解除済みの監視を保持したり二重に解除したりしない", async () => {
    let pattern = "first.properties";
    getConfiguration.mockReturnValue({
      get: (key: string, fallback: unknown) =>
        key === "propertyFileGlobs" ? [pattern] : fallback,
    });
    findFiles.mockResolvedValue([]);
    await activate(context);
    const subscriptions = context.subscriptions.length;
    const watcher = (glob: string) => {
      const index = createFileSystemWatcher.mock.calls.findIndex(
        ([value]) => value === glob,
      );
      return createFileSystemWatcher.mock.results[index].value;
    };

    for (const next of ["second.yml", "third.yaml", "fourth.properties"]) {
      const previous = watcher(pattern);
      pattern = next;
      onConfigChangeCb?.({
        affectsConfiguration: (key) =>
          key === "java-message-key-navigator.propertyFileGlobs",
      });
      await flushMicrotasks(20);
      expect(previous.dispose).toHaveBeenCalledTimes(1);
      expect(watcher(pattern).dispose).not.toHaveBeenCalled();
      expect(context.subscriptions).toHaveLength(subscriptions);
    }
    for (const item of context.subscriptions) {
      item?.dispose?.();
    }
    for (const { value } of createFileSystemWatcher.mock.results) {
      expect(value.dispose).toHaveBeenCalledTimes(1);
    }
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
    javaWatcher.delete!({ fsPath: handler });
    await flushMicrotasks(40);
    expect(hasKey()).toBe(false);
    expect(openTextDocument.mock.calls.map(([uri]) => uri.fsPath)).toEqual([
      caller,
    ]);
    javaWatcher.create!({ fsPath: handler });
    await flushMicrotasks(40);
    expect(hasKey()).toBe(true);
    docs.set(handler, "class Aspect {}");
    javaWatcher.change!({ fsPath: handler });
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
    javaWatcher.change!({ fsPath: file });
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
