import {
  findFiles,
  getConfiguration,
  createFileSystemWatcher,
  onSaveDocCb,
  onConfigChangeCb,
  getCommandHandler,
  context,
} from "../mocks/extension";
import {
  directory,
  file,
  warnings,
  actualUtils,
  describeMessageWarnings,
} from "../mocks/messageWorkspace";

import * as fs from "fs";
import * as path from "path";

import { activate } from "../../src/extension";

describeMessageWarnings(() => {
  it("起動時に2回目以降のキーだけに警告し、最初の定義行を示す", async () => {
    fs.writeFileSync(
      file,
      [
        "# title=comment",
        "title=First",
        "  ! title=ignored",
        "",
        "  title = First",
        "Title=Different key",
        "\ttitle=Last=Value",
      ].join("\r\n"),
    );
    await activate(context);

    expect(warnings.get(file)).toMatchObject(
      [4, 6].map((line, index) => ({
        code: "duplicatePropertyKey",
        severity: 1,
        message: "Duplicate property key 'title'. First defined on line 2.",
        range: {
          start: { line, character: index === 0 ? 2 : 1 },
          end: { line, character: index === 0 ? 7 : 6 },
        },
      })),
    );
    expect(actualUtils.getPropertyValue("title")).toBe("Last=Value");
    await getCommandHandler("java-message-key-navigator.validateAll")();
    expect(warnings.get(file)).toHaveLength(2);
  });

  it("別ファイルの同名キーと、複数パターンで見つかる同じファイルには警告しない", async () => {
    const other = path.join(directory, "other.properties");
    fs.writeFileSync(file, "title=First\n");
    fs.writeFileSync(other, "title=Second\n");
    getConfiguration.mockReturnValue({
      get: () => ["messages.properties", "*.properties"],
    });
    findFiles.mockImplementation(async (glob: string) =>
      (glob === "*.properties" ? [file, other] : [file]).map((fsPath) => ({
        fsPath,
      })),
    );
    await activate(context);

    expect(warnings.size).toBe(0);
    expect(actualUtils.getPropertyValue("title")).toBe("First");
  });

  it("区切り記号が異なる定義とエスケープされた同じキーの重複を検出する", async () => {
    fs.writeFileSync(
      file,
      [
        "title:First",
        "title Second",
        "title=Third",
        "user.name=Name",
        "  user\\u002ename = Display name",
      ].join("\n"),
    );
    await activate(context);

    expect(warnings.get(file)).toMatchObject([
      {
        message: "Duplicate property key 'title'. First defined on line 1.",
        range: { start: { line: 1 } },
      },
      {
        message: "Duplicate property key 'title'. First defined on line 1.",
        range: { start: { line: 2 } },
      },
      {
        message: "Duplicate property key 'user.name'. First defined on line 4.",
        range: {
          start: { line: 4, character: 2 },
          end: { line: 4, character: 16 },
        },
      },
    ]);
  });

  it("値の続きと、等号を含む異なるキーを重複扱いしない", async () => {
    fs.writeFileSync(
      file,
      [
        "title=First",
        "description=Part one\\",
        "  title=Part two",
        "option\\=a=First",
        "option\\=b=Second",
      ].join("\n"),
    );
    await activate(context);

    expect(warnings.size).toBe(0);
    expect(actualUtils.getPropertyValue("title")).toBe("First");
    expect(actualUtils.getPropertyValue("description")).toBe(
      "Part onetitle=Part two",
    );
    expect(actualUtils.getPropertyValue("option=a")).toBe("First");
    expect(actualUtils.getPropertyValue("option=b")).toBe("Second");
  });

  it("キーの末尾1文字が次の行にある場合は続きの文字まで警告範囲に含める", async () => {
    fs.writeFileSync(file, "name=First\n  nam\\\n    e=Second");
    await activate(context);

    expect(warnings.get(file)).toMatchObject([
      {
        message: "Duplicate property key 'name'. First defined on line 1.",
        range: {
          start: { line: 1, character: 2 },
          end: { line: 2, character: 5 },
        },
      },
    ]);
  });

  it("保存時に重複したキーを再検証し、解消した警告だけを消す", async () => {
    fs.writeFileSync(file, "name=\nname=Name\n");
    await activate(context);
    expect(warnings.get(file)).toHaveLength(1);

    const doc = { languageId: "properties", uri: { fsPath: file } };
    fs.writeFileSync(file, "name=Name\ncode=100\ncode=200\n");
    onSaveDocCb?.(doc);
    await getCommandHandler("java-message-key-navigator.validateAll")();
    expect(warnings.get(file)).toMatchObject([
      {
        message: "Duplicate property key 'code'. First defined on line 2.",
      },
    ]);

    fs.writeFileSync(file, "name=Name\ncode=200\n");
    onSaveDocCb?.(doc);
    await getCommandHandler("java-message-key-navigator.validateAll")();
    expect(warnings.has(file)).toBe(false);
  });

  it("ファイルを削除すると警告を消し、再作成したら再検証する", async () => {
    fs.writeFileSync(file, "key=one\nkey=two");
    await activate(context);
    expect(warnings.get(file)).toHaveLength(1);
    const index = createFileSystemWatcher.mock.calls.findIndex(
      ([glob]) => glob === "messages.properties",
    );
    const watcher = createFileSystemWatcher.mock.results[index].value;

    fs.unlinkSync(file);
    await watcher.onDidDelete.mock.calls[0][0]({ fsPath: file });
    expect(warnings.has(file)).toBe(false);

    fs.writeFileSync(file, "key=one\nkey=two");
    await watcher.onDidCreate.mock.calls[0][0]({ fsPath: file });
    expect(warnings.get(file)).toHaveLength(1);
  });

  it("検索対象から外したファイルの警告を消す", async () => {
    fs.writeFileSync(file, "key=one\nkey=two");
    await activate(context);
    expect(warnings.get(file)).toHaveLength(1);

    getConfiguration.mockReturnValue({ get: () => [] });
    onConfigChangeCb?.({ affectsConfiguration: () => true });
    await getCommandHandler("java-message-key-navigator.validateAll")();
    expect(warnings.has(file)).toBe(false);
  });
});
