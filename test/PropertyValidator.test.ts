/**
 * test/PropertyValidator.test.ts
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { validatePlaceholders } from "../src/diagnostic";
import { validateProperties } from "../src/PropertyValidator";
import * as utils from "../src/utils";

// vscode API を丸ごとモック化
jest.mock("vscode", () => {
  const actual = jest.requireActual("vscode");
  return {
    __esModule: true,
    ...actual,
    workspace: { getConfiguration: jest.fn(), findFiles: jest.fn() },
    DiagnosticSeverity: { Error: 0, Warning: 1 },
    // Position, Range, Diagnostic をコンストラクタとしてモック実装
    Position: class {
      constructor(
        public line: number,
        public character: number,
      ) {}
      translate(lines: number, characters: number) {
        return new vscode.Position(
          this.line + lines,
          this.character + characters,
        );
      }
    },
    Range: class {
      constructor(
        public start: any,
        public end: any,
      ) {}
    },
    Diagnostic: class {
      public code: any;
      constructor(
        public range: any,
        public message: string,
        public severity: any,
      ) {
        this.code = undefined;
      }
    },
  };
});

// outputChannel モック
jest.mock("../src/outputChannel", () => ({
  __esModule: true,
  outputChannel: { appendLine: jest.fn() },
}));

// 推論関数、キーの検索、診断処理は実際の実装を通す。
describe("Java ソースからのメッセージ診断", () => {
  let directory: string;

  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "jmk-validation-"));
    const file = path.join(directory, "messages.properties");
    fs.writeFileSync(
      file,
      [
        "ready=Ready",
        "error.404=Not found",
        "greeting=Hello {0}",
        "START001=Start",
        "END001=End",
        "EXC001=Exception",
        "AUDIT001=Recorded {0}",
        "AUDIT002=Completed {0}",
        "order.created=Created",
        "order.cancelled=Cancelled",
      ].join("\n"),
    );
    (vscode.workspace.findFiles as jest.Mock).mockResolvedValue([
      { fsPath: file },
    ]);
    await utils.loadPropertyDefinitions(["messages.properties"]);
  });

  afterAll(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function diagnose(source: string) {
    const document = {
      uri: { fsPath: "/src/Example.java" },
      languageId: "java",
      getText: () => source,
      positionAt(offset: number) {
        const lines = source.slice(0, offset).split("\n");
        return new vscode.Position(
          lines.length - 1,
          lines[lines.length - 1].length,
        );
      },
    } as vscode.TextDocument;
    const keys = { set: jest.fn() } as unknown as vscode.DiagnosticCollection;
    const placeholders = {
      set: jest.fn(),
    } as unknown as vscode.DiagnosticCollection;
    await validateProperties(document, keys, [], {
      reloadPropertyDefinitions: false,
    });
    await validatePlaceholders(document, placeholders);

    return [keys, placeholders].flatMap(({ set }) => {
      expect(set).toHaveBeenCalledWith(document.uri, expect.any(Array));
      return (set as jest.Mock).mock.calls[0][1] as vscode.Diagnostic[];
    });
  }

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
});
