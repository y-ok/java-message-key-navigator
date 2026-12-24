import { diagnose, describeJavaDiagnostics } from "../../mocks/sourceDiagnostics";

import * as vscode from "vscode";
import { projectFlow } from "../../../src/analysis/ProjectFlow";
import * as utils from "../../../src/workspace/catalog";

describeJavaDiagnostics(() => {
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
});
