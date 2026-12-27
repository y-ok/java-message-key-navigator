import "../../mocks/sourceDiagnostics";

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { projectFlow } from "../../../src/analysis/ProjectFlow";
import { validateProperties } from "../../../src/validation/keyDiagnostics";
import { validatePlaceholders } from "../../../src/validation/placeholderDiagnostics";
import * as utils from "../../../src/workspace/catalog";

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
    const { prepareKotlin } = await import(
      "../../../src/workspace/sourceFiles"
    );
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

  it("Bean Validation の別名インポートと定数を解決し、定数の使用箇所だけに警告する", async () => {
    const source = [
      "import jakarta.validation.constraints.NotBlank as Required",
      'const val KEY = "{user.name.required}"',
      "data class Form(@field:Required(message = KEY) val name: String)",
    ].join("\n");
    expect(await diagnose(source)).toEqual([
      ["KEY", 1, "🚨 Undefined message key: 'user.name.required'"],
    ]);
  });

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

  describe("コンストラクターのメッセージ参照", () => {
    const declaration = [
      "package api;",
      "class SystemException extends RuntimeException {",
      "  SystemException(String text) { super(text); }",
      "  SystemException(String text, Throwable cause) { super(text, cause); }",
      "  SystemException(String code, Object[] args) {",
      "    super(PlatformMessageSource.getInstance().getMessage(code, args, Locale.getDefault()));",
      "  }",
      "  SystemException(String code, Object[] args, Throwable cause) {",
      "    super(PlatformMessageSource.getInstance().getMessage(code, args, Locale.getDefault()), cause);",
      "  }",
      "}",
    ].join("\n");

    it.each([
      [
        "App.java",
        'throw new SystemException("NEW", new Object[] { value }, ex);',
      ],
      ["App.kt", 'throw SystemException("NEW", arrayOf(value), ex)'],
    ])("%s から別ファイルの未定義キーを検出する", async (file, statement) => {
      projectFlow.update("SystemException.java", declaration);
      const text = file.endsWith(".kt")
        ? "import api.SystemException\nfun run(ex: Throwable) { " +
          statement +
          " }"
        : "import api.SystemException; class App { void run(Throwable ex) { " +
          statement +
          " } }";
      expect(await diagnose(text, file)).toEqual([
        ["NEW", 1, expect.stringContaining("Undefined")],
      ]);
    });

    it.each([
      [
        "App.java",
        'new SystemException("PLF2065", new Object[] { value }, ex)',
      ],
      ["App.kt", 'SystemException("PLF2065", arrayOf(value), ex)'],
    ])("%s で原因を埋め込み引数に数えない", async (file, expr) => {
      projectFlow.update("SystemException.java", declaration);
      const text = file.endsWith(".kt")
        ? "import api.SystemException\nval e = " + expr
        : "import api.SystemException; class App { Object e = " + expr + "; }";
      expect(await diagnose(text, file)).toEqual([
        ["PLF2065", 0, expect.stringContaining("provided argument count (1)")],
      ]);
    });

    it("引数が同数の直接文言と配列引数を区別する", async () => {
      projectFlow.update("SystemException.java", declaration);
      const text = [
        "import api.SystemException;",
        "class App { void run(Throwable cause, Object[] values) {",
        '  new SystemException("welcome");',
        '  new SystemException("PLF2065", cause);',
        '  new SystemException("free text", cause);',
        '  new SystemException("unknown", values);',
        '  new SystemException("welcome", new Object[0]);',
        "}}",
      ].join("\n");
      expect(await diagnose(text, "App.java")).toEqual([
        ["unknown", 1, expect.stringContaining("Undefined")],
        ["welcome", 0, expect.stringContaining("provided argument count (0)")],
      ]);
    });

    it("Kotlin の主コンストラクターで第2引数のキーを独自処理に転送する", async () => {
      projectFlow.update(
        "Fault.kt",
        [
          "package api",
          "class Fault(reason: Throwable, id: String, values: Array<Any>) : RuntimeException(render(id, values), reason)",
          "fun render(k: String, params: Array<Any>) = messageSource.getMessage(k, params, locale)",
        ].join("\n"),
      );
      expect(
        await diagnose(
          'import api.Fault; class A { Object f = new Fault(ex, "UNKNOWN", new Object[0]); }',
          "A.java",
        ),
      ).toEqual([["UNKNOWN", 1, expect.stringContaining("Undefined")]]);
      expect(
        await diagnose(
          'import api.Fault\nval problem = Fault(values = emptyArray(), id = "welcome", reason = ex)',
        ),
      ).toEqual([
        ["welcome", 0, expect.stringContaining("provided argument count (0)")],
      ]);
    });

    it("Kotlin の副コンストラクターからの転送と直接文言を区別する", async () => {
      projectFlow.update(
        "Failure.kt",
        [
          "package api",
          "class Failure : RuntimeException {",
          " constructor(text: String) : super(text)",
          " constructor(id: String, args: Array<Any>) : super(Messages.current().getMessage(id, args, Locale.getDefault()))",
          "}",
        ].join("\n"),
      );
      expect(
        await diagnose(
          'import api.Failure\nval text = Failure("welcome")\nval error = Failure("absent", arrayOf(x))',
        ),
      ).toEqual([["absent", 1, expect.stringContaining("Undefined")]]);
    });

    it("同じ引数数の候補が複数残る場合や引数の入力途中は未定義と断定しない", async () => {
      projectFlow.update("SystemException.java", declaration);
      const text = [
        "import api.SystemException;",
        "class Page { void run(String id) {",
        '  new SystemException("unresolved", lookup());',
        '  new SystemException("broken", "second");',
        "  new SystemException(id, null);",
        '  new SystemException("typing",',
      ].join("\n");
      expect(await diagnose(text, "Page.java")).toEqual([]);
    });

    it("同数の別クラス引数と文字列を区別し、複数の文字列をすべてキー扱いしない", async () => {
      projectFlow.update(
        "Banner.java",
        [
          "class Banner {",
          " Banner(String title, Throwable cause) {}",
          " Banner(Throwable cause, String id) { messageSource.getMessage(id,null,locale); }",
          " Banner(String text, String id) { messageSource.getMessage(id,null,locale); }",
          "}",
        ].join("\n"),
      );
      const text =
        'class Page { void run(Throwable why) { new Banner(why,"first"); new Banner("label","second"); } }';
      expect((await diagnose(text, "Page.java")).map((d) => d[0])).toEqual([
        "first",
        "second",
      ]);
    });

    it("Java の this 委譲、定数、ローカル別名と複数階層の継承を追跡する", async () => {
      projectFlow.update(
        "Label.java",
        [
          "class Label {",
          " Label(String id) { this(id, new Object[0]); }",
          " Label(String id, Object[] data) { Messages.current().getMessage(id,data,null,locale); }",
          "}",
          "class Line extends Label { Line(String code) { super(code); } }",
        ].join("\n"),
      );
      const text =
        'class Page { static final String PREFIX="wel"; void run(){ String key=PREFIX+"come"; new Line(key); } }';
      expect(await diagnose(text, "Page.java")).toEqual([
        ["key", 0, expect.stringContaining("provided argument count (0)")],
      ]);
    });

    it("Kotlin の this 委譲と既定値、呼び出し先の別名を追跡する", async () => {
      projectFlow.update(
        "Card.kt",
        [
          "package ui",
          "class Card(label: String, key: String, args: Array<Any> = emptyArray()) {",
          ' constructor(value: String) : this("default",value)',
          " val text = messageSource.getMessage(key, args, locale)",
          "}",
        ].join("\n"),
      );
      expect(
        await diagnose('import ui.Card as View\nval card = View("welcome")'),
      ).toEqual([
        ["welcome", 0, expect.stringContaining("provided argument count (0)")],
      ]);
    });

    it("Kotlin の null 許容型と引数なしの呼び出し、静的に未解決の変数を誤認しない", async () => {
      projectFlow.update(
        "Text.kt",
        "class Text(val id: String?, val args: Array<Any>?) { val label = messageSource.getMessage(id,args,locale) }",
      );
      expect(
        await diagnose(
          'fun run() { Text(dynamic(),null); Text("missing",null) }',
        ),
      ).toEqual([["missing", 1, expect.stringContaining("Undefined")]]);
    });

    it("配列変数と例外を区別して、Kotlin の変数を渡す場合も引数の数を判定する", async () => {
      projectFlow.update("SystemException.java", declaration);
      expect(
        await diagnose(
          [
            "import api.SystemException",
            "fun run(ex: Throwable) {",
            " val args = arrayOf(1,2)",
            ' SystemException("welcome", ex)',
            ' SystemException("welcome", args)',
            "}",
          ].join("\n"),
        ),
      ).toEqual([
        ["welcome", 0, expect.stringContaining("provided argument count (2)")],
      ]);
    });

    it("Java のラムダ引数をクラスの引数と取り違えない", async () => {
      const text =
        "class Page { Function f = (String value) -> new Entry(value); }";
      expect(await diagnose(text, "Page.java")).toEqual([]);
    });

    it.each([
      [
        "Card.java",
        "package demo; class Card extends Label { Card(String id) { super(id); } }",
      ],
      ["Card.kt", "package demo\nclass Card(id: String) : Label(id)"],
    ])(
      "同じパッケージの基底クラスを経由した転送を追跡する（%s）",
      async (file, source) => {
        projectFlow.update(
          "Label.java",
          "package demo; class Label { Label(String code){ messageSource.getMessage(code,null,null); } }",
        );
        projectFlow.update(file, source);
        const text =
          'package demo; class Page { Object card = new Card("unknown"); }';
        expect((await diagnose(text, "Page.java")).map((d) => d[0])).toEqual([
          "unknown",
        ]);
      },
    );

    it.each([
      [
        "Summary.java",
        "class Summary { Summary(String id, Object... args) { messageSource.getMessage(id,args,locale); } }",
        'class Page { void show(){ new Summary("welcome"); new Summary("welcome", "a","b"); new Summary("welcome",new Object[]{item}); } }',
        "Page.java",
      ],
      [
        "Summary.kt",
        "class Summary(id: String, vararg args: Any) { val title = messageSource.getMessage(id,args,locale) }",
        'fun show() { Summary("welcome"); Summary("welcome", "a", "b"); Summary("welcome", *arrayOf(item)) }',
        "Page.kt",
      ],
    ])(
      "可変長の埋め込み引数をゼロ件・複数件・配列で渡す（%s）",
      async (declarationFile, source, use, file) => {
        projectFlow.update(declarationFile, source);
        expect(await diagnose(use, file)).toEqual([
          [
            "welcome",
            0,
            expect.stringContaining("provided argument count (0)"),
          ],
          [
            "welcome",
            0,
            expect.stringContaining("provided argument count (2)"),
          ],
        ]);
      },
    );

    it("副コンストラクターの可変長引数と不明な長さの配列を区別する", async () => {
      projectFlow.update(
        "Notice.kt",
        [
          "class Notice {",
          " constructor(key:String,vararg args: Any) { messageSource.getMessage(key,args,locale) }",
          "}",
        ].join("\n"),
      );
      const use =
        'fun run(values: Array<Any>) { Notice("welcome",*values); Notice("welcome",1,2,3) }';
      expect(await diagnose(use)).toEqual([
        ["welcome", 0, expect.stringContaining("provided argument count (3)")],
      ]);
    });

    it("Kotlin のローカル別名を経由して Java のコンストラクターへ転送する", async () => {
      projectFlow.update("SystemException.java", declaration);
      projectFlow.update(
        "Errors.kt",
        [
          "import api.SystemException",
          "fun problem(id: String): SystemException {",
          " val key = id",
          " return SystemException(key,emptyArray())",
          "}",
        ].join("\n"),
      );
      expect(await diagnose('val e = problem("absent")')).toEqual([
        ["absent", 1, expect.stringContaining("Undefined")],
      ]);
    });

    it("可変長引数の一部が動的配列なら、個数を断定せずキーだけ検証する", async () => {
      projectFlow.update(
        "Notice.kt",
        "class Notice(key: String, vararg values: Any) { val label = messageSource.getMessage(key,values,locale) }",
      );
      expect(
        await diagnose(
          'fun run(values: Array<Any>) { Notice("welcome", 1,*values); Notice("absent",*values) }',
        ),
      ).toEqual([["absent", 1, expect.stringContaining("Undefined")]]);
    });

    it("クラスを後から追加・削除した場合、呼び出し側の判定を更新する", async () => {
      const use =
        'import api.SystemException; class Page { Object x = new SystemException("missing", new Object[0]); }';
      expect(await diagnose(use, "Page.java")).toEqual([]);
      projectFlow.update("api/SystemException.java", declaration);
      expect(await projectFlow.resolve(async () => [])).toContain("Page.java");
      expect((await diagnose(use, "Page.java")).map((d) => d[0])).toEqual([
        "missing",
      ]);
      projectFlow.update("api/SystemException.java");
      expect(await projectFlow.resolve(async () => [])).toContain("Page.java");
      expect(await diagnose(use, "Page.java")).toEqual([]);
    });

    it("呼び出し元から複数の処理を経てコンストラクターに渡るキーを追跡する", async () => {
      projectFlow.update("SystemException.java", declaration);
      projectFlow.update(
        "Factory.java",
        [
          "package api; class Factory {",
          "  SystemException failure(String code, Object[] data) { return new SystemException(code, data); }",
          "  SystemException from(String id) { return failure(id, new Object[0]); }",
          "}",
        ].join("\n"),
      );
      expect(
        await diagnose(
          'import api.Factory; class App { void run(Factory f){ f.from("new.id"); } }',
          "App.java",
        ),
      ).toEqual([["new.id", 1, expect.stringContaining("Undefined")]]);
    });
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
