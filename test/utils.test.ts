import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { outputChannel } from "../src/outputChannel";

// vscode モジュールのモック
jest.mock("vscode", () => ({
  __esModule: true,
  workspace: {
    getConfiguration: jest.fn(),
    findFiles: jest.fn(),
    openTextDocument: jest.fn(),
  },
  window: {
    showErrorMessage: jest.fn(),
    showWarningMessage: jest.fn(),
    showInformationMessage: jest.fn(),
    showTextDocument: jest.fn(),
  },
  Selection: class {
    constructor(
      public start: any,
      public end: any,
    ) {}
  },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  Position: class {
    constructor(
      public line: number,
      public character: number,
    ) {}
  },
  Range: class {
    constructor(
      public start: any,
      public end: any,
    ) {}
  },
  ViewColumn: { One: 1 },
}));

// outputChannel モック
jest.mock("../src/outputChannel", () => ({
  __esModule: true,
  outputChannel: { appendLine: jest.fn(), clear: jest.fn() },
}));

import {
  addPropertyKey,
  findPropertiesFiles,
  findPropertyLocation,
  getAllPropertyKeys,
  getCustomPatterns,
  getMessageValueForKey,
  getPropertyValue,
  isExcludedFile,
  isMessageFile,
  isPropertyDefined,
  loadPropertyDefinitions,
  readPropertiesFile,
} from "../src/utils";

describe("utils.ts", () => {
  let directory: string;
  let globs: string[];
  const editor = { selection: undefined, revealRange: jest.fn() };

  function writeFile(name: string, text: string) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, text);
    return file;
  }

  function findFiles(...files: string[]) {
    (vscode.workspace.findFiles as jest.Mock).mockResolvedValue(
      files.map(vscode.Uri.file),
    );
  }

  beforeEach(async () => {
    jest.resetAllMocks();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "jmk-utils-"));
    globs = [];
    (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: (key: string, defaultValue: string[]) =>
        key === "propertyFileGlobs" && globs.length ? globs : defaultValue,
    });
    findFiles();
    (vscode.workspace.openTextDocument as jest.Mock).mockImplementation(
      async (target: string | vscode.Uri) => {
        const file = typeof target === "string" ? target : target.fsPath;
        const text = fs.readFileSync(file, "utf8");
        const lines = text.split(/\r?\n/);
        return {
          getText: () => text,
          lineAt: (index: number) => ({ text: lines[index] }),
        };
      },
    );
    editor.selection = undefined;
    (vscode.window.showTextDocument as jest.Mock).mockResolvedValue(editor);
    await loadPropertyDefinitions();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  describe("loadPropertyDefinitions", () => {
    it("設定したファイルからコメントと空行を除いて読み込む", async () => {
      globs = ["app.properties"];
      findFiles(
        writeFile(
          "app.properties",
          "# comment\nkey1=value=1\n\n key2=value2\n",
        ),
      );
      await loadPropertyDefinitions();

      expect(vscode.workspace.findFiles).toHaveBeenCalledWith("app.properties");
      assert.deepStrictEqual(getAllPropertyKeys(), ["key1", "key2"]);
      assert.strictEqual(getPropertyValue("key1"), "value=1");
      assert.strictEqual(getPropertyValue("key2"), "value2");
      assert.strictEqual(isPropertyDefined("key1"), true);
      assert.strictEqual(isPropertyDefined("missing"), false);
    });

    it("引数でパターンを指定した場合は設定値を読み取らずに検索する", async () => {
      const get = jest.fn().mockReturnValue(["other.properties"]);
      (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({ get });
      findFiles(writeFile("custom.properties", "ckey=cval"));
      await loadPropertyDefinitions(["custom.properties"]);

      expect(get).not.toHaveBeenCalled();
      expect(vscode.workspace.findFiles).toHaveBeenCalledTimes(1);
      expect(vscode.workspace.findFiles).toHaveBeenCalledWith(
        "custom.properties",
      );
      expect(getPropertyValue("ckey")).toBe("cval");
    });

    it("複数のパターンに一致しても一度だけ読み込み、解除後は対象外になる", async () => {
      const file = writeFile("test.properties", "key=value");
      const uri = vscode.Uri.file(file);
      findFiles(file);
      const read = jest.spyOn(require("fs"), "readFileSync");
      await loadPropertyDefinitions(["**/*.properties", "test.properties"]);
      expect(read.mock.calls.filter(([name]) => name === file)).toHaveLength(1);
      expect(isMessageFile(uri)).toBe(true);

      findFiles();
      await loadPropertyDefinitions(["other.properties"]);
      expect(isMessageFile(uri)).toBe(false);
      expect(getAllPropertyKeys()).toEqual([]);
      expect(outputChannel.appendLine).toHaveBeenCalledWith(
        expect.stringContaining("found: none"),
      );
    });

    it("検索後に削除されたファイルはスキップする", async () => {
      const file = path.join(directory, "missing.properties");
      findFiles(file);
      await loadPropertyDefinitions(["*.properties"]);
      expect(getAllPropertyKeys()).toEqual([]);
      expect(isMessageFile(vscode.Uri.file(file))).toBe(false);
    });
  });

  describe("getCustomPatterns", () => {
    it("入力テキストがない場合は messageSource.getMessage のみを返す", () => {
      const patterns = getCustomPatterns();
      assert.strictEqual(patterns.length, 1);
      assert.ok(patterns[0].test('messageSource.getMessage("z")'));
    });
  });

  describe("isExcludedFile", () => {
    for (const [p, ex] of [
      ["/.git/x", true],
      ["C:\\node_modules\\y", true],
      ["/src/Main.java", false],
    ] as const) {
      it(`${p} → ${ex}`, () => {
        assert.strictEqual(isExcludedFile(p), ex);
      });
    }
  });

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
});
