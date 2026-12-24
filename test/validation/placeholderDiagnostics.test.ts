import {
  getMessageValueForKey,
  getAllPropertyKeys,
  doc,
  collection,
  seen,
  setupPlaceholderDiagnostics,
} from "../mocks/placeholderDiagnostics";

import { strict as assert } from "assert";

import type { TextDocument } from "vscode";
import * as vscode from "vscode";
import { validatePlaceholders } from "../../src/validation/placeholderDiagnostics";

describe("validatePlaceholders", () => {
  let text: string;
  setupPlaceholderDiagnostics(() => text);

  it.each([
    "Total {0,number,integer}",
    "{0,date,short} {0,time,HH:mm}",
    "Amount {0, number, #,##0.00}",
    "'{1}' {0}",
    "It''s '{1}' and ''{0}''",
    "Count {0,choice,0#zero|1#one|1<{0,number} items}",
  ])(
    "MessageFormat の書式と引用符を解釈して引数を一つと数える（%s）",
    async (message) => {
      text = 'messageSource.getMessage("key", new Object[]{123}, locale)';
      getMessageValueForKey.mockResolvedValue(message);
      await validatePlaceholders(doc, collection);
      expect(seen).toEqual([[]]);
      text = 'messageSource.getMessage("key", null, locale)';
      await validatePlaceholders(doc, collection);
      expect(seen[1]).toMatchObject([
        { message: expect.stringContaining("Placeholder count (1)") },
      ]);
    },
  );

  it("単一引用符で囲んだ書式はリテラルとして扱い、二重の引用符の間は引数として数える", async () => {
    text = 'messageSource.getMessage("key", null, locale)';
    getMessageValueForKey.mockResolvedValueOnce("'{0,number}'");
    await validatePlaceholders(doc, collection);
    expect(seen[0]).toEqual([]);
    getMessageValueForKey.mockResolvedValueOnce("''{0,number}''");
    await validatePlaceholders(doc, collection);
    expect(seen[1]).toHaveLength(1);
  });

  it.each([
    "Amount {0,number,",
    "Unknown {0,other}",
    "Value {0,choice,0#zero|1#{1}",
  ])(
    "未完成または未対応の書式で引数不一致を断定しない（%s）",
    async (message) => {
      text = 'messageSource.getMessage("key", new Object[]{a,b,c}, locale)';
      getMessageValueForKey.mockResolvedValue(message);
      await validatePlaceholders(doc, collection);
      expect(seen[0]).toEqual([]);
    },
  );

  it("does nothing when languageId isn't java", async () => {
    (doc as any).languageId = "xml";
    text = `foo("k",{0})`;

    await validatePlaceholders(doc, collection);
    assert.deepStrictEqual(seen, []);
  });

  it("reports error when arg count mismatches placeholder count", async () => {
    text = `foo("key", x)`;
    getMessageValueForKey.mockResolvedValue("Hello {0}, bye {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    const diag = seen[0][0];
    const expectedOffset = text.indexOf("key");
    assert.strictEqual(diag.range.start.character, expectedOffset);
    assert.strictEqual(
      diag.message,
      "⚠️ Placeholder count (2) doesn’t match provided argument count (1).",
    );
    assert.strictEqual(diag.severity, vscode.DiagnosticSeverity.Error);
  });

  it("no diagnostic when arg count matches placeholder count", async () => {
    text = `foo("key", a, b)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("メソッド名の直後に括弧があり引数が足りていれば診断しない", async () => {
    text = 'log("MSG", "A")';
    getMessageValueForKey.mockResolvedValue("Hi {0}");

    await validatePlaceholders(doc, collection);

    expect(getMessageValueForKey).toHaveBeenCalledWith("MSG");
    assert.deepStrictEqual(seen, [[]]);
  });

  it("メソッド名と括弧の間に空白があっても引数不足を検出する", async () => {
    text = 'log ("MSG", "A")';
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    expect(seen[0]).toHaveLength(1);
    expect(seen[0][0].message).toContain("Placeholder count (2)");
  });

  it("先頭引数が文字列リテラルでない呼び出しはスキップすること", async () => {
    text = `MessageFormat.format(msgTemplate, a, b)`;
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    assert.deepStrictEqual(seen, [[]]);
    expect(getMessageValueForKey).not.toHaveBeenCalled();
  });

  it("locale だけを補助引数に取るキー取得呼び出しはスキップすること", async () => {
    text = `LabelUtils.getLabel("MSG", localeContext.getLocale())`;
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("独自の2引数の getMessage と要素数が不明な配列を空配列と混同しない", async () => {
    text = [
      'messageSource.getMessage("MSG", locale);',
      'messageSource.getMessage("UNKNOWN_SIZE", values, locale);',
      'messageSource.getMessage("EMPTY", null, locale);',
    ].join(" ");
    getMessageValueForKey.mockResolvedValue("Hello {0}");

    await validatePlaceholders(doc, collection);

    expect(seen[0]).toHaveLength(1);
    expect(seen[0][0].range.start.character).toBe(text.indexOf("EMPTY"));
    expect(seen[0][0].message).toContain("provided argument count (0)");
  });

  it("末尾の locale 引数はプレースホルダー引数として数えないこと", async () => {
    text = `messageSource.getMessage("MSG", new Object[] { "A", "B" }, Locale.JAPAN)`;
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it.each(["values", "buildValues(user)"])(
    "Spring の配列長が不明な %s は引数不足とせず、同じ文書の空配列だけを診断する",
    async (argument) => {
      text = [
        `messageSource.getMessage("UNKNOWN_SIZE", ${argument}, "Default", locale);`,
        'messageSource.getMessage("EMPTY", new Object[] {}, locale);',
      ].join(" ");
      getMessageValueForKey.mockResolvedValue("Hello {0} {1}");

      await validatePlaceholders(doc, collection);

      expect(getMessageValueForKey).toHaveBeenCalledWith("UNKNOWN_SIZE");
      assert.strictEqual(seen[0].length, 1);
      assert.strictEqual(
        seen[0][0].range.start.character,
        text.indexOf("EMPTY"),
      );
      expect(seen[0][0].message).toMatch(
        /Placeholder count \(2\).*argument count \(0\)/,
      );
    },
  );

  it("getMessage(..., null, locale) で診断されないこと", async () => {
    text = `messageSource.getMessage("email.verification.subject", null, locale)`;
    getMessageValueForKey.mockResolvedValue("Email verification");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("getMessage(..., (Object[]) null, locale) で診断されないこと", async () => {
    text =
      'messageSource.getMessage("email.verification.subject", (Object[]) null, locale)';
    getMessageValueForKey.mockResolvedValue("Email verification");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("同名メソッドの呼び出しが複数あっても引数不足の箇所だけを診断すること", async () => {
    text = 'log("MSG", a, b); foo.log("MSG", a);';
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    expect(getMessageValueForKey).toHaveBeenCalledTimes(2);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].range.start.character).toBe(text.lastIndexOf("MSG"));
    expect(seen[0][0].message).toMatch(/Placeholder count.*argument count/);
  });

  it("Spring のメッセージを検索しても値が未定義なら引数診断を行わない", async () => {
    text = 'messageSource.getMessage("MISSING", new Object[] { user }, locale)';
    getAllPropertyKeys.mockReturnValue([]);
    getMessageValueForKey.mockResolvedValue(undefined);

    await validatePlaceholders(doc, collection);

    expect(getMessageValueForKey).toHaveBeenCalledWith("MISSING");
    assert.deepStrictEqual(seen, [[]]);
  });

  it.each(["Service.java", "Page.kt"])(
    "読込済みの定義が空なら %s のキーを再検索せず以前の引数診断を消す",
    async (name) => {
      text = 'messageSource.getMessage("MISSING", null, locale)';
      const source = { ...doc, uri: { fsPath: name } } as TextDocument;
      await validatePlaceholders(source, collection, {
        text,
        keys: new Set(),
        targets: new Set(["messageSource.getMessage"]),
      });
      expect(getMessageValueForKey).not.toHaveBeenCalled();
      expect(seen).toEqual([[]]);
    },
  );

  it("値が空のメッセージは引数診断を行わない", async () => {
    text = `foo("key")`;
    getMessageValueForKey.mockResolvedValue("");

    await validatePlaceholders(doc, collection);
    assert.deepStrictEqual(seen, [[]]);
  });

  it("handles varargs when no array literal present", async () => {
    text = `foo("key", arg1, arg2)`;
    getMessageValueForKey.mockResolvedValue("value{0}{1}");

    await validatePlaceholders(doc, collection);
    assert.deepStrictEqual(seen, [[]]);
  });

  it("reports error when varargs count mismatch", async () => {
    text = `foo("key", a1, a2)`;
    getMessageValueForKey.mockResolvedValue("v{0}{1}{2}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    assert.ok(seen[0][0].message.includes("provided argument count"));
  });

  it("counts elements inside array literal", async () => {
    text = `foo("key", new String[] { x, y, z })`;
    getMessageValueForKey.mockResolvedValue("m{0}{1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    assert.ok(seen[0][0].message.includes("argument count (3)"));
  });

  it("プレースホルダーなし・引数なしの場合は診断されないこと", async () => {
    text = `log("MSG")`;
    getMessageValueForKey.mockResolvedValue("Hello");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("プレースホルダーなし + 単一例外引数 e は診断されないこと", async () => {
    text = `log("MSG", e)`;
    getMessageValueForKey.mockResolvedValue("Hello");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("プレースホルダーなし + 単一通常引数は診断されること", async () => {
    text = `log("MSG", arg1)`;
    getMessageValueForKey.mockResolvedValue("Hello");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count|argument count/);
  });

  it("日本語の識別子を例外扱いせず、余分な引数として診断すること", async () => {
    text = 'log("MSG", 顧客名)';
    getMessageValueForKey.mockResolvedValue("Hello");

    await validatePlaceholders(doc, collection);

    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(
      /Placeholder count \(0\).*argument count \(1\)/,
    );
  });

  it("プレースホルダーなし + 単一例外引数 exceptionObj は診断されないこと", async () => {
    text = `log("MSG", exceptionObj)`;
    getMessageValueForKey.mockResolvedValue("Hello");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("プレースホルダー1個・引数1個で一致する場合は診断されないこと", async () => {
    text = `log("MSG", new Object[] { "A" })`;
    getMessageValueForKey.mockResolvedValue("Hi {0}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("プレースホルダー2個・引数1個で不足している場合はエラーになること", async () => {
    text = `log("MSG", new Object[] { "A" })`;
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count|argument count/);
  });

  it("プレースホルダーなし・引数1個で過剰な場合はエラーになること", async () => {
    text = `log("MSG", new Object[] { "A" })`;
    getMessageValueForKey.mockResolvedValue("Hi");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count|argument count/);
  });

  it("プレースホルダー2個・引数2個で一致する場合は診断されないこと", async () => {
    text = `log("MSG", new Object[] { "A", "B" })`;
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("varargs形式で引数数が一致する場合は診断されないこと", async () => {
    text = `log("MSG", "A", "B")`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("varargs形式で末尾が通常識別子でも例外扱いせず診断されないこと", async () => {
    text = `log("MSG", customerId, orderId, status)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}, C {2}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });
});
