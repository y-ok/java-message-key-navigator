import {
  showInformationMessage,
  openTextDocument,
  asRelativePath,
  registerCompletionItemProvider,
  findFiles,
  createFileSystemWatcher,
  onOpenDocCb,
  mockWorkspace,
  getCommandHandler,
  makeJavaDoc,
  context,
} from "../mocks/extension";
import {
  directory,
  file,
  unused,
  command,
  java,
  workspaceFiles,
  propertiesDoc,
  describeUnusedKeys,
} from "../mocks/messageWorkspace";

import * as fs from "fs";
import * as path from "path";
import type { Uri } from "vscode";

import * as PropertyValidator from "../../src/validation/keyDiagnostics";
import * as diagnostic from "../../src/validation/placeholderDiagnostics";
import { activate } from "../../src/extension";
import * as utils from "../../src/workspace/catalog";

describeUnusedKeys(() => {
  it("Java の検索結果を共有し、テストと独自配置の参照は未使用判定だけに反映する", async () => {
    const main = path.join(directory, "app/src/main/java/Main.java");
    const test = path.join(directory, "app/src/test/java/Spec.java");
    const fixture = path.join(directory, "app/src/main/java/tests/Data.java");
    const generated = path.join(directory, "generated-sources/Auto.java");
    workspaceFiles.sources = [main, test, fixture, java, generated];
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
    workspaceFiles.sources = [];
    await activate(context);
    await getCommandHandler(command)();
    expect(
      findFiles.mock.calls.filter(([glob]) => glob.endsWith(".java")),
    ).toHaveLength(1);
    expect(unused.size).toBe(0);

    workspaceFiles.sources.push(java);
    findFiles.mockClear();
    await getCommandHandler(command)();
    expect(findFiles).toHaveBeenCalledTimes(1);
    expect(unused.get(file)?.[0].message).toContain("'MSG001'");
  });

  it("Java と Kotlin を一度ずつ検索し、モジュールごとの参照と診断を分ける", async () => {
    const app = path.join(directory, "api/src/main/java/generated/Client.java");
    const page = path.join(directory, "ui/src/main/kotlin/Page.kt");
    workspaceFiles.sources = [app, java];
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
    workspaceFiles.sources = [main];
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
    expect(findFiles).not.toHaveBeenCalledWith("**/*.java", expect.anything());
  });

  it("独自メソッドとアノテーションの推論結果を両方の診断で共有し、編集後は更新する", async () => {
    const main = path.join(directory, "src/main/java/Task.java");
    workspaceFiles.sources = [main];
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
      jest.requireActual("../../src/validation/keyDiagnostics")
        .validateProperties,
    );
    placeholders.mockImplementation(
      jest.requireActual("../../src/validation/placeholderDiagnostics")
        .validatePlaceholders,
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
    fs.writeFileSync(file, "PLF001=Start\nPLF002=End\nNEW=New\nTEST=Test\n");
    workspaceFiles.sources = [];
    const find = findFiles.getMockImplementation()!;
    findFiles.mockImplementation(async (pattern: string) =>
      pattern === "**/*.kt" ? [doc.uri, tests.uri] : find(pattern),
    );
    (utils.isExcludedFile as jest.Mock).mockImplementation((p) => p === test);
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
        createFileSystemWatcher.mock.calls.findIndex(([g]) => g === "**/*.kt")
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
});
