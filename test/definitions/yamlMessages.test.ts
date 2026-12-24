import {
  directory,
  editor,
  writeFile,
  findFiles,
  setupCatalog,
} from "../mocks/catalog";

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";

import {
  addPropertyKey,
  findPropertyLocation,
  getAllPropertyKeys,
  getMessageValueForKey,
  getPropertyValue,
  isMessageFile,
  loadPropertyDefinitions,
} from "../../src/workspace/catalog";
import { yamlMessages } from "../../src/definitions/yamlMessages";

describe("utils.ts", () => {
  let globs: string[];
  beforeEach(() => {
    globs = [];
  });
  setupCatalog(() => globs);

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
