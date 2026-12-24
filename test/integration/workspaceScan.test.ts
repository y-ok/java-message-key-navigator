import {
  applyEdit,
  findFiles,
  getConfiguration,
  onChangeDocCb,
  onSaveDocCb,
  onCloseDocCb,
  mockWorkspace,
  makeJavaDoc,
} from "../mocks/extension";
import {
  directory,
  file,
  unused,
  actualUtils,
  propertiesDoc,
  actions,
  propertyHover,
  hoverLinks,
} from "../mocks/messageWorkspace";
import {
  main,
  page,
  other,
  code,
  validate,
  placeholders,
  opened,
  uri,
  scan,
  start,
  describeWorkspaceScan,
} from "../mocks/workspaceScan";

import * as fs from "fs";
import * as path from "path";

import * as utils from "../../src/workspace/catalog";

describeWorkspaceScan(() => {
  it.each(["java", "kt"])(
    "%s の編集破棄直後に閉じても保存済みの参照に戻し、古い削除リンクを拒否する",
    async (ext) => {
      const target = ext === "java" ? main : page;
      code.delete(target === main ? page : main);
      const saved = code.get(target)!;
      const { keys } = await start();
      const props = propertiesDoc(fs.readFileSync(file, "utf8"));
      let text = saved.replace("MSG001", "DRAFT");
      const source = {
        ...makeJavaDoc(target, () => text),
        languageId: target === page ? "kotlin" : "java",
        isDirty: true,
        positionAt: (character: number) => ({ line: 0, character }),
      };
      mockWorkspace.textDocuments = [props, source];
      jest.useFakeTimers();
      try {
        onChangeDocCb!({
          document: source,
          contentChanges: [{ text }],
        });
        await jest.advanceTimersByTimeAsync(500);
        expect(keys.get(uri(target))?.[0].message).toContain("DRAFT");
        const warning = unused.get(file)![0];
        const link = hoverLinks(props);
        text = saved;
        source.isDirty = false;
        onChangeDocCb!({
          document: source,
          contentChanges: [{ text }],
        });
        mockWorkspace.textDocuments = [props];
        const closed = onCloseDocCb!(source);
        const pending = actions(props.getText(), warning);
        await Promise.all([closed, link.click()]);
        expect(applyEdit).not.toHaveBeenCalled();
        expect(pending).toEqual([]);
        expect(unused.get(file) ?? []).toEqual([]);
        expect(propertyHover(props)).toBeUndefined();
        expect(keys.get(uri(target))).toEqual([]);
        expect(opened().filter((name) => name !== target)).toEqual([]);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each([
    [
      "Java の static final",
      'class Service { static final String ID = "MSG001"; void run() { messageSource.getMessage(ID, null, locale); } }',
    ],
    [
      "Java のローカル final",
      'class Service { void run() { final String key = "MSG001"; messageSource.getMessage(key, null, locale); } }',
    ],
    [
      "Kotlin のローカル val",
      'fun run() { val key = "MSG001"; messageSource.getMessage(key, null, locale) }',
    ],
  ])(
    "%s 経由の使用中キーに未使用警告と削除操作を出さない",
    async (label, text) => {
      code.clear();
      code.set(label.startsWith("Java") ? main : page, text);
      await start();
      expect(unused.get(file) ?? []).toEqual([]);
      expect(propertyHover(propertiesDoc("MSG001=Message\n"))).toBeUndefined();
      await scan();
      expect(unused.get(file) ?? []).toEqual([]);
      expect(opened()).toEqual([]);
    },
  );

  it("別クラスの定数を後から読み込んでも解決し、定数の値の変更と参照の削除を反映する", async () => {
    const fields =
      'package labels; public class Other { public static final String ID = "MSG001"; }';
    code.delete(page);
    code.set(
      main,
      "package app; import labels.Other; class Service { void run(){ messageSource.getMessage(Other.ID, null, locale); } }",
    );
    code.set(other, fields);
    fs.writeFileSync(file, "MSG001=First\nMSG002=Second\n");
    await start();
    const warnings = () => unused.get(file)?.map((d) => d.message);
    expect(warnings()).toEqual([expect.stringContaining("MSG002")]);
    fs.writeFileSync(other, fields.replace("MSG001", "MSG002"));
    await scan();
    expect(warnings()).toEqual([expect.stringContaining("MSG001")]);
    expect(opened()).toEqual([other]);
    fs.writeFileSync(main, "package app; class Service {}");
    await scan();
    expect(warnings()).toHaveLength(2);
  });

  it("定数の宣言だけ、同名の引数、通常の出力はメッセージ参照にしない", async () => {
    code.set(
      main,
      'class A { static final String ID = "MSG001"; void run(String ID){ messageSource.getMessage(ID, null, locale); } }',
    );
    code.set(page, 'fun run() { val id = "MSG001"; println(id) }');
    await start();
    expect(unused.get(file)).toMatchObject([
      { message: expect.stringContaining("MSG001") },
    ]);
  });

  function messageSearch(pattern: string, paths: string[]) {
    const find = findFiles.getMockImplementation()!;
    getConfiguration.mockReturnValue({
      get: (key: string, fallback: unknown) =>
        key === "propertyFileGlobs" ? [pattern] : fallback,
    });
    findFiles.mockImplementation(async (glob: string) => {
      if (glob === pattern) {
        return paths.filter((name) => fs.existsSync(name)).map(uri);
      }
      if (glob === "**/*.{java,kt}") {
        return [...code.keys(), path.join(directory, "generated/Extra.kt")].map(
          uri,
        );
      }
      return find(glob);
    });
  }

  it.each(["properties", "yml", "yaml"])(
    "監視通知のない %s の追加・改名・削除を一括検証で反映して未変更ソースを再利用する",
    async (ext) => {
      const { keys } = await start();
      const pattern = "**/*." + ext;
      const first = path.join(directory, "first." + ext);
      const second = path.join(directory, "second." + ext);
      messageSearch(pattern, [first, second]);
      await scan();
      expect(keys.get(uri(main))?.[0].message).toContain("MSG001");
      fs.writeFileSync(first, "MSG001: First\n");
      findFiles.mockClear();
      await scan();
      expect(findFiles).toHaveBeenCalledTimes(2);
      expect(keys.get(uri(main))).toEqual([]);
      expect(keys.get(uri(page))).toEqual([]);
      expect(actualUtils.getPropertyValue("MSG001")).toBe("First");
      fs.renameSync(first, second);
      fs.writeFileSync(second, "MSG001: Second\n");
      await scan();
      expect(
        (await actualUtils.findPropertyLocation("MSG001", true))?.filePath,
      ).toBe(second);
      expect(actualUtils.getPropertyValue("MSG001")).toBe("Second");
      fs.unlinkSync(second);
      await scan();
      expect(keys.get(uri(main))?.[0].message).toContain("MSG001");
      expect(opened()).toEqual([]);
    },
  );

  it("未保存のまま閉じた場合はディスクの参照を復元し、通常の保存後は再検証を繰り返さない", async () => {
    code.delete(page);
    const { keys } = await start();
    const saved = code.get(main)!;
    const text = saved.replace("MSG001", "DRAFT");
    const document = {
      ...makeJavaDoc(main, () => text),
      isDirty: true,
      positionAt: (character: number) => ({ line: 0, character }),
    };
    jest.useFakeTimers();
    try {
      onChangeDocCb!({ document, contentChanges: [{ text }] });
      await jest.advanceTimersByTimeAsync(500);
      expect(unused.get(file)).toHaveLength(1);
      await onCloseDocCb!(document);
      expect(keys.get(uri(main))).toEqual([]);
      expect(unused.get(file) ?? []).toEqual([]);
      expect(opened()).toEqual([]);

      onChangeDocCb!({ document, contentChanges: [{ text }] });
      fs.writeFileSync(main, text);
      document.isDirty = false;
      await onSaveDocCb!(document);
      await jest.advanceTimersByTimeAsync(500);
      expect(keys.get(uri(main))?.[0].message).toContain("DRAFT");
      validate.mockClear();
      await onCloseDocCb!(document);
      expect(unused.get(file)).toHaveLength(1);
      expect(validate).not.toHaveBeenCalled();
      expect(opened()).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("テストソースの編集破棄では保存済みの参照だけを復元する", async () => {
    const spec = path.join(directory, "src/test/java/Spec.java");
    code.clear();
    code.set(main, "class Service {}");
    code.set(spec, 'log("MSG001");');
    jest
      .mocked(utils.isExcludedFile)
      .mockImplementation((name) => name === spec);
    await start();
    expect(unused.get(file) ?? []).toEqual([]);
    const doc = {
      ...makeJavaDoc(spec, () => "class Spec {}"),
      isDirty: true,
    };
    jest.useFakeTimers();
    try {
      onChangeDocCb!({
        document: doc,
        contentChanges: [{ text: doc.getText() }],
      });
      await jest.advanceTimersByTimeAsync(500);
      expect(unused.get(file)).toHaveLength(1);
      await onCloseDocCb!(doc);
      expect(unused.get(file) ?? []).toEqual([]);
      expect(opened()).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("まだ索引にないソースの保存直後に閉じても保存済みの診断を反映する", async () => {
    const { keys } = await start();
    const name = path.join(directory, "src/main/java/New.java");
    const text = 'messageSource.getMessage("MISSING", null, locale);';
    const document = {
      ...makeJavaDoc(name, () => text),
      positionAt: (character: number) => ({ line: 0, character }),
    };
    onChangeDocCb!({ document, contentChanges: [{ text }] });
    await onSaveDocCb!(document);
    await onCloseDocCb!(document);
    expect(keys.get(uri(name))?.[0].message).toContain("MISSING");
    expect(opened()).toEqual([]);
  });

  it("同一パッケージ、完全修飾名、static import の参照を区別し、宣言だけのキーを残す", async () => {
    code.delete(page);
    code.set(
      main,
      "package labels; import static labels.Other.STATIC; class Service { void run(){ messageSource.getMessage(Other.LOCAL, null, locale); messageSource.getMessage(labels.Other.QUALIFIED, null, locale); messageSource.getMessage(STATIC, null, locale); } }",
    );
    code.set(
      other,
      'package labels; interface Other { String LOCAL="MSG001", QUALIFIED="MSG002"; String STATIC="MSG003"; String UNUSED="MSG004"; int SIZE=4; }',
    );
    fs.writeFileSync(file, "MSG001=1\nMSG002=2\nMSG003=3\nMSG004=4\n");
    await start();
    expect(unused.get(file)).toMatchObject([
      { message: expect.stringContaining("MSG004") },
    ]);
  });

  it("Java の同じ宣言の別名と出力専用の定数は使用済みにしない", async () => {
    code.clear();
    code.set(
      main,
      'class A { final String ID="MSG001", OTHER="MSG002"; void show(String ID){ messageSource.getMessage(this.ID, null, locale); System.out.println(OTHER); } }',
    );
    fs.writeFileSync(file, "MSG001=1\nMSG002=2\n");
    await start();
    expect(unused.get(file)).toMatchObject([
      { message: expect.stringContaining("MSG002") },
    ]);
  });

  it.each([
    [
      "java",
      'class A { void show(boolean flag){ String id="MSG001"; if(flag) id="MSG002"; messageSource.getMessage(id,null,locale); } }',
    ],
    [
      "kt",
      'fun show(flag:Boolean) { var id="MSG001"; if(flag) id="MSG002"; messageSource.getMessage(id,null,locale); var count=1; count=2 }',
    ],
  ])("%s で条件付き代入の候補を誤って削除させない", async (extension, text) => {
    code.clear();
    code.set(extension === "java" ? main : page, text);
    fs.writeFileSync(file, "MSG001=1\nMSG002=2\nMSG003=3\n");
    await start();
    expect(unused.get(file)).toMatchObject([
      { message: expect.stringContaining("MSG003") },
    ]);
  });

  it("Kotlin の内側の同名変数が外側のメッセージ参照を隠さない", async () => {
    code.clear();
    code.set(
      page,
      'fun show(flag:Boolean) { val id="MSG001"; if(flag) { val id="MSG002"; println(id) }; messageSource.getMessage(id,null,locale) }',
    );
    fs.writeFileSync(file, "MSG001=1\nMSG002=2\n");
    await start();
    expect(unused.get(file)).toMatchObject([
      { message: expect.stringContaining("MSG002") },
    ]);
  });

  it("明示したパスのファイルが未作成なら、作成通知がなくても一括検証で回収する", async () => {
    const { keys } = await start();
    const labels = path.join(directory, "new.properties");
    messageSearch("new.properties", [labels]);
    await scan();
    expect(keys.get(uri(page))?.[0].message).toContain("MSG001");
    fs.writeFileSync(labels, "MSG001=New\n");
    await scan();
    expect(keys.get(uri(page))).toEqual([]);
    expect(actualUtils.getPropertyValue("MSG001")).toBe("New");
    expect(opened()).toEqual([]);
  });

  it.each([
    'const val id = "MSG002"\nfun show() { val id = "MSG001"; messageSource.getMessage(id, null, locale) }',
    'fun show() { var id = "MSG001"; messageSource.getMessage(id, null, locale); id = "MSG002"; println(id) }',
  ])(
    "Kotlin で参照されない同名定数や呼び出し後の代入を使用済みにしない（%#）",
    async (text) => {
      code.clear();
      code.set(page, text);
      fs.writeFileSync(file, "MSG001=1\nMSG002=2\n");
      await start();
      expect(unused.get(file)).toMatchObject([
        { message: expect.stringContaining("MSG002") },
      ]);
    },
  );

  it("CR 改行の未使用キーは継続行を含めてその定義だけを削除する", async () => {
    const raw = "MSG001=First\rOLD=Line\\\r  Two\rOTHER=Third\r";
    fs.writeFileSync(file, raw);
    await start();
    const document = {
      ...propertiesDoc(raw.replaceAll("\r", "\n")),
      getText: () => raw,
    };
    mockWorkspace.textDocuments = [document];
    expect(unused.get(file)).toMatchObject([
      { message: expect.stringContaining("OLD") },
    ]);
    await hoverLinks(document, 1).click();
    expect(applyEdit.mock.calls[0][0].delete).toHaveBeenCalledWith(
      document.uri,
      {
        start: { line: 1, character: 0 },
        end: { line: 3, character: 0 },
      },
    );
  });

  it("手動の再検索は一致するファイルが同じなら未保存の文言を維持し、優先度の高い追加ファイルだけを読む", async () => {
    const { keys } = await start();
    const pattern = "**/*.properties";
    const first = path.join(directory, "first.properties");
    messageSearch(pattern, [file, first]);
    await scan();
    const props = {
      ...propertiesDoc("MSG001=Unsaved\n"),
      isDirty: true,
    };
    mockWorkspace.textDocuments = [props];
    onChangeDocCb!({
      document: props,
      contentChanges: [{ text: props.getText() }],
    });
    jest.mocked(utils.loadPropertyDefinitions).mockClear();
    await scan();
    expect(utils.loadPropertyDefinitions).not.toHaveBeenCalled();
    expect(actualUtils.getPropertyValue("MSG001")).toBe("Unsaved");
    fs.writeFileSync(first, "MSG001=New\n");
    await scan();
    expect(actualUtils.getPropertyValue("MSG001")).toBe("New");
    expect(
      (await actualUtils.findPropertyLocation("MSG001", true))?.filePath,
    ).toBe(first);
    fs.unlinkSync(first);
    await scan();
    expect(actualUtils.getPropertyValue("MSG001")).toBe("Unsaved");
    expect(keys.get(uri(main))).toEqual([]);
    expect(opened()).toEqual([]);
  });

  it.each(["java", "kt"])(
    "%s の保存で長さと旧ハッシュが同じ別キーに変えても診断と参照を更新する",
    async (ext) => {
      const target = ext === "java" ? main : page;
      const saved = code.get(target)!.replace("MSG001", "order.Aa");
      code.clear();
      code.set(target, saved);
      fs.writeFileSync(file, "order.Aa=Done {0}\n");
      const { keys, counts } = await start();
      expect(keys.get(uri(target))).toEqual([]);
      expect(counts.get(uri(target))).toHaveLength(1);
      const update = async (text: string) => {
        fs.writeFileSync(target, text);
        const doc = {
          ...makeJavaDoc(target, () => text),
          languageId: ext === "java" ? "java" : "kotlin",
          version: 1,
          positionAt: (character: number) => ({ line: 0, character }),
        };
        mockWorkspace.textDocuments = [doc];
        onChangeDocCb!({ document: doc, contentChanges: [{ text }] });
        await onSaveDocCb!(doc);
        await jest.advanceTimersByTimeAsync(500);
      };
      jest.useFakeTimers();
      try {
        await update(saved.replace("order.Aa", "order.BB"));
        expect(keys.get(uri(target))).toMatchObject([
          { message: expect.stringContaining("order.BB") },
        ]);
        expect(counts.get(uri(target))).toEqual([]);
        expect(unused.get(file)).toMatchObject([
          { message: expect.stringContaining("order.Aa") },
        ]);
        await update(saved);
        expect(keys.get(uri(target))).toEqual([]);
        expect(counts.get(uri(target))).toHaveLength(1);
        expect(unused.get(file) ?? []).toEqual([]);
        expect(opened()).toEqual([]);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it("未変更の Java を再解析せず、両言語の警告と未使用判定は再構築する", async () => {
    const { parser } =
      jest.requireActual<typeof import("@lezer/java")>("@lezer/java");
    const parse = jest.spyOn(parser, "parse");
    try {
      const { keys, counts } = await start();
      expect(parse).toHaveBeenCalledTimes(2);
      expect(keys.get(uri(other))?.[0].message).toContain("OTHER");
      const original = keys.get(uri(other));
      parse.mockClear();
      validate.mockClear();
      placeholders.mockClear();
      await scan();
      expect(opened()).toEqual([]);
      expect(parse).not.toHaveBeenCalled();
      expect(validate).toHaveBeenCalledTimes(3);
      expect(placeholders).toHaveBeenCalledTimes(3);
      expect(keys.get(uri(other))).toEqual(original);
      expect(keys.get(uri(other))).not.toBe(original);
      expect(counts.get(uri(page))).toEqual([]);
      expect(unused.get(file) ?? []).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });
});
