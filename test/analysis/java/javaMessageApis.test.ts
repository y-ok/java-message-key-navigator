import {
  directory,
  diagnose,
  describeJavaDiagnostics,
} from "../../mocks/sourceDiagnostics";

import { zipSync } from "fflate";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { LibraryIndex } from "../../../src/workspace/javaLibraries";
import { projectFlow } from "../../../src/analysis/ProjectFlow";
import * as utils from "../../../src/workspace/catalog";

describeJavaDiagnostics(() => {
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
});
