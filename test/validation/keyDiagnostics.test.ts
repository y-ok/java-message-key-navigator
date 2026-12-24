import {
  directory,
  diagnose,
  describeJavaDiagnostics,
} from "../mocks/sourceDiagnostics";

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { projectFlow } from "../../src/analysis/ProjectFlow";
import * as utils from "../../src/workspace/catalog";

describeJavaDiagnostics(() => {
  it.each(["min", "max", "value", "regexp", "fraction"])(
    "制約メッセージで NotBlank の属性に存在しない %s を未定義として警告する",
    async (key) => {
      const text =
        'class Form { @NotBlank(message="{' + key + '}") String name; }';
      expect(await diagnose(text)).toMatchObject([
        {
          code: "undefinedMessageKey",
          message: expect.stringContaining("'" + key + "'"),
        },
      ]);
    },
  );

  it.each([
    "@Constraint(validatedBy={}) @interface Required",
    "@Constraint(validatedBy={}) @interface Required { String message() default ",
    "@Constraint(validatedBy={}) @interface Required { String message(); int min() default 0; }",
    "class A { @NotBlank(message = ) String name; }",
    'class A { @NotBlank(message = "{" + ) String name; }',
    'class A { @NotBlank(message = "{" + OTHER + "}") String name; }',
    "class A { void run(@NotBlank(message=KEY) final String KEY) {} }",
    "class A { static final String A1 = A2, A2 = A1; @NotBlank(message=A1) String name; }",
    'class A { static String KEY = "{mutable}"; @NotBlank(message=KEY) String name; }',
  ])(
    "制約メッセージの未完成・解決不能な式で誤警告しない（%s）",
    async (source) => {
      expect(await diagnose(source)).toEqual([]);
    },
  );

  it("制約キーの回帰検証 標準制約名を誤記したキーは未定義として警告する", async () => {
    const key = "jakarta.validation.constraints.NotBlanck.message";
    const source =
      'class Form { @NotBlank(message="{' + key + '}") String id; }';
    expect(await diagnose(source)).toMatchObject([
      { code: "undefinedMessageKey", message: expect.stringContaining(key) },
    ]);
  });

  it("制約メッセージに使える固有属性は未定義としない", async () => {
    const source = [
      "class Form {",
      ' @Size(message="{max}") String a;',
      ' @Min(value=1, message="{value}") int b;',
      ' @DecimalMax(value="1", message="{inclusive}") int c;',
      ' @Digits(integer=2, fraction=1, message="{fraction}") int d;',
      ' @Pattern(regexp="a", message="{regexp}") String e;',
      ' @Email(message="{flags}") String f;',
      "}",
    ].join("\n");
    expect(await diagnose(source)).toEqual([]);
  });

  it("Bean Validation と同名の別パッケージの注釈では未定義を断定しない", async () => {
    const source = [
      "import example.Size;",
      'class A { @Size(message = "{unknown}") int size; }',
    ].join("\n");
    expect(await diagnose(source)).toEqual([]);
  });

  it("Bean Validation の未定義警告は波括弧を除いたキーだけを対象にする", async () => {
    const text =
      'class Form { @NotBlank(message = "{user.name.required}") String name; }';
    const start = text.indexOf("user.name.required");
    expect(await diagnose(text)).toMatchObject([
      {
        code: "undefinedMessageKey",
        message: "🚨 Undefined message key: 'user.name.required'",
        range: {
          start: new vscode.Position(0, start),
          end: new vscode.Position(0, text.indexOf("}")),
        },
      },
    ]);
  });

  it("Bean Validation の属性値・組み込み文言・他のアノテーションを未定義と誤判定しない", async () => {
    const text = [
      "class Form {",
      ' @Size(min=1, message="{min}") String a;',
      ' @NotBlank(message="{jakarta.validation.constraints.NotBlank.message}") String b;',
      ' @NotNull(message="{javax.validation.constraints.NotNull.message}") String c;',
      ' @Other(message="{unknown}") String d;',
      ' @Size(message="Length: {min} - {max}") String e;',
      ' @Size(message="{greeting}") String f;',
      ' @NotBlank(message="{0}") String g;',
      "}",
    ].join("\n");
    expect(await diagnose(text)).toEqual([]);
  });

  const missing = 'messageSource.getMessage("missing", null, locale);';
  const valid = 'messageSource.getMessage("ready", null, locale);';

  it("独自アノテーションの定義済み属性から同形式の未定義キーだけを検出する", async () => {
    const source = [
      "class Service {",
      '  @pkg.LogStartEnd(exception = "EXC002",',
      '      start = "START001", end = "END001", description = "Normal text")',
      "  void run() {}",
      "}",
    ].join("\n");
    const start = source.split("\n")[1].indexOf("EXC002");
    expect(await diagnose(source)).toMatchObject([
      {
        code: "undefinedMessageKey",
        message: expect.stringContaining("'EXC002'"),
        range: {
          start: new vscode.Position(1, start),
          end: new vscode.Position(1, start + "EXC002".length),
        },
      },
    ]);
  });

  it("独自メソッドの番号違いの未定義キーと定義済みキーの引数不足を両方検出する", async () => {
    const source = [
      'audit.write("AUDIT003", name);',
      'audit.write("AUDIT001");',
      'other.write("AUDIT003");',
      'System.out.println("AUDIT004");',
    ].join("\n");
    expect(await diagnose(source)).toMatchObject([
      {
        code: "undefinedMessageKey",
        message: expect.stringContaining("'AUDIT003'"),
        range: { start: { line: 0 } },
      },
      {
        message: expect.stringContaining("Placeholder count (1)"),
        range: { start: { line: 1 } },
      },
    ]);
  });

  it("同じ呼び出しの異なる定義済みキーが共有する接頭辞から未定義キーを検出する", async () => {
    const source = [
      'labels.lookup("order.created");',
      'labels.lookup("order.cancelled");',
      'labels.lookup("order.missing");',
    ].join("\n");
    expect(await diagnose(source)).toMatchObject([
      {
        code: "undefinedMessageKey",
        message: expect.stringContaining("'order.missing'"),
      },
    ]);
  });

  it.each([
    'audit.write("AUDIT001", name); audit.write("unknown");',
    'audit.write("AUDIT001", name); audit.write("OTHER001");',
    'audit.write("AUDIT001", name); audit.write("AUDIT002", name); audit.write("OTHER001");',
    'audit.write("AUDIT001", name); audit.write("AUDIT02");',
    'audit.write("AUDIT001", name); audit.write("AUDIT003"); audit.write("plain text");',
    'labels.lookup("order.created"); labels.lookup("order.created"); labels.lookup("order.missing");',
    '@Trace(start="START001", note="EXC002") class A {}',
    '@Trace(start="START001", end="END001") class A {} @Trace(note="EXC002") class B {}',
    '@Trace(start="START001", end="END001", note="debug", id="123") class A {}',
  ])(
    "独自の呼び出しでキーと断定できない文字列を警告しない（%s）",
    async (source) => {
      expect(await diagnose(source)).toEqual([]);
    },
  );

  it("同じアノテーション属性の連番は別の宣言を手掛かりにし、別属性には適用しない", async () => {
    const source = [
      '@Audit(code = "error.404") class A {}',
      '@Audit(code = "error.405") class B {}',
      '@Audit(description = "error.406") class C {}',
    ].join("\n");
    expect(await diagnose(source)).toMatchObject([
      {
        code: "undefinedMessageKey",
        message: expect.stringContaining("'error.405'"),
        range: { start: { line: 1 } },
      },
    ]);
  });

  it.each([
    ["定義済みキー", valid],
    ["空文字キー", 'messageSource.getMessage("", null, locale);'],
    ["入力途中の空の文字リテラル", "messageSource.getMessage('');"],
    ["通常の文字列", 'System.out.println("unrelated");'],
    ["変数で渡すキー", "messageSource.getMessage(key, null, locale);"],
    ["行コメント", "// " + missing],
    ["ブロックコメント", "/*\n" + missing + "\n*/"],
    ["Java のテキストブロック", 'String example = """\n' + missing + '\n""";'],
    [
      "連結で作るキー",
      'int code = 404; messageSource.getMessage("error." + code, null, locale);',
    ],
  ])("%sを除外し、実際の未定義キーだけに警告する", async (_, snippet) => {
    const diagnostics = await diagnose(snippet + "\n" + missing);
    const line = snippet.split("\n").length;
    const start = missing.indexOf("missing");
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "undefinedMessageKey",
        message: expect.stringContaining("Undefined message key: 'missing'"),
        severity: vscode.DiagnosticSeverity.Warning,
        range: new vscode.Range(
          new vscode.Position(line, start),
          new vscode.Position(line, start + "missing".length),
        ),
      }),
    ]);
  });

  it("定義済みのキーだけを使うメソッドと通常の文字列には警告しない", async () => {
    const source =
      'log("ready"); log("error.404"); System.out.println("Hello");';
    expect(await diagnose(source)).toEqual([]);
  });

  it("定義済みキーと通常の文字列が混在するメソッドだけを診断から除く", async () => {
    const source = 'log("greeting"); log("plain text"); other.log("greeting");';
    const diagnostics = await diagnose(source);
    expect(diagnostics).toMatchObject([
      {
        message: expect.stringContaining("Placeholder count (1)"),
        range: {
          start: new vscode.Position(0, source.lastIndexOf("greeting")),
        },
      },
    ]);
  });

  it("messageSource という名前でも別の型が明示されていれば未定義キーを警告しない", async () => {
    const source =
      'class A { void run(OtherService messageSource) { messageSource.getMessage("plain text"); } }';
    expect(await diagnose(source)).toEqual([]);
  });

  it("別々のメソッドで同名の引数を使っても MessageSource の呼び出しだけを診断する", async () => {
    const source = [
      "class A {",
      '  void show(MessageSource messages) { messages.getMessage("missing", null, locale); }',
      '  void greet(MessageSource messages) { messages.getMessage("greeting", null, locale); }',
      '  void other(OtherService messages) { messages.getMessage("plain text"); }',
      "}",
    ].join("\n");
    expect(await diagnose(source)).toMatchObject([
      {
        code: "undefinedMessageKey",
        message: expect.stringContaining("'missing'"),
        range: { start: { line: 1 } },
      },
      {
        message: expect.stringContaining("Placeholder count (1)"),
        range: { start: { line: 2 } },
      },
    ]);
  });

  it("シングルクォートの未定義キーも位置とともに報告する", async () => {
    const source =
      "messageSource.getMessage('ready'); messageSource.getMessage('missing');";
    const start = source.indexOf("missing");
    expect(await diagnose(source)).toEqual([
      expect.objectContaining({
        code: "undefinedMessageKey",
        message: expect.stringContaining("'missing'"),
        range: new vscode.Range(
          new vscode.Position(0, start),
          new vscode.Position(0, start + 7),
        ),
      }),
    ]);
  });

  const greeting =
    'messageSource.getMessage("greeting", new Object[] { name }, locale);';
  const noArguments = 'messageSource.getMessage("greeting", null, locale);';

  const argumentError = expect.objectContaining({
    severity: vscode.DiagnosticSeverity.Error,
    message: expect.stringContaining("Placeholder count (1)"),
    range: expect.objectContaining({
      start: new vscode.Position(0, noArguments.indexOf("greeting")),
    }),
  });

  it("実際に引数が足りないときはエラーを出す", async () => {
    expect(await diagnose(noArguments)).toEqual([argumentError]);
  });

  it("別の行に未定義キーがあっても定義済みキーの引数不足を検出する", async () => {
    const diagnostics = await diagnose(noArguments + "\n" + missing);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: "undefinedMessageKey" }),
    );
    expect(diagnostics).toContainEqual(argumentError);
  });

  it.each([
    ["引数が一致する呼び出し", greeting],
    [
      "コメント内だけで引数が不足する呼び出し",
      greeting + "\n// " + noArguments,
    ],
    ["キーと同じ文字列を出力するだけの処理", 'System.out.println("greeting");'],
    [
      "デフォルト文言を指定する呼び出し",
      'messageSource.getMessage("greeting", new Object[] { name }, "Hello", locale);',
    ],
  ])("%sに診断を出さない", async (_, snippet) => {
    expect(await diagnose(snippet)).toEqual([]);
  });

  describe("YAMLを使ったJavaの診断", () => {
    const name = "messages.yml";
    let file: string;

    beforeEach(() => {
      file = path.join(directory, name);
      (vscode.workspace.findFiles as jest.Mock).mockResolvedValue([
        { fsPath: file },
      ]);
    });

    afterEach(async () => {
      projectFlow.reset();
      (vscode.workspace.findFiles as jest.Mock).mockResolvedValue([
        { fsPath: path.join(directory, "messages.properties") },
      ]);
      await utils.loadPropertyDefinitions(["messages.properties"]);
    });

    it("不正なYAMLで未定義キーを誤報せず、修復後は通常の警告と引数検証に戻る", async () => {
      fs.writeFileSync(file, "ready: [");
      await utils.loadPropertyDefinitions([name]);
      expect(await diagnose(valid + missing)).toEqual([]);
      fs.writeFileSync(
        file,
        "ready: OK\ntask:\n  created: >-\n    Created {0}\n    by {1}\n",
      );
      await utils.loadPropertyDefinitions([name]);
      const source = [
        valid,
        missing,
        'messageSource.getMessage("task.created", new Object[]{name}, locale);',
        'messageSource.getMessage("task.created", new Object[]{name, owner}, locale);',
      ].join("\n");
      expect(await diagnose(source)).toMatchObject([
        { code: "undefinedMessageKey", range: { start: { line: 1 } } },
        {
          message: expect.stringContaining("Placeholder count (2)"),
          range: { start: { line: 2 } },
        },
      ]);
    });

    it("独自アノテーションと独自メソッドで階層キーの引数を検証する", async () => {
      fs.writeFileSync(file, "audit:\n  start: '開始 {0}'\n  end: 終了");
      await utils.loadPropertyDefinitions([name]);
      const source = [
        '@Audit(code="audit.start") class App {',
        '  void run() { labels.show("audit.start"); labels.show("audit.end"); }',
        "}",
      ].join("\n");
      projectFlow.setDefinitions(
        new Map([
          [file, new Map(utils.getAllPropertyKeys().map((k) => [k, true]))],
        ]),
      );
      projectFlow.update("App.java", source);
      projectFlow.update(
        "Handler.java",
        [
          "class Handler {",
          "  void log(Audit a, MessageSource ms) { ms.getMessage(a.code(), null, locale); }",
          "  void show(String code) { messageSource.getMessage(code, null, locale); }",
          "}",
        ].join("\n"),
      );
      await projectFlow.resolve(async () => []);
      const warnings = await diagnose(source);
      expect(
        warnings.sort((a, b) => a.range.start.line - b.range.start.line),
      ).toMatchObject([
        {
          message: expect.stringContaining("Placeholder count (1)"),
          range: { start: { line: 0 } },
        },
        {
          message: expect.stringContaining("Placeholder count (1)"),
          range: { start: { line: 1 } },
        },
      ]);
    });
  });
});
