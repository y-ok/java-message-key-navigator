import {
  context,
  createFileSystemWatcher,
  findFiles,
  flushMicrotasks,
  getConfiguration,
  makeJavaDoc,
  mockWorkspace,
  onChangeDocCb,
  onCloseDocCb,
  onSaveDocCb,
  openTextDocument,
  registerDefinitionProvider,
  registerHoverProvider,
} from "../mocks/extension";
import {
  actualUtils,
  directory,
  file,
  propertiesDoc,
  unused,
} from "../mocks/messageWorkspace";
import {
  code,
  describeDefinitionChanges,
  index,
  main,
  opened,
  other,
  page,
  watcher,
} from "../mocks/workspaceScan";

import * as fs from "fs";
import { minimatch } from "minimatch";
import * as path from "path";
import type { Position, Range, Uri } from "vscode";
import { activate } from "../../src/extension";

import * as utils from "../../src/workspace/catalog";

describeDefinitionChanges(() => {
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

  describe("ラムダ内の連鎖呼び出しからのメッセージ参照", () => {
    const api = jest.requireMock("vscode");
    const hovers = jest.requireMock("../../src/editor/PropertiesHoverProvider");
    const jumps = jest.requireMock(
      "../../src/editor/PropertiesDefinitionProvider",
    );
    const originalHover = hovers.PropertiesHoverProvider;
    const originalJump = jumps.PropertiesDefinitionProvider;
    const value = "対象のポリシーが見つかりません。種別={0}、対象={1}";
    const preview = { contents: [{ value: "```\n" + value + "\n```" }] };
    const entry = "PLF3053=" + value + "\r\n";
    const others = "PLF2056=更新しました\r\nPLF2057=完了\r\n";
    const source = [
      "class Service { void update() {",
      "  DataKeepingPolicy policy = dao.selectByTarget(code, r.getKeepingTarget())",
      "      .orElseThrow(() -> new BusinessException(",
      '          PlatformMessageSource.getInstance().getMessage("PLF3053",',
      "              new Object[] { code, r.getKeepingTarget() },",
      "              Locale.getDefault())));",
      '  infrastructureLogger.log("PLF2056", new Object[] { code });',
      "}}",
    ].join("\n");

    beforeEach(() => {
      hovers.PropertiesHoverProvider = jest.requireActual(
        "../../src/editor/PropertiesHoverProvider",
      ).PropertiesHoverProvider;
      jumps.PropertiesDefinitionProvider = jest.requireActual(
        "../../src/editor/PropertiesDefinitionProvider",
      ).PropertiesDefinitionProvider;
      api.Location = class {
        constructor(
          public uri: Uri,
          public range: Range,
        ) {}
      };
      code.set(main, source);
    });

    afterEach(() => {
      hovers.PropertiesHoverProvider = originalHover;
      jumps.PropertiesDefinitionProvider = originalJump;
      delete api.Location;
    });

    function lookup(key: string) {
      const text = code.get(main)!;
      const offset = text.indexOf(key);
      const lines = text.slice(0, offset).split("\n");
      const pos = new api.Position(lines.length - 1, lines.at(-1)!.length + 2);
      const doc = {
        uri: { fsPath: main, scheme: "file" },
        getText: () => text,
        offsetAt: (p: Position) =>
          text.lastIndexOf("\n", offset) + 1 + p.character,
      };
      return {
        hover: () =>
          registerHoverProvider.mock.calls[0][1].provideHover(doc, pos),
        jump: () =>
          registerDefinitionProvider.mock.calls[0][1].provideDefinition(
            doc,
            pos,
          ),
      };
    }

    it.each([
      ["通常", entry, source],
      ["先頭にBOM", "\uFEFF" + entry, source],
      [
        "別のキー形式が混在",
        entry,
        source.replace(
          "}}",
          '  PlatformMessageSource.getInstance().getMessage("other.key", null, Locale.getDefault());\n}}',
        ),
      ],
    ])("他のログとともに文言と定義範囲を返す（%s）", async (_, first, text) => {
      fs.writeFileSync(file, first + others);
      code.set(main, text);
      await index();
      expect(await lookup("PLF2056").hover()).toMatchObject({
        contents: [{ value: "更新しました" }],
      });
      const ref = lookup("PLF3053");
      expect(await ref.hover()).toMatchObject(preview);
      expect(await ref.jump()).toMatchObject({
        uri: { fsPath: file },
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 7 },
        },
      });
      expect(findFiles).not.toHaveBeenCalled();
      expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
    });

    it("コンストラクターのメッセージ参照は定義の外部追加をホバー・ジャンプ・使用状況に反映する", async () => {
      const text =
        'class A { void run(){ throw new SystemException("PLF4034", new Object[] { operation }, ex); } }';
      code.set(main, text);
      fs.writeFileSync(file, "UNUSED=Unused\n");
      await index();
      const ref = lookup("PLF4034");
      expect(await ref.hover()).toBeUndefined();
      expect(await ref.jump()).toBeNull();
      fs.appendFileSync(file, "PLF4034=Operation {0}\n");
      await watcher(file).onDidChange.mock.calls[0][0]({ fsPath: file });
      expect(await ref.hover()).toMatchObject({
        contents: [{ value: "Operation {0}" }],
      });
      expect(await ref.jump()).toMatchObject({
        uri: { fsPath: file },
        range: { start: { line: 1, character: 0 } },
      });
      expect(unused.get(file)?.map((d) => d.message)).toEqual([
        "Potentially unused message key: 'UNUSED'",
      ]);
      expect(findFiles).not.toHaveBeenCalled();
    });

    it("未定義でファイルに変更がなければ再読込せず、ホバーも定義も返さない", async () => {
      fs.writeFileSync(file, others);
      await index();
      const ref = lookup("PLF3053");
      expect(await ref.hover()).toBeUndefined();
      expect(await ref.jump()).toBeNull();
      expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
      expect(findFiles).not.toHaveBeenCalled();
    });

    it("定義の削除直後は保存済みのキーを復活させず、破棄後に参照できる", async () => {
      fs.writeFileSync(file, entry + others);
      await index();
      const draft = propertiesDoc(others);
      onChangeDocCb!({ document: draft, contentChanges: [{ text: others }] });
      const ref = lookup("PLF3053");
      expect(await ref.hover()).toBeUndefined();
      expect(await ref.jump()).toBeNull();
      expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
      await onCloseDocCb!(draft);
      expect((await ref.jump()).range.start.line).toBe(0);
    });

    it("編集中に追加した定義はホバーで即時反映し、ディスクから読まない", async () => {
      fs.writeFileSync(file, others);
      await index();
      editLine(propertiesDoc(entry + others), 0, 0, entry);
      const ref = lookup("PLF3053");
      expect(await ref.hover()).toMatchObject(preview);
      expect((await ref.jump()).range.start.line).toBe(0);
      expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
    });

    it("VS Code が BOM を取り除いた後の編集内容で先頭の文字を二重に除去しない", async () => {
      fs.writeFileSync(file, "\uFEFF" + others);
      await index();
      const text = "\uFEFF" + entry + others;
      const document = propertiesDoc(text);
      onChangeDocCb!({ document, contentChanges: [{ text }] });
      expect(actualUtils.getPropertyValue("\uFEFFPLF3053")).toBe(value);
      expect(actualUtils.getPropertyValue("PLF3053")).toBeUndefined();
    });

    describe("ワークスペース相対パスの外部変更", () => {
      const resources = "src/main/resources/message/";
      const configured = resources + "message4*.properties";

      async function startWatching(glob: string, target: string) {
        mockWorkspace.workspaceFolders = [{ uri: api.Uri.file(directory) }];
        getConfiguration.mockReturnValue({
          get: (key: string, fallback: unknown) =>
            key === "propertyFileGlobs" ? [glob] : fallback,
        });
        findFiles.mockImplementation(async (pattern: string) => {
          if (pattern === glob && fs.existsSync(target)) {
            return [api.Uri.file(target)];
          }
          return pattern.endsWith(".java") ? [api.Uri.file(main)] : [];
        });
        await activate(context);
        await flushMicrotasks(60);
        findFiles.mockClear();
        jest.mocked(utils.loadPropertyDefinitions).mockClear();
      }

      // VS Code matches plain strings against absolute paths. A relative
      // pattern only receives events under its own base directory.
      async function notify(
        target: string,
        event: "onDidCreate" | "onDidChange" | "onDidDelete",
      ) {
        const tasks = [];
        for (const [
          i,
          [glob],
        ] of createFileSystemWatcher.mock.calls.entries()) {
          const watcher = createFileSystemWatcher.mock.results[i].value;
          const relative = typeof glob !== "string";
          const name = relative
            ? path.relative(glob.baseUri.fsPath, target)
            : target;
          if (
            !watcher.dispose.mock.calls.length &&
            !name.startsWith(".." + path.sep) &&
            minimatch(name.replace(/\\/g, "/"), relative ? glob.pattern : glob)
          ) {
            tasks.push(watcher[event].mock.calls[0][0](api.Uri.file(target)));
          }
        }
        await Promise.all(tasks);
      }

      it("閉じたファイルに追記した PLF3053 をホバー前に取り込み、変更と削除も反映する", async () => {
        const target = path.join(directory, resources, "message400.properties");
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, others);
        await startWatching(configured, target);
        expect(actualUtils.getPropertyValue("PLF2056")).toBe("更新しました");
        expect(actualUtils.getPropertyValue("PLF3053")).toBeUndefined();
        fs.appendFileSync(target, entry);
        await notify(target, "onDidChange");
        expect(actualUtils.getPropertyValue("PLF3053")).toBe(value);
        const ref = lookup("PLF3053");
        expect(await ref.hover()).toMatchObject(preview);
        fs.writeFileSync(target, others + "PLF3053=変更後\n");
        await notify(target, "onDidChange");
        expect(await ref.hover()).toMatchObject({
          contents: [{ value: "変更後" }],
        });
        fs.writeFileSync(target, others);
        await notify(target, "onDidChange");
        expect(actualUtils.getPropertyValue("PLF3053")).toBeUndefined();
        expect(await ref.hover()).toBeUndefined();
        expect(findFiles).not.toHaveBeenCalled();
        expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(3);
      });

      it.each([
        [configured, resources + "message401.properties", entry],
        ["labels.yml", "labels.yml", "PLF3053: '" + value + "'\n"],
        ["i18n/*.yaml", "i18n/ja.yaml", "PLF3053: '" + value + "'\n"],
      ])(
        "選択範囲 %s の新規作成・削除だけを検知する",
        async (glob, name, text) => {
          const target = path.join(directory, name);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          await startWatching(glob, target);
          await notify(path.join(directory, "other", name), "onDidCreate");
          expect(findFiles).not.toHaveBeenCalled();
          fs.writeFileSync(target, text);
          await notify(target, "onDidCreate");
          expect(actualUtils.getPropertyValue("PLF3053")).toBe(value);
          expect(await lookup("PLF3053").hover()).toMatchObject(preview);
          fs.unlinkSync(target);
          await notify(target, "onDidDelete");
          expect(actualUtils.getPropertyValue("PLF3053")).toBeUndefined();
          expect(findFiles.mock.calls.filter(([p]) => p === glob)).toHaveLength(
            2,
          );
        },
      );
    });

    it.each(["hover", "jump"] as const)(
      "未定義キーの %s では更新を確認せず、通知されたファイルだけを再読込する",
      async (action) => {
        const second = path.join(directory, "more.properties");
        fs.writeFileSync(file, others);
        fs.writeFileSync(second, "OTHER=Other\n");
        await index([file, second]);
        fs.appendFileSync(file, entry);
        const ref = lookup("PLF3053");
        const check = jest.spyOn(utils, "isCurrentMessageFile");
        try {
          const result = await ref[action]();
          expect(check).not.toHaveBeenCalled();
          expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
          expect(result).toBe(action === "hover" ? undefined : null);

          const refresh = watcher(file).onDidChange.mock.calls[0][0]({
            fsPath: file,
          });
          expect(await ref[action]()).toBeTruthy();
          await refresh;
          expect(check).toHaveBeenCalledTimes(1);
          expect(check).toHaveBeenCalledWith(file);
        } finally {
          check.mockRestore();
        }
        expect(await ref.hover()).toMatchObject(preview);
        expect(await ref.jump()).toMatchObject({
          uri: { fsPath: file },
          range: { start: { line: 2, character: 0 } },
        });
        expect(findFiles).not.toHaveBeenCalled();
        expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(1);
      },
    );
  });

  it("制約の参照を削除したときは間接参照先にも警告を戻す", async () => {
    fs.writeFileSync(file, "user.id={label}\nlabel=Label\n");
    code.set(main, 'class Form { @NotBlank(message="{user.id}") String id; }');
    await index();
    expect(unused.get(file)).toBeUndefined();
    jest.useFakeTimers();
    const text = 'class Form { @NotBlank(message="fixed") String id; }';
    onChangeDocCb!({
      document: makeJavaDoc(main, () => text),
      contentChanges: [{ text }],
    });
    await jest.advanceTimersByTimeAsync(500);
    expect(unused.get(file)?.map((d) => d.message)).toEqual([
      "Potentially unused message key: 'user.id'",
      "Potentially unused message key: 'label'",
    ]);
  });

  it("保存前の文言変更で別ファイルの参照先を保護し、破棄したら元に戻す", async () => {
    const labels = path.join(directory, "labels.properties");
    code.set(main, 'class Form { @NotBlank(message="{user.id}") String id; }');
    fs.writeFileSync(file, "user.id=User\n");
    fs.writeFileSync(labels, "label=Label\n");
    await index([file, labels]);
    expect(unused.get(labels)).toHaveLength(1);
    jest.useFakeTimers();
    const draft = propertiesDoc("user.id=User {label}\n");
    editLine(draft, 0, 12, " {label}");
    await jest.advanceTimersByTimeAsync(150);
    expect(unused.get(labels)).toBeUndefined();
    const second = propertiesDoc("user.id=User {label}!\n");
    editLine(second, 0, 20, "!");
    expect(actualUtils.getPropertyValue("user.id")).toBe("User {label}!");
    await onCloseDocCb!(second);
    expect(unused.get(labels)?.[0].message).toContain("'label'");
  });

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
    expect(actualUtils.isMessageFile({ fsPath: file } as Uri)).toBe(false);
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
    expect(unused.get(file)?.map((d) => d.range.start.line)).toEqual([0, 2]);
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
    editLine(propertiesDoc(last.replace("Old", "Older"), fallback), 1, 8, "er");
    jest.advanceTimersByTime(150);
    expect(actualUtils.getPropertyValue("CODE")).toBe("New!");
    expect(actualUtils.getPropertyValue("MSG001")).toBe("Message");
  });

  it.each(["properties", "yml", "yaml"])(
    "F12 は %s の未保存の移動・破棄・外部変更を Java と Kotlin に反映し検索を繰り返さない",
    async (ext) => {
      const providers = jest.requireMock(
        "../../src/editor/PropertiesDefinitionProvider",
      );
      const api = jest.requireMock("vscode");
      const original = providers.PropertiesDefinitionProvider;
      providers.PropertiesDefinitionProvider = jest.requireActual(
        "../../src/editor/PropertiesDefinitionProvider",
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
        const edited = propertiesDoc("# header\nMSG001: Pending\n", target);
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
    code.set(main, 'class Service { void run(){ notice.show("OTHER"); } }');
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
