import {
  JAVA_INCLUDE_PATTERN,
  showWarningMessage,
  showInformationMessage,
  openTextDocument,
  registerCompletionItemProvider,
  findFiles,
  getConfiguration,
  onOpenDocCb,
  onChangeDocCb,
  onConfigChangeCb,
  onActiveEditorCb,
  mockWorkspace,
  flushMicrotasks,
  getCommandHandler,
  makeJavaDoc,
  context,
} from "../mocks/extension";
import {
  directory,
  file,
  warnings,
  unused,
  command,
  java,
  workspaceFiles,
  sourceWatcher,
  propertiesDoc,
  describeUnusedKeys,
} from "../mocks/messageWorkspace";

import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";

import * as PropertyValidator from "../../src/validation/keyDiagnostics";
import { activate } from "../../src/extension";
import * as utils from "../../src/workspace/catalog";

describeUnusedKeys(() => {
  describe("制約メッセージの使用判定", () => {
    async function scan(entries: string[], source: string, kotlin = false) {
      fs.writeFileSync(
        file,
        [...entries, "unused"].map((k) => k + "=Text").join("\n"),
      );
      const kt = path.join(directory, "Form.kt");
      if (kotlin) {
        mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
        fs.writeFileSync(kt, source);
        const find = findFiles.getMockImplementation()!;
        findFiles.mockImplementation(async (glob: string) =>
          glob === "**/*.kt" ? [{ fsPath: kt, scheme: "file" }] : find(glob),
        );
        openTextDocument.mockImplementation(async (uri) => ({
          uri,
          languageId: "kotlin",
          getText: () => fs.readFileSync(uri.fsPath, "utf8"),
        }));
      } else {
        fs.writeFileSync(java, source);
      }
      await activate(context);
      await getCommandHandler(command)();
      return unused.get(file)?.map((d) => d.message);
    }

    const onlyUnused = ["Potentially unused message key: 'unused'"];

    it("Java の定数を経由するキーを削除候補にしない", async () => {
      const source = [
        'class Form { static final String REQUIRED = "{user.required}";',
        " @NotBlank(message = REQUIRED) String name; }",
      ].join("\n");
      expect(await scan(["user.required"], source)).toEqual(onlyUnused);
    });

    it("Java で別ファイルの定数から参照するキーを保護する", async () => {
      const keys = path.join(directory, "Keys.java");
      workspaceFiles.sources.push(keys);
      fs.writeFileSync(
        keys,
        'package demo; public class Keys { public static final String NAME = "{user.name}"; }',
      );
      const source =
        "import demo.Keys; class Form { @NotBlank(message = Keys.NAME) String name; }";
      expect(await scan(["user.name"], source)).toEqual(onlyUnused);
    });

    it("制約メッセージで静的インポートした定数を解決する", async () => {
      const keys = path.join(directory, "Keys.java");
      workspaceFiles.sources.push(keys);
      fs.writeFileSync(
        keys,
        [
          "package demo; public class Keys {",
          ' public static final String ID = "{user.id}", LOG = "log.event"; }',
        ].join("\n"),
      );
      const source = [
        "import static demo.Keys.ID;",
        "import static demo.Keys.LOG;",
        "class Form { @NotNull(message=ID) @Log(message=LOG) String name; }",
      ].join("\n");
      expect(await scan(["user.id", "log.event"], source)).toEqual(onlyUnused);
    });

    it("インポートが不明な標準制約は両世代の既定キーを保護する", async () => {
      const source = "class Form { @NotNull String name; }";
      const keys = ["jakarta", "javax"].map(
        (pkg) => pkg + ".validation.constraints.NotNull.message",
      );
      expect(await scan(keys, source)).toEqual(onlyUnused);
    });

    it("Kotlin のワイルドカードに対応する既定キーだけを保護する", async () => {
      const source = [
        "import javax.validation.constraints.*",
        "import java.util.*",
        "data class Form(@field:NotBlank val name:String)",
      ].join("\n");
      const entries = [
        "javax.validation.constraints.NotBlank.message",
        "jakarta.validation.constraints.NotBlank.message",
      ];
      expect(await scan(entries, source, true)).toEqual([
        "Potentially unused message key: 'jakarta.validation.constraints.NotBlank.message'",
        ...onlyUnused,
      ]);
    });

    it("Kotlin の独自制約の既定値で定数を解決する", async () => {
      const source = [
        'const val KEY = "{user.id}"',
        "@MustBeDocumented @Constraint(validatedBy = [])",
        "annotation class Required(val message: String = KEY)",
        "data class Form(@field:Required val id:String)",
      ].join("\n");
      expect(await scan(["user.id"], source, true)).toEqual(onlyUnused);
    });

    it("Kotlin の通常のクラスや注釈の既定文言を制約と混同しない", async () => {
      const source = [
        'data class Result(val message: String = "{user.id}")',
        'annotation class Log(val message: String = "{user.id}")',
        "@Constraint(validatedBy=[]) annotation class Required(val message:String)",
      ].join("\n");
      expect(await scan(["user.id"], source, true)).toEqual([
        "Potentially unused message key: 'user.id'",
        ...onlyUnused,
      ]);
    });

    it("未解決の制約メッセージの変数名をキーにしない", async () => {
      const source =
        "import app.*; class Form { @NotNull(message=MISSING) String name; }";
      expect(await scan(["MISSING"], source)).toEqual([
        "Potentially unused message key: 'MISSING'",
        ...onlyUnused,
      ]);
    });

    it.each([
      [
        "Java",
        '@interface Log { String message(); } class Form { @Log(message="{log.id}") String id; }',
      ],
      [
        "Kotlin",
        'annotation class Log(val message: String)\ndata class Form(@field:Log(message="{log.id}") val id:String)',
      ],
    ])(
      "%s で通常の注釈の宣言がある場合は括弧なしのキーを使用中にしない",
      async (lang, source) => {
        expect(await scan(["log.id"], source, lang === "Kotlin")).toEqual([
          "Potentially unused message key: 'log.id'",
          ...onlyUnused,
        ]);
      },
    );

    it.each([
      [
        "Java",
        '@Constraint(validatedBy={}) @interface Required { String message(); } class Form { @Required(message="{user.id}") String id; }',
      ],
      [
        "Kotlin",
        '@Constraint(validatedBy=[]) annotation class Required(val message: String)\ndata class Form(@field:Required(message="{user.id}") val id:String)',
      ],
    ])(
      "%s で独自制約の宣言がある場合は括弧なしのキーを優先する",
      async (lang, source) => {
        expect(
          await scan(["user.id", "{user.id}"], source, lang === "Kotlin"),
        ).toEqual([
          "Potentially unused message key: '{user.id}'",
          ...onlyUnused,
        ]);
      },
    );

    it("Java の標準制約で明示されていない既定キーだけを保護する", async () => {
      const source = [
        "import jakarta.validation.constraints.*;",
        "import javax.validation.constraints.Size;",
        "class Form { @NotBlank @Size(min=2) String name;",
        ' @NotNull(message="{user.id}") String id; }',
      ].join("\n");
      const entries = [
        "jakarta.validation.constraints.NotBlank.message",
        "javax.validation.constraints.Size.message",
        "user.id",
        "jakarta.validation.constraints.NotNull.message",
      ];
      expect(await scan(entries, source)).toEqual([
        "Potentially unused message key: 'jakarta.validation.constraints.NotNull.message'",
        ...onlyUnused,
      ]);
    });

    it("Kotlin の別名と完全修飾名で標準の既定キーを保護する", async () => {
      const source = [
        "import jakarta.validation.constraints.NotNull as Required",
        "data class Form(@field:Required @get:javax.validation.constraints.Size(min=1) val name: String)",
      ].join("\n");
      expect(
        await scan(
          [
            "jakarta.validation.constraints.NotNull.message",
            "javax.validation.constraints.Size.message",
          ],
          source,
          true,
        ),
      ).toEqual(onlyUnused);
    });

    it.each([
      [
        "Java",
        '@jakarta.validation.Constraint(validatedBy={}) @interface Required { String message() default "{user.required}"; } class Form { @Required String name; }',
      ],
      [
        "Kotlin",
        '@javax.validation.Constraint(validatedBy=[]) annotation class Required(val message: String = "{user.required}")\ndata class Form(@field:Required val name:String)',
      ],
    ])("%s の独自制約の既定値を使用中とする", async (lang, source) => {
      expect(await scan(["user.required"], source, lang === "Kotlin")).toEqual(
        onlyUnused,
      );
    });

    it("Kotlin の同じ適用先のすべての制約を調べる", async () => {
      const source =
        'data class Form(@field:[NotBlank(message="{user.name}") Size(min=3, message="{user.size}")] val name:String)';
      expect(await scan(["user.name", "user.size"], source, true)).toEqual(
        onlyUnused,
      );
    });

    it("通常の注釈で波括弧を含むキーを使用中とする", async () => {
      const source = 'class Form { @Log(message="{log.event}") void run() {} }';
      expect(await scan(["{log.event}", "log.event"], source)).toEqual([
        "Potentially unused message key: 'log.event'",
        ...onlyUnused,
      ]);
    });

    it("Java の連結式で指定したキーを使用中とする", async () => {
      const source =
        'class Form { @NotBlank(message="{" + "user.name" + "}") String name; }';
      expect(await scan(["user.name"], source)).toEqual(onlyUnused);
    });
  });

  it("Bean Validation の参照を Java と Kotlin で共有し、独自配置の未使用キーだけを警告する", async () => {
    const pattern = "shared/config/*.properties";
    const bundle = path.join(
      directory,
      "shared/config/ValidationMessages.properties",
    );
    const kt = path.join(directory, "Form.kt");
    mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
    fs.mkdirSync(path.dirname(bundle), { recursive: true });
    fs.writeFileSync(
      bundle,
      "user.name=Required\nuser.id=Invalid\nuser.age=Unused\n",
    );
    fs.writeFileSync(
      java,
      'class Form { @NotBlank(message="{user.name}") String name; }',
    );
    fs.writeFileSync(
      kt,
      'data class Form(@field:MyId(message = "{user.id}") val id: String)',
    );
    getConfiguration.mockReturnValue({
      get: (name: string, fallback: unknown) =>
        name === "propertyFileGlobs" ? [pattern] : fallback,
    });
    const files = new Map([
      [pattern, [bundle]],
      ["**/*.java", [java]],
      ["**/*.kt", [kt]],
      ["**/*.{java,kt}", [java, kt]],
    ]);
    findFiles.mockImplementation(async (glob: string) =>
      (files.get(glob) ?? []).map((fsPath) => ({ fsPath, scheme: "file" })),
    );
    openTextDocument.mockImplementation(async (uri) => ({
      uri,
      languageId: "kotlin",
      getText: () => fs.readFileSync(uri.fsPath, "utf8"),
    }));
    await activate(context);
    await getCommandHandler(command)();
    expect(unused.get(bundle)?.map((d) => d.message)).toEqual([
      "Potentially unused message key: 'user.age'",
    ]);
    expect(registerCompletionItemProvider.mock.calls[0].slice(2)).toContain(
      "{",
    );
  });

  it("Java と Kotlin のどちらか一方で参照していれば未使用にしない", async () => {
    const main = path.join(directory, "src/main/java/Service.java");
    const kt = path.join(directory, "Page.kt");
    workspaceFiles.sources = [main];
    const code = new Map([
      [main, 'class Service { void run() { log("JAVA"); } }'],
      [kt, 'fun run() = messageSource.getMessage("KOTLIN", null, locale)'],
    ]);
    mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
    fs.writeFileSync(file, "JAVA=Java\nKOTLIN=Kotlin\nUNUSED=Unused\n");
    const find = findFiles.getMockImplementation()!;
    findFiles.mockImplementation(async (pattern: string) =>
      pattern === "**/*.kt" ? [{ fsPath: kt }] : find(pattern),
    );
    openTextDocument.mockImplementation(async ({ fsPath }) => ({
      uri: { fsPath, scheme: "file" },
      languageId: fsPath === kt ? "kotlin" : "java",
      getText: () => code.get(fsPath),
    }));
    await activate(context);
    await getCommandHandler(command)();
    expect(showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining("2 source files"),
    );
    expect(unused.get(file)?.map((d) => d.message)).toEqual([
      "Potentially unused message key: 'UNUSED'",
    ]);
  });

  it("起動時に未参照の定義箇所に自動で警告し、ファイルを変更しない", async () => {
    const text = [
      "# commented=comment",
      "MSG001=Start",
      "MSG002=End",
      "  MSG003 : Not used",
      "MSG004=Exception",
      "MSG005=Logged",
      "MSG006=Spring",
    ].join("\r\n");
    fs.writeFileSync(file, text);
    fs.writeFileSync(
      java,
      [
        "class Service {",
        '  @LogStartEnd(start="MSG001", end="MSG002", exception="MSG004")',
        "  void run() {",
        '    audit.log("MSG005");',
        '    // audit.log("MSG003");',
        '    /* messageSource.getMessage("MSG003", null, locale); */',
        "  }",
        "}",
      ].join("\n"),
    );
    const other = path.join(directory, "Other.java");
    fs.writeFileSync(
      other,
      'messageSource.getMessage("MSG006", null, locale);',
    );
    workspaceFiles.sources.push(other);

    mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
    mockWorkspace.textDocuments = workspaceFiles.sources.map((source) =>
      makeJavaDoc(source, () => fs.readFileSync(source, "utf8")),
    );
    await activate(context);
    await flushMicrotasks(24);

    expect(unused.get(file)).toMatchObject([
      {
        code: "unusedMessageKey",
        source: "Java Message Key Navigator",
        severity: 1,
        message: "Potentially unused message key: 'MSG003'",
        range: {
          start: { line: 3, character: 2 },
          end: { line: 3, character: 8 },
        },
      },
    ]);
    expect(showInformationMessage).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    expect(openTextDocument).not.toHaveBeenCalled();
    expect(findFiles).toHaveBeenCalledWith(
      "**/*.java",
      expect.stringContaining("generated"),
    );
  });

  it("複数ファイルの同名キーは使用状況を共有し、未使用ならファイルごとに警告する", async () => {
    const second = path.join(directory, "other.properties");
    fs.writeFileSync(file, "used=Used\nunused=First\nunused=Last\n");
    fs.writeFileSync(second, "unused=Other\nused=Also used\n");
    workspaceFiles.properties.push(second, file);
    fs.writeFileSync(java, 'log("used"); log("ordinary text");');
    await activate(context);
    await getCommandHandler(command)();

    expect(unused.get(file)).toMatchObject([
      {
        message: "Potentially unused message key: 'unused'",
        range: { start: { line: 2 } },
      },
    ]);
    expect(unused.get(second)).toMatchObject([
      {
        message: "Potentially unused message key: 'unused'",
        range: { start: { line: 0 } },
      },
    ]);
    expect(warnings.get(file)).toMatchObject([
      { code: "duplicatePropertyKey" },
    ]);
    fs.writeFileSync(
      java,
      '@Label("used") class App { void run() { log("unused"); } }',
    );
    await getCommandHandler(command)();
    expect(unused.size).toBe(0);
    expect(warnings.get(file)).toHaveLength(1);
  });

  it("通常の文字列・コンソール出力・第2引数・連結式は参照に含めない", async () => {
    fs.writeFileSync(
      java,
      [
        'String s = "MSG001";',
        'System.out.println("MSG001");',
        'log("other", "MSG001");',
        'log("MSG001" + suffix);',
        'log("msg001");',
      ].join("\n"),
    );
    await activate(context);
    await getCommandHandler(command)();
    expect(unused.get(file)).toMatchObject([
      { message: "Potentially unused message key: 'MSG001'" },
    ]);
  });

  it("未保存のJavaとpropertiesでエスケープや継続行を解釈し、元の範囲を示す", async () => {
    mockWorkspace.textDocuments = [
      makeJavaDoc(java, () => 'audit.write("user\\u002ename");'),
      {
        uri: { fsPath: file, scheme: "file" },
        getText: () => "user.name=User\n  unused\\:ke\\\n    y=\n",
      },
    ];
    await activate(context);
    await getCommandHandler(command)();
    expect(unused.get(file)).toMatchObject([
      {
        message: "Potentially unused message key: 'unused:key'",
        range: {
          start: { line: 1, character: 2 },
          end: { line: 2, character: 5 },
        },
      },
    ]);
    expect(fs.readFileSync(file, "utf8")).toBe("MSG001=Message\n");
  });

  it("Git差分の過去の参照と未選択ファイルのキーは対象外にする", async () => {
    mockWorkspace.textDocuments = [
      {
        uri: { scheme: "git", fsPath: java },
        getText: () => 'log("MSG001");',
      },
    ];
    fs.writeFileSync(
      path.join(directory, "unselected.properties"),
      "OTHER=Other",
    );
    const yaml = path.join(directory, "other.yaml");
    fs.writeFileSync(yaml, "label: Label");
    workspaceFiles.properties.push(yaml);
    await activate(context);
    await getCommandHandler(command)();
    expect([...unused.keys()]).toEqual([file]);
    expect(unused.get(file)).toMatchObject([
      { message: "Potentially unused message key: 'MSG001'" },
    ]);
  });

  it("対象のpropertiesがなければJavaは走査しない", async () => {
    workspaceFiles.properties = [];
    await activate(context);
    await getCommandHandler(command)();
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(unused.size).toBe(0);
    expect(findFiles).not.toHaveBeenCalledWith("**/*.java", expect.anything());
  });

  it("Javaが見つからなければ全キーを未使用と判定しない", async () => {
    workspaceFiles.sources = [];
    await activate(context);
    await getCommandHandler(command)();
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(unused.size).toBe(0);
  });

  it("読み取りに失敗した場合は前回の警告を消し、不完全な検索結果を公開しない", async () => {
    await activate(context);
    const run = getCommandHandler(command);
    await run();
    expect(unused.get(file)).toHaveLength(1);
    workspaceFiles.sources.push(path.join(directory, "Deleted.java"));
    await run();
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(unused.size).toBe(0);
    fs.writeFileSync(workspaceFiles.sources[1], "class Restored {}");
    await sourceWatcher().onDidCreate.mock.calls[0][0]({
      fsPath: workspaceFiles.sources[1],
    });
    expect(unused.get(file)).toHaveLength(1);
  });

  it.each(["properties", "plaintext", "spring-boot-properties"])(
    "Javaを開かずに選択済みの.propertiesを開くと現在の定義を検査する（言語モード %s）",
    async (languageId) => {
      mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
      fs.writeFileSync(java, 'class App { void run() { log("PLF4009"); } }');
      fs.writeFileSync(file, "PLF4009=Used\n");
      await activate(context);
      const doc = propertiesDoc(
        "PLF4009=Used\nPLF4010=First\nPLF4011=Second\n",
      );
      doc.languageId = languageId;
      mockWorkspace.textDocuments = [doc];
      await onOpenDocCb?.(doc);
      expect(unused.get(file)).toMatchObject([
        { message: "Potentially unused message key: 'PLF4010'" },
        { message: "Potentially unused message key: 'PLF4011'" },
      ]);
      expect(openTextDocument).not.toHaveBeenCalled();
      findFiles.mockClear();
      doc.getText = () => "PLF4009=Used\nPLF4011=Second\n";
      await onActiveEditorCb?.({ document: doc });
      expect(unused.get(file)).toMatchObject([
        {
          message: "Potentially unused message key: 'PLF4011'",
          range: { start: { line: 1 } },
        },
      ]);
      expect(findFiles).not.toHaveBeenCalled();
    },
  );

  it("未選択の.propertiesやGitの差分を開いても選択済みファイルの警告を変更しない", async () => {
    await activate(context);
    await getCommandHandler(command)();
    findFiles.mockClear();
    const other = propertiesDoc(
      "OTHER=Other",
      path.join(directory, "other.properties"),
    );
    const history = propertiesDoc("OLD=History");
    history.uri.scheme = "git";
    await onOpenDocCb?.(other);
    await onActiveEditorCb?.({ document: history });
    expect(unused.get(file)).toMatchObject([
      { message: "Potentially unused message key: 'MSG001'" },
    ]);
    expect(unused.has(other.uri.fsPath)).toBe(false);
    expect(findFiles).not.toHaveBeenCalled();
  });

  it("エディタを切り替えても通常のJava検証だけを行い、未使用の警告を維持する", async () => {
    await activate(context);
    await getCommandHandler(command)();
    findFiles.mockClear();
    jest.useFakeTimers();
    try {
      assert.ok(onActiveEditorCb);
      onActiveEditorCb({
        document: makeJavaDoc(java, () => "class Service {}"),
      });
      await jest.advanceTimersByTimeAsync(501);
      expect(PropertyValidator.validateProperties).toHaveBeenCalledTimes(1);
      expect(findFiles).not.toHaveBeenCalled();
      expect(unused.get(file)).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([false, true])(
    "未保存の参照の追加・削除で警告を更新し、全体を再検索しない（通常の検証対象外 %s）",
    async (excluded) => {
      (utils.isExcludedFile as jest.Mock).mockReturnValue(excluded);
      await activate(context);
      await getCommandHandler(command)();
      expect(unused.get(file)).toHaveLength(1);
      let text = 'class Service { void run() { log("MSG001"); } }';
      const document = makeJavaDoc(java, () => text);
      findFiles.mockClear();
      jest.useFakeTimers();
      try {
        onChangeDocCb?.({ document, contentChanges: [{ text }] });
        await jest.advanceTimersByTimeAsync(501);
        expect(unused.size).toBe(0);
        text = "class Service {}";
        onChangeDocCb?.({ document, contentChanges: [{ text }] });
        await jest.advanceTimersByTimeAsync(501);
        expect(unused.get(file)).toHaveLength(1);
        expect(findFiles).not.toHaveBeenCalled();
        if (excluded) {
          expect(PropertyValidator.validateProperties).not.toHaveBeenCalled();
        }
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it("Javaの変更で参照が残るキーは使用中のままとし、空のキーには削除警告を出さない", async () => {
    fs.writeFileSync(
      file,
      "=Empty\nMSG001=First\nMSG002=Second\nMSG003=Third\n",
    );
    fs.writeFileSync(java, 'log("MSG001"); log("MSG002");');
    await activate(context);
    await getCommandHandler(command)();
    expect(unused.get(file)).toMatchObject([
      { message: "Potentially unused message key: 'MSG003'" },
    ]);
    fs.writeFileSync(java, 'log("MSG001"); log("MSG003");');
    await sourceWatcher().onDidChange.mock.calls[0][0]({ fsPath: java });
    expect(unused.get(file)).toMatchObject([
      { message: "Potentially unused message key: 'MSG002'" },
    ]);
  });

  it("プロパティ追加時は既に参照されているキーを警告せず、削除と取り消しで警告を更新する", async () => {
    fs.writeFileSync(java, 'log("NEW");');
    await activate(context);
    await getCommandHandler(command)();
    const text = "NEW=Used\nMSG001=Message\n";
    findFiles.mockClear();
    const change = (value: string) =>
      onChangeDocCb?.({
        document: propertiesDoc(value),
        contentChanges: [{ text: value }],
      });
    change(text);
    expect(unused.get(file)).toMatchObject([
      {
        message: "Potentially unused message key: 'MSG001'",
        range: { start: { line: 1 } },
      },
    ]);
    change("NEW=Used\n");
    expect(unused.size).toBe(0);
    change(text);
    expect(unused.get(file)).toHaveLength(1);
    expect(findFiles).not.toHaveBeenCalled();
  });

  it("検証中にpropertiesが編集されたら、最新のキーに警告を表示する", async () => {
    await activate(context);
    const pending = getCommandHandler(command)();
    const text = "MSG002=Updated";
    onChangeDocCb?.({
      document: {
        languageId: "properties",
        uri: { fsPath: file, scheme: "file" },
        getText: () => text,
      },
      contentChanges: [{ text }],
    });
    await pending;
    expect(unused.get(file)).toMatchObject([
      { message: "Potentially unused message key: 'MSG002'" },
    ]);
  });

  it("通常の検証で読み込んだJavaは再読込せず、テストを含む最後の参照が消えた時だけ警告する", async () => {
    const main = path.join(directory, "src/main/java/Main.java");
    workspaceFiles.sources.push(main);
    const mainDoc = makeJavaDoc(main, () => 'log("MSG001");');
    const find = findFiles.getMockImplementation()!;
    findFiles.mockImplementation(async (glob: string) =>
      glob === JAVA_INCLUDE_PATTERN ? [mainDoc.uri] : find(glob),
    );
    openTextDocument.mockResolvedValue(mainDoc);
    fs.writeFileSync(java, 'log("MSG001"); log("MSG001");');
    await activate(context);
    await getCommandHandler(command)();
    expect(unused.size).toBe(0);
    expect(openTextDocument).toHaveBeenCalledTimes(1);
    const watcher = sourceWatcher();
    const remove = watcher.onDidDelete.mock.calls[0][0];
    await watcher.onDidChange.mock.calls[0][0](mainDoc.uri);
    await remove({ fsPath: java });
    expect(unused.size).toBe(0);
    const other = path.join(directory, "src/test/java/Test.java");
    mockWorkspace.textDocuments = [
      mainDoc,
      makeJavaDoc(other, () => 'log("MSG001");'),
    ];
    await watcher.onDidCreate.mock.calls[0][0]({ fsPath: other });
    await remove(mainDoc.uri);
    expect(unused.size).toBe(0);
    mockWorkspace.textDocuments = [];
    const replacement = path.join(directory, "Other.java");
    fs.writeFileSync(replacement, "class Other {}");
    await watcher.onDidCreate.mock.calls[0][0]({ fsPath: replacement });
    await remove({ fsPath: other });
    expect(unused.get(file)).toHaveLength(1);
    await watcher.onDidChange.mock.calls[0][0]({
      fsPath: path.join(directory, "build/Generated.java"),
    });
    expect(unused.get(file)).toHaveLength(1);
    await remove({ fsPath: replacement });
    expect(unused.size).toBe(0);
  });

  it("設定を空にしたら古い未使用警告を消し、Javaを再走査しない", async () => {
    await activate(context);
    await getCommandHandler(command)();
    expect(unused.get(file)).toHaveLength(1);
    findFiles.mockClear();
    getConfiguration.mockReturnValue({ get: () => [] });
    onConfigChangeCb?.({ affectsConfiguration: () => true });
    await getCommandHandler("java-message-key-navigator.validateAll")();
    expect(unused.size).toBe(0);
    expect(findFiles).not.toHaveBeenCalled();
  });
});
