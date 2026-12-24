import { strict as assert } from "assert";
import type { Position, TextDocument } from "vscode";
import { MessageKeyCompletionProvider } from "../../src/editor/MessageKeyCompletionProvider";
import { invalidatePropertyKeyIndex } from "../../src/definitions/propertyKeyIndex";
import * as utils from "../../src/workspace/catalog";

jest.mock("vscode", () => ({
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
    constructor(
      public label: string,
      public kind: number,
    ) {}
  },
  CompletionItemKind: { Value: 1 },
  MarkdownString: class {
    constructor(public value: string) {}
  },
}));

jest.mock("../../src/workspace/catalog", () => ({
  getAllPropertyKeys: jest.fn(),
  getPropertyValue: jest.fn(),
}));

describe("MessageKeyCompletionProvider.provideCompletionItems", () => {
  const provider = new MessageKeyCompletionProvider();
  const properties = new Map([
    ["user.name", "User"],
    ["user.id", "ID"],
    ["admin.key", "Admin"],
    ["publicKey", "Public"],
    ["other.setting", ""],
  ]);

  beforeEach(() => {
    invalidatePropertyKeyIndex();
    jest
      .mocked(utils.getAllPropertyKeys)
      .mockReturnValue([...properties.keys()]);
    jest
      .mocked(utils.getPropertyValue)
      .mockImplementation((key) => properties.get(key));
  });

  function complete(text: string) {
    const document = {
      getText: () => text,
      lineAt: () => ({ text }),
      offsetAt: (position: Position) => position.character,
    } as unknown as TextDocument;
    return provider.provideCompletionItems(document, {
      line: 0,
      character: text.length,
    } as Position);
  }

  it.each([
    ['messageSource.getMessage("item\\"u', 'item"user', 'item\\"user'],
    ['messageSource.getMessage("err\\\\p', "err\\path", "err\\\\path"],
    ["messageSource.getMessage(\"user's.", "user's.name", "user's.name"],
    [
      "char ch = 'a'; messageSource.getMessage(\"user.",
      "user.name",
      "user.name",
    ],
  ])(
    "エスケープや引用符を含む入力でもキーの先頭から置換する（%s）",
    async (source, key, expected) => {
      jest.mocked(utils.getAllPropertyKeys).mockReturnValue([key]);
      expect(await complete(source)).toMatchObject([
        {
          insertText: expected,
          range: {
            start: {
              line: 0,
              character: source.indexOf('getMessage("') + 'getMessage("'.length,
            },
            end: { line: 0, character: source.length },
          },
        },
      ]);
    },
  );

  it.each([
    ['@NotBlank(message = "', "Form.java"],
    ['@javax.validation.constraints.Size(min = 1, message = "{user.', "Form.java"],
    ['@MyConstraint(message = "{user.', "Form.java"],
    ['@field:NotBlank(message = "{user.', "Form.kt"],
  ])("Bean Validation の初回入力で波括弧付きのキーを挿入する（%s）", async (prefix, file) => {
    const document = {
      uri: { fsPath: file },
      getText: () => prefix,
      lineAt: () => ({ text: prefix }),
      offsetAt: () => prefix.length,
    } as unknown as TextDocument;
    const items = await provider.provideCompletionItems(document, {
      line: 0,
      character: prefix.length,
    } as Position);
    expect(items?.[0]).toMatchObject({
      insertText: "{user.name}",
      label: "user.name - User",
    });
    expect(items?.length).toBe(prefix.endsWith('"') ? properties.size : 2);
  });

  it("通常の message 属性では制約メッセージの括弧を補わない", async () => {
    const items = await complete('@Log(message="user.na');
    expect(items?.map((item) => item.insertText)).toEqual(["user.name"]);
  });

  it("制約メッセージ以外の既存キーに波括弧を二重に付けない", async () => {
    jest
      .mocked(utils.getAllPropertyKeys)
      .mockReturnValue(["{log.event}", "log.event"]);
    const items = await complete('@Log(message="{log.');
    expect(items?.map((item) => item.insertText)).toEqual(["{log.event}"]);
  });

  it("波括弧内で空白を含むキーを絞り込める", async () => {
    jest.mocked(utils.getAllPropertyKeys).mockReturnValue(["user name", "user.id"]);
    expect(await complete('@NotBlank(message="{user n')).toMatchObject([
      { insertText: "{user name}" },
    ]);
  });

  it("Bean Validation の補完で入力済みの閉じ括弧を重複させない", async () => {
    const text = 'class Form { @NotBlank(message = "{user.na}") String name; }';
    const caret = text.indexOf("}");
    const document = {
      getText: () => text,
      lineAt: () => ({ text }),
      offsetAt: () => caret,
    } as unknown as TextDocument;
    const items = await provider.provideCompletionItems(document, {
      line: 0,
      character: caret,
    } as Position);
    expect(items).toHaveLength(1);
    const edit = items![0];
    const range = edit.range as import("vscode").Range;
    const result =
      text.slice(0, range.start.character) +
      edit.insertText +
      text.slice(range.end.character);
    expect(result).toBe(text.replace("{user.na}", "{user.name}"));
  });

  it.each([
    '@NotBlank(message = "Please enter {user.',
    '@Label(value = "{user.',
    'String s = "{user.',
  ])("Bean Validation の補完対象外（%s）", async (prefix) => {
    expect(await complete(prefix)).toBeUndefined();
  });

  it("キーの入力前は全候補を表示し、挿入するのはキーだけ", async () => {
    const items = await complete('log("user.name"); log("');
    expect(items).toMatchObject(
      Array.from(properties, ([key, value]) => ({
        label: `${key} - ${value}`,
        insertText: key,
        documentation: { value: `**${key}**\n\n${value}` },
      })),
    );
  });

  it("入力した文字列で大文字小文字を区別せずに絞り込む", async () => {
    const items = await complete('log("user.name"); log("Key');
    assert.deepStrictEqual(
      items?.map((item) => item.insertText),
      ["admin.key", "publicKey"],
    );
  });

  it("値が空のプロパティも補完できる", async () => {
    const items = await complete('messageSource.getMessage("other');
    expect(items).toMatchObject([
      {
        label: "other.setting - ",
        insertText: "other.setting",
        documentation: { value: "**other.setting**\n\n" },
      },
    ]);
  });

  it("定義がない場合、Spring の呼び出しでは空の候補を返す", async () => {
    jest.mocked(utils.getAllPropertyKeys).mockReturnValue([]);
    assert.deepStrictEqual(await complete('messageSource.getMessage("'), []);
  });

  it("メソッドとアノテーション属性の両方を同じ文書で推論する", async () => {
    const source =
      '@Label(value="user.name") class A { void run() { log("admin.key"); } } ';
    for (const input of [
      '@Label(value="user',
      'class B { void run() { log("user',
    ]) {
      const items = await complete(source + input);
      expect(items).toMatchObject([
        { insertText: "user.name", label: "user.name - User" },
        { insertText: "user.id", label: "user.id - ID" },
      ]);
    }
  });

  it.each([
    ['@pkg.Label(order=1, value="user.name")', '@Label(order=2, value="user'],
    ['@Label(value="user.name")', '@Label("user'],
    ['@Label("user.name")', '@Label(value="user'],
  ])(
    "メソッド呼び出しがなくても %s から %s の候補を推論する",
    async (known, input) => {
      const items = await complete(known + " class A {} " + input);
      expect(items).toMatchObject([
        { insertText: "user.name", label: "user.name - User" },
        { insertText: "user.id", label: "user.id - ID" },
      ]);
    },
  );

  it.each([
    'logger.log("user.name"); other.log("plain text"); other.log("user',
    '@Label("user.name") class A {} @Label(value="plain text") class B {} @Label("user',
    '@Label(value="user.name") class A {} @Label(="user',
    'class A { void run(OtherService messageSource) { messageSource.getMessage("user',
  ])("キーと判断できない位置には補完候補を出さない（%s）", async (input) => {
    expect(await complete(input)).toBeUndefined();
  });

  it("Spring の呼び出しでも引用符の入力前は補完しない", async () => {
    assert.strictEqual(await complete("messageSource.getMessage("), undefined);
  });

  it.each([
    ["log(", "引用符の入力前"],
    ['other("', "未認識の呼び出し"],
    ['log("user.name", "', "第2引数"],
    ['log("unknown"); log("', "未知のキーも受け取るメソッド"],
  ])("%s では候補を出さない（%s）", async (input) => {
    assert.strictEqual(await complete('log("user.name"); ' + input), undefined);
  });
});
