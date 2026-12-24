import {
  directory,
  writeFile,
  findFiles,
  setupCatalog,
} from "../mocks/catalog";

import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { outputChannel } from "../../src/workspace/outputChannel";

import {
  findPropertiesFiles,
  findPropertyLocation,
  getAllPropertyKeys,
  getCustomPatterns,
  getPropertyValue,
  isExcludedFile,
  isMessageFile,
  isPropertyDefined,
  loadPropertyDefinitions,
  updateMessageDocument,
} from "../../src/workspace/catalog";

describe("utils.ts", () => {
  let globs: string[];
  beforeEach(() => {
    globs = [];
  });
  setupCatalog(() => globs);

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

  it("同じ文言のまま位置を変えた定義も最新の行を参照し、削除後は次の定義に戻る", async () => {
    const first = writeFile("a.properties", "key=first\nx=extra");
    const second = writeFile("b.properties", "key=second");
    findFiles(second, first);
    await loadPropertyDefinitions(["*.properties"]);
    const edit = (file: string, text: string) =>
      updateMessageDocument({
        uri: vscode.Uri.file(file),
        getText: () => text,
      } as vscode.TextDocument);

    edit(second, "# moved\nkey=second");
    edit(first, "\n\nkey=first\nx=extra");
    expect(getPropertyValue("key")).toBe("first");
    expect(await findPropertyLocation("key", true)).toMatchObject({
      filePath: first,
      range: { start: { line: 2 } },
    });

    edit(first, "x=extra");
    expect(getPropertyValue("key")).toBe("second");
    expect(await findPropertyLocation("key", true)).toMatchObject({
      filePath: second,
      range: { start: { line: 1 } },
    });
  });
});
