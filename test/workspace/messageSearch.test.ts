import {
  directory,
  writeFile,
  findFiles,
  setupCatalog,
} from "../mocks/catalog";

import { strict as assert } from "assert";
import * as path from "path";
import * as vscode from "vscode";

import {
  findPropertiesFiles,
  findPropertyLocation,
  getAllPropertyKeys,
  getMessageValueForKey,
  getPropertyValue,
  loadPropertyDefinitions,
  readPropertiesFile,
} from "../../src/workspace/catalog";

describe("utils.ts", () => {
  let globs: string[];
  beforeEach(() => {
    globs = [];
  });
  setupCatalog(() => globs);

  describe("プロパティファイルの検索と読み取り", () => {
    it("未設定ならファイルを検索しない", async () => {
      expect(await findPropertiesFiles()).toEqual([]);
      expect(await findPropertyLocation("key")).toBeNull();
      expect(vscode.workspace.findFiles).not.toHaveBeenCalled();
    });

    it("存在しないファイルを飛ばして定義の位置を返す", async () => {
      globs = ["*.properties"];
      const file = writeFile("app.properties", "foo=123\n  bar=XYZ");
      findFiles(path.join(directory, "missing.properties"), file);
      expect(await findPropertyLocation("bar")).toEqual({
        filePath: file,
        range: new vscode.Range(
          new vscode.Position(1, 2),
          new vscode.Position(1, 5),
        ),
      });
      expect(await findPropertyLocation("unknown")).toBeNull();
    });

    it("パターンの設定順を守り、各パターン内はパス順で重複なく全件返す", async () => {
      globs = ["msg*.properties", "*.properties"];
      const [first, second, extra] = [
        "msg1.properties",
        "msg2.properties",
        "app.properties",
      ].map((name) => vscode.Uri.file(writeFile(name, "key=value")));
      (vscode.workspace.findFiles as jest.Mock)
        .mockResolvedValueOnce([second, first])
        .mockResolvedValueOnce([first, extra, second]);

      expect(await findPropertiesFiles()).toEqual([first, second, extra]);
      expect(vscode.workspace.findFiles).toHaveBeenNthCalledWith(1, globs[0]);
      expect(vscode.workspace.findFiles).toHaveBeenNthCalledWith(2, globs[1]);
    });

    it("同じファイルに同一キーが複数あれば最後の定義を検索・表示する", async () => {
      globs = ["app.properties"];
      const file = writeFile(
        "app.properties",
        "key=old\n  key = new=value\n  # key=comment",
      );
      findFiles(file);

      expect(await getMessageValueForKey("key")).toBe("new=value");
      await loadPropertyDefinitions();
      expect(getAllPropertyKeys()).toEqual(["key"]);
      expect(getPropertyValue("key")).toBe("new=value");
      expect(await findPropertyLocation("key")).toEqual({
        filePath: file,
        range: new vscode.Range(
          new vscode.Position(1, 2),
          new vscode.Position(1, 5),
        ),
      });
    });

    it("行をまたぐキーは続きの行までを定義範囲とし、値末尾の二重バックスラッシュは行をつながない", async () => {
      globs = ["app.properties"];
      const file = writeFile(
        "app.properties",
        ["path=dir\\\\", "  user.\\", "\tname=Display", "user\\tid=Tab"].join(
          "\n",
        ),
      );
      findFiles(file);
      await loadPropertyDefinitions();

      expect(getPropertyValue("user.name")).toBe("Display");
      expect(getPropertyValue("user\tid")).toBe("Tab");
      expect(await findPropertyLocation("user.name")).toEqual({
        filePath: file,
        range: new vscode.Range(
          new vscode.Position(1, 2),
          new vscode.Position(2, 5),
        ),
      });
    });

    it("異なるファイルの同一キーは最初に設定したファイルを読み込み前後とも優先する", async () => {
      globs = ["custom.properties", "base.properties"];
      const custom = writeFile(globs[0], "title=\nhello=Welcome {0}");
      const base = writeFile(
        globs[1],
        "title=Title\nhello=Welcome\nextra=More",
      );
      (vscode.workspace.findFiles as jest.Mock).mockImplementation(
        async (glob: string) => [
          vscode.Uri.file(glob === globs[0] ? custom : base),
        ],
      );

      expect(await getMessageValueForKey("hello")).toBe("Welcome {0}");
      expect(await getMessageValueForKey("title")).toBe("");
      await loadPropertyDefinitions();
      expect(getPropertyValue("hello")).toBe("Welcome {0}");
      expect(getPropertyValue("title")).toBe("");
      expect(getPropertyValue("extra")).toBe("More");
      expect(await getMessageValueForKey("hello")).toBe("Welcome {0}");
      expect((await findPropertyLocation("hello"))?.filePath).toBe(custom);
    });

    it.each([
      ["", [""]],
      ["a=1\nb=2", ["a=1", "b=2"]],
      ["a=1\r\nb=2", ["a=1", "b=2"]],
    ] as const)("内容 %j を行ごとに読み取る", async (text, lines) => {
      const uri = vscode.Uri.file(writeFile("demo.properties", text));
      expect(await readPropertiesFile(uri)).toEqual({ lines });
    });

    it("未キャッシュのキーは最初の定義を返し、未定義なら undefined を返す", async () => {
      globs = ["*.properties"];
      findFiles(
        writeFile("one.properties", "# comment\nk1=v1\nk2=v2"),
        writeFile("two.properties", "k1=duplicate\nk3=v3"),
      );

      assert.strictEqual(await getMessageValueForKey("k1"), "v1");
      assert.strictEqual(await getMessageValueForKey("k3"), "v3");
      assert.strictEqual(await getMessageValueForKey("missing"), undefined);
    });
  });
});
