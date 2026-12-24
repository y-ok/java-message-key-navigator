import {
  applyEdit,
  registerCodeActionsProvider,
  executeCommand,
  getCommands,
  findFiles,
  getConfiguration,
  onChangeDocCb,
  onCloseDocCb,
  mockWorkspace,
  flushMicrotasks,
  getCommandHandler,
  makeJavaDoc,
  context,
} from "../mocks/extension";
import {
  directory,
  file,
  warnings,
  unused,
  actualUtils,
  command,
  java,
  workspaceFiles,
  sourceWatcher,
  propertiesDoc,
  actions,
  propertyHover,
  hoverLinks,
  describeUnusedKeys,
} from "../mocks/messageWorkspace";

import * as fs from "fs";
import * as path from "path";

import { activate } from "../../src/extension";

describeUnusedKeys(() => {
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
    workspaceFiles.properties.push(other);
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
    workspaceFiles.properties.push(second);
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
});
