import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { outputChannel } from "../src/outputChannel";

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
import { yamlMessages } from "../src/yamlMessages";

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

  describe("メッセージファイルの安全な更新", () => {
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

  it.each([
    ["先頭の全角空白", "TEXT=　注文しました", "　注文しました"],
    ["末尾の半角空白", "TEXT=Hello   ", "Hello   "],
    ["エスケープした末尾の空白", "TEXT: Hello\\ ", "Hello "],
    [
      "区切り直後の改行しない空白と末尾のタブ・改ページ",
      "TEXT \t\f: \t\f\u00a0Hi\t\f",
      "\u00a0Hi\t\f",
    ],
    ["継続行の全角空白", "TEXT=first\\\r\n \t\f　続き", "first　続き"],
    ["区切り直後の空白のみの値", "TEXT=  \t\f", ""],
    ["値に含まれる等号", "TEXT \t= =value", "=value"],
    ["ファイル終端の未完の継続記号", "TEXT=Hello\\", "Hello"],
  ])("properties の%sを Java と同じ値で読み込む", async (_, text, expected) => {
    globs = ["messages.properties"];
    findFiles(writeFile("messages.properties", text));
    const uncached = await getMessageValueForKey("TEXT");
    await loadPropertyDefinitions();
    expect([uncached, getPropertyValue("TEXT")]).toEqual([expected, expected]);
  });

  it("キーの先頭と継続行の全角空白をキーに含め、定義範囲を元の位置に合わせる", async () => {
    globs = ["messages.properties"];
    findFiles(writeFile("messages.properties", " \t\f　part\\\n 　key=Found"));
    await loadPropertyDefinitions();
    const key = "　part　key";
    expect(getPropertyValue(key)).toBe("Found");
    expect((await findPropertyLocation(key, true))?.range).toEqual(
      new vscode.Range(new vscode.Position(0, 3), new vscode.Position(1, 5)),
    );
  });

  it("properties の値を一度だけ復号し、Unicode 表記の引数とバックスラッシュを区別する", async () => {
    globs = ["messages.properties"];
    findFiles(
      writeFile(
        "messages.properties",
        [
          "HELLO=\\u3053\\u3093\\u306b\\u3061\\u306f",
          "TOTAL=Total \\u007b0\\u007d",
          "RAW=\\\\u3053",
          "LINE=first\\nsecond\\tend",
          "EMOJI=\\uD83D\\uDE00",
        ].join("\n"),
      ),
    );
    expect(await getMessageValueForKey("HELLO")).toBe("こんにちは");
    await loadPropertyDefinitions();
    expect(getPropertyValue("HELLO")).toBe("こんにちは");
    expect(getPropertyValue("TOTAL")).toBe("Total {0}");
    expect(getPropertyValue("RAW")).toBe("\\u3053");
    expect(getPropertyValue("LINE")).toBe("first\nsecond\tend");
    expect(getPropertyValue("EMOJI")).toBe("😀");
  });

  it("親フォルダ名でプロジェクトを除外せず、その中の生成物とテストだけを除外する", () => {
    const workspace = vscode.workspace as any;
    const root = "/Users/dev/temp/build/project";
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
    workspace.asRelativePath = (uri: vscode.Uri) =>
      path.relative(root, uri.fsPath);
    try {
      expect(isExcludedFile(root + "/src/main/java/App.java")).toBe(false);
      expect(isExcludedFile(root + "/src/main/kotlin/App.kt")).toBe(false);
      expect(isExcludedFile(root + "/target/classes/App.java")).toBe(true);
      expect(isExcludedFile(root + "/build/App.kt")).toBe(true);
      expect(isExcludedFile(root + "/src/test/java/App.java")).toBe(true);
    } finally {
      delete workspace.workspaceFolders;
      delete workspace.asRelativePath;
    }
  });

  describe("loadPropertyDefinitions", () => {
    it("別ディレクトリの明示パスをまとめ、検索結果が逆順でも設定順を優先する", async () => {
      const workspace = vscode.workspace as any;
      workspace.asRelativePath = (uri: vscode.Uri) =>
        path.relative(directory, uri.fsPath).replace(/\//g, "\\");
      try {
        const first = "web/src/main/resources/messages.yml";
        const second = "api/src/main/resources/messages.properties";
        const third = "api/src/main/resources/extra.yaml";
        for (const name of [first, second]) {
          fs.mkdirSync(path.dirname(path.join(directory, name)), {
            recursive: true,
          });
        }
        const yaml = writeFile(first, "KEY: Preferred\n");
        const props = writeFile(second, "KEY=Base\nOTHER=More\n");
        findFiles(props, yaml);
        globs = [first, second, first, third];
        await loadPropertyDefinitions();
        expect(vscode.workspace.findFiles).toHaveBeenCalledTimes(1);
        expect(vscode.workspace.findFiles).toHaveBeenCalledWith(
          "{" + [first, second, third].join(",") + "}",
        );
        expect(getPropertyValue("KEY")).toBe("Preferred");
        expect(getPropertyValue("OTHER")).toBe("More");
        expect((await findPropertyLocation("KEY"))?.filePath).toBe(yaml);
        globs = [second, first];
        await loadPropertyDefinitions();
        expect((await findPropertyLocation("KEY", true))?.filePath).toBe(props);
        expect(getPropertyValue("KEY")).toBe("Base");
        expect((await findPropertyLocation("KEY"))?.filePath).toBe(props);
      } finally {
        delete workspace.asRelativePath;
      }
    });

    it("拡張子だけ異なる glob を一括検索し、間にある別の条件と各条件内のパス順を保つ", async () => {
      const [props, yaml, yml, other, preferred] = [
        "defaults.properties",
        "main.yaml",
        "a.yml",
        "b.yml",
        "local.properties",
      ].map((name) => vscode.Uri.file(writeFile(name, "KEY: Value\n")));
      globs = [
        "**/*.yml",
        "local*.properties",
        "**/*.properties",
        "**/*.yaml",
        "local*.properties",
      ];
      (vscode.workspace.findFiles as jest.Mock)
        .mockResolvedValueOnce([yaml, props, other, preferred, yml])
        .mockResolvedValueOnce([preferred]);
      expect(await findPropertiesFiles()).toEqual([
        yml,
        other,
        preferred,
        props,
        yaml,
      ]);
      expect((vscode.workspace.findFiles as jest.Mock).mock.calls).toEqual([
        ["**/*.{yml,properties,yaml}"],
        ["local*.properties"],
      ]);
    });

    it("検索結果の大文字小文字が設定と異なる場合は個別の検索に戻して優先順位を守る", async () => {
      const workspace = vscode.workspace as any;
      workspace.asRelativePath = (uri: vscode.Uri) =>
        path.relative(directory, uri.fsPath);
      try {
        globs = ["src/Labels.properties", "src/base.yaml"];
        fs.mkdirSync(path.join(directory, "src"));
        const labels = vscode.Uri.file(
          writeFile("src/labels.properties", "KEY=First\n"),
        );
        const base = vscode.Uri.file(
          writeFile("src/base.yaml", "KEY: Second\n"),
        );
        (vscode.workspace.findFiles as jest.Mock)
          .mockResolvedValueOnce([base, labels])
          .mockResolvedValueOnce([labels])
          .mockResolvedValueOnce([base]);
        await loadPropertyDefinitions();
        expect(getPropertyValue("KEY")).toBe("First");
        expect((vscode.workspace.findFiles as jest.Mock).mock.calls).toEqual([
          ["{src/Labels.properties,src/base.yaml}"],
          [globs[0]],
          [globs[1]],
        ]);
      } finally {
        delete workspace.asRelativePath;
      }
    });

    it("カンマ、エスケープ、複合 glob のある設定を結合して検索範囲を広げない", async () => {
      globs = [
        "src/one,two.properties",
        "src/[[]draft[]].yaml",
        "src/**/msg*.yml",
        "src/**/*.{properties,yaml}",
      ];
      await loadPropertyDefinitions();
      expect((vscode.workspace.findFiles as jest.Mock).mock.calls).toEqual(
        globs.map((pattern) => [pattern]),
      );
    });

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
    it("Kotlin の通常パスはワークスペースに問い合わせず、生成先は相対パスで判断する", () => {
      const workspace = vscode.workspace as any;
      const root = "/home/dev/project";
      const relative = jest.fn((uri: vscode.Uri) =>
        path.relative(root, uri.fsPath),
      );
      workspace.workspaceFolders = [{ uri: vscode.Uri.file(root) }];
      workspace.asRelativePath = relative;
      try {
        expect(
          isExcludedFile(root + "/src/main/kotlin/generatedApi/Test.kt"),
        ).toBe(false);
        expect(isExcludedFile(root + "/src/main/kotlin/xgradle/Test.kt")).toBe(
          false,
        );
        expect(relative).not.toHaveBeenCalled();
        expect(isExcludedFile(root + "/generated-sources/model/Test.kt")).toBe(
          true,
        );
        expect(isExcludedFile(root + "/.gradle/cache/Test.kt")).toBe(true);
      } finally {
        delete workspace.workspaceFolders;
        delete workspace.asRelativePath;
      }
    });

    it("Kotlin は生成コードを除外し、通常のソースを対象にする", () => {
      expect(isExcludedFile("C:\\app\\generated\\Page.kt")).toBe(true);
      expect(isExcludedFile("/module/src/main/kotlin/Service.kt")).toBe(false);
    });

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

  describe("YAMLメッセージファイル", () => {
    it.each(["yml", "yaml"])(
      "%s の階層内で文言を続けて更新し、他の定義と変更前の値を保持する",
      (ext) => {
        const file = path.join(directory, "messages." + ext);
        const original =
          'user:\r\n  title: Welcome # note\r\n  help: "Help"\r\nother: Other\r\n';
        const before = yamlMessages(file, original);
        const next = original.replace("Welcome", "ようこそ {0}");
        const first = yamlMessages(file, next);
        expect(first.entries.get("user.help")).toBe(
          before.entries.get("user.help"),
        );
        expect(first.entries.get("user.title")).toMatchObject({
          value: "ようこそ {0}",
          line: 1,
          start: 2,
          commentStart: next.split("\r\n")[1].indexOf("#"),
        });
        expect(before.entries.get("user.title")?.value).toBe("Welcome");

        const last = next.replace("Help", "Help\\n{1}");
        const second = yamlMessages(file, last);
        expect(second.entries.get("user.title")).toBe(
          first.entries.get("user.title"),
        );
        expect(second.entries.get("user.help")?.value).toBe("Help\n{1}");
        expect(second).toEqual(yamlMessages(file + ".fresh", last));
        const lf = yamlMessages(file, last.replaceAll("\r\n", "\n"));
        expect(lf.entries).toBe(second.entries);
        expect(lf.lines).toEqual(last.split("\r\n"));
      },
    );

    it.each([
      ["キー変更", "a: First", "b: First"],
      [
        "次行のコメント",
        "a: First\n   # note\nb: Last",
        "a: Second\n   # note\nb: Last",
      ],
      ["インデント変更", "root:\n  a: First", "root:\na: First"],
      ["複数箇所", "a: First\nb: Next", "a: Changed\nb: Last"],
      ["行追加", "a: First", "a: First\nb: Next"],
      ["単一引用符への変更", "a: First", "a: 'Second'"],
      ["真偽値への変更", "a: First", "a: false"],
      ["タグ付き文字列", "a: !!str true", "a: false"],
      ["複数行の文言", "a: First\n  next", "a: Second\n  next"],
      ["ブロック内のコロン", "a: |\n  b: First", "a: |\n  b: Changed"],
      ["重複したキー", "a: First\na: Again", "a: First\na: Changed"],
      ["構文エラー", "a: First", "a: [broken"],
      ["構文エラーの修復", "a: [broken", "a: First"],
      [
        "YAML 1.1 の真偽値",
        "%YAML 1.1\n---\na: First",
        "%YAML 1.1\n---\na: yes",
      ],
    ])(
      "%s はファイル全体の解析と同じ定義・警告・挿入位置になる",
      (_, before, after) => {
        const file = path.join(directory, "messages.yaml");
        yamlMessages(file, before);
        expect(yamlMessages(file, after)).toEqual(
          yamlMessages(file + ".fresh", after),
        );
      },
    );

    it("階層、ドット区切り、引用符、複数行、空文字を読み込み、定義の位置を保つ", async () => {
      const file = writeFile(
        "任意.yml",
        [
          "# 日本語",
          "error:",
          "    user:",
          '        "notFound": "ユーザー\\n{0}"',
          "    task.failed: 'It''s {0}'",
          "    404: Not Found",
          "    001: First",
          "PLF2065: タスク[{0}] # 注釈",
          "empty: ''",
          "literal: |-",
          "  first",
          "  second",
          "folded: >",
          "  first",
          "  second",
          "",
        ].join("\r\n"),
      );
      globs = ["任意.yml"];
      findFiles(file);
      expect(await getMessageValueForKey("error.user.notFound")).toBe(
        "ユーザー\n{0}",
      );
      await loadPropertyDefinitions();
      expect(getAllPropertyKeys()).toEqual([
        "error.user.notFound",
        "error.task.failed",
        "error.404",
        "error.001",
        "PLF2065",
        "empty",
        "literal",
        "folded",
      ]);
      expect(getPropertyValue("error.task.failed")).toBe("It's {0}");
      expect(getPropertyValue("PLF2065")).toBe("タスク[{0}]");
      expect(getPropertyValue("empty")).toBe("");
      expect(getPropertyValue("literal")).toBe("first\nsecond");
      expect(getPropertyValue("folded")).toBe("first second\n");
      expect(await findPropertyLocation("error.user.notFound")).toEqual({
        filePath: file,
        range: {
          start: { line: 3, character: 8 },
          end: { line: 3, character: 18 },
        },
      });
    });

    it("文字列以外の値とアンカー、別名、空のキーはメッセージに展開しない", async () => {
      const file = writeFile(
        "format.yaml",
        [
          "number: 123",
          "flag: false",
          "nothing: null",
          "unset:",
          "list: [red, blue]",
          "objects:",
          "  - label: text",
          "template: &source",
          "  name: Example",
          "copy: *source",
          "base: &base Value",
          "again: *base",
          "'': Empty",
          "? orphan",
          "string: '123'",
          'truth: "true"',
          "flow: {one: ONE, two: TWO}",
          "__proto__: safe",
        ].join("\n"),
      );
      findFiles(file);
      await loadPropertyDefinitions(["*.yaml"]);
      expect(getAllPropertyKeys()).toEqual([
        "string",
        "truth",
        "flow.one",
        "flow.two",
        "__proto__",
      ]);
      expect(getPropertyValue("__proto__")).toBe("safe");
      expect(getPropertyValue("truth")).toBe("true");
    });

    it("形式をまたぐ同名キーは設定順で解決し、内容の変更と選択解除を反映する", async () => {
      const yaml = writeFile("a.yaml", "same: YAML");
      const properties = writeFile("z.properties", "same=Properties");
      const files = [yaml, properties];
      (vscode.workspace.findFiles as jest.Mock).mockImplementation(
        async (name) =>
          files
            .filter((file) => path.basename(file) === name)
            .map(vscode.Uri.file),
      );
      globs = ["z.properties", "a.yaml"];
      await loadPropertyDefinitions();
      expect(getPropertyValue("same")).toBe("Properties");
      expect((await findPropertyLocation("same"))?.filePath).toBe(properties);
      globs.reverse();
      await loadPropertyDefinitions();
      expect(getPropertyValue("same")).toBe("YAML");
      expect((await findPropertyLocation("same"))?.filePath).toBe(yaml);
      fs.writeFileSync(yaml, "same: EDIT");
      await loadPropertyDefinitions();
      expect(getPropertyValue("same")).toBe("EDIT");
      await loadPropertyDefinitions(["z.properties"]);
      expect(isMessageFile(vscode.Uri.file(yaml))).toBe(false);
      expect(getPropertyValue("same")).toBe("Properties");
    });

    it("既存の階層の順序、字下げ、引用符、コメントとCRLFを保ち、空の値にカーソルを置く", async () => {
      const lines = [
        "error:",
        "    user:",
        "        active: 'A'",
        "        # keep",
        "        unknown: 'U'",
        "other: OK",
        "",
      ];
      const file = writeFile("message.yaml", lines.join("\r\n"));
      await addPropertyKey("error.user.locked", file);
      lines.splice(3, 0, "        locked: ''");
      expect(fs.readFileSync(file, "utf8")).toBe(lines.join("\r\n"));
      expect(editor.selection).toMatchObject({
        start: { line: 3, character: 17 },
      });
      expect(getPropertyValue("error.user.locked")).toBe("");
      await addPropertyKey("error.order.結果", file);
      lines.splice(1, 0, "    order:", '        "結果": ""');
      expect(fs.readFileSync(file, "utf8")).toBe(lines.join("\r\n"));
    });

    it.each([
      ["", "task.title", 'task:\n  title: ""'],
      ["---\n", "message", '---\nmessage: ""\n'],
      ["# messages\n", "code", '# messages\ncode: ""\n'],
      ["a.b: A\nz: Z", "a.c", 'a.b: A\na.c: ""\nz: Z'],
      ["a: A", "z", 'a: A\nz: ""'],
      ["root: # group\nz: Z", "root.new", 'root: # group\n  new: ""\nz: Z'],
      ["a: |-\n  # content\nz: Z", "b", 'a: |-\n  # content\nb: ""\nz: Z'],
      ["a: A\n", "true", 'a: A\n"true": ""\n'],
      ["root:\n  a: A\nz: Z", "root.b", 'root:\n  a: A\n  b: ""\nz: Z'],
      ["x: ok\n", "a: #key", '"a: #key": ""\nx: ok\n'],
    ])(
      "YAML %j に %s を再読込可能な形で追加する",
      async (initial, key, expected) => {
        const file = writeFile("messages.yml", initial);
        findFiles(file);
        await addPropertyKey(key, file);
        expect(fs.readFileSync(file, "utf8")).toBe(expected);
        await loadPropertyDefinitions(["messages.yml"]);
        expect(getPropertyValue(key)).toBe("");
      },
    );

    it.each([
      ["a: A", "a"],
      ["a: A", "a.b"],
      ["a: 12", "a"],
      ["a:\n  b: B", "a"],
      ["a: A\na: B", "b"],
      ["a: [broken", "b"],
      ["a: A\n---\nb: B", "c"],
      ["- one\n- two", "new"],
      ["a: {one: One}", "a.two"],
      ["a: A", "b..title"],
      ["root: null", "root.new"],
      ["a: A", ""],
    ])(
      "YAML %j に %s を安全に挿入できない場合は書き換えない",
      async (initial, key) => {
        const file = writeFile("messages.yml", initial);
        await addPropertyKey(key, file);
        expect(fs.readFileSync(file, "utf8")).toBe(initial);
        expect(vscode.window.showWarningMessage).toHaveBeenCalled();
        expect(vscode.window.showTextDocument).not.toHaveBeenCalled();
      },
    );

    it.each([
      [true, true],
      [false, false],
      [true, false],
    ])(
      "開いているYAMLを部分編集し、保存に成功した場合だけ値の入力位置を選択する（編集 %s、保存 %s）",
      async (applied, saved) => {
        const raw = "user:\n  created: 'C'\n  ready: R\n";
        const file = writeFile("messages.yml", raw);
        const uri = { scheme: "file", fsPath: file };
        const save = jest.fn(async () => saved);
        const insert = jest.fn();
        const applyEdit = jest.fn(async () => applied);
        const positionAt = jest.fn(() => new vscode.Position(2, 0));
        const workspace = vscode.workspace as any;
        const api = vscode as any;
        workspace.textDocuments = [
          { uri, getText: () => raw, positionAt, save },
        ];
        workspace.applyEdit = applyEdit;
        api.WorkspaceEdit = class {
          insert = insert;
        };
        try {
          await addPropertyKey("user.missing", file);
          expect(fs.readFileSync(file, "utf8")).toBe(raw);
          expect(positionAt).toHaveBeenCalledWith(raw.indexOf("  ready"));
          expect(insert).toHaveBeenCalledWith(
            uri,
            new vscode.Position(2, 0),
            "  missing: ''\n",
          );
          expect(applyEdit).toHaveBeenCalledWith({ insert });
          expect(save).toHaveBeenCalledTimes(applied ? 1 : 0);
          if (saved) {
            expect(editor.selection).toMatchObject({
              start: { line: 2, character: 12 },
            });
            expect(getPropertyValue("user.missing")).toBe("");
          } else {
            expect(vscode.window.showWarningMessage).toHaveBeenCalled();
            expect(editor.selection).toBeUndefined();
            expect(getPropertyValue("user.missing")).toBeUndefined();
          }
        } finally {
          delete workspace.textDocuments;
          delete workspace.applyEdit;
          delete api.WorkspaceEdit;
        }
      },
    );

    it("編集中のファイルを上書きしない", async () => {
      const file = writeFile("messages.yml", "a: A");
      const workspace = vscode.workspace as any;
      workspace.textDocuments = [
        { uri: { scheme: "file", fsPath: "other.yml" }, isDirty: true },
        { uri: { scheme: "file", fsPath: file }, isDirty: true },
      ];
      try {
        await addPropertyKey("b", file);
        expect(fs.readFileSync(file, "utf8")).toBe("a: A");
        expect(vscode.window.showWarningMessage).toHaveBeenCalled();
      } finally {
        delete workspace.textDocuments;
      }
    });
  });
});
