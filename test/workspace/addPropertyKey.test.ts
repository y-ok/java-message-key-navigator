import {
  directory,
  editor,
  writeFile,
  findFiles,
  setupCatalog,
} from "../mocks/catalog";

import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";

import {
  addPropertyKey,
  findPropertyLocation,
  getAllPropertyKeys,
  getPropertyValue,
  isMessageFile,
  isPropertyDefined,
  loadPropertyDefinitions,
  readPropertiesFile,
} from "../../src/workspace/catalog";

describe("utils.ts", () => {
  let globs: string[];
  beforeEach(() => {
    globs = [];
  });
  setupCatalog(() => globs);

  describe("メッセージファイルの安全な更新", () => {
    it("BOM 付きの先頭キーは重複追加せず、新規キーの挿入後も BOM を先頭に保つ", async () => {
      const raw = "\uFEFFPLF3053=対象\r\n";
      const file = writeFile("messages.properties", raw);
      await addPropertyKey("PLF3053", file);
      expect(fs.readFileSync(file, "utf8")).toBe(raw);
      expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
      await addPropertyKey("PLF3052", file);
      expect(fs.readFileSync(file, "utf8")).toBe(
        "\uFEFFPLF3052=\r\nPLF3053=対象\r\n",
      );
    });

    it("広い glob に一致した JSON は読み込まず、絶対パスで直接指定しても変更しない", async () => {
      const raw = '{"title":"Welcome"}';
      const json = writeFile("messages.json", raw);
      const properties = writeFile("messages.properties", "MSG=OK");
      const yaml = writeFile("messages.yml", "LABEL: Title");
      globs = ["messages.*"];
      findFiles(json, properties, yaml);
      await loadPropertyDefinitions();
      expect(getAllPropertyKeys()).toEqual(["MSG", "LABEL"]);
      expect(isMessageFile(vscode.Uri.file(json))).toBe(false);
      await addPropertyKey("NEW", json);
      expect(fs.readFileSync(json, "utf8")).toBe(raw);
      expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(1);
      expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
      expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
    });

    it("末尾に未完の継続行があれば追加を拒否し、ファイルとキャッシュを維持する", async () => {
      const raw = "MAIN=hello\\";
      const file = writeFile("messages.properties", raw);
      globs = ["messages.properties"];
      findFiles(file);
      await loadPropertyDefinitions();
      await addPropertyKey("NEXT", file);
      expect(fs.readFileSync(file, "utf8")).toBe(raw);
      expect(isPropertyDefined("NEXT")).toBe(false);
      expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
      expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
      expect(vscode.window.showTextDocument).not.toHaveBeenCalled();
    });

    it("末尾の二重バックスラッシュは保持し、独立したキーを追加する", async () => {
      const raw = "MAIN=hello\\\\";
      const file = writeFile("messages.properties", raw);
      await addPropertyKey("NEXT", file);
      expect(fs.readFileSync(file, "utf8")).toBe(raw + "\nNEXT=");
      findFiles(file);
      await loadPropertyDefinitions(["messages.properties"]);
      expect(getPropertyValue("MAIN")).toBe("hello\\");
      expect(getPropertyValue("NEXT")).toBe("");
    });

    it.each([true, false])(
      "未保存またはディスクと異なる properties には書き込まない（isDirty=%s）",
      async (isDirty) => {
        const file = writeFile("messages.properties", "A=old");
        const workspace = vscode.workspace as any;
        const save = jest.fn();
        workspace.textDocuments = [
          {
            uri: { scheme: "file", fsPath: file },
            isDirty,
            getText: () => "A=unsaved",
            save,
          },
        ];
        try {
          await addPropertyKey("B", file);
          expect(fs.readFileSync(file, "utf8")).toBe("A=old");
          expect(save).not.toHaveBeenCalled();
          expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
          expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
          expect(isPropertyDefined("B")).toBe(false);
        } finally {
          delete workspace.textDocuments;
        }
      },
    );

    it("開いている properties の既存行を置き換えず、エディターに挿入して保存する", async () => {
      const raw = "A=first\r\nC=third";
      const file = writeFile("messages.properties", raw);
      const workspace = vscode.workspace as any;
      const api = vscode as any;
      const uri = { scheme: "file", fsPath: file };
      const insert = jest.fn();
      const save = jest.fn().mockResolvedValue(true);
      const positionAt = jest.fn().mockReturnValue(new vscode.Position(1, 0));
      workspace.textDocuments = [
        { uri, getText: () => raw, isDirty: false, positionAt, save },
      ];
      workspace.applyEdit = jest.fn().mockResolvedValue(true);
      api.WorkspaceEdit = class {
        insert = insert;
      };
      try {
        await addPropertyKey("B", file);
        expect(positionAt).toHaveBeenCalledWith(raw.indexOf("C="));
        expect(insert).toHaveBeenCalledWith(
          uri,
          new vscode.Position(1, 0),
          "B=\r\n",
        );
        expect(save).toHaveBeenCalledTimes(1);
        expect(fs.readFileSync(file, "utf8")).toBe(raw);
        expect(getPropertyValue("B")).toBe("");
      } finally {
        delete workspace.textDocuments;
        delete workspace.applyEdit;
        delete api.WorkspaceEdit;
      }
    });
  });

  describe("addPropertyKey", () => {
    let file: string;

    beforeEach(() => {
      file = writeFile("app.properties", "aaa=1\nccc=3");
      findFiles(file);
    });

    it.each(["no.glob", "missing.properties"])(
      "一致するファイルがなければエラーを表示する（%s）",
      async (name) => {
        findFiles();
        const target = name === "no.glob" ? name : path.join(directory, name);
        await addPropertyKey("foo", target);
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
          "❌ Property file not found: " + target,
        );
        expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
      },
    );

    it("検索後にファイルがなくなった場合は書き込まない", async () => {
      const missing = path.join(directory, "missing.properties");
      findFiles(missing);
      await addPropertyKey("newKey", "*.properties");
      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        "❌ Property file not found: " + missing,
      );
      expect(fs.existsSync(missing)).toBe(false);
    });

    it("選択した絶対パスが消えた場合は再検索して別のファイルに書き込まない", async () => {
      const missing = path.join(directory, "deleted.properties");
      await addPropertyKey("newKey", missing);
      expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        "❌ Property file not found: " + missing,
      );
      expect(fs.readFileSync(file, "utf8")).toBe("aaa=1\nccc=3");
    });

    it("CR 改行にある既存キーの重複追加を拒否して値を保持する", async () => {
      const text = "FIRST=One\rSECOND=Two\r";
      fs.writeFileSync(file, text);
      await addPropertyKey("SECOND", file);
      expect(fs.readFileSync(file, "utf8")).toBe(text);
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining("already exists"),
      );
    });

    it.each(["bbb", "zzz"])(
      "CR 改行を保って %s を挿入し、行番号と継続行を正しく扱う",
      async (key) => {
        const text = "aaa=First\\\r  Line\rccc=Third";
        fs.writeFileSync(file, text);
        globs = ["*.properties"];
        (vscode.workspace.openTextDocument as jest.Mock).mockImplementation(
          async () => {
            const raw = fs.readFileSync(file, "utf8");
            return {
              getText: () => raw,
              lineAt: (n: number) => ({ text: raw.split(/\r\n|\r|\n/)[n] }),
            };
          },
        );
        await addPropertyKey(key, file);
        const lines = ["aaa=First\\", "  Line", "ccc=Third"];
        const where = key === "bbb" ? 2 : 3;
        lines.splice(where, 0, key + "=");
        expect(fs.readFileSync(file, "utf8")).toBe(lines.join("\r"));
        expect(editor.selection).toMatchObject({
          start: { line: where, character: 4 },
        });
        await loadPropertyDefinitions();
        expect(getPropertyValue("aaa")).toBe("FirstLine");
        expect(getPropertyValue("ccc")).toBe("Third");
        expect((await findPropertyLocation(key, true))?.range.start.line).toBe(
          where,
        );
        expect(await readPropertiesFile(vscode.Uri.file(file))).toEqual({
          lines,
        });
      },
    );

    it("キー重複なら警告を表示しファイルを変更しない", async () => {
      await addPropertyKey("aaa", file);
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        '⚠️ "aaa" already exists in app.properties.',
      );
      assert.strictEqual(fs.readFileSync(file, "utf8"), "aaa=1\nccc=3");
    });

    it.each(["title:First", "title First", "t\\u0069tle=First"])(
      "既存の定義が %s でも同じキーの追加を拒否する",
      async (source) => {
        fs.writeFileSync(file, source);
        await addPropertyKey("title", file);
        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
          expect.stringContaining('"title" already exists'),
        );
        expect(fs.readFileSync(file, "utf8")).toBe(source);
        expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
      },
    );

    it("別ファイルだけに存在するキーは追加できる", async () => {
      const other = writeFile("other.properties", "bbb=Existing");
      findFiles(file, other);
      await loadPropertyDefinitions(["*.properties"]);
      await addPropertyKey("bbb", file);

      expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, "utf8")).toBe("aaa=1\nbbb=\nccc=3");
      expect(fs.readFileSync(other, "utf8")).toBe("bbb=Existing");
    });

    it("キーに含まれる区切り記号はエスケープし、保存後も既存キーと区別する", async () => {
      fs.writeFileSync(file, "option=base");
      await addPropertyKey("option=a", file);
      expect(fs.readFileSync(file, "utf8")).toBe("option=base\noption\\=a=");
      expect(editor.selection).toEqual(
        new vscode.Selection(
          new vscode.Position(1, 10),
          new vscode.Position(1, 10),
        ),
      );
      await loadPropertyDefinitions(["app.properties"]);
      expect(getPropertyValue("option")).toBe("base");
      expect(getPropertyValue("option=a")).toBe("");
    });

    it("辞書順に挿入して再度開き、値の入力位置にカーソルを移動する", async () => {
      await addPropertyKey("bbb", "*.properties");
      assert.strictEqual(fs.readFileSync(file, "utf8"), "aaa=1\nbbb=\nccc=3");
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining("line 2"),
      );
      expect(vscode.workspace.openTextDocument).toHaveBeenCalledWith(file);
      expect(vscode.window.showTextDocument).toHaveBeenCalledTimes(1);
      const pos = new vscode.Position(1, 4);
      expect(editor.selection).toEqual(new vscode.Selection(pos, pos));
      expect(editor.revealRange).toHaveBeenCalledWith(
        new vscode.Range(pos, pos),
      );
    });

    it("末尾に追加した場合も新しい行の値を入力できる", async () => {
      await addPropertyKey("zzz", file);
      expect(fs.readFileSync(file, "utf8")).toBe("aaa=1\nccc=3\nzzz=");
      const pos = new vscode.Position(2, 4);
      expect(editor.selection).toEqual(new vscode.Selection(pos, pos));
    });

    it("編集中の文書で挿入位置の行に = がない場合は行末に移動する", async () => {
      const unsaved = ["aaa=1", "# draft", "ccc=3"];
      (vscode.workspace.openTextDocument as jest.Mock).mockResolvedValueOnce({
        lineAt: (index: number) => ({ text: unsaved[index] }),
      });
      await addPropertyKey("bbb", file);
      const pos = new vscode.Position(1, unsaved[1].length);
      expect(editor.selection).toEqual(new vscode.Selection(pos, pos));
      expect(editor.revealRange).toHaveBeenCalledWith(
        new vscode.Range(pos, pos),
      );
    });

    it.each([
      ["# aaa=comment\nccc=3", "aaa", "# aaa=comment\naaa=\nccc=3"],
      ["b=1\nbadline\nc=2", "ba", "b=1\nbadline\nc=2\nba="],
      ["b=1\nbadline\nc=2", "a", "a=\nb=1\nbadline\nc=2"],
    ])(
      "コメントや不正行を保持してキーを追加する（%j、%s）",
      async (source, key, expected) => {
        fs.writeFileSync(file, source);
        await addPropertyKey(key, file);
        assert.strictEqual(fs.readFileSync(file, "utf8"), expected);
      },
    );

    it("追加したキーと他ファイルの既存キーがキャッシュの一覧に残る", async () => {
      findFiles(
        file,
        writeFile("errors.properties", "ERR001=NotFound\nERR002=Forbidden"),
      );
      await loadPropertyDefinitions(["*.properties"]);
      await addPropertyKey("bbb", file);

      expect(getAllPropertyKeys().sort()).toEqual([
        "ERR001",
        "ERR002",
        "aaa",
        "bbb",
        "ccc",
      ]);
      expect(getPropertyValue("ERR001")).toBe("NotFound");
      expect(getPropertyValue("ERR002")).toBe("Forbidden");
      expect(getPropertyValue("aaa")).toBe("1");
      expect(getPropertyValue("bbb")).toBe("");
    });

    it.each(["\r\n", "\n"])("挿入後も改行コード %j を保持する", async (eol) => {
      fs.writeFileSync(file, ["aaa=1", "ccc=3", ""].join(eol));
      await addPropertyKey("bbb", file);
      expect(fs.readFileSync(file, "utf8")).toBe(
        ["aaa=1", "bbb=", "ccc=3", ""].join(eol),
      );
    });
  });

  describe("追加直後の定義の整合性", () => {
    it.each([
      ["z.properties", "bb=\nzz=last", 1],
      ["z.yml", 'bb: ""\nzz: last', 1],
    ] as const)(
      "%s への挿入直後から再読込なしで移動先と文言が一致する",
      async (name, expected, line) => {
        const file = writeFile(
          name,
          name.endsWith("yml") ? "zz: last" : "zz=last",
        );
        findFiles(file);
        await loadPropertyDefinitions([name]);
        await addPropertyKey("bb", file);

        expect(fs.readFileSync(file, "utf8")).toBe(expected);
        expect(getPropertyValue("bb")).toBe("");
        expect(await findPropertyLocation("bb", true)).toMatchObject({
          filePath: file,
          range: { start: { line: 0 } },
        });
        expect(await findPropertyLocation("zz", true)).toMatchObject({
          filePath: file,
          range: { start: { line } },
        });
      },
    );

    it("優先度の低いファイルに追記しても既存の優先定義を隠さない", async () => {
      const first = writeFile("a.properties", "bb=first");
      const second = writeFile("z.properties", "zz=last");
      findFiles(second, first);
      await loadPropertyDefinitions(["*.properties"]);

      await addPropertyKey("bb", second);

      expect(fs.readFileSync(second, "utf8")).toBe("bb=\nzz=last");
      expect(getPropertyValue("bb")).toBe("first");
      expect(await findPropertyLocation("bb", true)).toMatchObject({
        filePath: first,
      });
      expect(await findPropertyLocation("zz", true)).toMatchObject({
        filePath: second,
        range: { start: { line: 1 } },
      });
    });
  });
});
