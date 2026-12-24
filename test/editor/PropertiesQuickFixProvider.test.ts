import { strict as assert } from "assert";

const appendLineSpy = jest.fn();
jest.mock("../../src/workspace/outputChannel", () => ({
  __esModule: true,
  outputChannel: {
    appendLine: appendLineSpy,
    clear: jest.fn(),
  },
}));

jest.mock("vscode", () => {
  return {
    __esModule: true,
    CodeActionKind: { QuickFix: "quickfix" },
    CodeAction: class {
      title: string;
      kind: string;
      command: any;
      diagnostics: any;
      constructor(title: string, kind: string) {
        this.title = title;
        this.kind = kind;
      }
    },
    Uri: {
      file: (fsPath: string) => ({ fsPath }),
    },
  };
});

import * as vscode from "vscode";
import { PropertiesQuickFixProvider } from "../../src/editor/PropertiesQuickFixProvider";

describe("PropertiesQuickFixProvider.provideCodeActions", () => {
  let provider: PropertiesQuickFixProvider;
  let doc: any;
  let range: any;
  let context: any;

  beforeEach(() => {
    jest.clearAllMocks();
    provider = new PropertiesQuickFixProvider();
    doc = { getText: (_r: any) => `"theKey"` };
    range = {};
  });

  it.each([
    ['"\\u007buser.name\\u007d"', "\\u007buser.name\\u007d"],
    ['"{" + "user.name" + "}"', '"{" + "user.name" + "}"'],
    ["REQUIRED", "REQUIRED"],
  ])(
    "制約メッセージの %s から追加するキーに波括弧や式を含めない",
    async (expr, token) => {
      const source =
        'class Form { static final String REQUIRED = "{user.name}"; @NotNull(message=' +
        expr +
        ") String name; }";
      const start = source.lastIndexOf(token);
      const warning = {
        code: "undefinedMessageKey",
        message: "🚨 Undefined message key: 'user.name'",
        range: { start, intersection: () => range },
      };
      doc = {
        uri: { fsPath: "Form.java" },
        getText: (r: unknown) => (r ? token : source),
        offsetAt: (offset: number) => offset,
      };
      const actions = await provider.provideCodeActions(doc, range, {
        diagnostics: [warning],
      } as any);
      expect(actions[0].command?.arguments).toEqual(["user.name"]);
    },
  );

  it("別ファイルの制約メッセージ定数から定数名でなく解決したキーを追加する", async () => {
    const { projectFlow } = await import("../../src/analysis/ProjectFlow");
    projectFlow.update(
      "Keys.java",
      'package demo; interface Keys { String MSG="{user.id}"; }',
    );
    try {
      const source =
        "package demo; class Form { @NotNull(message=Keys.MSG) String id; }";
      const start = source.indexOf("Keys.MSG");
      const warning = {
        code: "undefinedMessageKey",
        message: "🚨 Undefined message key: 'user.id'",
        range: { start, intersection: () => range },
      };
      doc = {
        uri: { fsPath: "Form.java" },
        getText: (r: unknown) => (r ? "Keys.MSG" : source),
        offsetAt: (offset: number) => offset,
      };
      const actions = await provider.provideCodeActions(doc, range, {
        diagnostics: [warning],
      } as any);
      expect(actions[0].command?.arguments).toEqual(["user.id"]);
    } finally {
      projectFlow.reset();
    }
  });

  it("Bean Validation の Kotlin 定数から波括弧を除いたキーを追加する", async () => {
    const source = [
      'const val NAME_KEY = "{user.name.required}"',
      "data class Form(@field:NotBlank(message = NAME_KEY) val name: String)",
    ].join("\n");
    doc = {
      uri: { fsPath: "Form.kt" },
      getText: () => source,
      offsetAt: () => source.lastIndexOf("NAME_KEY"),
    };
    context = {
      diagnostics: [
        {
          code: "undefinedMessageKey",
          range: { intersection: () => range },
        },
      ],
    };
    const actions = await provider.provideCodeActions(doc, range, context);
    expect(actions[0].command?.arguments).toEqual(["user.name.required"]);
  });

  it("Kotlin で定数名を使っても定数の値を追加対象にする", async () => {
    const source =
      'const val NOT_FOUND = "errors.missing"\nfun run() = messageSource.getMessage(NOT_FOUND, null, locale)';
    doc = {
      uri: { fsPath: "App.kt" },
      getText: () => source,
      offsetAt: () => source.lastIndexOf("NOT_FOUND"),
    };
    context = {
      diagnostics: [
        {
          code: "undefinedMessageKey",
          message: "🚨 Undefined message key: 'errors.missing'",
          range: { intersection: () => range },
        },
      ],
    };
    const actions = await provider.provideCodeActions(doc, range, context);
    expect(actions[0].command?.arguments).toEqual(["errors.missing"]);
  });

  it("returns empty when no diagnostics", async () => {
    context = { diagnostics: [] };
    const actions = await provider.provideCodeActions(doc, range, context);
    assert.deepStrictEqual(actions, []);
    assert.strictEqual(appendLineSpy.mock.calls.length, 0);
  });

  it("returns empty when diagnostic.code is not undefinedMessageKey", async () => {
    const diag = {
      code: "otherCode",
      range: { intersection: (_: any) => ({}) },
    };
    context = { diagnostics: [diag] };
    const actions = await provider.provideCodeActions(doc, range, context);
    assert.deepStrictEqual(actions, []);
    assert.strictEqual(appendLineSpy.mock.calls.length, 0);
  });

  it("returns one QuickFix action for undefinedMessageKey", async () => {
    const key = "fooBar";
    doc = { getText: (_: any) => `"${key}"` } as any;
    const diag = {
      code: "undefinedMessageKey",
      range: { intersection: (_: any) => ({}) },
    };
    context = { diagnostics: [diag] } as any;

    const actions = await provider.provideCodeActions(doc, range, context);
    assert.strictEqual(actions.length, 1, "Expected one action");

    const expectedTitle = `💾 Add "${key}" to properties file`;
    expect(appendLineSpy).toHaveBeenNthCalledWith(
      1,
      `🔍 Undefined key: ${key}`,
    );
    expect(appendLineSpy).toHaveBeenNthCalledWith(
      2,
      `✅ Quick fix added: ${expectedTitle}`,
    );

    const action = actions[0];
    assert.strictEqual(action.title, expectedTitle);
    assert.strictEqual(action.kind, vscode.CodeActionKind.QuickFix);
    assert.ok(action.command, "Expected action.command to be defined");

    const cmd = action.command!;
    assert.strictEqual(
      cmd.command,
      "java-message-key-navigator.addPropertyKey",
    );
    assert.strictEqual(cmd.title, expectedTitle);
    assert.deepStrictEqual(cmd.arguments, [key]);
    assert.deepStrictEqual(action.diagnostics, [diag]);
  });

  it("returns empty when intersection returns undefined", async () => {
    const diag = {
      code: "undefinedMessageKey",
      range: { intersection: (_: any) => undefined },
    };
    context = { diagnostics: [diag] };
    const actions = await provider.provideCodeActions(doc, range, context);
    assert.deepStrictEqual(actions, []);
    assert.strictEqual(appendLineSpy.mock.calls.length, 0);
  });
  describe("同じアノテーションに複数の未定義キーがある場合", () => {
    const source = '@LogStartEnd(start = "PLF2062", end = "PLF2065")';
    const selection = (start: number, end = start) => ({ start, end });
    const warning = (key: string) => {
      const start = source.indexOf(key);
      const end = start + key.length;
      return {
        code: "undefinedMessageKey",
        message: "🚨 Undefined message key: '" + key + "'",
        range: {
          start,
          end,
          intersection: (other: { start: number; end: number }) =>
            other.start <= end && other.end >= start ? other : undefined,
        },
      };
    };
    beforeEach(() => {
      doc = {
        getText: (r: { start: number; end: number }) =>
          source.slice(r.start, r.end),
      };
      context = { diagnostics: [warning("PLF2062"), warning("PLF2065")] };
    });

    it.each(["PLF2062", "PLF2065"])(
      "文字を選択せずカーソルを置いても %s だけを追加する",
      async (key) => {
        range = selection(source.indexOf(key) + 2);
        const actions = await provider.provideCodeActions(doc, range, context);
        expect(actions).toHaveLength(1);
        expect(actions[0].command?.arguments).toEqual([key]);
        expect(actions[0].title).toBe(
          '💾 Add "' + key + '" to properties file',
        );
      },
    );

    it("行全体を選択したときはキーごとに独立した修正を提示する", async () => {
      range = selection(0, source.length);
      const actions = await provider.provideCodeActions(doc, range, context);
      expect(actions.map((action) => action.command?.arguments)).toEqual([
        ["PLF2062"],
        ["PLF2065"],
      ]);
      expect(actions.map((action) => action.diagnostics)).toEqual(
        context.diagnostics.map((d: unknown) => [d]),
      );
    });

    it("同じキーの警告はまとめ、削除済みのキーは追加しない", async () => {
      context.diagnostics = [
        warning("PLF2062"),
        warning("PLF2062"),
        warning("PLF2065"),
      ];
      doc = {
        getText: (r: { start: number }) =>
          r.start === source.indexOf("PLF2062") ? "PLF2062" : "",
      };
      const actions = await provider.provideCodeActions(
        doc,
        selection(0, source.length) as any,
        context,
      );
      expect(actions).toHaveLength(1);
      expect(actions[0].diagnostics).toEqual(context.diagnostics.slice(0, 2));
    });

    it("Java のエスケープを復元し、キーに含まれるアポストロフィを維持する", async () => {
      doc = { getText: () => "order\\u002ecustomer's" };
      range = selection(source.indexOf("PLF2062"));
      const actions = await provider.provideCodeActions(doc, range, context);
      expect(actions[0].command?.arguments).toEqual(["order.customer's"]);
    });
  });
});
