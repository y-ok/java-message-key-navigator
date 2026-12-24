import {
  JAVA_INCLUDE_PATTERN,
  openTextDocument,
  createFileSystemWatcher,
  onChangeDocCb,
  onSaveDocCb,
  javaWatcher,
  mockWorkspace,
  flushMicrotasks,
  getCommandHandler,
  makeJavaDoc,
} from "../mocks/extension";
import {
  directory,
  file,
  unused,
  actualUtils,
  command,
  propertiesDoc,
} from "../mocks/messageWorkspace";
import {
  main,
  page,
  other,
  code,
  validate,
  index,
  watcher,
  opened,
  describeDefinitionChanges,
} from "../mocks/workspaceScan";

import * as fs from "fs";
import * as path from "path";
import type { Uri } from "vscode";

import * as utils from "../../src/workspace/catalog";

describeDefinitionChanges(() => {
  it("制約メッセージの候補をソースから消したら未使用警告を戻す", async () => {
    fs.writeFileSync(file, "user.id=User\n");
    code.set(main, 'class Form { @Required(message="{user.id}") String id; }');
    await index();
    expect(unused.get(file)).toBeUndefined();
    jest.useFakeTimers();
    const text = "class Form {}";
    const document = makeJavaDoc(main, () => text);
    onChangeDocCb!({ document, contentChanges: [{ text }] });
    await jest.advanceTimersByTimeAsync(500);
    expect(unused.get(file)?.map((d) => d.message)).toEqual([
      "Potentially unused message key: 'user.id'",
    ]);
    expect(opened()).toEqual([]);
  });

  it("制約メッセージと同じ綴りの通常キーを追加・削除しても未使用判定が追従する", async () => {
    const second = path.join(directory, "other.properties");
    fs.writeFileSync(file, "log.msg=Normal\n");
    fs.writeFileSync(second, "# empty\n");
    code.set(main, 'class A { @Log(message="{log.msg}") void run() {} }');
    await index([file, second]);
    const save = async (text: string) => {
      fs.writeFileSync(second, text);
      await onSaveDocCb!(propertiesDoc(text, second));
    };
    expect(unused.get(file)).toBeUndefined();
    await save("{log.msg}=Literal\n");
    expect(unused.get(second)).toBeUndefined();
    expect(unused.get(file)?.map((d) => d.message)).toEqual([
      "Potentially unused message key: 'log.msg'",
    ]);
    await save("# empty\n");
    expect(unused.get(file)).toBeUndefined();
    expect(opened()).toEqual([]);
    code.set(main, "class A {}");
    await getCommandHandler(command)();
    expect(unused.get(file)?.map((d) => d.message)).toEqual([
      "Potentially unused message key: 'log.msg'",
    ]);
  });

  it.each(["properties", "yml", "yaml"])(
    "%s の文言だけを変更したときは Java と Kotlin を開き直さず、番号が変われば両方の診断を更新する",
    async (ext) => {
      const target = path.join(directory, "wording." + ext);
      fs.writeFileSync(target, "MSG001: From {0} to {1}\n");
      const { counts } = await index([target]);
      const before = counts.get({ fsPath: page } as Uri);
      expect(before?.[0].message).toContain("Placeholder count (2)");
      const save = async (message: string) => {
        const next = "MSG001: " + message + "\n";
        fs.writeFileSync(target, next);
        await onSaveDocCb!(propertiesDoc(next, target));
      };
      await save("To {1} from {0,number} ({1})");
      expect(opened()).toEqual([]);
      expect(counts.get({ fsPath: page } as Uri)).toBe(before);
      expect(actualUtils.getPropertyValue("MSG001")).toBe(
        "To {1} from {0,number} ({1})",
      );

      await save("To {2} from {0}");
      expect(opened()).toEqual([main, page]);
      for (const fsPath of [main, page]) {
        expect(counts.get({ fsPath } as Uri)?.[0].message).toContain(
          "invalid ordering",
        );
      }
      openTextDocument.mockClear();
      await save("Invalid {0");
      expect(opened()).toEqual([main, page]);
      expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
      await save("Valid {0}");
      expect(counts.get({ fsPath: page } as Uri)?.[0].message).toContain(
        "Placeholder count (1)",
      );
    },
  );

  it("文言変更と引数変更を同時に保存しても、引数変更を参照するソースだけを再検証する", async () => {
    code.set(
      main,
      'class Service { void run(){ messageSource.getMessage("MSG001", null, locale); messageSource.getMessage("OTHER", null, locale); } }',
    );
    fs.writeFileSync(file, "MSG001=First\nOTHER=Second\n");
    const { counts } = await index();
    const text = "MSG001=Changed\nOTHER=Second {0}\n";
    fs.writeFileSync(file, text);
    await onSaveDocCb!(propertiesDoc(text));
    expect(opened().sort()).toEqual([main, other].sort());
    expect(counts.get({ fsPath: main } as Uri)).toHaveLength(1);
    expect(counts.get({ fsPath: other } as Uri)).toHaveLength(1);
    expect(counts.get({ fsPath: page } as Uri)).toEqual([]);
    expect(actualUtils.getPropertyValue("MSG001")).toBe("Changed");
  });

  it("プレースホルダーのない文言は再検証せず、空文字への変更や引用符の解除を区別する", async () => {
    code.set(
      main,
      'messageSource.getMessage("MSG001", new Object[]{name}, locale);',
    );
    const { counts } = await index();
    const save = async (value: string) => {
      const text = "MSG001=" + value + "\n";
      fs.writeFileSync(file, text);
      await onSaveDocCb!(propertiesDoc(text));
    };
    await save("Plain text");
    await save("Quoted '{0}'");
    expect(opened()).toEqual([]);
    expect(counts.get({ fsPath: main } as Uri)).toHaveLength(1);
    await save("");
    expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
    await save("No arguments");
    expect(counts.get({ fsPath: main } as Uri)).toHaveLength(1);
    await save("Hello {0}");
    expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
    expect(counts.get({ fsPath: page } as Uri)).toHaveLength(1);
  });

  it("文言と同時に編集した Java の検証を先に行い、変更のない Kotlin の診断を維持する", async () => {
    const { keys } = await index();
    jest.useFakeTimers();
    try {
      const edited = 'messageSource.getMessage("MISSING", null, locale);';
      code.set(main, edited);
      onChangeDocCb!({
        document: makeJavaDoc(main, () => edited),
        contentChanges: [{ text: edited }],
      });
      const text = "MSG001=Updated\n";
      fs.writeFileSync(file, text);
      await onSaveDocCb!(propertiesDoc(text));
      expect(opened()).toEqual([main]);
      expect(keys.get({ fsPath: main } as Uri)?.[0].message).toContain(
        "MISSING",
      );
      expect(keys.get({ fsPath: page } as Uri)).toEqual([]);
      validate.mockClear();
      await jest.advanceTimersByTimeAsync(500);
      expect(validate).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("文言保存の後に届いた外部の Java 変更通知で新しい参照を検証する", async () => {
    const { keys } = await index();
    code.set(main, 'messageSource.getMessage("MISSING", null, locale);');
    fs.writeFileSync(file, "MSG001=Updated\n");
    await onSaveDocCb!(propertiesDoc("MSG001=Updated\n"));
    expect(opened()).toEqual([]);
    javaWatcher.change!({ fsPath: main, scheme: "file" });
    await flushMicrotasks(40);
    expect(opened()).toEqual([main]);
    expect(keys.get({ fsPath: main } as Uri)?.[0].message).toContain("MISSING");
  });

  it.each(["java", "kotlin"])(
    "%s の参照変更は同名キーを持つファイルだけ更新し、最後の参照を外すと警告を戻す",
    async (language) => {
      const lower = path.join(directory, "lower.yaml");
      const stable = path.join(directory, "other.yml");
      fs.writeFileSync(file, "MSG001=Message\nNEXT=Next\nKEEP=Keep\n");
      fs.writeFileSync(lower, "NEXT: Fallback\n");
      fs.writeFileSync(stable, "UNRELATED: Other\n");
      await index([file, lower, stable]);
      const previous = unused.get(stable);
      const keep = unused.get(file)![1];
      const write = jest.spyOn(unused, "set");
      const clear = jest.spyOn(unused, "clear");
      const remove = jest.spyOn(unused, "delete");
      try {
        const kotlin = language === "kotlin";
        const source = kotlin ? page : main;
        const initial = code.get(source)!;
        const watcherIndex = createFileSystemWatcher.mock.calls.findIndex(
          ([glob]) => glob === (kotlin ? "**/*.kt" : JAVA_INCLUDE_PATTERN),
        );
        const event =
          createFileSystemWatcher.mock.results[watcherIndex].value.onDidChange
            .mock.calls[0][0];
        const update = async (text: string) => {
          code.set(source, text);
          event({ fsPath: source, scheme: "file" });
          await flushMicrotasks(40);
        };
        await update(initial.replace("MSG001", "NEXT"));
        expect(write.mock.calls.map(([path]) => path)).toEqual([file]);
        expect(remove.mock.calls).toEqual([[lower]]);
        expect(unused.get(file)).toEqual([keep]);
        expect(unused.get(file)![0]).toBe(keep);
        expect(unused.has(lower)).toBe(false);

        write.mockClear();
        await update(initial);
        expect(write.mock.calls.map(([path]) => path)).toEqual([file, lower]);
        expect(unused.get(file)![0].message).toContain("'NEXT'");
        expect(unused.get(lower)![0].message).toContain("'NEXT'");
        expect(unused.get(stable)).toBe(previous);
        expect(clear).not.toHaveBeenCalled();
      } finally {
        write.mockRestore();
        remove.mockRestore();
        clear.mockRestore();
      }
    },
  );

  it("Kotlin の動的キーの接頭辞を変更しても対象外の警告は再設定しない", async () => {
    const lower = path.join(directory, "lower.yml");
    fs.writeFileSync(file, "OLD.1=Old\nNEW.1=New\n");
    fs.writeFileSync(lower, "KEEP: Stable\n");
    code.set(
      page,
      'fun run(n:Int) = messageSource.getMessage("OLD.$n", null, locale)',
    );
    await index([file, lower]);
    const previous = unused.get(lower);
    expect(unused.get(file)?.map((d) => d.message)).toEqual([
      expect.stringContaining("'NEW.1'"),
    ]);
    const watcherIndex = createFileSystemWatcher.mock.calls.findIndex(
      ([glob]) => glob === "**/*.kt",
    );
    const change =
      createFileSystemWatcher.mock.results[watcherIndex].value.onDidChange.mock
        .calls[0][0];
    for (const text of [
      'fun run(n:Int) = messageSource.getMessage("NEW.$n", null, locale)',
      'fun run(id:Int) = messageSource.getMessage("NEW.$id", null, locale)',
    ]) {
      code.set(page, text);
      change({ fsPath: page, scheme: "file" });
      await flushMicrotasks(40);
      expect(unused.get(file)?.map((d) => d.message)).toEqual([
        expect.stringContaining("'OLD.1'"),
      ]);
      expect(unused.get(lower)).toBe(previous);
    }
  });

  it.each(["properties", "yml", "yaml"])(
    "優先する %s の追加と削除では新規ファイルだけを読み、Java と Kotlin の診断を切り替える",
    async (ext) => {
      const preferred = path.join(directory, "preferred." + ext);
      const fallback = path.join(directory, "fallback.yaml");
      fs.writeFileSync(fallback, "OTHER: Stable\n");
      const { counts } = await index([preferred, file, fallback]);
      const read = jest.spyOn(require("fs"), "readFileSync");
      const filesRead = () =>
        read.mock.calls
          .map(([name]) => name)
          .filter((name) => [preferred, file, fallback].includes(String(name)));
      try {
        fs.writeFileSync(preferred, "MSG001: Hello {0}\nNEW: New\n");
        await watcher(preferred).onDidCreate.mock.calls[0][0]({
          fsPath: preferred,
        });
        expect(filesRead()).toEqual([preferred]);
        expect(actualUtils.getPropertyValue("MSG001")).toBe("Hello {0}");
        expect(unused.get(preferred)![0].message).toContain("'NEW'");
        expect(opened()).toEqual([main, page]);
        for (const fsPath of [main, page]) {
          expect(counts.get({ fsPath } as Uri)?.[0].message).toContain(
            "Placeholder count (1)",
          );
        }
        read.mockClear();
        openTextDocument.mockClear();
        fs.unlinkSync(preferred);
        await watcher(preferred).onDidDelete.mock.calls[0][0]({
          fsPath: preferred,
        });
        expect(filesRead()).toEqual([]);
        expect(actualUtils.getPropertyValue("MSG001")).toBe("Message");
        expect(unused.has(preferred)).toBe(false);
        expect(opened()).toEqual([main, page]);
        for (const fsPath of [main, page]) {
          expect(counts.get({ fsPath } as Uri)).toEqual([]);
        }
      } finally {
        read.mockRestore();
      }
    },
  );

  it("再検索で未保存の内容と同時に差し替えたファイルを反映し、編集破棄後はディスクの値に戻す", async () => {
    const yaml = path.join(directory, "labels.yml");
    const added = path.join(directory, "new.properties");
    fs.writeFileSync(yaml, "OTHER: First\n");
    const { counts } = await index([file, yaml, added]);
    mockWorkspace.textDocuments = [
      { ...propertiesDoc("MSG001=Editing {0}\n"), isDirty: true },
    ];
    fs.writeFileSync(yaml + ".tmp", "OTHER: Later\n");
    fs.renameSync(yaml + ".tmp", yaml);
    fs.writeFileSync(added, "EXTRA=Extra\n");
    await watcher(added).onDidCreate.mock.calls[0][0]({ fsPath: added });
    expect(actualUtils.getPropertyValue("OTHER")).toBe("Later");
    expect(actualUtils.getPropertyValue("MSG001")).toBe("Editing {0}");
    expect(counts.get({ fsPath: main } as Uri)).toHaveLength(1);
    mockWorkspace.textDocuments = [];
    fs.unlinkSync(added);
    await watcher(added).onDidDelete.mock.calls[0][0]({ fsPath: added });
    expect(actualUtils.getPropertyValue("MSG001")).toBe("Message");
    expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
  });

  it("警告付きの定義ファイルを削除しても別のファイルの未使用警告を保持する", async () => {
    const yaml = path.join(directory, "archive.yaml");
    fs.writeFileSync(file, "MSG001=Message\nKEEP=Keep\n");
    fs.writeFileSync(yaml, "OLD: Previous\n");
    await index([file, yaml]);
    const previous = unused.get(file);
    expect(unused.get(yaml)![0].message).toContain("'OLD'");
    fs.unlinkSync(yaml);
    await watcher(yaml).onDidDelete.mock.calls[0][0]({ fsPath: yaml });
    expect(unused.has(yaml)).toBe(false);
    expect(unused.get(file)).toBe(previous);
    expect(unused.get(file)![0].message).toContain("'KEEP'");
  });

  it.each(["properties", "yml", "yaml"])(
    "%s の保存と監視通知が前後しても同じ版は一度だけ読み、同じ長さの外部更新を反映する",
    async (ext) => {
      const target = path.join(directory, "labels." + ext);
      fs.writeFileSync(target, "MSG001: First\n");
      const { counts } = await index([target]);
      const change = watcher(target).onDidChange.mock.calls[0][0];
      const read = jest.spyOn(require("fs"), "readFileSync");
      const reads = () =>
        read.mock.calls.filter(([name]) => name === target).length;
      try {
        const saved = propertiesDoc("MSG001: Hello {0}\n", target);
        fs.writeFileSync(target, saved.getText());
        await onSaveDocCb!(saved);
        await change(saved.uri);
        expect(reads()).toBe(1);
        expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(1);
        expect(counts.get({ fsPath: page } as Uri)).toHaveLength(1);

        const updated = propertiesDoc("MSG001: Hello all\n", target);
        const temp = target + ".tmp";
        fs.writeFileSync(temp, updated.getText());
        fs.renameSync(temp, target);
        await change(updated.uri);
        await onSaveDocCb!(updated);
        expect(reads()).toBe(2);
        expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(2);
        expect(actualUtils.getPropertyValue("MSG001")).toBe("Hello all");
        expect(counts.get({ fsPath: page } as Uri)).toEqual([]);
        expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
      } finally {
        read.mockRestore();
      }
    },
  );

  it("同時に届いた監視通知から読込済みの保存分だけを除き、別ファイルの変更を反映する", async () => {
    const yaml = path.join(directory, "labels.yml");
    fs.writeFileSync(yaml, "OTHER: Old\n");
    await index([file, yaml]);
    const saved = propertiesDoc("MSG001=Saved {0}\n");
    fs.writeFileSync(file, saved.getText());
    await onSaveDocCb!(saved);
    openTextDocument.mockClear();
    fs.writeFileSync(yaml, "OTHER: Updated {0}\n");
    const read = jest.spyOn(require("fs"), "readFileSync");
    try {
      await Promise.all([
        watcher(file).onDidChange.mock.calls[0][0](saved.uri),
        watcher(yaml).onDidChange.mock.calls[0][0]({ fsPath: yaml }),
      ]);
      expect(read.mock.calls.filter(([name]) => name === file)).toHaveLength(0);
      expect(read.mock.calls.filter(([name]) => name === yaml)).toHaveLength(1);
      expect(actualUtils.getPropertyValue("OTHER")).toBe("Updated {0}");
      expect(opened()).toEqual([other]);
    } finally {
      read.mockRestore();
    }
  });
});
