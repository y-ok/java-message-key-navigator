import { projectFlow } from "../src/projectFlow";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { PropertiesDefinitionProvider } from "../src/DefinitionProvider";
import * as utils from "../src/utils";

jest.mock("../src/outputChannel", () => ({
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
