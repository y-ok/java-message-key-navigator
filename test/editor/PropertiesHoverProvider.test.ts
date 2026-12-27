import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { projectFlow } from "../../src/analysis/ProjectFlow";
import { PropertiesHoverProvider } from "../../src/editor/PropertiesHoverProvider";
import { loadPropertyDefinitions } from "../../src/workspace/catalog";
import { outputChannel } from "../../src/workspace/outputChannel";

jest.mock("vscode", () => ({
  workspace: { getConfiguration: jest.fn(), findFiles: jest.fn() },
  MarkdownString: class {
    constructor(public value: string) {}
  },
  Hover: class {
    contents: vscode.MarkdownString[];
    constructor(contents: vscode.MarkdownString) {
      this.contents = [contents];
    }
  },
}));

jest.mock("../../src/workspace/outputChannel", () => ({
  outputChannel: { appendLine: jest.fn() },
}));

describe("PropertiesHoverProvider", () => {
  const provider = new PropertiesHoverProvider();
  let directory: string;

  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "jmk-hover-"));
    const file = path.join(directory, "labels.properties");
    fs.writeFileSync(
      file,
      [
        "MSG_KEY=Hello, World!",
        "EQ_KEY=foo=bar",
        "EMPTY=",
        "LOG_START=Start Message",
        "LOG_END=End Message",
        "LOG_EXCEPTION=Exception Message",
        "START001=Start",
        "END001=End",
        "EXC001=Exception",
      ].join("\n"),
    );
    (vscode.workspace.findFiles as jest.Mock).mockResolvedValue([
      { fsPath: file },
    ]);
    await loadPropertyDefinitions(["labels.properties"]);
  });

  afterAll(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("Kotlin の定数を参照した箇所に文言を表示する", async () => {
    const source =
      'const val KEY = "MSG_KEY"\nfun show() = messageSource.getMessage(KEY, null, locale)';
    const document = {
      ...javaDocument(source),
      uri: { fsPath: "/src/Page.kt" },
    } as vscode.TextDocument;
    const position = {
      character: source.lastIndexOf("KEY"),
    } as vscode.Position;
    expect(await provider.provideHover(document, position)).toMatchObject({
      contents: [{ value: "Hello, World!" }],
    });
  });
  function javaDocument(text: string) {
    return {
      getText: () => text,
      offsetAt: (position: vscode.Position) => position.character,
    } as vscode.TextDocument;
  }

  function hover(text: string, offset: number) {
    return provider.provideHover(javaDocument(text), {
      line: 0,
      character: offset,
    } as vscode.Position);
  }

  it.each([
    '@jakarta.validation.constraints.NotBlank(message = "{MSG_KEY}")',
    '@javax.validation.constraints.Size(min = 1, message = "{MSG_KEY}")',
    '@CustomCheck(message = "{MSG_KEY}")',
  ])("Bean Validation の属性から文言を表示する（%s）", (annotation) => {
    const text = "class Form { " + annotation + " String name; }";
    expect(hover(text, text.indexOf("MSG_KEY"))).toMatchObject({
      contents: [{ value: "Hello, World!" }],
    });
  });

  it.each([
    '@NotBlank(message = "Example {MSG_KEY}")',
    '@NotBlank(message = "${MSG_KEY}")',
    '@NotBlank(message = "\\\\{MSG_KEY\\\\}")',
    '@Label(value = "{MSG_KEY}")',
    '@Other(message = "{{MSG_KEY}}")',
    'messageSource.getMessage("{MSG_KEY}", null, locale);',
  ])("Bean Validation の単独キー以外の波括弧を外さない（%s）", (text) => {
    expect(hover(text, text.indexOf("MSG_KEY"))).toBeUndefined();
  });

  it("継承した定数の変更・削除をホバーに反映し、競合時は推測しない", () => {
    const source =
      "package demo; class Form implements Keys, Other { @NotBlank(message=MSG) String id; }";
    const preview = () => hover(source, source.indexOf("MSG"));
    const keys = 'package demo; interface Keys { String MSG="{MSG_KEY}"; }';
    try {
      projectFlow.update("Keys.java", keys);
      expect(preview()).toMatchObject({
        contents: [{ value: "Hello, World!" }],
      });
      projectFlow.update(
        "Other.java",
        keys.replace("Keys", "Other").replace("MSG_KEY", "EQ_KEY"),
      );
      expect(preview()).toBeUndefined();
      projectFlow.update("Keys.java");
      expect(preview()).toMatchObject({
        contents: [{ value: "```\nfoo=bar\n```" }],
      });
      projectFlow.update("Other.java");
      expect(preview()).toBeUndefined();
    } finally {
      projectFlow.reset();
    }
  });

  it("匿名クラスの定数を外側の型のフィールドと誤認しない", () => {
    projectFlow.update(
      "Keys.java",
      'class Keys { Object helper = new Object() { static final String MSG = "{MSG_KEY}"; }; }',
    );
    try {
      const source = "class Form { @NotNull(message=Keys.MSG) String id; }";
      expect(hover(source, source.indexOf("Keys.MSG"))).toBeUndefined();
    } finally {
      projectFlow.reset();
    }
  });

  it("固定文言と同じキーがあっても標準制約にプレビューを表示しない", () => {
    const source = 'class Form { @NotBlank(message="MSG_KEY") String id; }';
    expect(hover(source, source.indexOf("MSG_KEY"))).toBeUndefined();
  });

  it("Kotlin の arrayOf で繰り返す制約のメッセージだけを展開する", async () => {
    const source =
      'data class Form(@field:Pattern.List(value=arrayOf(Pattern(regexp=".+", message="{MSG_KEY}"))) val id:String)';
    const document = {
      ...javaDocument(source),
      uri: { fsPath: "/src/Form.kt" },
    } as vscode.TextDocument;
    expect(
      await provider.provideHover(document, {
        character: source.indexOf("MSG_KEY"),
      } as vscode.Position),
    ).toMatchObject({ contents: [{ value: "Hello, World!" }] });
  });

  it("制約メッセージで同じ定数を複数回参照しても連結結果を表示する", () => {
    const text = [
      "class Form {",
      '  static final String ZERO = "0";',
      '  static final String CODE = "START" + ZERO + ZERO + "1";',
      '  @NotBlank(message = "{" + CODE + "}") String name;',
      "}",
    ].join("\n");
    expect(hover(text, text.lastIndexOf("CODE"))).toMatchObject({
      contents: [{ value: "Start" }],
    });
  });

  it("制約メッセージの Kotlin グループで後続の属性にも文言を表示する", async () => {
    const text =
      'data class Form(@field:[NotNull(message="{LOG_START}") Size(message="{MSG_KEY}")] val name:String)';
    const document = {
      ...javaDocument(text),
      uri: { fsPath: "Form.kt" },
    } as vscode.TextDocument;
    const position = { character: text.indexOf("MSG_KEY") } as vscode.Position;
    expect(await provider.provideHover(document, position)).toMatchObject({
      contents: [{ value: "Hello, World!" }],
    });
  });

  it.each(['"{${CODE}}"', '"{$CODE}"', '"""{${CODE}}"""'])(
    "Kotlin の定数を埋め込んだ制約メッセージを解決する（%s）",
    async (expr) => {
      const text = [
        'const val CODE = "MSG_KEY"',
        "data class Form(@field:NotBlank(message=" +
          expr +
          ") val name:String)",
      ].join("\n");
      const document = {
        ...javaDocument(text),
        uri: { fsPath: "Form.kt" },
      } as vscode.TextDocument;
      const position = {
        character: text.lastIndexOf("CODE"),
      } as vscode.Position;
      expect(await provider.provideHover(document, position)).toMatchObject({
        contents: [{ value: "Hello, World!" }],
      });
    },
  );

  it.each(['"{${MSG_KEY}}"', '"{${MSG_KEY.lowercase()}}"'])(
    "Kotlin の未解決変数や関数呼び出しを制約メッセージのキーにしない（%s）",
    async (expr) => {
      const text =
        "data class Form(@field:NotBlank(message=" +
        expr +
        ") val name:String)";
      const document = {
        ...javaDocument(text),
        uri: { fsPath: "Form.kt" },
      } as vscode.TextDocument;
      const position = {
        character: text.indexOf("MSG_KEY"),
      } as vscode.Position;
      expect(await provider.provideHover(document, position)).toBeUndefined();
    },
  );

  it("制約メッセージと無関係な Deprecated の文言を展開しない", async () => {
    const text = '@Deprecated(message="{MSG_KEY}") class Old';
    const document = {
      ...javaDocument(text),
      uri: { fsPath: "Old.kt" },
    } as vscode.TextDocument;
    const position = { character: text.indexOf("MSG_KEY") } as vscode.Position;
    expect(await provider.provideHover(document, position)).toBeUndefined();
  });

  it("Bean Validation と通常の文言を併用しても Kotlin のキーを表示する", async () => {
    const text = [
      "data class Form(",
      '  @field:NotBlank(message = "Please enter a name") val name: String,',
      '  @field:NotBlank(message = "{MSG_KEY}") val address: String)',
    ].join("\n");
    const document = {
      ...javaDocument(text),
      uri: { fsPath: "/src/Form.kt" },
    } as vscode.TextDocument;
    const position = { character: text.indexOf("MSG_KEY") } as vscode.Position;
    expect(await provider.provideHover(document, position)).toMatchObject({
      contents: [{ value: "Hello, World!" }],
    });
  });

  it("異なるキー形式の混在時も4引数の取得処理でキーだけに文言を表示する", () => {
    const text = [
      'factory.source().getMessage("other.key", null, locale);',
      'factory.source().getMessage("MSG_KEY", new Object[] { id }, "EQ_KEY", locale);',
    ].join("\n");
    expect(hover(text, text.indexOf("MSG_KEY"))).toMatchObject({
      contents: [{ value: "Hello, World!" }],
    });
    expect(hover(text, text.indexOf("EQ_KEY"))).toBeUndefined();
  });

  it.each([
    'factory.source().getMessage("MSG_KEY")',
    'factory.source().getMessage("MSG_KEY", "text", locale)',
    'factory.source().send("MSG_KEY", new Object[] { id }, locale)',
  ])("用途が曖昧な呼び出しはキーと一致しても表示しない（%s）", (call) => {
    const text = call + ";\n" + call.replace("MSG_KEY", "other.key");
    expect(hover(text, text.indexOf("MSG_KEY"))).toBeUndefined();
  });

  it.each([
    'reader.getMessage("MSG_KEY", new Object[] { id }, locale)',
    'factory.source().getMessage("MSG_KEY", new int[] { 1 }, locale)',
  ])(
    "曖昧な独自処理を配列引数だけでメッセージ取得とみなさない（%s）",
    (call) => {
      const text = call + ";\n" + call.replace("MSG_KEY", "free text");
      expect(hover(text, text.indexOf("MSG_KEY"))).toBeUndefined();
    },
  );

  it.each([
    [
      "Thing.java",
      'class Page { Object x = new Mystery(ex, "MSG_KEY", args); }',
    ],
    ["Thing.kt", 'val x = Mystery(ex, code = "MSG_KEY", args = values)'],
  ])(
    "コンストラクターの実装が不明でも登録済みキーの文言を表示する（%s）",
    async (file, text) => {
      const document = {
        ...javaDocument(text),
        uri: { fsPath: file },
      } as vscode.TextDocument;
      expect(
        await provider.provideHover(document, {
          character: text.indexOf("MSG_KEY"),
        } as vscode.Position),
      ).toMatchObject({
        contents: [{ value: "Hello, World!" }],
      });
    },
  );

  it.each([
    [
      "Page.java",
      'class Page { void run(Factory f) { new Notice("MSG_KEY",f.values()); new Notice("MSG_KEY",f.cause()); } }',
    ],
    [
      "Page.kt",
      'fun run(f:Factory) { Notice("MSG_KEY",f.values()); Notice("MSG_KEY",f.cause()) }',
    ],
  ])(
    "戻り値型が例外なら直接文言をプレビューせず、配列なら表示する（%s）",
    async (file, text) => {
      const { prepareKotlin } = await import("../../src/workspace/sourceFiles");
      await prepareKotlin();
      try {
        projectFlow.update(
          "Notice.java",
          "class Notice extends RuntimeException { Notice(String k, Object[] args){super(messageSource.getMessage(k,args,locale));} Notice(String msg, Throwable t){super(msg,t);} }",
        );
        projectFlow.update(
          "Factory.kt",
          "class Factory {\n fun values() = emptyArray<Any>()\n fun cause(): IllegalStateException = IllegalStateException()\n}",
        );
        await projectFlow.resolve(async () => []);
        const doc = {
          ...javaDocument(text),
          uri: { fsPath: file },
        } as vscode.TextDocument;
        const show = (character: number) =>
          provider.provideHover(doc, { character } as vscode.Position);
        expect(await show(text.indexOf("MSG_KEY"))).toMatchObject({
          contents: [{ value: "Hello, World!" }],
        });
        expect(await show(text.lastIndexOf("MSG_KEY"))).toBeUndefined();
      } finally {
        projectFlow.reset();
      }
    },
  );

  it("コンストラクターが直接出力する文字列をキーとして扱わない", async () => {
    projectFlow.update(
      "Trouble.java",
      [
        "class Trouble extends RuntimeException {",
        " Trouble(String text) { super(text); }",
        " Trouble(String text, Throwable cause) { super(text, cause); }",
        " Trouble(String id, Object[] data) { super(messageSource.getMessage(id, data, locale)); }",
        "}",
      ].join("\n"),
    );
    await projectFlow.resolve(async () => []);
    try {
      const text =
        'class Page { void run(Throwable cause){ new Trouble("MSG_KEY"); new Trouble("MSG_KEY", cause); new Trouble("EQ_KEY", new Object[0]); } }';
      expect(hover(text, text.indexOf("MSG_KEY"))).toBeUndefined();
      expect(hover(text, text.lastIndexOf("MSG_KEY"))).toBeUndefined();
      expect(hover(text, text.indexOf("EQ_KEY"))).toMatchObject({
        contents: [{ value: "```\nfoo=bar\n```" }],
      });
    } finally {
      projectFlow.reset();
    }
  });

  it("汎用クラスのコンストラクターから取得するキーだけに文言を表示する", async () => {
    projectFlow.update(
      "Badge.java",
      [
        "package ui;",
        "import java.util.ResourceBundle;",
        'class Badge<T> { Badge(String title, String label, T value) { ResourceBundle b = ResourceBundle.getBundle("labels"); b.getString(label); } }',
      ].join("\n"),
    );
    await projectFlow.resolve(async () => []);
    try {
      const text =
        'class Page { Object x = new ui.Badge<>("LOG_START", "MSG_KEY", value); }';
      expect(hover(text, text.indexOf("LOG_START"))).toBeUndefined();
      expect(hover(text, text.indexOf("MSG_KEY"))).toMatchObject({
        contents: [{ value: "Hello, World!" }],
      });
    } finally {
      projectFlow.reset();
    }
  });

  it("同じ文書の同じ位置に再度ホバーしてもメッセージを表示する", () => {
    const text = 'log("MSG_KEY");';
    const document = javaDocument(text);
    const position = {
      line: 0,
      character: text.indexOf("MSG_KEY"),
    } as vscode.Position;
    const expected = { contents: [{ value: "Hello, World!" }] };

    expect(provider.provideHover(document, position)).toMatchObject(expected);
    expect(provider.provideHover(document, position)).toMatchObject(expected);
  });

  it("同じキーが複数回使われていても各位置でメッセージを表示する", () => {
    const text = 'log("MSG_KEY"); log("MSG_KEY");';
    for (const offset of [
      text.indexOf("MSG_KEY"),
      text.lastIndexOf("MSG_KEY") + "MSG_KEY".length,
    ]) {
      const result = hover(text, offset);
      expect(result).toBeInstanceOf(vscode.Hover);
      expect(result).toMatchObject({ contents: [{ value: "Hello, World!" }] });
    }
  });

  it("値に = を含む場合はコードブロックで表示する", () => {
    const text = 'log("EQ_KEY");';
    expect(hover(text, text.indexOf("EQ_KEY"))).toMatchObject({
      contents: [{ value: "```\nfoo=bar\n```" }],
    });
  });

  it.each([
    '@pkg.Label("MSG_KEY") class A {}',
    '@Label(value = "MSG_KEY") class A {}',
  ])(
    "value の省略の有無にかかわらず同じキーのメッセージを表示する（%s）",
    (text) => {
      expect(hover(text, text.indexOf("MSG_KEY"))).toMatchObject({
        contents: [{ value: "Hello, World!" }],
      });
    },
  );

  it.each([
    ["LOG_START", "Start Message"],
    ["LOG_END", "End Message"],
    ["LOG_EXCEPTION", "Exception Message"],
  ])(
    "アノテーションの属性値 %s に対応するメッセージを表示する",
    (key, value) => {
      const text =
        '@LogStartEnd(start="LOG_START", end="LOG_END", exception="LOG_EXCEPTION") class A {}';
      const offset = text.indexOf('"' + key + '"') + 1;
      expect(hover(text, offset)).toMatchObject({ contents: [{ value }] });
    },
  );

  it.each([
    [
      '@LogStartEnd(start = "START001", end = "END001", exception = "EXC001") class Service {}',
      "EXC001",
      "Exception",
    ],
    ['audit.write("START001"); audit.write("START002");', "START001", "Start"],
    [
      '@Audit("END002") class A {} @Audit("END001") class B {}',
      "END001",
      "End",
    ],
  ])("独自の呼び出しで定義済みの %s の文言を表示する", (source, key, value) => {
    expect(hover(source, source.indexOf(key))).toMatchObject({
      contents: [{ value }],
    });
  });

  it.each([
    '|log("MSG_KEY");',
    'messageSource.getMessage("|", null, locale);',
    '// log("M|SG_KEY");',
    'System.out.println("M|SG_KEY");',
    'log("M|SG_KEY" + suffix);',
    'log("M|SG_KEY"); log("unknown");',
    'log("EQ_KEY", "M|SG_KEY");',
    '@Label("MSG_KEY") class A {} @Label(value="|") class B {}',
    '@Label("M|SG_KEY") class A {} @Label(value="unrelated") class B {}',
    '@Label("M|SG_KEY" + suffix) class A {}',
  ])("キーの範囲外や対象外の式には表示しない（%s）", (source) => {
    const offset = source.indexOf("|");
    expect(hover(source.replace("|", ""), offset)).toBeUndefined();
  });

  it.each(["MISSING", "EMPTY"])(
    "未定義または値が空のキー %s は表示しない",
    (key) => {
      const text = 'messageSource.getMessage("' + key + '", null, locale);';
      expect(hover(text, text.indexOf(key))).toBeUndefined();
      expect(outputChannel.appendLine).toHaveBeenCalledWith(
        expect.stringContaining("Hover target key: " + key),
      );
      expect(outputChannel.appendLine).not.toHaveBeenCalledWith(
        expect.stringContaining("Displaying hover message"),
      );
    },
  );

  it("ラッパーの第2引数だけをメッセージキーとして表示する", async () => {
    projectFlow.update(
      "Log.java",
      "class Log { void show(String text,String key){messageSource.getMessage(key,null,text,locale);} }",
    );
    try {
      await projectFlow.resolve(async () => []);
      const source =
        'class App { void run(Log log){log.show("MSG_KEY","MSG_KEY");} }';
      expect(hover(source, source.indexOf("MSG_KEY"))).toBeUndefined();
      expect(hover(source, source.lastIndexOf("MSG_KEY"))).toMatchObject({
        contents: [{ value: "Hello, World!" }],
      });
    } finally {
      projectFlow.reset();
    }
  });
  describe("未定義キーの追加リンク", () => {
    const get = jest.fn();
    const hoverProvider = new PropertiesHoverProvider({ get });
    const at = (source: string, key: string) =>
      hoverProvider.provideHover(javaDocument(source), {
        line: 0,
        character: source.indexOf(key) + 1,
      } as vscode.Position) as vscode.Hover | undefined;
    const diagnostic = (source: string, key: string) => ({
      code: "undefinedMessageKey",
      message: "🚨 Undefined message key: '" + key + "'",
      range: {
        contains: ({ character }: vscode.Position) =>
          character >= source.indexOf(key) &&
          character < source.indexOf(key) + key.length,
      },
    });

    it.each(["PLF2062", "PLF2065"])(
      "同じ行のうちホバーした属性の %s だけを追加対象にする",
      async (key) => {
        const source =
          '@LogStartEnd(start = "PLF2062", end = "PLF2065") class App {}';
        projectFlow.update(
          "Aspect.java",
          "class Aspect {void use(LogStartEnd a){messageSource.getMessage(a.start(),null,null);messageSource.getMessage(a.end(),null,null);} }",
        );
        try {
          await projectFlow.resolve(async () => []);
          get.mockReturnValue([
            diagnostic(source, "PLF2062"),
            diagnostic(source, "PLF2065"),
          ]);
          const result = at(source, key);
          const command = "java-message-key-navigator.addPropertyKey";
          expect(result?.contents).toMatchObject([
            {
              value:
                "[Add to properties file](command:" +
                command +
                "?" +
                encodeURIComponent(JSON.stringify([key])) +
                ")",
              isTrusted: { enabledCommands: [command] },
            },
          ]);
        } finally {
          projectFlow.reset();
        }
      },
    );

    it("警告の解消後や編集前の古い警告、他の診断、定義済みの空値には追加を表示しない", () => {
      const source = 'messageSource.getMessage("PLF2062",null,locale);';
      const warning = diagnostic(source, "PLF2062");
      get.mockReturnValue(undefined);
      expect(at(source, "PLF2062")).toBeUndefined();
      get.mockReturnValue([{ ...warning, code: "placeholder" }]);
      expect(at(source, "PLF2062")).toBeUndefined();
      get.mockReturnValue([warning]);
      expect(
        at(source.replace("PLF2062", "PLF2999"), "PLF2999"),
      ).toBeUndefined();
      const defined = source.replace("PLF2062", "EMPTY");
      get.mockReturnValue([diagnostic(defined, "EMPTY")]);
      expect(at(defined, "EMPTY")).toBeUndefined();
    });

    it("括弧やリンク記法を含むキーも一つの引数として渡す", () => {
      const key = "order)[test](command:other)&?";
      const source = 'messageSource.getMessage("' + key + '",null,locale);';
      get.mockReturnValue([diagnostic(source, key)]);
      const link = at(source, key)?.contents[0] as vscode.MarkdownString;
      const encoded = link.value.match(
        /^\[Add to properties file\]\(command:java-message-key-navigator\.addPropertyKey\?([^()]+)\)$/,
      );
      expect(JSON.parse(decodeURIComponent(encoded![1]))).toEqual([key]);
    });
  });
});
