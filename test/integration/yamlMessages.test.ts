import {
  applyEdit,
  registerHoverProvider,
  registerCodeActionsProvider,
  findFiles,
  getConfiguration,
  onChangeDocCb,
  onSaveDocCb,
  mockWorkspace,
  flushMicrotasks,
  getCommandHandler,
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
  propertiesDoc,
  propertyHover,
  describeUnusedKeys,
} from "../mocks/messageWorkspace";

import * as fs from "fs";
import * as path from "path";
import type { Diagnostic, Position, Range, Uri } from "vscode";

import { activate } from "../../src/extension";
import * as utils from "../../src/workspace/catalog";

describeUnusedKeys(() => {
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
          "**/*.java": workspaceFiles.sources,
        };
        return (paths[pattern] ?? []).map((fsPath) => ({ fsPath }));
      });
    });

    it.each([
      ["order:\n  sent: Sent\norder:\n  new: New", "order", 0, 2, 0, 5],
      ["order:\n  status: Ready\n  status: true", "order.status", 1, 2, 2, 8],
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
        "../../src/editor/MessageKeyCompletionProvider",
      );
      const { PropertiesHoverProvider } = jest.requireActual(
        "../../src/editor/PropertiesHoverProvider",
      );
      const { PropertiesDefinitionProvider } = jest.requireActual(
        "../../src/editor/PropertiesDefinitionProvider",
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
});
