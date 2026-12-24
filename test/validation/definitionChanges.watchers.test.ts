import {
  openTextDocument,
  findFiles,
  getConfiguration,
  onChangeDocCb,
  onSaveDocCb,
  onCloseDocCb,
  getCommandHandler,
  makeJavaDoc,
} from "../mocks/extension";
import {
  directory,
  file,
  warnings,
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

import { outputChannel } from "../../src/workspace/outputChannel";
import * as utils from "../../src/workspace/catalog";

describeDefinitionChanges(() => {
  it("一括検証は推論後の再検証まで設定を共有し、開始・未定義キー・完了だけを記録する", async () => {
    fs.writeFileSync(file, "MSG001=Message\nAUDIT001=Start\n");
    code.set(
      main,
      'class A { void f(Audit audit){ audit.write("AUDIT001"); } }',
    );
    code.set(other, 'class B { void f(Audit log){ log.write("AUDIT999"); } }');
    const { keys } = await index();
    getConfiguration.mockClear();
    validate.mockClear();
    const log = jest.mocked(outputChannel.appendLine);
    log.mockClear();

    await getCommandHandler(command)();

    expect(getConfiguration).toHaveBeenCalledTimes(1);
    expect(opened()).toEqual([main, other, page]);
    expect(
      validate.mock.calls.filter(([doc]) => doc.uri.fsPath === other),
    ).toHaveLength(2);
    expect(keys.get({ fsPath: other } as Uri)).toMatchObject([
      { message: expect.stringContaining("AUDIT999") },
    ]);
    expect(keys.get({ fsPath: page } as Uri)).toEqual([]);
    expect(log.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining("Starting full project validation"),
      expect.stringContaining("Undefined key detected: AUDIT999"),
      expect.stringContaining("Validation completed: 3 updated"),
    ]);
  });

  it("一括検証は通知前の YAML の変更だけを読み込み、編集中の properties は保持する", async () => {
    const yaml = path.join(directory, "labels.yaml");
    fs.writeFileSync(yaml, "OTHER: Text\n");
    const { counts } = await index([file, yaml]);
    const draft = propertiesDoc("MSG001=Preview {0}\n");
    onChangeDocCb!({
      document: draft,
      contentChanges: [{ text: draft.getText() }],
    });
    fs.writeFileSync(yaml, "OTHER: Text {0} {1}\n");
    await getCommandHandler(command)();
    expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(1);
    expect(utils.loadPropertyDefinitions).toHaveBeenCalledWith(
      expect.any(Array),
      expect.anything(),
      expect.objectContaining({ paths: new Set([yaml]) }),
    );
    expect(actualUtils.getPropertyValue("MSG001")).toBe("Preview {0}");
    expect(counts.get({ fsPath: main } as Uri)?.[0].message).toContain(
      "Placeholder count (1)",
    );
    expect(counts.get({ fsPath: other } as Uri)?.[0].message).toContain(
      "Placeholder count (2)",
    );
    await watcher(yaml).onDidChange.mock.calls[0][0]({ fsPath: yaml });
    await getCommandHandler(command)();
    expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(1);
  });

  it("次の一括検証で選択ファイルを取得し直し、Java と Kotlin の診断を更新する", async () => {
    const yaml = path.join(directory, "new.yaml");
    fs.writeFileSync(yaml, "OTHER: Other\n");
    const { keys } = await index([file, yaml]);
    expect(keys.get({ fsPath: main } as Uri)).toEqual([]);
    getConfiguration.mockReturnValue({
      get: (name: string, fallback: unknown) =>
        name === "propertyFileGlobs" ? ["new.yaml"] : fallback,
    });

    await getCommandHandler(command)();

    expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(1);
    for (const fsPath of [main, page]) {
      expect(keys.get({ fsPath } as Uri)).toMatchObject([
        { message: expect.stringContaining("MSG001") },
      ]);
    }
    expect(keys.get({ fsPath: other } as Uri)).toEqual([]);
  });

  it.each(["properties", "yml", "yaml"])(
    "%s の保存と複数の監視通知で参照元の Java と Kotlin だけを一度ずつ再検証する",
    async (ext) => {
      const target = path.join(directory, "labels." + ext);
      const first = "MSG001: Hello\n";
      const next = "MSG001: Hello {0}\n";
      fs.writeFileSync(target, first);
      fs.writeFileSync(file, "OTHER=Other\n");
      const { counts } = await index([target, file]);
      const change = watcher(target).onDidChange.mock.calls[0][0];
      const doc = propertiesDoc(next, target);
      fs.writeFileSync(target, next);
      const saved = onSaveDocCb!(doc);
      await Promise.all([saved, change(doc.uri), change(doc.uri)]);
      expect(utils.loadPropertyDefinitions).toHaveBeenCalledTimes(1);
      expect(findFiles).not.toHaveBeenCalled();
      expect(opened()).toEqual([main, page]);
      for (const fsPath of [main, page]) {
        expect(counts.get({ fsPath } as Uri)).toMatchObject([
          { message: expect.stringContaining("Placeholder count (1)") },
        ]);
      }
      await change(doc.uri);
      expect(opened()).toEqual([main, page]);

      openTextDocument.mockClear();
      fs.writeFileSync(target, first);
      await change(doc.uri);
      expect(opened()).toEqual([main, page]);
      expect(counts.get({ fsPath: main } as Uri)).toEqual([]);
      expect(counts.get({ fsPath: page } as Uri)).toEqual([]);
    },
  );

  it("選択外の properties と YAML を保存しても検索や検証をしない", async () => {
    await index();
    for (const name of ["app.properties", "app.yml", "app.yaml"]) {
      await onSaveDocCb!(propertiesDoc("a: b", path.join(directory, name)));
    }
    expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
    expect(findFiles).not.toHaveBeenCalled();
    expect(opened()).toEqual([]);
  });

  it("コメントと重複の変更では警告位置を更新し、未参照のキー追加でもソースを開かない", async () => {
    fs.writeFileSync(file, "MSG001=Message\nOLD=Old\n");
    await index();
    const text = "# note\nMSG001=Message\nOLD=Old\nOLD=Old\n";
    fs.writeFileSync(file, text);
    await onSaveDocCb!(propertiesDoc(text));
    expect(warnings.get(file)?.[0].range.start.line).toBe(3);
    expect(unused.get(file)?.[0].range.start.line).toBe(3);

    const clean = "# note\nMSG001=Message\nOLD=Old\nNEW=New\n";
    fs.writeFileSync(file, clean);
    await onSaveDocCb!(propertiesDoc(clean));
    expect(warnings.has(file)).toBe(false);
    expect(unused.get(file)?.map((d) => d.range.start.line)).toEqual([2, 3]);
    expect(opened()).toEqual([]);
  });

  it("未使用警告が無効でも定義の削除と再追加で未定義警告を更新する", async () => {
    const { keys } = await index([file], false);
    const doc = propertiesDoc("");
    fs.writeFileSync(file, "");
    await onSaveDocCb!(doc);
    expect(opened()).toEqual([main, page]);
    for (const fsPath of [main, page]) {
      expect(keys.get({ fsPath } as Uri)).toMatchObject([
        {
          message: expect.stringContaining("Undefined message key: 'MSG001'"),
        },
      ]);
    }
    fs.writeFileSync(file, "MSG001=\n");
    await onSaveDocCb!(propertiesDoc("MSG001=\n"));
    expect(opened()).toEqual([main, page, main, page]);
    expect(keys.get({ fsPath: main } as Uri)).toEqual([]);
    expect(keys.get({ fsPath: page } as Uri)).toEqual([]);
    expect(unused.size).toBe(0);
  });

  it("最後の定義ファイルの削除と再作成でも無関係なソースは開かない", async () => {
    const { keys } = await index();
    const events = watcher(file);
    fs.unlinkSync(file);
    await events.onDidDelete.mock.calls[0][0]({ fsPath: file });
    expect(opened()).toEqual([main, page]);
    expect(keys.get({ fsPath: page } as Uri)).toHaveLength(1);
    openTextDocument.mockClear();
    fs.writeFileSync(file, "MSG001=Restored\n");
    await events.onDidCreate.mock.calls[0][0]({ fsPath: file });
    expect(opened()).toEqual([main, page]);
    expect(keys.get({ fsPath: page } as Uri)).toEqual([]);
  });

  it("定義の追加で独自メソッドの推論が変わる別ファイルの警告も更新する", async () => {
    code.set(
      main,
      'class A { void f(Audit audit){ audit.write("AUDIT001"); } }',
    );
    code.set(other, 'class B { void f(Audit log){ log.write("AUDIT999"); } }');
    const { keys } = await index();
    expect(keys.get({ fsPath: other } as Uri)).toEqual([]);
    const text = "MSG001=Message\nAUDIT001=Start\n";
    fs.writeFileSync(file, text);
    await onSaveDocCb!(propertiesDoc(text));
    expect(opened().sort()).toEqual([main, other].sort());
    expect(keys.get({ fsPath: other } as Uri)).toMatchObject([
      { message: expect.stringContaining("AUDIT999") },
    ]);
    openTextDocument.mockClear();
    fs.writeFileSync(file, "MSG001=Message\n");
    await onSaveDocCb!(propertiesDoc("MSG001=Message\n"));
    expect(opened().sort()).toEqual([main, other].sort());
    expect(keys.get({ fsPath: other } as Uri)).toEqual([]);
  });

  it.each([
    ["__proto__", "yml"],
    ["constructor", "properties"],
  ])(
    "空の優先定義 %s がある間だけ、Java と Kotlin の両方で下位の引数診断を抑える",
    async (key, format) => {
      const lower = path.join(directory, "fallback." + format);
      const entry = key + "=\n";
      fs.writeFileSync(file, entry);
      fs.writeFileSync(
        lower,
        format === "yml" ? key + ": 'Text {0}'\n" : key + "=Text {0}\n",
      );
      for (const source of [main, page]) {
        code.set(source, code.get(source)!.replace("MSG001", key));
      }
      const { keys, counts } = await index([file, lower]);
      const verify = (value: string, count: number) => {
        expect(actualUtils.getPropertyValue(key)).toBe(value);
        for (const fsPath of [main, page]) {
          const uri = { fsPath } as Uri;
          expect(keys.get(uri)).toEqual([]);
          expect(counts.get(uri)).toHaveLength(count);
        }
      };
      verify("", 0);
      for (const text of ["# use fallback\n", entry]) {
        fs.writeFileSync(file, text);
        await onSaveDocCb!(propertiesDoc(text));
        if (text === entry) {
          verify("", 0);
        } else {
          verify("Text {0}", 1);
        }
      }
    },
  );

  it("優先順位の低い定義は保存しても再検証せず、上位の削除時に最新値へ切り替える", async () => {
    const lower = path.join(directory, "fallback.yml");
    fs.writeFileSync(lower, "MSG001: Previous\n");
    const { counts } = await index([file, lower]);
    fs.writeFileSync(lower, "MSG001: 'Fallback {0}'\n");
    await watcher(lower).onDidChange.mock.calls[0][0]({ fsPath: lower });
    expect(opened()).toEqual([]);
    expect(actualUtils.getPropertyValue("MSG001")).toBe("Message");
    fs.writeFileSync(file, "# fallback\n");
    await onSaveDocCb!(propertiesDoc("# fallback\n"));
    expect(opened()).toEqual([main, page]);
    expect(actualUtils.getPropertyValue("MSG001")).toBe("Fallback {0}");
    expect(counts.get({ fsPath: main } as Uri)).toHaveLength(1);
  });

  it("編集中のプレビューと保存前の診断を区別し、変更の破棄でも診断を戻す", async () => {
    const { counts } = await index();
    const edit = propertiesDoc("MSG001=Message {0}\n");
    onChangeDocCb!({
      document: edit,
      contentChanges: [{ text: edit.getText() }],
    });
    expect(actualUtils.getPropertyValue("MSG001")).toBe("Message {0}");
    fs.writeFileSync(file, edit.getText());
    await onSaveDocCb!(edit);
    expect(opened()).toEqual([main, page]);
    const draft = propertiesDoc("MSG001=Draft\n");
    onChangeDocCb!({
      document: draft,
      contentChanges: [{ text: draft.getText() }],
    });
    await getCommandHandler(command)();
    expect(counts.get({ fsPath: page } as Uri)).toEqual([]);
    await onCloseDocCb!(draft);
    expect(counts.get({ fsPath: page } as Uri)).toHaveLength(1);
  });

  it("YAML の構文エラーの発生と解消では他のキーの未定義判定も更新する", async () => {
    const yaml = path.join(directory, "empty.yaml");
    fs.writeFileSync(yaml, "# empty\n");
    const { keys } = await index([file, yaml]);
    const uri = { fsPath: other } as Uri;
    const warnings = keys.get(uri);
    expect(warnings).toMatchObject([
      {
        message: expect.stringContaining("Undefined message key: 'OTHER'"),
      },
    ]);
    for (const text of ["broken: [", "# fixed\n"]) {
      fs.writeFileSync(yaml, text);
      await onSaveDocCb!(propertiesDoc(text, yaml));
      expect(opened()).toEqual([]);
      expect(keys.get(uri)).toEqual(text === "broken: [" ? [] : warnings);
      expect(actualUtils.hasInvalidMessageFile).toBe(text === "broken: [");
      openTextDocument.mockClear();
    }
  });

  it("構文エラー中に追加した参照を復旧時に反映し、修正済みの警告は復活させない", async () => {
    const yaml = path.join(directory, "more.yml");
    fs.writeFileSync(yaml, "# empty\n");
    const { keys } = await index([file, yaml]);
    const save = async (text: string) => {
      fs.writeFileSync(yaml, text);
      await onSaveDocCb!(propertiesDoc(text, yaml));
    };
    await save("broken: [");
    code.set(other, 'messageSource.getMessage("MSG001", null, locale);');
    code.set(page, 'fun run() = messageSource.getMessage("NEW", null, locale)');
    await getCommandHandler(command)();
    expect(keys.get({ fsPath: page } as Uri)).toEqual([]);
    openTextDocument.mockClear();
    await save("# fixed\n");
    expect(opened()).toEqual([]);
    expect(keys.get({ fsPath: other } as Uri)).toEqual([]);
    expect(keys.get({ fsPath: page } as Uri)).toMatchObject([
      {
        message: expect.stringContaining("Undefined message key: 'NEW'"),
      },
    ]);
  });

  it("YAML 修復時に編集待ちの Java だけを確認し、修正前の未定義警告を戻さない", async () => {
    const yaml = path.join(directory, "broken.yml");
    fs.writeFileSync(yaml, "broken: [");
    const { keys } = await index([file, yaml]);
    jest.useFakeTimers();
    const text = 'messageSource.getMessage("MSG001", null, locale);';
    code.set(other, text);
    onChangeDocCb!({
      document: makeJavaDoc(other, () => text),
      contentChanges: [{ text }],
    });
    fs.writeFileSync(yaml, "# fixed\n");
    await onSaveDocCb!(propertiesDoc("# fixed\n", yaml));
    expect(opened()).toEqual([other]);
    expect(keys.get({ fsPath: other } as Uri)).toEqual([]);
    await jest.advanceTimersByTimeAsync(500);
    expect(opened()).toEqual([other]);
  });

  it("複数のYAMLが壊れても最後の修復まで未定義警告を抑制し、変更した定義の参照元だけを開く", async () => {
    const a = path.join(directory, "a.yaml");
    const b = path.join(directory, "b.yml");
    fs.writeFileSync(a, "broken: [");
    fs.writeFileSync(b, "broken: [");
    const { keys, counts } = await index([a, b, file]);
    const uri = { fsPath: other } as Uri;
    expect(keys.get(uri)).toEqual([]);
    fs.writeFileSync(a, "MSG001: Updated {0}\n");
    await watcher(a).onDidChange.mock.calls[0][0]({ fsPath: a });
    expect(opened()).toEqual([main, page]);
    expect(counts.get({ fsPath: page } as Uri)).toHaveLength(1);
    expect(keys.get(uri)).toEqual([]);
    openTextDocument.mockClear();
    fs.writeFileSync(b, "OTHER: Now defined\n");
    await watcher(b).onDidChange.mock.calls[0][0]({ fsPath: b });
    expect(opened()).toEqual([other]);
    expect(keys.get(uri)).toEqual([]);
    expect(counts.get({ fsPath: page } as Uri)).toHaveLength(1);
  });
});
