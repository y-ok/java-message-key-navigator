import { strict as assert } from "assert";
import type { CompletionItem, Position, TextDocument } from "vscode";
import { projectFlow } from "../../src/analysis/ProjectFlow";
import { invalidatePropertyKeyIndex } from "../../src/definitions/propertyKeyIndex";
import { MessageKeyCompletionProvider } from "../../src/editor/MessageKeyCompletionProvider";
import * as utils from "../../src/workspace/catalog";

jest.mock("vscode", () => ({
  __esModule: true,
  Position: class {
    constructor(
      public line: number,
      public character: number,
    ) {}
  },
  Range: class {
    constructor(
      public start: Position,
      public end: Position,
    ) {}
  },
  CompletionItem: class {
    label: string;
    kind: any;
    insertText: any;
    documentation: any;
    constructor(label: string, kind: any) {
      this.label = label;
      this.kind = kind;
    }
  },
  CompletionItemKind: { Value: "Value" },
  MarkdownString: class {
    value: string;
    constructor(v: string) {
      this.value = v;
    }
  },
}));

jest.mock("../../src/workspace/catalog", () => ({
  getAllPropertyKeys: jest.fn(),
  getPropertyValue: jest.fn(),
}));

describe("MessageKeyCompletionProvider inference mode", () => {
  let provider: MessageKeyCompletionProvider;

  beforeEach(() => {
    jest.clearAllMocks();
    invalidatePropertyKeyIndex();
    provider = new MessageKeyCompletionProvider();
    (utils.getAllPropertyKeys as jest.Mock).mockReturnValue([
      "MSG_START",
      "MSG_END",
    ]);
    (utils.getPropertyValue as jest.Mock).mockImplementation(
      (k: string) => `value:${k}`,
    );
  });

  it.each<[string, string[] | undefined]>([
    ['@LogStartEnd(start = "STA|") class A {}', ["START001"]],
    ['@LogStartEnd(start = "START001", end = "EN|', ["END001"]],
    [
      '@pkg.LogStartEnd(start = "START001", end = "END001", exception = "EX|") class A {}',
      ["EXC001"],
    ],
    ['@Trace(from = "START001", to = "|', ["START001", "END001", "EXC001"]],
    [
      '@Trace(from = "|", to = "END001") class A {}',
      ["START001", "END001", "EXC001"],
    ],
    ['@Label("ex|") class A {}', ["EXC001"]],
    ['audit.record("sta|', ["START001"]],
    [
      'audit.record("START002"); audit.record("START001"); audit.record("EN|',
      ["END001"],
    ],
    ['other.record("plain text"); other.record("STA|', undefined],
    [
      '@Trace(note="plain text") class A {} @Trace(start="START001", note="STA|',
      undefined,
    ],
    ['@Trace(start="START001") class A {} @Trace(note="|', undefined],
    ['@Trace(start="START001", note="unrelated|', undefined],
    ['@Trace(start="STA|', ["START001"]],
    ['@Trace(start="|', undefined],
    ['@Trace(start="not a key", note="|', undefined],
    ['System.out.println("STA|', undefined],
    ['audit.record(1, "STA|', undefined],
    ['// audit.record("STA|', undefined],
    ['@Trace(start="ART|', undefined],
  ])(
    "初出の独自メソッドと属性は入力中の接頭辞や同じ注釈内のキーを考慮する（%s）",
    async (source, expected) => {
      jest
        .mocked(utils.getAllPropertyKeys)
        .mockReturnValue(["START001", "END001", "EXC001"]);
      const text = source.replace("|", "");
      const document = {
        getText: () => text,
        lineAt: () => ({ text }),
        offsetAt: (position: Position) => position.character,
      } as unknown as TextDocument;
      const items = await provider.provideCompletionItems(document, {
        line: 0,
        character: source.indexOf("|"),
      } as Position);
      expect(items?.map((item) => item.insertText)).toEqual(expected);
    },
  );

  it.each([
    ['messageSource.getMessage("MSG_S|', ["MSG_START"]],
    ['messageSource.getMessage("""MSG_E|""", null, locale)', ["MSG_END"]],
    ['@Log(start = "MSG_E|") class A', ["MSG_END"]],
    ['println("MSG_|")', undefined],
    ['// messageSource.getMessage("MSG_|")', undefined],
  ])(
    "Kotlin の編集中のキーを文脈に合わせて補完する（%s）",
    async (source, expected) => {
      const text = source.replace("|", "");
      const document = {
        uri: { fsPath: "/src/Page.kt" },
        getText: () => text,
        lineAt: () => ({ text }),
        offsetAt: () => source.indexOf("|"),
      } as unknown as TextDocument;
      const items = await provider.provideCompletionItems(document, {
        line: 0,
        character: source.indexOf("|"),
      } as Position);
      expect(items?.map((item) => item.insertText)).toEqual(expected);
    },
  );

  it.each([
    [
      "App.java",
      'messageSource.getMessage("order.s|", null, locale)',
      "order.sent",
    ],
    [
      "App.kt",
      'messageSource.getMessage("order.s|tale", null, locale)',
      "order.sent",
    ],
    ["App.java", '@Trace(code="order-s|tale") class App {}', "order-sent"],
    [
      "App.kt",
      'messageSource.getMessage("""order.s|tale""", null, locale)',
      "order.sent",
    ],
    ["App.java", 'messageSource.getMessage("|", null, locale)', "order.sent"],
    ["App.kt", 'messageSource.getMessage("order.s|', "order.sent"],
    [
      "App.java",
      'messageSource.getMessage("order.s|a\\"b", null, locale)',
      "order.sent",
    ],
  ])(
    "%s の補完で引用符を残してキー全体だけを置き換える（%s）",
    async (file, source, key) => {
      jest.mocked(utils.getAllPropertyKeys).mockReturnValue([key]);
      const text = source.replace("|", "");
      const position = { line: 0, character: source.indexOf("|") } as Position;
      const document = {
        uri: { fsPath: file },
        getText: () => text,
        lineAt: () => ({ text }),
        offsetAt: () => position.character,
      } as unknown as TextDocument;
      const items = await provider.provideCompletionItems(document, position);
      expect(items).toHaveLength(1);
      const item = items![0];
      const range = item.range as import("vscode").Range;
      expect(range).toBeDefined();
      const opening = text.includes('"""') ? '"""' : '"';
      const start = text.indexOf(opening) + opening.length;
      const tail = source.endsWith("|")
        ? ""
        : opening +
          (source.startsWith("@") ? ") class App {}" : ", null, locale)");
      expect(range).toMatchObject({
        start: { line: 0, character: start },
        end: { line: 0, character: text.length - tail.length },
      });
      const applied =
        text.slice(0, range.start.character) +
        item.insertText +
        text.slice(range.end.character);
      expect(applied).toBe(text.slice(0, start) + key + tail);
    },
  );

  it.each([
    ["Example.java", 'new Notice(ex, "MSG_")'],
    ["Example.kt", 'Notice(ex, "MSG_")'],
  ])(
    "コンストラクターのメッセージ参照は確定した引数だけを補完する（%s）",
    async (file, expression) => {
      const { prepareKotlin } = await import("../../src/workspace/sourceFiles");
      await prepareKotlin();
      try {
        projectFlow.update(
          "Notice.java",
          "class Notice { Notice(Throwable ex, String key) { messageSource.getMessage(key, null, locale); } }",
        );
        await projectFlow.resolve(async () => []);
        const text = file.endsWith(".kt")
          ? "val item = " + expression
          : expression + ";";
        const document = {
          uri: { fsPath: file },
          getText: () => text,
          lineAt: () => ({ text }),
          offsetAt: (pos: Position) => pos.character,
        } as unknown as TextDocument;
        const result = await provider.provideCompletionItems(document, {
          line: 0,
          character: text.indexOf("MSG_") + 4,
        } as Position);
        expect(result?.map((item) => item.insertText)).toEqual([
          "MSG_START",
          "MSG_END",
        ]);
      } finally {
        projectFlow.reset();
      }
    },
  );

  it.each([
    [
      "Page.java",
      'class Page { Object x = new Notice("MSG_", Factory.create()); }',
    ],
    ["Page.kt", 'val x = Notice("MSG_", Factory.create())'],
  ])("戻り値型からキーと判定した場合だけ補完する（%s）", async (file, text) => {
    const { prepareKotlin } = await import("../../src/workspace/sourceFiles");
    await prepareKotlin();
    try {
      projectFlow.update(
        "Notice.java",
        "class Notice extends RuntimeException { Notice(String k,Object[] args){super(messageSource.getMessage(k,args,locale));} Notice(String msg,Throwable e){super(msg,e);} }",
      );
      projectFlow.update(
        "Factory.java",
        "class Factory { static Object[] create(){ return new Object[0]; } static Throwable cause(){return null;} }",
      );
      await projectFlow.resolve(async () => []);
      const complete = (value: string) =>
        provider.provideCompletionItems(
          {
            uri: { fsPath: file },
            getText: () => value,
            lineAt: () => ({ text: value }),
            offsetAt: (pos: Position) => pos.character,
          } as unknown as TextDocument,
          { line: 0, character: value.indexOf("MSG_") + 4 } as Position,
        );
      expect((await complete(text))?.map((item) => item.insertText)).toEqual([
        "MSG_START",
        "MSG_END",
      ]);
      expect(await complete(text.replace("create", "cause"))).toBeUndefined();
    } finally {
      projectFlow.reset();
    }
  });

  it("初回の空の名前付き引数でも独自関数のキーだけを補完する", async () => {
    const { prepareKotlin } = await import("../../src/workspace/sourceFiles");
    await prepareKotlin();
    projectFlow.reset();
    try {
      projectFlow.update(
        "Utils.kt",
        "fun label(level:String, key:String) = messageSource.getMessage(key, null, locale)",
      );
      await projectFlow.resolve(async () => []);
      const text = 'label(key="", level="")';
      const document = {
        uri: { fsPath: "/src/Page.kt" },
        getText: () => text,
        lineAt: () => ({ text }),
        offsetAt: (pos: Position) => pos.character,
      } as unknown as TextDocument;
      const complete = (name: string) =>
        provider.provideCompletionItems(document, {
          line: 0,
          character: text.indexOf(name) + name.length + 2,
        } as Position);
      expect((await complete("key"))?.map((item) => item.insertText)).toEqual([
        "MSG_START",
        "MSG_END",
      ]);
      expect(await complete("level")).toBeUndefined();
    } finally {
      projectFlow.reset();
    }
  });

  it("returns completion items when inferred method context matches", async () => {
    const fullText = [
      `infrastructureLogger.log("MSG_START");`,
      `infrastructureLogger.log("`,
    ].join("\n");
    const line = `infrastructureLogger.log("`;
    const doc = {
      getText: () => fullText,
      lineAt: () => ({ text: line }),
      offsetAt: (position: Position) =>
        fullText.lastIndexOf("\n") + 1 + position.character,
    } as unknown as TextDocument;
    const pos = { line: 1, character: line.length } as Position;

    const items = (await provider.provideCompletionItems(
      doc,
      pos,
    )) as CompletionItem[];
    assert.strictEqual(items.length, 2);
    assert.strictEqual(items[0].insertText, "MSG_START");
  });

  it("completes a partially edited key in a multiline call", async () => {
    const lines = [
      'appLogger.warn("MSG_START");',
      "appLogger.warn(",
      '  "MSG_Edited");',
    ];
    const text = lines.join("\n");
    const pos = { line: 2, character: lines[2].indexOf("dited") } as Position;
    const doc = {
      getText: () => text,
      lineAt: (position: Position) => ({ text: lines[position.line] }),
      offsetAt: (position: Position) =>
        lines.slice(0, position.line).join("\n").length +
        1 +
        position.character,
    } as unknown as TextDocument;

    const items = await provider.provideCompletionItems(doc, pos);
    assert.deepStrictEqual(
      items?.map((item) => item.insertText),
      ["MSG_END"],
    );
  });

  it.each<[string, string, string[] | undefined]>([
    [
      'logger.log("MSG_START"); other.log("',
      '"); other.log("ordinary text");',
      undefined,
    ],
    [
      'class A { void run() { messageSource.getMessage("',
      '"); } OtherService messageSource; }',
      undefined,
    ],
    [
      'class A { void run() { labels.getMessage("',
      '", null, locale); } MessageSource labels; }',
      ["MSG_START", "MSG_END"],
    ],
    [
      'class A { void one(MessageSource s) { s.getMessage("MSG_START", null, locale); } void two(OtherService s) { s.getMessage("',
      '"); } }',
      undefined,
    ],
  ])(
    "文書内の呼び出しと宣言を考慮して補完する（%s）",
    async (prefix, suffix, expected) => {
      const text = prefix + suffix;
      const document = {
        getText: () => text,
        lineAt: () => ({ text }),
        offsetAt: (position: Position) => position.character,
      } as unknown as TextDocument;
      const items = await provider.provideCompletionItems(document, {
        line: 0,
        character: prefix.length,
      } as Position);
      expect(items?.map((item) => item.insertText)).toEqual(expected);
    },
  );

  it("returns undefined when inferred context does not match", async () => {
    const line = 'plain("';
    const fullText = 'foo("MSG_START");\n' + line;
    const doc = {
      getText: () => fullText,
      lineAt: () => ({ text: line }),
      offsetAt: (position: Position) =>
        fullText.lastIndexOf("\n") + 1 + position.character,
    } as unknown as TextDocument;
    const pos = { line: 1, character: line.length } as Position;

    const result = await provider.provideCompletionItems(doc, pos);
    assert.strictEqual(result, undefined);
  });

  it.each([
    '@Trace(code="|") class A {}',
    '@Trace(code="|',
    'class A { void run(Helper h){ h.log(1,"|',
    'class A { void run(Helper h){ h.log(1,"|"); } }',
  ])(
    "使用例がなくてもメッセージ取得に渡す箇所で引用符の直後から補完する（%s）",
    async (source) => {
      projectFlow.update(
        "Helper.java",
        "class Helper { void log(int level, String k){messageSource.getMessage(k,null,null);} void trace(Trace a){ log(1,a.code()); } }",
      );
      try {
        await projectFlow.resolve(async () => []);
        const text = source.replace("|", "");
        const document = {
          getText: () => text,
          lineAt: () => ({ text }),
          offsetAt: (p: Position) => p.character,
        } as unknown as TextDocument;
        const result = await provider.provideCompletionItems(document, {
          line: 0,
          character: source.indexOf("|"),
        } as Position);
        expect(result?.map((item) => item.insertText)).toEqual([
          "MSG_START",
          "MSG_END",
        ]);
      } finally {
        projectFlow.reset();
      }
    },
  );
});
