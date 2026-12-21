import { zipSync } from "fflate";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { validatePlaceholders } from "../src/diagnostic";
import { LibraryIndex } from "../src/javaLibraries";
import { projectFlow } from "../src/projectFlow";
import { validateProperties } from "../src/PropertyValidator";
import * as utils from "../src/utils";

jest.mock("vscode", () => {
  const actual = jest.requireActual("vscode");
  return {
    __esModule: true,
    ...actual,
    workspace: { getConfiguration: jest.fn(), findFiles: jest.fn() },
    DiagnosticSeverity: { Error: 0, Warning: 1 },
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

jest.mock("../src/outputChannel", () => ({
  __esModule: true,
  outputChannel: { appendLine: jest.fn() },
}));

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

  describe("メッセージ取得処理からの引数・属性の追跡", () => {
    beforeEach(() => {
      projectFlow.reset();
      projectFlow.setDefinitions(
        new Map([
          [
            "messages.properties",
            new Map(utils.getAllPropertyKeys().map((k) => [k, true])),
          ],
        ]),
      );
    });
    afterEach(() => projectFlow.reset());

    const usage =
      'package app; import audit.LogStartEnd; @LogStartEnd(start="START999",end="END999",exception="EXC999",note="not a message") class App {}';
    const aspect = `package audit;
      class Logger {
        MessageSource source;
        void log(String id) { this.source.getMessage(id, null, null); }
        void log(int level, String key) { String local = key; log(local); }
      }
      class Aspect {
        private Logger logger;
        void advice(java.lang.reflect.Method method) throws Exception {
          LogStartEnd a = method.getAnnotation(LogStartEnd.class);
          logger.log(a.start());
          final String code = a.end();
          logger.log(1, (code));
          java.lang.reflect.Method accessor = LogStartEnd.class.getMethod("exception");
          logger.log((String) accessor.invoke(a));
        }
      }`;

    it("初回でも未定義の3属性を検出し、通常の属性と同名の別パッケージは除外する", async () => {
      projectFlow.update("App.java", usage);
      projectFlow.update("Aspect.java", aspect);
      expect(await projectFlow.resolve(async () => [])).toEqual(["App.java"]);
      const errors = await diagnose(usage);
      expect(errors.map((e) => e.message)).toEqual(
        ["START999", "END999", "EXC999"].map((k) => expect.stringContaining(k)),
      );
      expect(
        await diagnose(usage.replace("audit.LogStartEnd", "other.LogStartEnd")),
      ).toEqual([]);
      projectFlow.update("Aspect.java");
      expect(await projectFlow.resolve(async () => [])).toEqual(["App.java"]);
      expect(await diagnose(usage)).toEqual([]);
    });

    it("引数の順番と型を区別し、同名メソッドや既定文言を診断しない", async () => {
      const wrapper =
        "package audit; class Logger { void log(String text, String code) { messageSource.getMessage(code, null, text, locale); } }";
      projectFlow.update("Logger.java", wrapper);
      await projectFlow.resolve(async () => []);
      const source =
        'package audit; class App { void f(Logger logger, Another other) { logger.log("fallback", "MISSING"); other.log("fallback", "MISSING"); logger.log("default", "greeting"); logger.log("ONE"); } }';
      const errors = await diagnose(source);
      expect(errors).toMatchObject([
        {
          code: "undefinedMessageKey",
          message: expect.stringContaining("MISSING"),
          range: { start: { character: source.indexOf("MISSING") } },
        },
        { message: expect.stringContaining("Placeholder count (1)") },
      ]);
    });

    it("別ファイルの定義済みキーで連番と共通の接頭辞を判定し、用例変更後に再判定する", async () => {
      const examples =
        'class A { void f(Audit audit, Labels labels){audit.write("AUDIT001"); labels.get("order.created"); labels.get("order.cancelled");} }';
      const other =
        'class B { void f(Audit log, Labels labels){log.write("AUDIT999"); labels.get("order.missing");} }';
      projectFlow.update("A.java", examples);
      projectFlow.update("B.java", other);
      expect(await projectFlow.resolve(async () => [])).toEqual(["B.java"]);
      expect((await diagnose(other)).map((d) => d.message)).toEqual([
        expect.stringContaining("AUDIT999"),
        expect.stringContaining("order.missing"),
      ]);
      projectFlow.update(
        "A.java",
        examples
          .replace("order.cancelled", "order.created")
          .replace("AUDIT001", "other"),
      );
      await projectFlow.resolve(async () => []);
      expect(await diagnose(other)).toEqual([]);
      projectFlow.update("A.java", "class A {}");
      expect(await projectFlow.resolve(async () => [])).toEqual([]);
      expect(await projectFlow.resolve(async () => [])).toEqual([]);
    });

    it("実行時に決まる属性名、通常のテキスト、循環呼び出しに警告しない", async () => {
      projectFlow.update(
        "Dynamic.java",
        `class Dynamic {
        void show(String name, Log a){
          messageSource.getMessage((String) Log.class.getMethod(name).invoke(a), null, null);
          messageSource.getMessage(format(a.end()),null,null);
          messageSource.getMessage(getCode(),null,null);
          messageSource.getMessage("error." + name,null,null);
          first(name);
        }
        void first(String v){second(v);}
        void second(String v){first(v);}
      }`,
      );
      await projectFlow.resolve(async () => []);
      expect(
        await diagnose(
          '@Log(start="UNKNOWN", end="UNKNOWN") class Test{void run(Dynamic d){d.first("hello");}}',
        ),
      ).toEqual([]);
    });

    it("ロケール付きの出力では固定の書式で使用する属性だけに未展開の警告を出す", async () => {
      const use = '@Notice(id="greeting", label="AUDIT001") class A {}';
      projectFlow.update("App.java", use);
      projectFlow.update(
        "Output.java",
        `class Output {
        void print(java.util.Locale locale, Notice n, String pattern) {
          System.err.format(locale, "%s", n.id());
          System.out.printf(locale, pattern, n.label());
        }
      }`,
      );
      await projectFlow.resolve(async () => []);
      expect(await diagnose(use)).toMatchObject([
        {
          message:
            "⚠️ Message key 'greeting' is output directly, leaving 1 placeholder unexpanded.",
          severity: vscode.DiagnosticSeverity.Warning,
        },
      ]);
    });
  });

  describe("外部ライブラリのメッセージ呼び出し", () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "jmk-libs-"));
    });
    afterEach(() => {
      projectFlow.reset();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    // javac -g:none でコンパイルした demo.Audit。テスト実行時の JDK は不要。
    // write(code) → relay(100,code) → messages.getMessage(k,null,null)
    // process(log) → write(log.start())、display(code) → label(messages,0L,code)
    // text(id) は null 判定と文字列連結だけを行う。
    const auditClass = Buffer.from(
      `
yv66vgAAAEEAQwoAAgADBwAEDAAFAAYBABBqYXZhL2xhbmcvT2JqZWN0AQAGPGluaXQ+AQADKClW
CgAIAAkHAAoMAAsADAEACmRlbW8vQXVkaXQBAAVyZWxheQEAJyhJTGphdmEvbGFuZy9TdHJpbmc7
KUxqYXZhL2xhbmcvU3RyaW5nOwkACAAODAAPABABAAhtZXNzYWdlcwEAK0xvcmcvc3ByaW5nZnJh
bWV3b3JrL2NvbnRleHQvTWVzc2FnZVNvdXJjZTsLABIAEwcAFAwAFQAWAQApb3JnL3NwcmluZ2Zy
YW1ld29yay9jb250ZXh0L01lc3NhZ2VTb3VyY2UBAApnZXRNZXNzYWdlAQBLKExqYXZhL2xhbmcv
U3RyaW5nO1tMamF2YS9sYW5nL09iamVjdDtMamF2YS91dGlsL0xvY2FsZTspTGphdmEvbGFuZy9T
dHJpbmc7CwAYABkHABoMABsAHAEAEGRlbW8vTG9nU3RhcnRFbmQBAAVzdGFydAEAFCgpTGphdmEv
bGFuZy9TdHJpbmc7CgAIAB4MAB8AIAEABXdyaXRlAQAmKExqYXZhL2xhbmcvU3RyaW5nOylMamF2
YS9sYW5nL1N0cmluZzsKAAgAIgwAIwAkAQAFbGFiZWwBAFIoTG9yZy9zcHJpbmdmcmFtZXdvcmsv
Y29udGV4dC9NZXNzYWdlU291cmNlO0pMamF2YS9sYW5nL1N0cmluZzspTGphdmEvbGFuZy9TdHJp
bmc7CQAIACYMACcAEAEABmdsb2JhbAgAKQEABG5vbmUSAAAAKwwALAAgAQAXbWFrZUNvbmNhdFdp
dGhDb25zdGFudHMBAARDb2RlAQAHcHJvY2VzcwEAFShMZGVtby9Mb2dTdGFydEVuZDspVgEAB2Rp
c3BsYXkBAAVwbGFpbgEABHRleHQBAA1TdGFja01hcFRhYmxlAQAQQm9vdHN0cmFwTWV0aG9kcwgA
NgEABlVzZXIgAQ8GADgKADkAOgcAOwwALAA8AQAkamF2YS9sYW5nL2ludm9rZS9TdHJpbmdDb25j
YXRGYWN0b3J5AQCYKExqYXZhL2xhbmcvaW52b2tlL01ldGhvZEhhbmRsZXMkTG9va3VwO0xqYXZh
L2xhbmcvU3RyaW5nO0xqYXZhL2xhbmcvaW52b2tlL01ldGhvZFR5cGU7TGphdmEvbGFuZy9TdHJp
bmc7W0xqYXZhL2xhbmcvT2JqZWN0OylMamF2YS9sYW5nL2ludm9rZS9DYWxsU2l0ZTsBAAxJbm5l
ckNsYXNzZXMHAD8BACVqYXZhL2xhbmcvaW52b2tlL01ldGhvZEhhbmRsZXMkTG9va3VwBwBBAQAe
amF2YS9sYW5nL2ludm9rZS9NZXRob2RIYW5kbGVzAQAGTG9va3VwACEACAACAAAAAgAAAA8AEAAA
AAkAJwAQAAAACAABAAUABgABAC0AAAARAAEAAQAAAAUqtwABsQAAAAAAAQAfACAAAQAtAAAAFAAD
AAIAAAAIKhBkK7YAB7AAAAAAAAEACwAMAAEALQAAABsABAAEAAAADyxOKrQADS0BAbkAEQQAsAAA
AAAAAQAuAC8AAQAtAAAAGAACAAIAAAAMKiu5ABcBALYAHVexAAAAAAAJACMAJAABAC0AAAAWAAQA
BAAAAAoqLQEBuQARBACwAAAAAAABADAAIAABAC0AAAAWAAQAAgAAAAoqtAANCSu4ACGwAAAAAAAB
ADEAIAABAC0AAAAYAAQAAgAAAAyyACUrAQG5ABEEALAAAAAAAAEAMgAgAAEALQAAACMAAQACAAAA
DivHAAYSKLArugAqAACwAAAAAQAzAAAAAwABBwACADQAAAAIAAEANwABADUAPQAAAAoAAQA+AEAA
QgAZ
`,
      "base64",
    );

    it("実際の class から中継、ローカル変数、静的メソッドと属性を追跡する", async () => {
      const jar = path.join(dir, "audit.jar");
      fs.writeFileSync(
        jar,
        zipSync({
          "demo/Audit.class": auditClass,
          "demo/Unused.class": new Uint8Array([0]),
        }),
      );
      const libraries = new LibraryIndex();
      const use =
        'import demo.Audit; import demo.LogStartEnd; @LogStartEnd(start="START_X") class Use { void run(Audit a){a.write("NEW"); a.display("UNKNOWN"); a.plain("GLOBAL"); a.text("plain");} }';
      projectFlow.update("Use.java", use);
      await projectFlow.resolve((types) => libraries.read([jar], types));
      expect((await diagnose(use)).map((d) => d.message)).toEqual(
        ["NEW", "UNKNOWN", "GLOBAL", "START_X"].map((k) =>
          expect.stringContaining(k),
        ),
      );
      const again = await libraries.read(
        [jar],
        new Set(["demo.Audit", "demo.LogStartEnd"]),
      );
      expect(again).toContainEqual([
        "MessageSource.getMessage",
        "demo.Audit#label/3:2",
      ]);
    });

    it("参照型の追加時は該当する JAR だけを読み、削除・再追加時は解析済みの結果を使う", async () => {
      const first = path.join(dir, "audit.jar");
      const second = path.join(dir, "labels.jar");
      fs.writeFileSync(
        first,
        zipSync({
          "demo/Audit.class": auditClass,
          "META-INF/MANIFEST.MF": Buffer.from("Manifest-Version: 1.0\n"),
        }),
      );
      fs.writeFileSync(
        second,
        zipSync({
          "demo/Labels.java": Buffer.from(
            "package demo; class Labels {void label(String key){messageSource.getMessage(key,null,null);} }",
          ),
          "demo/TraceAspect.java": Buffer.from(
            "package demo; class TraceAspect {void run(Trace t){messageSource.getMessage(t.code(),null,null);} }",
          ),
        }),
      );
      const libraries = new LibraryIndex();
      const files = [first, second];
      const types = new Set(["demo.Audit"]);
      const audit = ["MessageSource.getMessage", "demo.Audit#label/3:2"];
      const label = ["MessageSource.getMessage", "demo.Labels#label/1:0"];
      const aspect = ["MessageSource.getMessage", "demo.Trace#code"];
      const initial = await libraries.read(files, types);
      expect(initial).toContainEqual(audit);
      expect(initial).toContainEqual(aspect);
      expect(initial).not.toContainEqual(label);

      const read = jest.spyOn(fs.promises, "readFile");
      try {
        types.add("demo.Missing");
        expect(await libraries.read(files, types)).toEqual(initial);
        expect(read).not.toHaveBeenCalled();

        types.add("demo.Labels");
        const both = await libraries.read(files, types);
        expect(both).toEqual(expect.arrayContaining([audit, label, aspect]));
        expect(read.mock.calls.map(([file]) => file)).toEqual([second]);

        read.mockClear();
        types.delete("demo.Audit");
        expect(await libraries.read(files, types)).toEqual([label, aspect]);
        types.add("demo.Audit");
        expect(await libraries.read(files, types)).toEqual(both);
        expect(read).not.toHaveBeenCalled();
      } finally {
        read.mockRestore();
      }
    });

    it("参照型の増減に応じて展開サイズの上限を再評価し、上限外になった解析結果を除く", async () => {
      const jar = path.join(dir, "limited.jar");
      fs.writeFileSync(
        jar,
        zipSync({
          "demo/Large.java": new Uint8Array(4 * 1024 * 1024 + 1),
          "demo/Audit.class": auditClass,
        }),
      );
      const libraries = new LibraryIndex();
      const types = new Set(["demo.Large", "demo.Audit"]);
      expect(await libraries.read([jar], types)).toEqual([]);
      types.delete("demo.Large");
      expect(await libraries.read([jar], types)).toContainEqual([
        "MessageSource.getMessage",
        "demo.Audit#label/3:2",
      ]);
      types.add("demo.Large");
      expect(await libraries.read([jar], types)).toEqual([]);
    });

    it("ソース JAR を優先し、更新されたソースの解析結果でキャッシュを置き換える", async () => {
      const jar = path.join(dir, "audit.jar");
      const source = path.join(dir, "audit-sources.jar");
      fs.writeFileSync(jar, zipSync({ "demo/Audit.class": auditClass }));
      const write = (method: string) =>
        fs.writeFileSync(
          source,
          zipSync({
            "demo/Audit.java": Buffer.from(
              `package demo; class Audit { void ${method}(String key){messageSource.getMessage(key,null,null);} }`,
            ),
          }),
        );
      const libraries = new LibraryIndex();
      const types = new Set(["demo.Audit"]);
      write("translate");
      expect(await libraries.read([jar], types)).toEqual([
        ["MessageSource.getMessage", "demo.Audit#translate/1:0"],
      ]);
      write("changedName");
      expect(await libraries.read([jar], types)).toEqual([
        ["MessageSource.getMessage", "demo.Audit#changedName/1:0"],
      ]);
    });

    it("破損したライブラリや大きいエントリがあっても別のソースから属性を検出する", async () => {
      const files = ["bad.jar", "huge.jar", "aspect-sources.jar"].map((name) =>
        path.join(dir, name),
      );
      fs.writeFileSync(files[0], "not a zip file");
      fs.writeFileSync(files[1], "");
      fs.truncateSync(files[1], 17 * 1024 * 1024);
      fs.writeFileSync(
        files[2],
        zipSync({
          "demo/TraceAspect.java": Buffer.from(
            "package demo; class TraceAspect {void run(Trace t){messageSource.getMessage(t.code(),null,null);} }",
          ),
          "demo/Trace.java": new Uint8Array(5 * 1024 * 1024),
        }),
      );
      expect(
        await new LibraryIndex().read(files, new Set(["demo.Trace"])),
      ).toEqual([["MessageSource.getMessage", "demo.Trace#code"]]);
    });
  });

  describe("独自メソッドの宣言と変数の追跡範囲", () => {
    afterEach(() => projectFlow.reset());

    it("引数の数が同じオーバーロード、引数の上書き、別のローカル変数を取り違えない", async () => {
      const source = `class Labels {
        Labels(String value) { messageSource.getMessage(value,null,null); }
        void print(String code, int n){messageSource.getMessage(code,null,null);}
        void print(String note, long n){}
        void set(String k){ k = "ready"; messageSource.getMessage(k,null,null); }
        void copy(String input){ String a=input,b="ready"; messageSource.getMessage(b,null,null); }
        void edit(String input){ String alias=input; alias="ready"; messageSource.getMessage(alias,null,null); }
        void show(String input){ String alias; alias=input; messageSource.getMessage(alias,null,null); }
      }`;
      projectFlow.update("Labels.java", source);
      await projectFlow.resolve(async () => []);
      const use =
        'class Test { void run(Labels l) {l.print("plain",0L);l.set("anything");l.copy("text");l.edit("note");l.show("text");}}';
      expect(await diagnose(use)).toEqual([]);
      expect(projectFlow.forSource(use)).toBeUndefined();
    });

    it("var で取得した注釈の値を可変長メソッドで解決し、取得元不明の対象は推測しない", async () => {
      const code = `import java.lang.reflect.Method;
        import java.util.*;
        import java.util.Locale;
        class Messages {
          void send(String key,Object... args){messageSource.getMessage(key,args,null);}
          void apply(Method method, Object unknown, List<String> list) {
            var log=method.getDeclaredAnnotation(Log.class);
            this.send(log.start(),1,2);
            var dynamic=factory.create();
            dynamic.send("not a key");
            unknown.run("plain");
            list.add("a");
            Locale.forLanguageTag("en");
            messageSource.getMessage(unknown.toString(),null,null);
            messageSource.getMessage("ready",null,null);
          }
        }`;
      projectFlow.update("Messages.java", code);
      const libraries = jest.fn().mockResolvedValue([]);
      await projectFlow.resolve(libraries);
      expect(libraries).not.toHaveBeenCalled();
      const use =
        '@Log(start="START_NEW") class Test{void run(){new Messages().send("NEW"); new Messages().send("ANOTHER", 1, 2);}}';
      expect((await diagnose(use)).map((d) => d.message)).toEqual(
        ["NEW", "ANOTHER", "START_NEW"].map((k) => expect.stringContaining(k)),
      );
    });

    it("複数の引数を別々のキーとして使う場合は両方を検証し、空白の入力途中は警告しない", async () => {
      projectFlow.update(
        "Labels.java",
        `class Labels {
        void pair(String a,String b){
          messageSource.getMessage(a, null, null);
          messageSource.getMessage(b, null, null);
        }
      }`,
      );
      await projectFlow.resolve(async () => []);
      expect(
        (
          await diagnose('class T{void show(Labels l){l.pair("BAD1","BAD2");}}')
        ).map((d) => d.message),
      ).toEqual([
        expect.stringContaining("BAD1"),
        expect.stringContaining("BAD2"),
      ]);
      expect(
        await diagnose(
          'class T{void show(Labels l){l.pair("greeting","ready");l.pair("","ready");}}',
        ),
      ).toEqual([]);
    });

    it("入力途中の空文字を用例にせず、参照していたクラスを除去したら JAR の判定を取り消す", async () => {
      const use =
        'import demo.External; class Use { void run(External api){api.message("");} }';
      const lookup = jest
        .fn()
        .mockResolvedValue([
          ["MessageSource.getMessage", "demo.External#message/1:0"],
        ]);
      projectFlow.update("Use.java", use);
      await projectFlow.resolve(lookup);
      expect(projectFlow.forSource(use)?.starts.size).toBe(1);
      projectFlow.update("Use.java", use + " // comments");
      await projectFlow.resolve(lookup);
      expect(lookup).toHaveBeenCalledTimes(1);
      projectFlow.update(
        "Use.java",
        'class Use{ void run(){System.out.println("text");}}',
      );
      await projectFlow.resolve(lookup);
      expect(projectFlow.forSource(use)).toBeUndefined();
    });
  });

  it("次のメソッド名を入力する途中も宣言済みラッパーの警告を維持する", async () => {
    const text =
      "class Service {void run(String code){String k=code;messageSource.getMessage(k,null,null);}void ";
    try {
      projectFlow.update("Service.java", text);
      await projectFlow.resolve(async () => []);
      const issues = await diagnose(
        'class App{void execute(Service s){s.run("FIRST");}}',
      );
      expect(issues).toMatchObject([
        {
          code: "undefinedMessageKey",
          message: expect.stringContaining("FIRST"),
        },
      ]);
    } finally {
      projectFlow.reset();
    }
  });

  describe("アノテーションと独自メソッドのプレースホルダー検証", () => {
    const source =
      '@LogStartEnd(start = "PLF2065", end = "PLF2065", exception = "PLF2066") class App {}';
    const lookup = (args: string) =>
      `class Handler { void run(LogStartEnd a, MessageSource ms) {
        ms.getMessage(a.start(), ${args}, locale);
        ms.getMessage(a.end(), new Object[]{task, settings, count}, locale);
        ms.getMessage(a.exception(), null, locale);
      }}`;

    beforeAll(async () => {
      const file = path.join(directory, "tasks.properties");
      fs.writeFileSync(
        file,
        [
          "PLF2065=タスク[{0}]のスケジュール設定を変更しました。（設定内容 = [{1}]、対象件数 = [{2}]）",
          "PLF2066=例外",
          "REPEAT=From {0} to {1} and back to {0}",
          "GAP={0} {2}",
        ].join("\n"),
      );
      (vscode.workspace.findFiles as jest.Mock).mockResolvedValue([
        { fsPath: file },
      ]);
      await utils.loadPropertyDefinitions(["tasks.properties"]);
    });

    beforeEach(() => {
      projectFlow.setDefinitions(
        new Map([
          [
            "tasks.properties",
            new Map(utils.getAllPropertyKeys().map((k) => [k, true])),
          ],
        ]),
      );
    });

    afterEach(() => projectFlow.reset());

    afterAll(async () => {
      (vscode.workspace.findFiles as jest.Mock).mockResolvedValue([
        { fsPath: path.join(directory, "messages.properties") },
      ]);
      await utils.loadPropertyDefinitions(["messages.properties"]);
    });

    async function index(use: string, handler?: string) {
      projectFlow.update("App.java", use);
      projectFlow.update("Handler.java", handler);
      return projectFlow.resolve(async () => []);
    }

    const mismatch = (actual: number) =>
      expect.stringContaining(
        `Placeholder count (3) doesn’t match provided argument count (${actual})`,
      );

    it.each([
      ["null", 0],
      ["(Object[]) null", 0],
      ["new Object[]{}", 0],
      ["new Object[0]", 0],
      ["new Object[]{task, settings}", 2],
      ["new Object[]{task, settings, count, extra}", 4],
    ] as const)(
      "同じキーを2属性に指定しても不一致の属性だけに警告する（%s）",
      async (args, actual) => {
        await index(source, lookup(args));
        const start = source.indexOf("PLF2065");
        expect(await diagnose(source)).toMatchObject([
          {
            message: mismatch(actual),
            severity: vscode.DiagnosticSeverity.Warning,
            range: new vscode.Range(
              new vscode.Position(0, start),
              new vscode.Position(0, start + 7),
            ),
          },
        ]);
      },
    );

    it("キーが同じでも属性別に個数を検証し、未定義キーの警告も維持する", async () => {
      const use = source.replace("PLF2066", "PLF9999");
      await index(
        use,
        lookup("null").replace("task, settings, count", "task, settings"),
      );
      expect(await diagnose(use)).toMatchObject([
        {
          code: "undefinedMessageKey",
          message: expect.stringContaining("PLF9999"),
        },
        {
          message: mismatch(0),
          range: { start: { character: use.indexOf("PLF2065") } },
        },
        {
          message: mismatch(2),
          range: { start: { character: use.lastIndexOf("PLF2065") } },
        },
      ]);
    });

    it("ハンドラの変更、個数の確定と未確定の切り替え、削除を参照元だけに反映する", async () => {
      projectFlow.update(
        "Unrelated.java",
        '@other.LogStartEnd(start="PLF2065") class Other {}',
      );
      expect(await index(source, lookup("null"))).toEqual(["App.java"]);
      expect(await diagnose(source)).toMatchObject([{ message: mismatch(0) }]);
      expect(await index(source, lookup("new Object[3]"))).toEqual([
        "App.java",
      ]);
      expect(await diagnose(source)).toEqual([]);
      expect(await index(source, lookup("new Object[]{a,b,c}"))).toEqual([]);
      expect(await index(source, lookup("params()"))).toEqual(["App.java"]);
      expect(await diagnose(source)).toEqual([]);
      expect(await index(source, lookup("new Object[2]"))).toEqual([
        "App.java",
      ]);
      expect(await diagnose(source)).toMatchObject([{ message: mismatch(2) }]);
      expect(await index(source)).toEqual(["App.java"]);
      expect(await diagnose(source)).toEqual([]);
    });

    it("別名の属性、value の省略、同名の別型と通常の文字列を区別する", async () => {
      const use =
        'import demo.Label; @Label("PLF2065") @demo.Audit(code="PLF2065", note="PLF2065") @other.Audit(code="PLF2065") class A {}';
      await index(
        use,
        `package demo; class Handler {
        void show(Label label, Audit audit) {
          Object[] args = {one, two};
          messageSource.getMessage(label.value(), args, "fallback", locale);
          String key = audit.code();
          messageSource.getMessage(key, new Object[]{one}, locale);
          System.out.println(audit.note());
        }
      }`,
      );
      expect(await diagnose(use)).toMatchObject([
        {
          message: mismatch(2),
          range: { start: { character: use.indexOf("PLF2065") } },
        },
        {
          message: mismatch(1),
          range: { start: { character: use.indexOf("code=") + 6 } },
        },
      ]);
    });

    it("複数ファイル、別引数位置、ローカル変数を経由する配列を呼び出しごとに判定する", async () => {
      projectFlow.update(
        "Texts.java",
        `class Texts {
        void send(Object[] params, String id) {messageSource.getMessage(id, params, locale);}
        void write(String key, Object[] values) {send(values, key);}
      }`,
      );
      const use =
        '@Audit(code="PLF2065", ok="PLF2065") class A {void f(Texts t, Object[] dynamic){t.send(new Object[]{x},"PLF2065");t.write("PLF2065",dynamic);}}';
      await index(
        use,
        `class Handler {void run(Audit a, Texts t) {
        Object[] values = new Object[]{x, y};
        t.write(a.code(), values);
        t.write(a.ok(), new Object[]{x, y, z});
      }}`,
      );
      const issues = await diagnose(use);
      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: mismatch(1),
            severity: vscode.DiagnosticSeverity.Error,
          }),
          expect.objectContaining({
            message: mismatch(2),
            severity: vscode.DiagnosticSeverity.Warning,
          }),
        ]),
      );
      expect(issues).toHaveLength(2);
    });

    it("可変長の転送先には個別引数、配列、引数省略を区別して渡す", async () => {
      const use =
        '@Audit(zero="PLF2065", single="PLF2065", pair="PLF2065", many="PLF2065", array="PLF2065", dynamic="PLF2065") class App {}';
      await index(
        use,
        `class Handler {
        void log(String key, Object... values) {messageSource.getMessage(key,values,locale);}
        void run(Audit a, Object[] args) {
          log(a.zero());
          log(a.single(), "one");
          log(a.pair(), one, two);
          log(a.many(), one, two, three);
          log(a.array(), new Object[]{one,two,three});
          log(a.dynamic(), args);
        }
      }`,
      );
      expect(await diagnose(use)).toMatchObject(
        [0, 1, 2].map((n) => ({ message: mismatch(n) })),
      );
    });

    it.each(["null", "new Object[]{}"])(
      "Issue #1: 独自メソッドで取得した文言を後から整形する場合、取得時の %s を引数不足としない",
      async (args) => {
        const use = `import java.text.MessageFormat;
          class App { void run() {
            String msgTemplate = LabelUtils.getLabel("REPEAT", localeContext.getLocale());
            jsfUtils.addWarnMessage(MessageFormat.format(msgTemplate, licensedUsersCount, currentUserNumber));
          }}`;
        await index(
          use,
          `class LabelUtils { static MessageSource messages;
            static String getLabel(String key, Locale locale) {
              return messages.getMessage(key, ${args}, locale);
            }
          }`,
        );
        expect(await diagnose(use)).toEqual([]);
      },
    );

    it("同じキーの取得元ごとに後続の整形引数を判定し、過不足をキーの位置に一度だけ報告する", async () => {
      const use = `import java.text.MessageFormat;
        class App { void run(Texts t) {
          MessageFormat.format(t.load("PLF2065"), x, y);
          String pattern = t.load("PLF2065");
          MessageFormat fmt = new MessageFormat(pattern);
          fmt.format(new Object[]{x,y,z});
          java.text.MessageFormat.format(t.load("PLF2065"), x, y, z, extra);
          t.load("PLF2065");
        }}`;
      await index(
        use,
        `class Texts { String load(String id) {
          return messageSource.getMessage(id, null, locale);
        }}`,
      );
      expect(await diagnose(use)).toMatchObject([
        { message: mismatch(2), range: { start: { line: 2 } } },
        { message: mismatch(4), range: { start: { line: 6 } } },
        { message: mismatch(0), range: { start: { line: 7 } } },
      ]);
    });

    it("整形引数が動的または複数の利用箇所で異なる場合は個数を断定しない", async () => {
      const use = `import java.text.MessageFormat;
        class App { void run(Texts t, Object[] args) {
          String pattern = t.load("PLF2065");
          MessageFormat.format(pattern, x, y);
          MessageFormat.format(pattern, x, y, z);
          MessageFormat.format(t.load("PLF2065"), args);
        }}`;
      await index(
        use,
        `class Texts { String load(String id) {
          return messageSource.getMessage(id, null, locale);
        }}`,
      );
      expect(await diagnose(use)).toEqual([]);
    });

    it("取得時に渡した配列が空の場合だけ後続の MessageFormat の引数を使う", async () => {
      const use = `import java.text.MessageFormat;
        class App { void run(Texts t) {
          MessageFormat.format(t.load("PLF2065", new Object[0]), x, y, z);
          MessageFormat.format(t.load("PLF2065", new Object[]{x}), x, y, z);
        }}`;
      await index(
        use,
        `class Texts { String load(String id, Object[] args) {
          return messageSource.getMessage(id, args, locale);
        }}`,
      );
      expect(await diagnose(use)).toMatchObject([
        { message: mismatch(1), range: { start: { line: 3 } } },
      ]);
    });

    const templateLookup = `class Texts { String load(String id) {
      return messageSource.getMessage(id, null, locale);
    }}`;

    it("Spring から直接取得した文言でも整形を行う段階の引数を検証する", async () => {
      const use = `import java.text.MessageFormat;
        class App { void run(MessageSource ms, Locale locale) {
          String pattern = ms.getMessage("PLF2065", (Object[]) null, locale);
          MessageFormat.format(pattern, x, y, z);
          MessageFormat.format(ms.getMessage("PLF2065", null, locale), x, y);
          MessageFormat.format(ms.getMessage("PLF2065", new Object[]{x}, locale), x, y, z);
        }}`;
      await index(use);
      expect(await diagnose(use)).toMatchObject([
        { message: mismatch(2), range: { start: { line: 4 } } },
        { message: mismatch(1), range: { start: { line: 5 } } },
      ]);
    });

    it("文言の再代入後や同名の独自フォーマッターの引数を取得元に適用しない", async () => {
      const use = `import java.text.MessageFormat;
        class App { void run(Texts t) {
          String pattern = t.load("PLF2065");
          pattern = otherTemplate;
          MessageFormat.format(pattern, x, y, z);
          custom.MessageFormat.format(t.load("PLF2065"), x, y, z);
        }}`;
      await index(use, templateLookup);
      expect(await diagnose(use)).toMatchObject([
        { message: mismatch(0), range: { start: { line: 2 } } },
        { message: mismatch(0), range: { start: { line: 5 } } },
      ]);
    });

    it("独自メソッド内で取得後に整形する場合は転送された引数を呼び出し元で数える", async () => {
      const use = `class App { void run(Texts t) {
        t.render("PLF2065", x, y, z);
        t.render("PLF2065", x, y);
      }}`;
      await index(
        use,
        `import java.text.MessageFormat;
        class Texts { String render(String id, Object... values) {
          String pattern = messageSource.getMessage(id, null, locale);
          return MessageFormat.format(pattern, values);
        }}`,
      );
      expect(await diagnose(use)).toMatchObject([
        { message: mismatch(2), range: { start: { line: 2 } } },
      ]);
    });

    it("固定の引数を補うラッパーは呼び出し時の引数数で誤判定しない", async () => {
      const use =
        '@Label("PLF2065") class App {void show(Logger l){l.log("PLF2065");l.print("PLF2065",1,2,3);}}';
      await index(
        use,
        `class Logger {
        void log(String key){messageSource.getMessage(key,new Object[]{a,b,c},locale);}
        void print(String key,int a,int b,int c){messageSource.getMessage(key,null,locale);}
        void handle(Label l){log(l.value());}
      }`,
      );
      expect(await diagnose(use)).toMatchObject([
        {
          message: mismatch(0),
          range: { start: { character: use.lastIndexOf("PLF2065") } },
        },
      ]);
    });

    it("実装の欠落、動的な配列、上書きされた変数、複数の異なる個数を推測しない", async () => {
      const use =
        '@Audit(unknown="PLF2065", generated="PLF2065", resized="PLF2065", multiple="PLF2065", runtime="PLF2065") class App {}';
      await index(
        use,
        `class Handler {void show(Audit a,int n){
        messageSource.getMessage(a.generated(),buildArgs(),locale);
        Object[] values = new Object[]{one}; values = buildArgs();
        messageSource.getMessage(a.resized(),values,locale);
        messageSource.getMessage(a.multiple(),null,locale);
        messageSource.getMessage(a.multiple(),new Object[]{one},locale);
        messageSource.getMessage(a.runtime(),new Object[n],locale);
      }}`,
      );
      expect(await diagnose(use)).toEqual([]);
    });

    it("繰り返し番号を一度だけ数え、欠番の検査もメソッドと共有する", async () => {
      const use = '@Audit(ok="REPEAT", bad="GAP") class App {}';
      await index(
        use,
        `class Handler {void show(Audit a){
        messageSource.getMessage(a.ok(),new Object[]{x,y},locale);
        messageSource.getMessage(a.bad(),new Object[]{x,y,z},locale);
      }}`,
      );
      expect(await diagnose(use)).toMatchObject([
        {
          message: expect.stringContaining("invalid ordering"),
          range: { start: { character: use.indexOf("GAP") } },
        },
      ]);
    });

    it("コンパイル済みの処理で null と実行時の配列を区別する", async () => {
      // LogAdvice.run(ms, event, args, router) の実際の class ファイル
      // ms.getMessage(event.onStart(), null, null);
      // ms.getMessage(event.onFinish(), args, null);
      // router.send(event.onRetry(), args);
      const bytes = Buffer.from(
        `
yv66vgAAADQAJAoAAgADBwAEDAAFAAYBABBqYXZhL2xhbmcvT2JqZWN0AQAGPGluaXQ+AQADKClW
CwAIAAkHAAoMAAsADAEACmRlbW8vRXZlbnQBAAdvblN0YXJ0AQAUKClMamF2YS9sYW5nL1N0cmlu
ZzsLAA4ADwcAEAwAEQASAQApb3JnL3NwcmluZ2ZyYW1ld29yay9jb250ZXh0L01lc3NhZ2VTb3Vy
Y2UBAApnZXRNZXNzYWdlAQBLKExqYXZhL2xhbmcvU3RyaW5nO1tMamF2YS9sYW5nL09iamVjdDtM
amF2YS91dGlsL0xvY2FsZTspTGphdmEvbGFuZy9TdHJpbmc7CwAIABQMABUADAEACG9uRmluaXNo
CwAIABcMABgADAEAB29uUmV0cnkKABoAGwcAHAwAHQAeAQALZGVtby9Sb3V0ZXIBAARzZW5kAQAo
KExqYXZhL2xhbmcvU3RyaW5nO1tMamF2YS9sYW5nL09iamVjdDspVgcAIAEADmRlbW8vTG9nQWR2
aWNlAQAEQ29kZQEAA3J1bgEAWihMb3JnL3NwcmluZ2ZyYW1ld29yay9jb250ZXh0L01lc3NhZ2VT
b3VyY2U7TGRlbW8vRXZlbnQ7W0xqYXZhL2xhbmcvT2JqZWN0O0xkZW1vL1JvdXRlcjspVgAgAB8A
AgAAAAAAAgAAAAUABgABACEAAAARAAEAAQAAAAUqtwABsQAAAAAAAAAiACMAAQAhAAAANwAEAAUA
AAArKyy5AAcBAAEBuQANBABXKyy5ABMBAC0BuQANBABXGQQsuQAWAQAttgAZsQAAAAAAAA==
`,
        "base64",
      );
      const file = path.join(directory, "advice.jar");
      fs.writeFileSync(file, zipSync({ "demo/LogAdvice.class": bytes }));
      const use =
        'import demo.Event; @Event(onStart="PLF2065", onFinish="PLF2065", onRetry="PLF2065") class App {}';
      projectFlow.update(
        "Router.java",
        `package demo; class Router {
        void send(String key, Object[] values) {
          messageSource.getMessage(key, values, locale);
        }
      }`,
      );
      projectFlow.update("App.java", use);
      await projectFlow.resolve((types) =>
        new LibraryIndex().read([file], types),
      );
      expect(await diagnose(use)).toMatchObject([
        {
          message: mismatch(0),
          range: { start: { character: use.indexOf("PLF2065") } },
        },
      ]);
    });

    it("依存先のソース JAR にある処理から固定長の配列を追跡する", async () => {
      const file = path.join(directory, "messages-sources.jar");
      fs.writeFileSync(
        file,
        zipSync({
          "demo/EventAspect.java": Buffer.from(`
        package demo;
        class EventAspect {
          Object[] params() {return new Object[]{a,b};}
          void run(Event a) {messageSource.getMessage(a.value(), params(), locale);}
        }
      `),
        }),
      );
      const use = 'import demo.Event; @Event("PLF2065") class App {}';
      projectFlow.update("App.java", use);
      await projectFlow.resolve((types) =>
        new LibraryIndex().read([file], types),
      );
      expect(await diagnose(use)).toMatchObject([{ message: mismatch(2) }]);
    });
    it("引数なしの取得と引数の役割が分からない独自形式を区別する", async () => {
      const use = '@Report(title="PLF2065", body="PLF2065") class App {}';
      await index(
        use,
        `class Handler {
        void report(Report r) {
          messageSource.getMessage(r.title());
          messageSource.getMessage(r.body(), context);
        }
      }`,
      );
      expect(await diagnose(use)).toMatchObject([
        {
          message: mismatch(0),
          range: { start: { character: use.indexOf("PLF2065") } },
        },
      ]);
    });

    it("経路が循環しても同じ個数なら一度だけ警告し、異なる経路が加われば撤回する", async () => {
      const use = '@Label("PLF2065") class App {}';
      const handler = `class Handler {
        void run(Label l){log(l.value());}
        void log(String key) {
          if (retry) { forward(key); }
          else { messageSource.getMessage(key, null, locale); }
        }
        void forward(String key) {
          if (again) { log(key); }
          else { messageSource.getMessage(key, null, locale); }
        }
      }`;
      await index(use, handler);
      expect(await diagnose(use)).toMatchObject([{ message: mismatch(0) }]);
      await index(use, handler.replace("key, null", "key, new Object[]{x}"));
      expect(await diagnose(use)).toEqual([]);
    });

    it("同じファイルにある別クラスの同名ヘルパーや実行経路で長さが変わる配列を推測しない", async () => {
      const use = '@Trace(event="PLF2065", other="PLF2065") class App {}';
      await index(
        use,
        `class Handler {
        void run(Trace t) {
          messageSource.getMessage(t.event(), params(), locale);
          messageSource.getMessage(t.other(), conditional(), locale);
        }
        Object[] conditional() {
          if (flag) return new Object[]{a,b,c};
          return new Object[]{a};
        }
        Object[] params() {return dynamic();}
      }
      class Other {
        Object[] params() {return new Object[]{x};}
      }`,
      );
      expect(await diagnose(use)).toEqual([]);
    });

    it("同名オーバーロードを区別できない場合は判定を保留し、this で呼ぶ固定長配列は検証する", async () => {
      const use = '@Event(before="PLF2065",after="PLF2065") class App {}';
      await index(
        use,
        `class Handler {
        Object[] args(int n) {return new Object[]{n};}
        Object[] args(long n) {return new Object[]{n,n};}
        Object[] args() {return new Object[2];}
        void log(Event e) {
          messageSource.getMessage(e.before(),args(1),locale);
          messageSource.getMessage(e.after(),this.args(),locale);
        }
      }`,
      );
      expect(await diagnose(use)).toMatchObject([
        {
          message: mismatch(2),
          range: { start: { character: use.lastIndexOf("PLF2065") } },
        },
      ]);
    });

    describe("メッセージキーの出力先と書式引数の追跡", () => {
      const direct = (position: number) =>
        expect.objectContaining({
          severity: vscode.DiagnosticSeverity.Warning,
          message: expect.stringContaining(
            "Message key 'PLF2065' is output directly",
          ),
          range: new vscode.Range(
            new vscode.Position(0, position),
            new vscode.Position(0, position + 7),
          ),
        });

      it("AOP の開始と終了で同じキーを出力しても書式の引数を文言の置換値に数えない", async () => {
        const use = "package app; import demo.log.LogStartEnd; " + source;
        await index(
          use,
          `package demo.log;
          @Aspect @Component @Order(-30)
          public class ExecutionLogger {
            @Around("@annotation(demo.log.LogStartEnd)")
            public Object logMethod(ProceedingJoinPoint joinPoint) throws Throwable {
              MethodSignature signature = (MethodSignature) joinPoint.getSignature();
              LogStartEnd annotation = signature.getMethod().getAnnotation(LogStartEnd.class);
              String className = joinPoint.getTarget().getClass().getSimpleName();
              String methodName = signature.getName();
              System.out.printf("開始: [%s] %s.%s%n", annotation.start(), className, methodName);
              try {
                Object result = joinPoint.proceed();
                System.out.printf("終了: [%s] %s.%s%n", annotation.end(), className, methodName);
                return result;
              } catch (BusinessException | SystemException e) {
                System.out
                  .printf("例外: [%s] %s.%s (%s)%n", annotation.exception(), className, methodName, e.getMessage());
                throw e;
              }
            }
          }`,
        );
        const issues = await diagnose(use);
        expect(issues).toEqual([
          direct(use.indexOf("PLF2065")),
          direct(use.lastIndexOf("PLF2065")),
        ]);
        expect(issues[0].message).toContain("3 placeholders");
      });

      it("別クラスのメソッドとローカル変数をたどり、書式が参照する属性のみを検証する", async () => {
        const use =
          'import api.Event; @Event(tag="PLF2065", text="PLF2065") class A {}';
        projectFlow.update(
          "Advice.java",
          `package impl; import api.Event;
          class Advice {void emit(Event event, Printer printer) {
            String code=event.text();
            printer.write(event.tag(), code);
          }}`,
        );
        const printer = `package impl; import java.io.PrintWriter;
          class Printer { PrintWriter out;
            void write(String tag, String value) {
              out.format(java.util.Locale.ROOT, "%% %2$s %<s%n", tag, value);
            }
          }`;
        expect(await index(use, printer)).toEqual(["App.java"]);
        expect(await diagnose(use)).toEqual([
          direct(use.lastIndexOf("PLF2065")),
        ]);
        expect(await index(use, printer.replace("%2$s", "%1$s"))).toEqual([
          "App.java",
        ]);
        expect(await diagnose(use)).toEqual([direct(use.indexOf("PLF2065"))]);
        expect(await index(use)).toEqual(["App.java"]);
        expect(await diagnose(use)).toEqual([]);
      });

      it("書式のリテラルや通常の変数、加工した値、未使用の引数、同名の別型から警告を作らない", async () => {
        const use = '@Event(value="PLF2065", unused="PLF2065") class A {}';
        await index(
          use,
          `class Handler {void handle(Event e, other.Event other, CustomPrinter out, String format) {
          System.out.printf("PLF2065");
          System.out.printf("%s", "PLF2065");
          System.out.printf("%% %n",e.value());
          System.out.printf("%s",e.value().toLowerCase(),e.unused());
          System.err.printf(format,e.value());
          System.out.printf("%d",e.value());
          System.out.printf("%s",other.value());
          out.printf("%s",e.value());
          out.info(e.value());
        }}`,
        );
        expect(await diagnose(use)).toEqual([]);
      });

      it("直接出力の証拠だけでは未知の属性をメッセージキーに昇格させない", async () => {
        const use =
          '@Notice(value="ordinary text", other="PLF2066") class A {}';
        await index(
          use,
          `class Handler {void handle(Notice n) {
          System.err.printf("%s %s", n.value(), n.other());
        }}`,
        );
        expect(await diagnose(use)).toEqual([]);
      });

      it("同じ属性からメッセージも取得する場合は取得側の引数を優先する", async () => {
        const use = '@Notice("PLF2065") class A {}';
        const handler = `class Handler {void log(Notice n, Object[] args) {
          System.err.printf("%s",n.value());
          messageSource.getMessage(n.value(), new Object[3], locale);
        }}`;
        await index(use, handler);
        expect(await diagnose(use)).toEqual([]);
        await index(use, handler.replace("new Object[3]", "args"));
        expect(await diagnose(use)).toEqual([]);
        await index(use, handler.replace("new Object[3]", "null"));
        expect(await diagnose(use)).toMatchObject([{ message: mismatch(0) }]);
      });

      it("ロガーへ直接渡すキーとテンプレートで使われる値を追跡し余分な引数を除く", async () => {
        const use =
          '@Trace(first="PLF2065",other="PLF2065",last="PLF2065") class A {}';
        await index(
          use,
          `import org.slf4j.Logger; class Handler {void write(Trace t, Logger log) {
          log.info(t.first());
          log.warn("Failed {}",t.last(),t.other());
        }}`,
        );
        expect(await diagnose(use)).toEqual([
          direct(use.indexOf("PLF2065")),
          direct(use.lastIndexOf("PLF2065")),
        ]);
      });

      it("ResourceBundle と MessageFormat を使う独自の可変長メソッドを複数の呼び出し元から追跡する", async () => {
        const use =
          '@Audit(code="PLF2065", ok="PLF2065") class A {void run(Texts t){t.resolve("PLF2065",one,two);}}';
        projectFlow.update(
          "Texts.java",
          `import java.text.MessageFormat; import java.util.ResourceBundle;
          class Texts { ResourceBundle bundle;
            String resolve(String key, Object... args){
              String text = bundle.getString(key);
              return MessageFormat.format(text, args);
            }
          }`,
        );
        await index(
          use,
          `class Handler { void audit(Audit a, Texts t) {
          t.resolve(a.code(), new Object[]{x});
          t.resolve(a.ok(), x,y,z);
        }}`,
        );
        expect(await diagnose(use)).toMatchObject([
          { severity: vscode.DiagnosticSeverity.Error, message: mismatch(2) },
          { severity: vscode.DiagnosticSeverity.Warning, message: mismatch(1) },
        ]);
      });

      it("同じキーを直接取得した別々の呼び出しを区別し、取得しただけの文言では個数を推測しない", async () => {
        const use = `import java.util.ResourceBundle; import java.text.MessageFormat;
          class App {void run(ResourceBundle b, Object[] args) {
            MessageFormat.format(b.getString("PLF2065"), x,y,z);
            MessageFormat.format(b.getString("PLF2065"), x,y);
            MessageFormat.format(b.getString("PLF2065"), args);
            String later = b.getString("PLF2065");
          }}`;
        await index(use);
        expect(await diagnose(use)).toMatchObject([
          { message: mismatch(2), range: { start: { line: 3 } } },
        ]);
      });

      it("完全修飾された API と取得元を扱い、別の型の同名メソッドには適用しない", async () => {
        const use =
          '@Text(value="PLF2065", title="PLF2065", extra="PLF2065") class A {}';
        await index(
          use,
          `class Handler {void run(Text a, CustomBundle b, java.util.ResourceBundle rb) {
          java.text.MessageFormat.format(java.util.ResourceBundle.getBundle("labels").getString(a.value()), new Object[2]);
          java.text.MessageFormat.format(b.getString(a.title()), new Object[1]);
          Other.format(rb.getString(a.extra()), new Object[1]);
        }}`,
        );
        expect(await diagnose(use)).toMatchObject([
          {
            message: mismatch(2),
            range: { start: { character: use.indexOf("PLF2065") } },
          },
        ]);
      });
      it("書式引数が実行時の配列の場合はキー自身を引数に数えない", async () => {
        const use = `import java.util.ResourceBundle; import java.text.MessageFormat;
          class A { void log(Object[] values, ResourceBundle bundle, String key){
            MessageFormat.format(bundle.getString("PLF2065"),values);
            MessageFormat.format(bundle.getString(key + ".result"),values);
            MessageFormat.format("plain {0}",values);
          }}`;
        await index(use);
        expect(await diagnose(use)).toEqual([]);
      });

      it("文言を複数箇所で展開し引数の個数が異なる場合は警告を保留する", async () => {
        const use = '@Notice("PLF2065") class A {}';
        const handler = `import java.text.MessageFormat; import java.util.ResourceBundle;
          class Handler {void handle(Notice n){
            var bundle = ResourceBundle.getBundle("labels");
            final String template = bundle.getString(n.value());
            MessageFormat.format(template, x,y);
            MessageFormat.format(template, x,y,z);
          }}`;
        await index(use, handler);
        expect(await diagnose(use)).toEqual([]);
        await index(use, handler.replace("x,y,z", "x,y"));
        expect(await diagnose(use)).toMatchObject([{ message: mismatch(2) }]);
      });

      it("標準ロガーと Log4j の出力を判別し、文言のない補助引数を除外する", async () => {
        const use =
          '@Entry(event="PLF2065", extra="PLF2065", detail="PLF2065") class A {}';
        await index(
          use,
          `class Handler {void handle(Entry e, java.util.logging.Logger jul, org.apache.logging.log4j.Logger log) {
          jul.warning(e.event());
          jul.setFilter(e.extra());
          log.info("no tokens",e.extra());
          log.error("item = {}",e.detail());
        }}`,
        );
        expect(await diagnose(use)).toEqual([
          direct(use.indexOf("PLF2065")),
          direct(use.lastIndexOf("PLF2065")),
        ]);
      });

      it("1 か所の置換と同じ番号の再使用を重複警告しない", async () => {
        const use = '@Status("PLF2065") class A {}';
        const handler = `class Handler {void write(Status s, java.io.PrintStream stream) {
          stream.printf("%s %<s",s.value());
          stream.printf("%s",s.value());
        }}`;
        await index(use, handler);
        expect(await diagnose(use)).toEqual([direct(use.indexOf("PLF2065"))]);
      });

      it("書式が変数なら後続の文字列リテラルを誤って書式とみなさない", async () => {
        const use = '@Status("PLF2065") class A {}';
        await index(
          use,
          `class Handler {void write(Status s, String pattern) {
          System.out.printf(pattern, "%s", s.value());
        }}`,
        );
        expect(await diagnose(use)).toEqual([]);
      });

      it("アプリケーション独自の同名クラスを標準 ResourceBundle と取り違えない", async () => {
        const use = '@Status("PLF2065") class A {}';
        await index(
          use,
          `import custom.ResourceBundle; import java.text.MessageFormat;
          class Handler {void write(Status s) {
            MessageFormat.format(ResourceBundle.getBundle("labels").getString(s.value()), x,y);
          }}`,
        );
        expect(await diagnose(use)).toEqual([]);
      });

      it("インスタンス形式の MessageFormat でフォーマット対象と配列を追跡する", async () => {
        const use = '@Audit(title="PLF2065", body="PLF2065") class A {}';
        await index(
          use,
          `import java.util.ResourceBundle; import java.text.MessageFormat;
          class Handler {void run(Audit a, ResourceBundle b) {
            MessageFormat f = new MessageFormat(b.getString(a.title()), locale);
            f.format(new Object[]{x,y,z});
            new MessageFormat(b.getString(a.body())).format(new Object[]{x,y});
          }}`,
        );
        expect(await diagnose(use)).toMatchObject([
          {
            message: mismatch(2),
            range: { start: { character: use.lastIndexOf("PLF2065") } },
          },
        ]);
      });
      it("完全修飾のフォーマッターと別のフォーマッターを混同しない", async () => {
        const use = '@Event(ok="PLF2065", error="PLF2065") class A {}';
        await index(
          use,
          `class Handler { void run(Event e, java.util.ResourceBundle b) {
          new custom.MessageFormat(b.getString(e.ok())).format(new Object[]{v});
          new java.text.MessageFormat(b.getString(e.error())).format(new Object[]{v});
        }}`,
        );
        expect(await diagnose(use)).toMatchObject([
          {
            message: mismatch(1),
            range: { start: { character: use.lastIndexOf("PLF2065") } },
          },
        ]);
      });
    });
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

describe("Kotlin 解析の初期化", () => {
  it("Java だけでは初期化せず、並行する Kotlin の検証と再走査で初期化を一度だけ行う", async () => {
    await jest.isolateModulesAsync(async () => {
      const kotlin = await import("../src/kotlin");
      const runtime = await import("../src/kotlinRuntime");
      const initialize = jest.spyOn(kotlin, "initialize");
      const createIndex = jest.spyOn(runtime, "createKotlinIndex");
      const { prepareKotlin } = await import("../src/source");
      const { ProjectFlow } = await import("../src/projectFlow");
      const flow = new ProjectFlow();
      try {
        flow.update("App.java", 'class App { void run() { log("JAVA"); } }');
        expect(initialize).not.toHaveBeenCalled();
        expect(createIndex).not.toHaveBeenCalled();

        await Promise.all([prepareKotlin(), prepareKotlin()]);
        const source =
          'fun show() = messageSource.getMessage("welcome", null, locale)';
        flow.update("App.kt", source);
        expect(flow.syntax(source, "App.kt").calls[0].key?.value).toBe(
          "welcome",
        );
        flow.update("Page.kt", source);
        expect(createIndex).toHaveBeenCalledTimes(1);
        flow.reset();
        await prepareKotlin();
        expect(flow.syntax(source, "Page.kt").calls[0].key?.value).toBe(
          "welcome",
        );
        expect(initialize).toHaveBeenCalledTimes(1);
        expect(createIndex).toHaveBeenCalledTimes(2);
      } finally {
        createIndex.mockRestore();
        initialize.mockRestore();
      }
    });
  });
});

describe("Kotlin ソースと Java 混在プロジェクトのメッセージ診断", () => {
  let directory: string;
  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "jmk-kotlin-"));
    const file = path.join(directory, "labels.yml");
    fs.writeFileSync(
      file,
      'PLF2065: "{0} {1} {2}"\norder:\n  done: "Done"\nwelcome: "Hello {0}"\n',
    );
    (vscode.workspace.findFiles as jest.Mock).mockResolvedValue([
      { fsPath: file },
    ]);
    await utils.loadPropertyDefinitions(["labels.yml"]);
    const { prepareKotlin } = await import("../src/source");
    await prepareKotlin();
  });
  afterEach(() => projectFlow.reset());
  afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

  async function diagnose(source: string, file = "App.kt") {
    projectFlow.update(file, source);
    await projectFlow.resolve(async () => []);
    const document = {
      languageId: file.endsWith(".java") ? "java" : "kotlin",
      uri: { fsPath: file },
      getText: () => source,
      positionAt: (offset: number) => new vscode.Position(0, offset),
    } as vscode.TextDocument;
    const errors: vscode.Diagnostic[] = [];
    const collection = {
      set: (_uri: vscode.Uri, entries: vscode.Diagnostic[]) =>
        errors.push(...entries),
    } as unknown as vscode.DiagnosticCollection;
    await validateProperties(document, collection, [], {
      reloadPropertyDefinitions: false,
    });
    await validatePlaceholders(document, collection);
    return errors.map((d) => [
      source.slice(d.range.start.character, d.range.end.character),
      d.severity,
      d.message,
    ]);
  }

  it.each([
    ["null", 0],
    ["emptyArray<Any>()", 0],
    ["arrayOf(a,b)", 2],
    ["arrayOf(a,b,c,d)", 4],
  ])("Spring の引数 %s とメッセージの置換数を比較する", async (args, count) => {
    expect(
      await diagnose(
        'messageSource.getMessage("PLF2065", ' + args + ", locale)",
      ),
    ).toEqual([
      [
        "PLF2065",
        0,
        expect.stringContaining("provided argument count (" + count + ")"),
      ],
    ]);
  });
  it.each(["arrayOf(a,b,c)", "values", "loadArgs()", "arrayOf(*values)"])(
    "引数が正しいか長さが不明なら警告しない（%s）",
    async (args) => {
      expect(
        await diagnose(
          'messageSource.getMessage("PLF2065", ' + args + ", locale)",
        ),
      ).toEqual([]);
    },
  );

  it("型付きコンストラクタ引数、複数行文字列、定数、連結でキーの範囲を保つ", async () => {
    const src = [
      'const val KEY = "PLF" + "2065"',
      "class Service(private val source: MessageSource) {",
      " fun run() {",
      "  val a = arrayOf(1, 2)",
      "  source.getMessage(KEY, a, locale)",
      '  source.getMessage("""未定義😀""", null, locale)',
      '  source.getMessage("order." + "done", null, locale)',
      '  source.getMessage("code." + name, null, locale)',
      " }",
      "}",
    ].join("\n");
    expect(await diagnose(src)).toEqual([
      ["未定義😀", 1, expect.stringContaining("Undefined message key")],
      ["KEY", 0, expect.stringContaining("provided argument count (2)")],
    ]);
  });

  it("独自関数の名前付き引数と既定値を宣言順で照合する", async () => {
    const src = [
      "package demo",
      'fun label(prefix: String = "INFO", key: String, values: Array<Any> = emptyArray()) = messageSource.getMessage(key,values,locale)',
      "fun show() {",
      ' label(key="welcome")',
      ' label(values=arrayOf(user), key="welcome", prefix="not a key")',
      ' label(key="NO_SUCH_KEY", prefix="hello")',
      "}",
    ].join("\n");
    expect(await diagnose(src)).toEqual([
      ["NO_SUCH_KEY", 1, expect.stringContaining("Undefined")],
      ["welcome", 0, expect.stringContaining("provided argument count (0)")],
    ]);
  });

  it("トップレベル関数の可変長引数、スプレッドと別名インポートを追跡する", async () => {
    projectFlow.update(
      "Messages.kt",
      "package helper\nfun label(key:String, vararg args:Any) = messageSource.getMessage(key,args,locale)",
    );
    expect(
      await diagnose(
        [
          "package demo",
          "import helper.label as msg",
          "fun hello(others:Array<Any>){",
          " val args = arrayOf(1,2)",
          ' msg("welcome", *args)',
          ' msg("welcome", *others)',
          ' msg("welcome", args=arrayOf("John"))',
          ' msg("PLF2065", a, b, c)',
          ' msg("unknown")',
          "}",
        ].join("\n"),
      ),
    ).toEqual([
      ["unknown", 1, expect.stringContaining("Undefined")],
      ["welcome", 0, expect.stringContaining("provided argument count (2)")],
    ]);
  });

  it("拡張関数から object と companion object を経由して引数を追跡する", async () => {
    const src = [
      "package app",
      "object Texts {",
      ' const val GREETING = "welcome"',
      " fun format(key: String, args:Array<Any>) = messageSource.getMessage(key,args,locale)",
      "}",
      "class Msg {",
      " companion object {",
      "  fun lookup(key:String) = Texts.format(key,emptyArray())",
      " }",
      "}",
      "fun User.show(key: String) = Msg.lookup(key)",
      "fun demo(user: User) {",
      " user.show(Texts.GREETING)",
      ' user.show("notDefined")',
      "}",
    ].join("\n");
    expect(await diagnose(src)).toEqual([
      ["notDefined", 1, expect.stringContaining("Undefined")],
      [
        "Texts.GREETING",
        0,
        expect.stringContaining("provided argument count (0)"),
      ],
    ]);
  });

  it("Java のラッパーメソッドを Kotlin から呼び出したときも未定義を検出する", async () => {
    projectFlow.update(
      "Message.java",
      "package api; class Message { String translate(String k){ return messageSource.getMessage(k, null, locale); }}",
    );
    expect(
      await diagnose(
        'package demo\nimport api.Message\nfun test(){ val m = Message(); m.translate("NEW") }',
      ),
    ).toEqual([["NEW", 1, expect.stringContaining("Undefined")]]);
  });

  it("Kotlin のハンドラーで Java アノテーションの各属性を独立して検証する", async () => {
    projectFlow.update(
      "Aspect.kt",
      [
        "package app",
        "fun log(method: Method) {",
        " val a = method.getAnnotation(LogStartEnd::class.java)",
        " messageSource.getMessage(a.start, null, locale)",
        " messageSource.getMessage(a.end, arrayOf(x,y,z), locale)",
        ' System.out.printf("%s %s",a.exception, other)',
        "}",
      ].join("\n"),
    );
    const src =
      'package app; @LogStartEnd(start="PLF2065",end="PLF2065",exception="welcome") class App {}';
    expect(await diagnose(src, "App.java")).toEqual([
      ["PLF2065", 1, expect.stringContaining("provided argument count (0)")],
      ["welcome", 1, expect.stringContaining("unexpanded")],
    ]);
  });

  it("Java のハンドラーから Kotlin のアノテーションを認識する", async () => {
    projectFlow.update(
      "Handler.java",
      "package api; class Handler { void handle(Audit a) {messageSource.getMessage(a.start(),null,locale);}}",
    );
    expect(
      await diagnose(
        'package demo\nimport api.Audit\n@Audit(start="unknown",other=1)\nfun f(){}',
      ),
    ).toEqual([["unknown", 1, expect.stringContaining("Undefined")]]);
  });

  it("出力先が特定できた場合だけ未展開の置換値を警告する", async () => {
    const src = [
      "import org.slf4j.Logger",
      '@Deprecated("legacy")',
      '@Event(start="welcome", end="welcome", error="welcome")',
      "fun go(){}",
      "fun consume(a: Event, logger: Logger){",
      ' logger.info("started {}",a.start)',
      " logger.debug(a.end)",
      " println(a.error)",
      "}",
    ].join("\n");
    expect(await diagnose(src)).toEqual([
      ["welcome", 1, expect.stringContaining("unexpanded")],
      ["welcome", 1, expect.stringContaining("unexpanded")],
    ]);
  });

  it("コメント、通常の文字列、動的キー、同名の別クラスを誤検知しない", async () => {
    expect(
      await diagnose(
        [
          '@Deprecated("messageSource.getMessage(…)")',
          "fun run(messageSource: Other) {",
          ' // messageSource.getMessage("bad", null, loc)',
          ' val literal = "not a key"',
          ' messageSource.getMessage("not.found", null, locale)',
          ' println("welcome")',
          ' val values = listOf("welcome")',
          " values.forEach { print(it) }",
          " val src: MessageSource = source",
          ' src.getMessage("msg.${id}.code", null, locale)',
          ' src.getMessage("$id", null, locale)',
          "}",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("ResourceBundle の getString も初回から認識する", async () => {
    const src =
      'import java.util.ResourceBundle\nfun text(b: ResourceBundle) = b.getString("missing")';
    expect(await diagnose(src)).toEqual([
      ["missing", 1, expect.stringContaining("Undefined")],
    ]);
  });
  it("一括検証をやり直したら前回の Kotlin 定数を引き継がず、新しい定義で診断する", async () => {
    const source =
      "package api\nfun show() = messageSource.getMessage(Keys.TITLE, null, locale)";
    const keys = 'package api\nobject Keys { const val TITLE = "welcome" }';
    projectFlow.update("Keys.kt", keys);
    expect(await diagnose(source)).toEqual([
      ["Keys.TITLE", 0, expect.stringContaining("provided argument count (0)")],
    ]);

    projectFlow.reset();
    expect(await diagnose(source)).toEqual([]);
    projectFlow.update("Keys.kt", keys.replace("welcome", "order.done"));
    expect(await diagnose(source)).toEqual([]);
    projectFlow.update("Keys.kt", keys.replace("welcome", "missing"));
    expect(await diagnose(source)).toEqual([
      ["Keys.TITLE", 1, expect.stringContaining("missing")],
    ]);
  });

  it("定数を後から読み込んだ場合と変更・削除した場合に参照元だけを再評価する", async () => {
    const app =
      "package api\nfun render() = messageSource.getMessage(Keys.WELCOME, null, locale)";
    const text =
      'package api\nobject Keys {\n const val WELCOME = "welcome"\n}';
    projectFlow.update("App.kt", app);
    projectFlow.update("Other.kt", app.replace("render", "other"));
    projectFlow.update(
      "Unrelated.kt",
      'package api\nfun log() = println("welcome")',
    );
    await projectFlow.resolve(async () => []);
    projectFlow.update("Keys.kt", text);
    expect(await projectFlow.resolve(async () => [])).toEqual([
      "App.kt",
      "Other.kt",
    ]);
    expect(await diagnose(app)).toEqual([
      [
        "Keys.WELCOME",
        0,
        expect.stringContaining("provided argument count (0)"),
      ],
    ]);
    projectFlow.update("Keys.kt", text + " // comment");
    expect(await projectFlow.resolve(async () => [])).toEqual([]);
    projectFlow.update("Keys.kt", text.replace("welcome", "order.done"));
    expect(await projectFlow.resolve(async () => [])).toEqual([
      "Other.kt",
      "App.kt",
    ]);
    expect(await diagnose(app)).toEqual([]);
    projectFlow.update("Copy.kt", text);
    expect(await diagnose(app)).toEqual([]);
    projectFlow.update("Copy.kt");
    projectFlow.update("Keys.kt");
    expect(await diagnose(app)).toEqual([]);
  });

  it("引数の役割を区別できないオーバーロード、変数や分解宣言で診断を推測しない", async () => {
    const source = [
      "const val MAX = 3",
      "fun write(key:String) = messageSource.getMessage(key, null, locale)",
      "fun write(key:Int) = println(key)",
      '@Deprecated("old")',
      "@Test",
      "fun demo() {",
      " val (a,b) = pair",
      " var params = arrayOf(a,b)",
      ' write("unknown")',
      " messageSource.getMessage(other.id, null, locale)",
      ' messageSource.getMessage("welcome",params,locale)',
      "}",
    ].join("\n");
    expect(await diagnose(source)).toEqual([]);
  });

  it("ログの書式が属性値を参照しなければ未展開警告を出さない", async () => {
    expect(
      await diagnose(
        [
          "import org.slf4j.Logger",
          '@Trace("welcome") class Service',
          'fun handle(log: Trace, logger: Logger) = logger.info("fixed",log.value)',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("Kotlin アノテーションの位置引数を宣言した属性名に対応させる", async () => {
    projectFlow.update(
      "Trace.kt",
      "annotation class Trace(val start:String, val end:String)",
    );
    const source = [
      '@Trace("welcome","order.done")',
      "fun run() {}",
      "fun trace(a: Trace) {",
      " messageSource.getMessage(a.start, null, locale)",
      " messageSource.getMessage(a.end, null, locale)",
      "}",
    ].join("\n");
    expect(await diagnose(source)).toEqual([
      ["welcome", 1, expect.stringContaining("provided argument count (0)")],
    ]);
  });

  it("別名で導入した MessageSource と拡張関数の暗黙のレシーバーを解決する", async () => {
    const source = [
      "import org.springframework.context.MessageSource as Messages",
      "fun Messages.localize(id: String) = getMessage(id, null, locale)",
      "fun run(service: Messages) {",
      ' service.getMessage("missing", null, locale)',
      ' service.localize("absent")',
      "}",
    ].join("\n");
    expect(await diagnose(source)).toEqual([
      ["missing", 1, expect.stringContaining("Undefined")],
      ["absent", 1, expect.stringContaining("Undefined")],
    ]);
  });

  it("書式のない標準出力や動的に組み立てたキーを診断しない", async () => {
    const source = [
      '@Trace("welcome") class Service',
      "fun trace(a: Trace, id: String, suffix: String) {",
      " System.out.println(a.value)",
      " messageSource.getMessage(id + suffix, null, locale)",
      ' messageSource.getMessage(id + ".id", null, locale)',
      "}",
    ].join("\n");
    expect(await diagnose(source)).toEqual([]);
  });

  describe("Spring から取得した文言の後続の MessageFormat 整形", () => {
    const lookup = 'ms.getMessage("welcome", null, locale)';
    const check = (body: string) =>
      diagnose(
        [
          "import java.text.MessageFormat",
          "import org.springframework.context.MessageSource",
          "fun show(ms: MessageSource, values: Array<Any>) {",
          body,
          "}",
        ].join("\n"),
      );

    it.each([
      "MessageFormat.format(" + lookup + ", user)",
      "val template = " + lookup + "\nMessageFormat.format(template, user)",
      'val msg = ms.getMessage("welcome", emptyArray<Any>(), locale)\njava.text.MessageFormat.format(msg, *arrayOf(user))',
      'MessageFormat.format(ms.getMessage(code="welcome", locale=locale, args=null), user)',
    ])("後で正しい個数を渡した場合は診断しない（%s）", async (body) => {
      expect(await check(body)).toEqual([]);
    });

    it.each([
      "MessageFormat.format(" + lookup + ", user, id)",
      "val template = " + lookup + "\nMessageFormat.format(template, user, id)",
      "val template = " +
        lookup +
        "\nMessageFormat.format(template, user, id)\nMessageFormat.format(template, a, b)",
    ])("取得行に整形時の実際の個数を報告する（%s）", async (body) => {
      expect(await check(body)).toEqual([
        ["welcome", 0, expect.stringContaining("provided argument count (2)")],
      ]);
    });

    it.each([
      "val template = " +
        lookup +
        "\nMessageFormat.format(template, user)\nMessageFormat.format(template, user, id)",
      "var template = " +
        lookup +
        "\ntemplate = other\nMessageFormat.format(template, user, id)",
      "MessageFormat.format(" + lookup + ", *values)",
    ])("整形時の個数を断定できない場合は誤診断しない（%s）", async (body) => {
      expect(await check(body)).toEqual([]);
    });

    it("整形メソッドの前後に空白や改行を入れても変数を追跡する", async () => {
      expect(
        await check(
          "val msg = " + lookup + "\nMessageFormat\n  . format(msg, user)",
        ),
      ).toEqual([]);
    });

    it("複数行文字列のバックスラッシュは変数展開を無効にしない", async () => {
      expect(
        await check('ms.getMessage("""prefix.\\$amount""", null, locale)'),
      ).toEqual([]);
    });

    it("整形より後の再代入や別のオブジェクトへの代入は引数の判定に影響しない", async () => {
      expect(
        await check(
          [
            "var template = " + lookup,
            "view.template = other",
            "MessageFormat.format(template, user, id)",
            "template = other",
          ].join("\n"),
        ),
      ).toEqual([
        ["welcome", 0, expect.stringContaining("provided argument count (2)")],
      ]);
    });

    it("Kotlin の複数行文字列で実行時に展開する変数は固定キーと判定しない", async () => {
      expect(
        await check('ms.getMessage("""welcome.$user""", null, locale)'),
      ).toEqual([]);
    });

    it("取得時点で渡した配列があればその要素数を優先する", async () => {
      expect(
        await check(
          'MessageFormat.format(ms.getMessage("welcome", arrayOf(a,b), locale), x)',
        ),
      ).toEqual([
        ["welcome", 0, expect.stringContaining("provided argument count (2)")],
      ]);
    });

    it("別のスコープや独自の format を関連付けず、未整形の取得だけを指摘する", async () => {
      expect(
        await check(
          [
            "if (ok) { val msg = " +
              lookup +
              "; MessageFormat.format(msg, a) }",
            "val msg = " + lookup,
            "custom.MessageFormat.format(msg, b)",
          ].join("\n"),
        ),
      ).toEqual([
        ["welcome", 0, expect.stringContaining("provided argument count (0)")],
      ]);
    });
  });

  it("独自の取得関数が返す Kotlin の文言を MessageFormat で整形する引数を検証する", async () => {
    const source = [
      "import java.text.MessageFormat",
      "fun show() {",
      '  MessageFormat.format(labels.text("welcome"), user)',
      '  MessageFormat.format(labels.text("PLF2065"), user, id)',
      "}",
    ].join("\n");
    expect(await diagnose(source)).toEqual([
      ["PLF2065", 0, expect.stringContaining("provided argument count (2)")],
    ]);
  });

  it("ResourceBundle のメッセージを整形する場合に限って引数の個数を検証する", async () => {
    const source = [
      "import java.text.MessageFormat",
      "import java.util.ResourceBundle",
      "fun show(b: ResourceBundle) {",
      ' MessageFormat.format(b.getString("PLF2065"), x, y)',
      ' MessageFormat.format(b.getString("welcome"), x)',
      ' b.getString("welcome")',
      "}",
    ].join("\n");
    expect(await diagnose(source)).toEqual([
      ["PLF2065", 0, expect.stringContaining("provided argument count (2)")],
    ]);
  });

  it("可変長引数に要素数が不明な配列が混在した場合は過不足を判定しない", async () => {
    const source = [
      "fun label(key:String, vararg args:Any) = messageSource.getMessage(key,args,locale)",
      'fun show(values: Array<Any>) = label("PLF2065", 1, *values)',
    ].join("\n");
    expect(await diagnose(source)).toEqual([]);
  });

  it("呼び出し元から参照を取り除いた後は定数変更時に再診断しない", async () => {
    const source =
      "fun show() = messageSource.getMessage(Keys.MSG, null, locale)";
    projectFlow.update(
      "Labels.kt",
      'object Keys { const val MSG = "welcome" }',
    );
    expect(await diagnose(source)).toEqual([
      ["Keys.MSG", 0, expect.stringContaining("provided argument count (0)")],
    ]);
    projectFlow.update("App.kt", 'fun show() = println("done")');
    await projectFlow.resolve(async () => []);
    projectFlow.update(
      "Labels.kt",
      'object Keys { const val MSG = "order.done" }',
    );
    expect(await projectFlow.resolve(async () => [])).toEqual([]);
  });
});
