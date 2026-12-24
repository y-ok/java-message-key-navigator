import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { PropertiesDefinitionProvider } from "../../src/editor/PropertiesDefinitionProvider";
import { projectFlow } from "../../src/analysis/ProjectFlow";
import * as utils from "../../src/workspace/catalog";

jest.mock("../../src/workspace/outputChannel", () => ({
  outputChannel: { appendLine: jest.fn() },
}));

jest.mock("vscode", () => ({
  workspace: {
    getConfiguration: jest.fn(),
    findFiles: jest.fn(),
  },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  Position: class {
    constructor(
      public line: number,
      public character: number,
    ) {}
  },
  Location: class {
    constructor(
      public uri: vscode.Uri,
      public range: vscode.Range,
    ) {}
  },
  Range: class {
    constructor(
      public start: vscode.Position,
      public end: vscode.Position,
    ) {}
  },
}));

describe("PropertiesDefinitionProvider", () => {
  const provider = new PropertiesDefinitionProvider();
  let directory: string;
  let file: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "jmk-definition-"));
    file = path.join(directory, "application.properties");
    fs.writeFileSync(file, "OTHER=Other\n  MSG_KEY=Hello\n");
    (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: () => ["application.properties"],
    });
    (vscode.workspace.findFiles as jest.Mock).mockResolvedValue([
      vscode.Uri.file(file),
    ]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it.each([
    [
      "config/ValidationMessages.properties",
      "Form.java",
      'class Form { @NotBlank(message = "{user.name.required}") String name; }',
    ],
    [
      "shared/i18n/custom_ja.properties",
      "Form.kt",
      'data class Form(@field:Required(message = "{user.name.required}") val name: String)',
    ],
  ])("Bean Validation の参照から任意の配置先 %s へ移動する", async (relative, source, text) => {
    const target = path.join(directory, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "# validation\nuser.name.required=氏名は必須です\n");
    (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: () => [relative],
    });
    (vscode.workspace.findFiles as jest.Mock).mockResolvedValue([
      vscode.Uri.file(target),
    ]);
    const document = {
      uri: vscode.Uri.file(path.join(directory, source)),
      getText: () => text,
      offsetAt: (position: vscode.Position) => position.character,
    } as vscode.TextDocument;
    const result = await provider.provideDefinition(
      document,
      new vscode.Position(0, text.indexOf("user.name")),
    );
    expect(result?.uri.fsPath).toBe(target);
    expect(result?.range.start.line).toBe(1);
  });

  it.each([
    [
      'class A { @NotBlank(message=KEY) String name; static final String KEY = "{MSG_KEY}"; }',
      "KEY)",
    ],
    [
      'class A { @NotBlank(message="{" + ("MSG_" + "KEY") + "}") String name; }',
      "MSG_",
    ],
    [
      '@Constraint(validatedBy={}) @interface Valid { String message() default "{MSG_KEY}"; }',
      "MSG_KEY",
    ],
  ])("制約メッセージの %s から定義に移動する", async (text, token) => {
    const result = await definition(text, text.indexOf(token));
    expect(result?.range.start.line).toBe(1);
  });

  it("別ファイルの定数の参照位置から制約の定義へ移動する", async () => {
    projectFlow.update(
      "Keys.java",
      'package demo; public class Keys { public static final String MSG = "{MSG_KEY}"; }',
    );
    try {
      const text =
        "import demo.Keys; class Form { @NotBlank(message=Keys.MSG) String id; }";
      const result = await definition(text, text.indexOf("Keys.MSG") + 5);
      expect(result?.range.start.line).toBe(1);
    } finally {
      projectFlow.reset();
    }
  });

  it("別ファイルの制約と通常のアノテーションで同じ文字列の移動先を区別する", async () => {
    fs.writeFileSync(file, "{log.event}=Literal\nlog.event=Message\n");
    projectFlow.update(
      "Rules.java",
      "package demo; @Constraint(validatedBy={}) @interface Rule { String message(); } @interface Log { String message(); }",
    );
    try {
      const text =
        'package demo; @Rule(message="{log.event}") @Log(message="{log.event}") class Form {}';
      expect(
        (await definition(text, text.indexOf("log.event")))?.range.start.line,
      ).toBe(1);
      expect(
        (await definition(text, text.lastIndexOf("log.event")))?.range.start
          .line,
      ).toBe(0);
    } finally {
      projectFlow.reset();
    }
  });

  it("標準制約の固定文言がキーと一致しても定義へ移動しない", async () => {
    const text = 'class Form { @NotNull(message="MSG_KEY") String id; }';
    expect(await definition(text, text.indexOf("MSG_KEY"))).toBeNull();
  });

  it("制約メッセージ以外の波括弧付きキーは完全一致を優先する", async () => {
    fs.writeFileSync(file, "{log.event}=Literal\nlog.event=Other\n");
    const text = 'class A { @Log(message="{log.event}") void run() {} }';
    const result = await definition(text, text.indexOf("log.event"));
    expect(result?.range.start.line).toBe(0);
  });

  it("Bean Validation の Kotlin 定数を使用した位置から定義行へ移動する", async () => {
    const source = [
      'const val KEY = "{MSG_KEY}"',
      "data class Form(@field:NotNull(message = KEY) val name: String)",
    ].join("\n");
    const document = {
      uri: { fsPath: "/src/Form.kt" },
      getText: () => source,
      offsetAt: (pos: vscode.Position) => source.indexOf("\n") + 1 + pos.character,
    } as vscode.TextDocument;
    const result = await provider.provideDefinition(
      document,
      new vscode.Position(1, source.split("\n")[1].indexOf("KEY")),
    );
    expect(result?.uri.fsPath).toBe(file);
    expect(result?.range.start.line).toBe(1);
  });

  it("Kotlin の連結文字列から定義行へ移動する", async () => {
    const source = 'messageSource.getMessage("MSG_" + "KEY", null, locale)';
    const document = {
      uri: { fsPath: "/src/Page.kt" },
      getText: () => source,
      offsetAt: (pos: vscode.Position) => pos.character,
    } as vscode.TextDocument;
    const location = await provider.provideDefinition(
      document,
      new vscode.Position(0, source.indexOf("KEY")),
    );
    expect(location?.uri.fsPath).toBe(file);
    expect(location?.range.start.line).toBe(1);
  });
  function definition(text: string, offset: number) {
    const document = {
      getText: () => text,
      offsetAt: (position: vscode.Position) => position.character,
    } as vscode.TextDocument;
    return provider.provideDefinition(document, new vscode.Position(0, offset));
  }

  it.each([
    'logger.info("MSG_KEY");',
    'messageSource.getMessage("MSG_KEY", null, locale);',
    '@pkg.Label(start="OTHER", end="MSG_KEY") class A {}',
  ])("キーに対応するファイルと定義範囲を返す（%s）", async (text) => {
    const result = await definition(text, text.indexOf("MSG_KEY") + 2);
    expect(result).toBeInstanceOf(vscode.Location);
    expect(result?.uri.fsPath).toBe(file);
    expect(result?.range).toEqual(
      new vscode.Range(new vscode.Position(1, 2), new vscode.Position(1, 9)),
    );
  });

  it("同じ設定で同時にジャンプした場合は検索を共有し、完了後は更新を反映する", async () => {
    const text = 'messageSource.getMessage("MSG_KEY", null, locale);';
    const find = vscode.workspace.findFiles as jest.Mock;
    find.mockClear();
    const jump = () => definition(text, text.indexOf("MSG_KEY"));
    const [left, right] = await Promise.all([jump(), jump()]);
    expect(left?.range.start.line).toBe(1);
    expect(right).toEqual(left);
    expect(find).toHaveBeenCalledTimes(1);
    fs.writeFileSync(file, "MSG_KEY=Changed");
    expect((await jump())?.range.start.line).toBe(0);
    expect(find).toHaveBeenCalledTimes(2);
  });

  it("設定変更前に開始した定義検索が遅れても新しい設定のキャッシュを上書きしない", async () => {
    const second = path.join(directory, "second.properties");
    fs.writeFileSync(second, "MSG_KEY=New message\nCURRENT=Now");
    let resume!: (uris: vscode.Uri[]) => void;
    const pending = new Promise<vscode.Uri[]>((resolve) => {
      resume = resolve;
    });
    const find = vscode.workspace.findFiles as jest.Mock;
    find.mockClear().mockReturnValueOnce(pending);
    const text = 'messageSource.getMessage("MSG_KEY", null, locale);';
    const jump = definition(text, text.indexOf("MSG_KEY"));
    (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: () => ["second.properties"],
    });
    find.mockResolvedValue([vscode.Uri.file(second)]);
    await utils.loadPropertyDefinitions();
    resume([vscode.Uri.file(file)]);
    expect((await jump)?.uri.fsPath).toBe(second);
    expect(utils.getPropertyValue("MSG_KEY")).toBe("New message");
    expect(utils.getAllPropertyKeys()).toEqual(["MSG_KEY", "CURRENT"]);
    expect(utils.isMessageFile(vscode.Uri.file(file))).toBe(false);
    expect(find).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["application.properties", "MSG_KEY=old", "A=a\nMSG_KEY=edited", 0],
    ["application.yaml", "MSG_KEY: old", "A: a\nMSG_KEY: edited", 0],
    ["application.yml", "MSG:\n  KEY: old", "A: a\nMSG:\n  KEY: edited", 2],
  ] as const)(
    "未保存の %s と同じ版の値と定義位置を返す",
    async (name, initial, current, indent) => {
      const target = path.join(directory, name);
      fs.writeFileSync(target, initial);
      const key = indent ? "MSG.KEY" : "MSG_KEY";
      const workspace = vscode.workspace as any;
      workspace.getConfiguration.mockReturnValue({ get: () => [name] });
      workspace.findFiles
        .mockClear()
        .mockResolvedValue([vscode.Uri.file(target)]);
      workspace.textDocuments = [
        {
          uri: { scheme: "file", fsPath: target },
          isDirty: true,
          getText: () => current,
        },
        {
          uri: { scheme: "git", fsPath: target },
          isDirty: true,
          getText: () => initial,
        },
      ];
      try {
        const code = 'messageSource.getMessage("' + key + '", null, locale)';
        const result = await definition(code, code.indexOf(key));
        expect(result?.range.start).toEqual(
          new vscode.Position(current.split("\n").length - 1, indent),
        );
        expect(utils.getPropertyValue(key)).toBe("edited");
        expect(workspace.findFiles).toHaveBeenCalledTimes(1);
        expect((await utils.findPropertyLocation(key))?.range).toEqual(
          result?.range,
        );
        expect(fs.readFileSync(target, "utf8")).toBe(initial);
      } finally {
        delete workspace.textDocuments;
      }
    },
  );

  it("プロパティファイルの更新後は新しい定義にジャンプする", async () => {
    const text = 'messageSource.getMessage("NEW", null, locale);';
    const offset = text.indexOf("NEW");
    expect(await definition(text, offset)).toBeNull();
    fs.appendFileSync(file, "NEW=New message\n");
    expect((await definition(text, offset))?.range.start).toEqual(
      new vscode.Position(2, 0),
    );
  });

  it.each([
    'audit.write("START002"); audit.write("START001");',
    '@Trace(from="START001") class A {} @Trace(from="START002") class B {}',
  ])(
    "同じ連番に未定義キーがあっても定義済みキーへジャンプする（%s）",
    async (source) => {
      fs.writeFileSync(file, "START001=Start\n");
      expect(
        await definition(source, source.indexOf("START001")),
      ).toMatchObject({
        uri: { fsPath: file },
        range: new vscode.Range(
          new vscode.Position(0, 0),
          new vscode.Position(0, 8),
        ),
      });
      expect(await definition(source, source.indexOf("START002"))).toBeNull();
    },
  );

  it("同一パターンの検索順が変わっても値を取得した定義へジャンプする", async () => {
    const fallback = path.join(directory, "fallback.properties");
    fs.writeFileSync(fallback, "MSG_KEY=Fallback");
    (vscode.workspace.getConfiguration as jest.Mock).mockReturnValue({
      get: () => ["*.properties"],
    });
    (vscode.workspace.findFiles as jest.Mock)
      .mockResolvedValueOnce([vscode.Uri.file(file), vscode.Uri.file(fallback)])
      .mockResolvedValue([vscode.Uri.file(fallback), vscode.Uri.file(file)]);
    const text = 'logger.info("MSG_KEY");';

    const result = await definition(text, text.indexOf("MSG_KEY"));
    expect(utils.getPropertyValue("MSG_KEY")).toBe("Hello");
    expect(result?.uri.fsPath).toBe(file);
  });

  it("等号の前後に空白があってもキーの範囲にジャンプする", async () => {
    fs.writeFileSync(file, "  MSG_KEY  =  Hello");
    const text = 'logger.info("MSG_KEY");';
    const result = await definition(text, text.indexOf("MSG_KEY"));
    expect(result?.range).toEqual(
      new vscode.Range(new vscode.Position(0, 2), new vscode.Position(0, 9)),
    );
  });

  it.each([
    'l|og("MSG_KEY");',
    'log("MSG_KEY"|);',
    'messageSource.getMessage("|", null, locale);',
    'System.out.println("M|SG_KEY");',
    '/* log("M|SG_KEY"); */ log("MSG_KEY");',
    'log("OTHER", "M|SG_KEY");',
  ])(
    "キーの範囲外や対象外の式では定義を検索せずに null を返す（%s）",
    async (source) => {
      const lookup = jest.spyOn(utils, "findPropertyLocation");
      const offset = source.indexOf("|");
      expect(await definition(source.replace("|", ""), offset)).toBeNull();
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it("ラッパーの第2引数だけをメッセージキーとして定義へ移動する", async () => {
    projectFlow.update(
      "Log.java",
      "class Log { void show(String text,String key){messageSource.getMessage(key,null,text,locale);} }",
    );
    try {
      await projectFlow.resolve(async () => []);
      const source =
        'class App { void run(Log log){log.show("MSG_KEY","MSG_KEY");} }';
      expect(await definition(source, source.indexOf("MSG_KEY"))).toBeNull();
      expect(
        await definition(source, source.lastIndexOf("MSG_KEY")),
      ).toMatchObject({ uri: { fsPath: file }, range: { start: { line: 1 } } });
    } finally {
      projectFlow.reset();
    }
  });
});
