import {
  JAVA_INCLUDE_PATTERN,
  showWarningMessage,
  showErrorMessage,
  showInformationMessage,
  showQuickPick,
  applyEdit,
  openTextDocument,
  executeCommand,
  findFiles,
  getConfiguration,
  onOpenDocCb,
  onChangeDocCb,
  onConfigChangeCb,
  onActiveEditorCb,
  mockWindow,
  mockWorkspace,
  WorkspaceEdit,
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
import { parse, ParseError } from "jsonc-parser";
import * as path from "path";

import * as PropertyValidator from "../../src/validation/keyDiagnostics";
import * as diagnostic from "../../src/validation/placeholderDiagnostics";
import { activate } from "../../src/extension";

describeUnusedKeys(() => {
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
      mockWorkspace.textDocuments = [document, ...mockWorkspace.textDocuments];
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
        ['{"' + ignoreKey + '":["KEEP"],"' + ignoreKey + '":["OTHER"]}', false],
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
      workspaceFiles.properties.push(other);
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
      expect(executeCommand).toHaveBeenCalledWith("editor.action.hideHover");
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
      expect(write).toHaveBeenCalledWith(ignored, ["MSG002", "user:name"], 2);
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

    it.each(["Ignore This Key", "Ignore All"])(
      "確認中に未保存の参照が増えた場合は %s を適用しない",
      async (choice) => {
        let text = "class Service {}";
        const source = makeJavaDoc(java, () => text);
        mockWorkspace.textDocuments = [source];
        const document = await start();
        showInformationMessage.mockImplementationOnce(async () => {
          text = 'class Service { void run() { log("MSG001"); } }';
          onChangeDocCb?.({
            document: source,
            contentChanges: [{ text }],
          });
          return choice;
        });

        await hoverLinks(document).ignore();

        expect(write).not.toHaveBeenCalled();
        expect(unused.get(file)).toMatchObject([
          { message: "Potentially unused message key: 'MSG002'" },
        ]);
      },
    );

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
          (i: { label: string }) => i.label === "Enable Unused Key Warnings",
        ),
      );
      await getCommandHandler(manage)();
      await flushMicrotasks(16);
      expect(write).toHaveBeenLastCalledWith(enabled, true, 2);
      expect(settings[ignored]).toEqual(["MSG002"]);
      expect(unused.get(file)).toMatchObject([{ message: warning.message }]);
      expect(findFiles).toHaveBeenCalledWith("**/*.java", expect.anything());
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

    it("参照の読込中に停止・再開した場合、停止前の内容で未使用警告を復活させない", async () => {
      await activate(context);
      const disk = jest.spyOn(require("node:fs/promises"), "readFile");
      disk.mockImplementationOnce(async () => {
        change(enabled, false);
        mockWorkspace.textDocuments = [
          makeJavaDoc(java, () => 'log("MSG001");'),
        ];
        change(enabled, true);
        return "class Service {}";
      });
      try {
        await getCommandHandler(command)();
        await flushMicrotasks(30);
        expect(disk).toHaveBeenCalledWith(java, "utf8");
        expect(unused.get(file)).toBeUndefined();
        expect(
          findFiles.mock.calls.filter(([glob]) => glob === "**/*.java"),
        ).toHaveLength(2);
      } finally {
        disk.mockRestore();
      }
    });

    it("停止前に削除されたソースの読込失敗で、再開後の未使用警告を抑制しない", async () => {
      await activate(context);
      const disk = jest.spyOn(require("node:fs/promises"), "readFile");
      disk.mockImplementationOnce(async () => {
        change(enabled, false);
        const other = path.join(directory, "Other.java");
        workspaceFiles.sources = [other];
        mockWorkspace.textDocuments = [
          makeJavaDoc(other, () => "class Other {}"),
        ];
        change(enabled, true);
        throw new Error("Source has been removed");
      });
      try {
        await getCommandHandler(command)();
        await flushMicrotasks(30);
        expect(disk).toHaveBeenCalledWith(java, "utf8");
        expect(unused.get(file)).toMatchObject([
          { message: "Potentially unused message key: 'MSG001'" },
        ]);
      } finally {
        disk.mockRestore();
      }
    });

    it("Javaを読み込んでいる途中で無効にしたら後続ファイルを読み込まない", async () => {
      const other = path.join(directory, "Other.java");
      workspaceFiles.sources.push(other);
      const read = jest.fn(() => "class Other {}");
      mockWorkspace.textDocuments = [makeJavaDoc(other, read)];
      await activate(context);
      const pending = getCommandHandler(command)();
      await flushMicrotasks(20);
      expect(findFiles).toHaveBeenCalledWith("**/*.java", expect.anything());
      change(enabled, false);
      await pending;
      expect(read).not.toHaveBeenCalled();
      expect(unused.size).toBe(0);
    });
  });
});
