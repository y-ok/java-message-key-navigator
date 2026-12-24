import {
  openTextDocument,
  findFiles,
  getConfiguration,
  onConfigChangeCb,
  mockWorkspace,
  makeJavaDoc,
} from "../mocks/extension";
import { directory, file, unused } from "../mocks/messageWorkspace";
import {
  main,
  page,
  other,
  code,
  opened,
  uri,
  scan,
  start,
  describeWorkspaceScan,
} from "../mocks/workspaceScan";

import * as fs from "fs";
import * as path from "path";
import { projectFlow } from "../../src/analysis/ProjectFlow";

import * as utils from "../../src/workspace/catalog";

describeWorkspaceScan(() => {
  it("型が確定した標準制約メッセージを独自処理の推論に混ぜず、定義削除を検知する", async () => {
    code.set(
      main,
      'class Form { @javax.validation.constraints.NotNull(message="{MSG001}") String name; }',
    );
    code.set(
      page,
      'data class Model(@field:jakarta.validation.constraints.NotBlank(message="{MSG001}") val name:String)',
    );
    const { keys } = await start();
    for (const target of [main, page]) {
      expect(keys.get(uri(target))).toEqual([]);
      expect(projectFlow.hasReferences(target)).toBe(false);
    }
    fs.writeFileSync(file, "OTHER=Other\n");
    await scan();
    expect(opened()).toEqual([]);
    for (const target of [main, page]) {
      expect(keys.get(uri(target))).toMatchObject([
        { message: expect.stringContaining("Undefined message key: 'MSG001'") },
      ]);
    }
  });

  it("Kotlin の標準制約メッセージは変更のない一括検証で再解析しない", async () => {
    const form = path.join(directory, "src/main/kotlin/Form.kt");
    code.set(
      form,
      [
        "import jakarta.validation.constraints.NotBlank",
        'data class Form(@field:NotBlank(message="{MSG001}") val name:String)',
      ].join("\n"),
    );
    const { Parser } =
      jest.requireActual<typeof import("web-tree-sitter")>("web-tree-sitter");
    const { keys } = await start();
    const parse = jest.spyOn(Parser.prototype, "parse");
    try {
      await scan();
      expect(parse).not.toHaveBeenCalled();
      expect(keys.get(uri(form))).toEqual([]);
      fs.writeFileSync(form, code.get(form)!.replace("MSG001", "UNKNOWN"));
      await scan();
      expect(parse).toHaveBeenCalledTimes(1);
      expect(keys.get(uri(form))?.[0].message).toContain("UNKNOWN");
    } finally {
      parse.mockRestore();
    }
  });

  it("他のファイルを参照しない Kotlin は再解析せず、編集したら解析し直す", async () => {
    const { Parser } =
      jest.requireActual<typeof import("web-tree-sitter")>("web-tree-sitter");
    const parse = jest.spyOn(Parser.prototype, "parse");
    try {
      const { keys } = await start();
      expect(parse).toHaveBeenCalledTimes(1);
      parse.mockClear();
      await scan();
      expect(parse).not.toHaveBeenCalled();
      fs.writeFileSync(page, code.get(page)!.replace("MSG001", "UNKNOWN"));
      await scan();
      expect(parse).toHaveBeenCalledTimes(1);
      expect(keys.get(uri(page))?.[0].message).toContain("UNKNOWN");
    } finally {
      parse.mockRestore();
    }
  });

  it.each(["files.encoding", "files.autoGuessEncoding", "files.associations"])(
    "%s の変更後は同じファイルでも VS Code の読み込み結果を使う",
    async (setting) => {
      const { keys } = await start();
      onConfigChangeCb!({
        affectsConfiguration: (name) => name === setting,
      });
      openTextDocument.mockImplementationOnce(async () =>
        makeJavaDoc(
          main,
          () => 'messageSource.getMessage("NEW", null, locale);',
        ),
      );
      await scan();
      expect(opened()).toEqual([main, other, page]);
      expect(keys.get(uri(main))?.[0].message).toContain("NEW");
    },
  );

  it("定義ファイルを切り替えると再利用した Java と Kotlin の警告も更新する", async () => {
    const { keys, counts } = await start();
    const yaml = path.join(directory, "replacement.yaml");
    fs.writeFileSync(yaml, "MSG001: Updated {0}\nOTHER: Other\nFREE: Free\n");
    getConfiguration.mockReturnValue({
      get: (name: string, fallback: unknown) =>
        name === "propertyFileGlobs" ? ["replacement.yaml"] : fallback,
    });
    const find = findFiles.getMockImplementation()!;
    findFiles.mockImplementation((glob) =>
      glob === "replacement.yaml" ? [uri(yaml)] : find(glob),
    );
    await scan();
    expect(opened()).toEqual([]);
    expect(keys.get(uri(other))).toEqual([]);
    for (const name of [main, page]) {
      expect(counts.get(uri(name))?.[0].message).toContain(
        "Placeholder count (1)",
      );
    }
    expect(unused.get(yaml)?.map((d) => d.message)).toEqual([
      expect.stringContaining("FREE"),
    ]);
  });

  it.each(["java", "kt"])(
    "監視通知のない同サイズの %s ファイル差し替えも検出し、変更分だけ読み直す",
    async (ext) => {
      const { keys } = await start();
      const target = ext === "java" ? main : page;
      const changed = code.get(target)!.replace("MSG001", "MSG002");
      fs.writeFileSync(target + ".tmp", changed);
      fs.renameSync(target + ".tmp", target);
      await scan();
      expect(opened()).toEqual([target]);
      expect(keys.get(uri(target))?.[0].message).toContain("MSG002");
      openTextDocument.mockClear();
      await scan();
      expect(opened()).toEqual([]);
      expect(keys.get(uri(target))?.[0].message).toContain("MSG002");
    },
  );

  it("未保存の編集を優先し、破棄後はディスクの本文に戻す", async () => {
    const { keys } = await start();
    const draft = {
      ...makeJavaDoc(main, () => code.get(main)!.replace("MSG001", "DRAFT")),
      isDirty: true,
      isClosed: false,
    };
    mockWorkspace.textDocuments = [draft];
    await scan();
    expect(opened()).toEqual([]);
    expect(keys.get(uri(main))?.[0].message).toContain("DRAFT");
    draft.isClosed = true;
    await scan();
    expect(opened()).toEqual([main]);
    expect(keys.get(uri(main))).toEqual([]);
  });

  it("読み込み中に編集された文書はディスクの版として扱わない", async () => {
    openTextDocument.mockImplementationOnce(async () => ({
      ...makeJavaDoc(
        main,
        () => 'messageSource.getMessage("DRAFT", null, locale);',
      ),
      isDirty: true,
    }));
    const { keys } = await start();
    expect(keys.get(uri(main))?.[0].message).toContain("DRAFT");
    await scan();
    expect(opened()).toEqual([main]);
    expect(keys.get(uri(main))).toEqual([]);
  });

  it("Java の言語モードが変わると古い警告を外し、元に戻すと再検証する", async () => {
    const { keys } = await start();
    mockWorkspace.textDocuments = [
      {
        ...makeJavaDoc(other, () => code.get(other)!),
        languageId: "plaintext",
      },
    ];
    await scan();
    expect(keys.get(uri(other))).toBeUndefined();
    mockWorkspace.textDocuments = [];
    await scan();
    expect(opened()).toEqual([other]);
    expect(keys.get(uri(other))?.[0].message).toContain("OTHER");
  });

  it("複数の改行形式とサロゲートペアを含む行でキーの警告範囲を保つ", async () => {
    const prefix = '/* 🌸 */ messageSource.getMessage("';
    code.set(
      main,
      "class A {\r\n  void f() {\r" + prefix + 'BAD", null, locale);\n  }\n}',
    );
    const { keys } = await start();
    await scan();
    expect(keys.get(uri(main))?.[0].range).toMatchObject({
      start: { line: 2, character: prefix.length },
      end: { line: 2, character: prefix.length + 3 },
    });
  });

  it("Kotlin の外部定数を追加・変更・削除すると未変更の参照元にも反映する", async () => {
    const constants = path.join(path.dirname(page), "Keys.kt");
    code.set(
      page,
      "package api\nfun show() = messageSource.getMessage(Keys.TITLE, null, locale)",
    );
    const { keys } = await start();
    const declaration =
      'package api\nobject Keys { const val TITLE = "MISSING" }';
    code.set(constants, declaration);
    fs.writeFileSync(constants, declaration);
    await scan();
    expect(opened()).toEqual([constants]);
    expect(keys.get(uri(page))?.[0].message).toContain("MISSING");
    fs.writeFileSync(constants, declaration.replace("MISSING", "OTHER_KEY"));
    await scan();
    expect(keys.get(uri(page))?.[0].message).toContain("OTHER_KEY");
    code.delete(constants);
    fs.unlinkSync(constants);
    await scan();
    expect(keys.get(uri(page))).toEqual([]);
  });

  it("推論に使う Java の呼び出し例が消えたら別ファイルの警告を取り消す", async () => {
    code.set(main, 'class A { void f(Audit a){ a.write("MSG001"); } }');
    code.set(other, 'class B { void f(Audit a){ a.write("MSG999"); } }');
    const { keys } = await start();
    expect(keys.get(uri(other))?.[0].message).toContain("MSG999");
    fs.writeFileSync(main, "class A {}");
    await scan();
    expect(opened()).toEqual([main]);
    expect(keys.get(uri(other))).toEqual([]);
  });

  it("検索対象から外れた Java を再度検出したらディスクから読み直す", async () => {
    const { keys } = await start();
    const prior = code.get(other)!;
    code.delete(other);
    await scan();
    expect(keys.get(uri(other))).toBeUndefined();
    code.set(other, prior);
    await scan();
    expect(opened()).toEqual([other]);
    expect(keys.get(uri(other))?.[0].message).toContain("OTHER");
  });

  it("ファイル情報の取得に失敗しても VS Code 経由で再検証する", async () => {
    const { keys } = await start();
    const stat = jest
      .spyOn(utils, "diskRevision")
      .mockImplementationOnce(() => {
        throw new Error("EACCES");
      });
    try {
      await scan();
      expect(opened()).toEqual([main]);
      expect(keys.get(uri(main))).toEqual([]);
    } finally {
      stat.mockRestore();
    }
  });

  it.each(["java", "kt"])(
    "同じサイズで上書きして更新時刻を戻した %s も変更分だけ再検証する",
    async (ext) => {
      const target = ext === "java" ? main : page;
      const time = new Date("2024-01-01T00:00:00Z");
      const { keys } = await start();
      fs.utimesSync(target, time, time);
      await scan();
      openTextDocument.mockClear();
      fs.writeFileSync(target, code.get(target)!.replace("MSG001", "NEW001"));
      fs.utimesSync(target, time, time);
      await scan();
      expect(opened()).toEqual([target]);
      expect(keys.get(uri(target))?.[0].message).toContain("NEW001");
      openTextDocument.mockClear();
      await scan();
      expect(opened()).toEqual([]);
      expect(keys.get(uri(target))?.[0].message).toContain("NEW001");
    },
  );

  it("同一キーの配列・キャストした null・長さが不明な引数を Java の呼び出しごとに再検証する", async () => {
    code.set(
      main,
      [
        "class A { void show(Object[] args) {",
        '  messageSource.getMessage("MSG001", new Object[]{a, b}, Locale.getDefault());',
        '  messageSource.getMessage("MSG001", (Object[]) null, "default", locale);',
        '  messageSource.getMessage("MSG001", args, locale);',
        "}}",
      ].join("\n"),
    );
    const { counts } = await start();
    expect(counts.get(uri(main))).toMatchObject([
      {
        range: { start: { line: 1 } },
        message: expect.stringContaining("provided argument count (2)"),
      },
    ]);
    fs.writeFileSync(file, "MSG001=Message {0} {1}\n");
    await scan();
    expect(opened()).toEqual([]);
    expect(counts.get(uri(main))).toMatchObject([
      {
        range: { start: { line: 2 } },
        message: expect.stringContaining("provided argument count (0)"),
      },
    ]);
  });

  it("Java で直接取得と取得後に整形する呼び出しが混在しても引数の数を区別する", async () => {
    code.set(
      main,
      [
        "import java.text.MessageFormat;",
        "class A { void run() {",
        '  messageSource.getMessage("MSG001", null, locale);',
        '  String template = messageSource.getMessage("MSG001", null, locale);',
        "  MessageFormat.format(template, value);",
        "}}",
      ].join("\n"),
    );
    fs.writeFileSync(file, "MSG001=Message {0}\n");
    const { counts } = await start();
    await scan();
    expect(opened()).toEqual([]);
    expect(counts.get(uri(main))).toMatchObject([
      {
        range: { start: { line: 2 } },
        message: expect.stringContaining("provided argument count (0)"),
      },
    ]);
  });

  it("Kotlin で名前付き引数の順序が異なってもキーの位置と引数の数を保持する", async () => {
    code.set(
      page,
      [
        "fun show() {",
        '  messageSource.getMessage(locale = locale, /* values */ args = arrayOf(1), code = "MSG001")',
        '  messageSource.getMessage(args = null, code = "UNKNOWN", locale = locale)',
        "}",
      ].join("\n"),
    );
    const { counts, keys } = await start();
    expect(counts.get(uri(page))?.[0].message).toContain(
      "provided argument count (1)",
    );
    fs.writeFileSync(file, "MSG001=Message {0}\n");
    await scan();
    expect(opened()).toEqual([]);
    expect(counts.get(uri(page))).toEqual([]);
    expect(keys.get(uri(page))).toMatchObject([
      {
        range: {
          start: {
            line: 2,
            character: code.get(page)!.split("\n")[2].indexOf("UNKNOWN"),
          },
        },
        message: expect.stringContaining("UNKNOWN"),
      },
    ]);
  });

  it("保持上限を超えたファイルも検証し、他のソースの再利用を妨げない", async () => {
    code.set(
      main,
      "/*" +
        " ".repeat(4 * 1024 * 1024) +
        "*/\n" +
        'messageSource.getMessage("LARGE", null, locale);',
    );
    const { keys } = await start();
    await scan();
    expect(opened()).toEqual([main]);
    expect(keys.get(uri(main))?.[0].message).toContain("LARGE");
  });
});
