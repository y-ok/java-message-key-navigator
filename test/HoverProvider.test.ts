import { projectFlow } from "../src/projectFlow";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { PropertiesHoverProvider } from "../src/HoverProvider";
import { outputChannel } from "../src/outputChannel";
import { loadPropertyDefinitions } from "../src/utils";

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

jest.mock("../src/outputChannel", () => ({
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
});
