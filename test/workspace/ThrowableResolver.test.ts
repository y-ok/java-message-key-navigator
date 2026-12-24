import {
  executeCommand,
  openTextDocument,
  getMessageValueForKey,
  makeLocationLink,
  makeLocation,
  doc,
  collection,
  seen,
  setupPlaceholderDiagnostics,
} from "../mocks/placeholderDiagnostics";

import { strict as assert } from "assert";

import * as vscode from "vscode";
import { validatePlaceholders } from "../../src/validation/placeholderDiagnostics";

describe("validatePlaceholders", () => {
  let text: string;
  setupPlaceholderDiagnostics(() => text);

  it("varargs形式で余剰末尾引数が Throwable 型なら診断されないこと", async () => {
    text = `log("MSG", customerId, orderId, ex)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    executeCommand.mockResolvedValue([
      makeLocationLink("/fake/MyThrowable.java", 0, 13),
    ]);
    openTextDocument.mockResolvedValue({
      uri: {
        fsPath: "/fake/MyThrowable.java",
        toString: () => "/fake/MyThrowable.java",
      },
      lineCount: 1,
      lineAt: () => ({ text: "class MyThrowable extends RuntimeException {" }),
    });

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("同じ引数の型は検証ごとに一度だけ調べ、次の検証で型の変更を反映する", async () => {
    text =
      'class A { void f(Failure ex) { log("MSG1", a, b, ex); log("MSG2", c, d, ex); } }';
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");
    await validatePlaceholders(doc, collection);
    expect(seen).toEqual([[]]);
    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(openTextDocument).toHaveBeenCalledTimes(1);

    openTextDocument.mockResolvedValue({
      lineCount: 1,
      lineAt: () => ({ text: "class Failure {}" }),
    });
    await validatePlaceholders(doc, collection);
    expect(executeCommand).toHaveBeenCalledTimes(2);
    expect(openTextDocument).toHaveBeenCalledTimes(2);
    expect(seen[1].map((d) => d.range.start.character)).toEqual([
      text.indexOf("MSG1"),
      text.indexOf("MSG2"),
    ]);
  });

  it("同名のフィールド、ローカル変数、別メソッドの引数を混同しない", async () => {
    text = [
      "class A { Failure cause;",
      'void f() { log("MSG1", a, b, cause);',
      'String cause = "ok"; log("MSG2", a, b, cause); }',
      'void g(Failure cause) { log("MSG", a, b, cause); } }',
    ].join("\n");
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");
    const failure = makeLocationLink("/fake/Failure.java");
    executeCommand
      .mockResolvedValueOnce([failure])
      .mockResolvedValueOnce([makeLocation("/fake/Status.java")])
      .mockResolvedValueOnce([failure]);
    openTextDocument.mockImplementation(async (uri) => ({
      uri,
      lineCount: 1,
      lineAt: () => ({
        text:
          uri.fsPath === "/fake/Status.java"
            ? "class Status {}"
            : "class Failure extends Exception {}",
      }),
    }));
    await validatePlaceholders(doc, collection);
    expect(executeCommand).toHaveBeenCalledTimes(3);
    expect(openTextDocument).toHaveBeenCalledTimes(2);
    expect(seen[0].map((d) => d.range.start.character)).toEqual([
      text.indexOf("MSG2"),
    ]);
  });

  it("別々の引数が同じ型を指すときは基底型の検索と定義の読み込みを共有する", async () => {
    text =
      'class A { void f(Failure left, Failure right) { log("MSG", a, b, left); log("MSG", a, b, right); } }';
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");
    executeCommand
      .mockResolvedValueOnce([makeLocationLink("/fake/Failure.java")])
      .mockResolvedValueOnce([makeLocation("/fake/Base.java")])
      .mockResolvedValueOnce([makeLocation("/fake/Failure.java")]);
    openTextDocument.mockImplementation(async (uri) => ({
      uri,
      lineCount: 1,
      lineAt: () => ({
        text:
          uri.fsPath === "/fake/Failure.java"
            ? "class Failure extends Base {}"
            : "class Base extends Exception {}",
      }),
    }));
    await validatePlaceholders(doc, collection);
    expect(seen).toEqual([[]]);
    expect(executeCommand).toHaveBeenCalledTimes(3);
    expect(openTextDocument.mock.calls.map(([uri]) => uri.fsPath)).toEqual([
      "/fake/Failure.java",
      "/fake/Base.java",
    ]);
  });

  it("同じ変数でも型検索や定義の読み込みが失敗したら次の呼び出しで再試行する", async () => {
    text =
      'class A { void f(Exception ex) { log("MSG1", a, b, ex); log("MSG2", a, b, ex); log("MSG", a, b, ex); } }';
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");
    executeCommand.mockRejectedValueOnce(new Error("Provider starting"));
    openTextDocument.mockRejectedValueOnce(new Error("Loading source"));
    await validatePlaceholders(doc, collection);
    expect(seen[0].map((d) => d.range.start.character)).toEqual([
      text.indexOf("MSG1"),
      text.indexOf("MSG2"),
    ]);
    expect(executeCommand).toHaveBeenCalledTimes(2);
    expect(openTextDocument).toHaveBeenCalledTimes(2);
  });

  it("型定義が同じ位置を参照し続けても再帰を終了して余分な引数を診断すること", async () => {
    text = `log("MSG", customerId, orderId, status)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    executeCommand.mockResolvedValue([
      makeLocationLink("/fake/Status.java", 0, 13),
    ]);
    openTextDocument.mockResolvedValue({
      uri: { fsPath: "/fake/Status.java", toString: () => "/fake/Status.java" },
      lineCount: 1,
      lineAt: () => ({ text: "class Status extends BaseStatus {" }),
    });

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count|argument count/);
  });

  it("型解決不能時は安全側で余剰末尾引数を診断すること", async () => {
    text = `log("MSG", customerId, orderId, ex)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    executeCommand.mockResolvedValue(undefined);
    openTextDocument.mockResolvedValue(undefined);

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count|argument count/);
  });

  it("MSG=A {0}, B {1} で末尾 ex の型解決が失敗した場合は不一致 Error になること", async () => {
    text = `log("MSG", customerId, orderId, ex)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    executeCommand.mockRejectedValue(new Error("type lookup failed"));

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    assert.strictEqual(
      seen[0][0].message,
      "⚠️ Placeholder count (2) doesn’t match provided argument count (3).",
    );
    assert.strictEqual(seen[0][0].severity, vscode.DiagnosticSeverity.Error);
  });

  it("選択範囲が省略された型定義リンクは targetRange で例外型を解決する", async () => {
    text = 'log("MSG", customerId, orderId, ex)';
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");
    const { targetUri, targetRange } = makeLocationLink("/fake/Failure.java");
    executeCommand.mockResolvedValue([{ targetUri, targetRange }]);
    openTextDocument.mockResolvedValue({
      uri: targetUri,
      lineCount: 1,
      lineAt: () => ({ text: "class Failure extends RuntimeException {}" }),
    });

    await validatePlaceholders(doc, collection);
    expect(openTextDocument).toHaveBeenCalledWith(targetUri);
    assert.deepStrictEqual(seen, [[]]);
  });

  it("型定義ファイルを開けない場合は安全側で診断すること", async () => {
    text = `log("MSG", customerId, orderId, ex)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    executeCommand.mockResolvedValue([makeLocationLink("/fake/Missing.java")]);
    openTextDocument.mockRejectedValue(new Error("open failed"));

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
  });

  it("型定義ファイルに class/record 宣言がない場合は安全側で診断すること", async () => {
    text = `log("MSG", customerId, orderId, ex)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    executeCommand.mockResolvedValue([makeLocationLink("/fake/NoDecl.java")]);
    openTextDocument.mockResolvedValue({
      uri: { fsPath: "/fake/NoDecl.java", toString: () => "/fake/NoDecl.java" },
      lineCount: 1,
      lineAt: () => ({ text: "/* no declaration */" }),
    });

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
  });

  it("型名自体が RuntimeException の場合は診断されないこと", async () => {
    text = `log("MSG", customerId, orderId, ex)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    executeCommand.mockResolvedValue([
      makeLocation("/fake/RuntimeException.java"),
    ]);
    openTextDocument.mockResolvedValue({
      uri: {
        fsPath: "/fake/RuntimeException.java",
        toString: () => "/fake/RuntimeException.java",
      },
      lineCount: 1,
      lineAt: () => ({ text: "class RuntimeException {" }),
    });

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it.each([
    ["PlainType", "class PlainType {}"],
    ["String", "public final class String implements java.io.Serializable {"],
  ])(
    "末尾の余分な引数が %s 型なら例外扱いせず診断する",
    async (name, declaration) => {
      text = `log("MSG", customerId, orderId, ex)`;
      getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

      const location = makeLocationLink(
        "/fake/" + name + ".java",
        0,
        declaration.indexOf(name),
      );
      executeCommand.mockResolvedValue([location]);
      openTextDocument.mockResolvedValue({
        uri: location.targetUri,
        lineCount: 1,
        lineAt: () => ({ text: declaration }),
      });

      await validatePlaceholders(doc, collection);
      expect(openTextDocument).toHaveBeenCalledWith(location.targetUri);
      expect(seen[0]).toMatchObject([
        {
          severity: vscode.DiagnosticSeverity.Error,
          message: expect.stringMatching(
            /Placeholder count \(2\).*argument count \(3\)/,
          ),
        },
      ]);
    },
  );

  it("基底型の型解決コマンドが失敗した場合は安全側で診断すること", async () => {
    text = `log("MSG", customerId, orderId, ex)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    executeCommand.mockImplementation(async (_command: string, uri: any) => {
      if (uri?.fsPath === "/fake/Doc.java") {
        return [makeLocationLink("/fake/CustomThrowable.java")];
      }
      throw new Error("base lookup failed");
    });
    openTextDocument.mockResolvedValue({
      uri: {
        fsPath: "/fake/CustomThrowable.java",
        toString: () => "/fake/CustomThrowable.java",
      },
      lineCount: 1,
      lineAt: () => ({ text: "class CustomThrowable extends BaseThrowable {" }),
    });

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
  });

  it("基底型の型解決結果が undefined の場合は安全側で診断すること", async () => {
    text = `log("MSG", customerId, orderId, ex)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    executeCommand.mockImplementation(async (_command: string, uri: any) => {
      if (uri?.fsPath === "/fake/Doc.java") {
        return [makeLocationLink("/fake/CustomThrowable.java")];
      }
      return undefined;
    });
    openTextDocument.mockResolvedValue({
      uri: {
        fsPath: "/fake/CustomThrowable.java",
        toString: () => "/fake/CustomThrowable.java",
      },
      lineCount: 1,
      lineAt: () => ({ text: "class CustomThrowable extends BaseThrowable {" }),
    });

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
  });

  it("基底型を再帰的にたどって RuntimeException に到達した場合は診断されないこと", async () => {
    text = `log("MSG", customerId, orderId, ex)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    executeCommand.mockImplementation(async (_command: string, uri: any) => {
      if (uri?.fsPath === "/fake/Doc.java") {
        return [makeLocationLink("/fake/CustomThrowable.java")];
      }
      if (uri?.fsPath === "/fake/CustomThrowable.java") {
        return [makeLocation("/fake/BaseThrowable.java")];
      }
      return [];
    });
    openTextDocument.mockImplementation(async (uri: any) => {
      if (uri?.fsPath === "/fake/CustomThrowable.java") {
        return {
          uri,
          lineCount: 1,
          lineAt: () => ({
            text: "class CustomThrowable extends BaseThrowable {",
          }),
        };
      }
      return {
        uri,
        lineCount: 1,
        lineAt: () => ({
          text: "class BaseThrowable extends RuntimeException {",
        }),
      };
    });

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("基底型解決が深すぎる場合は安全側で診断すること", async () => {
    text = `log("MSG", customerId, orderId, ex)`;
    getMessageValueForKey.mockResolvedValue("A {0}, B {1}");

    executeCommand.mockImplementation(async (_command: string, uri: any) => {
      const current = uri?.fsPath ?? "/fake/Doc.java";
      if (current === "/fake/Doc.java") {
        return [makeLocationLink("/fake/Type0.java")];
      }
      const match = current.match(/Type(\d+)\.java$/);
      if (!match) {
        return [];
      }
      const idx = Number(match[1]);
      return [makeLocationLink(`/fake/Type${idx + 1}.java`)];
    });
    openTextDocument.mockImplementation(async (uri: any) => {
      const current = uri?.fsPath ?? "/fake/Type0.java";
      const match = current.match(/Type(\d+)\.java$/);
      const idx = match ? Number(match[1]) : 0;
      return {
        uri,
        lineCount: 1,
        lineAt: () => ({ text: `class Type${idx} extends Type${idx + 1} {` }),
      };
    });

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
  });
});
