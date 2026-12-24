import {
  getMessageValueForKey,
  doc,
  collection,
  seen,
  setupPlaceholderDiagnostics,
} from "../../mocks/placeholderDiagnostics";

import { strict as assert } from "assert";

import { validatePlaceholders } from "../../../src/validation/placeholderDiagnostics";

describe("validatePlaceholders", () => {
  let text: string;
  setupPlaceholderDiagnostics(() => text);

  it("ヘルパーの引数の数がプレースホルダー数と一致する場合は診断しないこと", async () => {
    text = `log("MSG", buildArgs(requestUri))`;
    getMessageValueForKey.mockResolvedValue("Hi {0}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("ヘルパーの引数が不足する場合はエラーになること", async () => {
    text = `log("MSG", buildArgs(requestUri))`;
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count.*argument count/);
  });

  it("Object[] を返すヘルパーを varargs に渡した場合は診断されないこと", async () => {
    text = `
      infrastructureLogger.log("PLF1031", buildOperatorArgs(requestUri));

      private Object[] buildOperatorArgs(String requestUri) {
          return new Object[] { requestUri, DbUserType.OPERATOR.name() };
      }
    `;
    getMessageValueForKey.mockResolvedValue(
      "Context type [{1}] was set. (URI = [{0}])",
    );

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("ヘルパーメソッド引数なし + 呼び出し引数なし（Object[]返却）は診断されないこと", async () => {
    text = `
      infrastructureLogger.log("PLF1031", buildOperatorArgs());

      private Object[] buildOperatorArgs() {
          return new Object[] { requestUri, DbUserType.OPERATOR.name() };
      }
    `;
    getMessageValueForKey.mockResolvedValue(
      "Context type [{1}] was set. (URI = [{0}])",
    );

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("ヘルパーメソッド引数なし + 呼び出し引数ありは不一致診断になること", async () => {
    text = `
      infrastructureLogger.log("PLF1031", buildOperatorArgs(requestUri));

      private Object[] buildOperatorArgs() {
          return new Object[] { requestUri, DbUserType.OPERATOR.name() };
      }
    `;
    getMessageValueForKey.mockResolvedValue(
      "Context type [{1}] was set. (URI = [{0}])",
    );

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count.*argument count/);
  });

  it("ヘルパーメソッド引数あり + 呼び出し引数なしは不一致診断になること", async () => {
    text = `
      infrastructureLogger.log("PLF1031", buildOperatorArgs());

      private Object[] buildOperatorArgs(String requestUri) {
          return new Object[] { requestUri, DbUserType.OPERATOR.name() };
      }
    `;
    getMessageValueForKey.mockResolvedValue(
      "Context type [{1}] was set. (URI = [{0}])",
    );

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count.*argument count/);
  });

  it("同名ヘルパーが非配列戻り値のみの場合は配列推論せず不一致診断になること", async () => {
    text = `
      infrastructureLogger.log("PLF1031", buildOperatorArgs(requestUri));

      private String buildOperatorArgs(String requestUri) {
          return requestUri;
      }
    `;
    getMessageValueForKey.mockResolvedValue(
      "Context type [{1}] was set. (URI = [{0}])",
    );

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count.*argument count/);
  });

  it("複雑な Object[] return（コメント・引用符・ジェネリクス・匿名クラス）でも要素数推論できること", async () => {
    text = `
      infrastructureLogger.log("PLF1031", buildOperatorArgs(mapArg, marker, textArg));

      private Object[] buildOperatorArgs(
          java.util.Map<String, java.util.List<Integer>> mapArg,
          char marker,
          String textArg
      ) {
          return new Object[] {
              mapArg.get("k"), // line comment
              /* block comment */ 'x',
              "a\\\"b",
              arr[0],
              helper(one, two),
              new Object() { public String toString() { return "v"; } }
          };
      }
    `;
    getMessageValueForKey.mockResolvedValue("A{0}B{1}C{2}D{3}E{4}F{5}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("Object[] 戻り値でも return が new でない場合は配列推論せず不一致診断になること", async () => {
    text = `
      infrastructureLogger.log("PLF1031", buildOperatorArgs(requestUri));

      private Object[] buildOperatorArgs(String requestUri) {
          Object[] arr = new Object[] { requestUri, opType };
          return arr;
      }
    `;
    getMessageValueForKey.mockResolvedValue(
      "Context type [{1}] was set. (URI = [{0}])",
    );

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count.*argument count/);
  });

  it("new Object[2] のような配列生成式は初期化子推論せず不一致診断になること", async () => {
    text = `
      infrastructureLogger.log("PLF1031", buildOperatorArgs(requestUri));

      private Object[] buildOperatorArgs(String requestUri) {
          return new Object[2];
      }
    `;
    getMessageValueForKey.mockResolvedValue(
      "Context type [{1}] was set. (URI = [{0}])",
    );

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count.*argument count/);
  });

  it("修飾付き呼び出し（Utils.buildArgs）も引数数推論で扱えること", async () => {
    text = `log("MSG", Utils.buildArgs(a, b))`;
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("未登録メソッド相当でも引数数推論で検証されること", async () => {
    text = `log("MSG", someOtherMethod(x))`;
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count.*argument count/);
  });

  it("buildArgs(x) は単一引数として一致すること", async () => {
    text = `log("MSG", buildArgs(x))`;
    getMessageValueForKey.mockResolvedValue("Hi {0}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("複数引数の helper 呼び出しを正しく検証できること", async () => {
    text = `log("MSG", createLogParams(a, b))`;
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("this.buildArgs() のような this 修飾付き呼び出しを扱えること", async () => {
    text = `log("MSG", this.buildArgs(requestUri))`;
    getMessageValueForKey.mockResolvedValue("Hi {0}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("深いパッケージ修飾（a.b.c.buildArgs）でも扱えること", async () => {
    text = `log("MSG", com.example.Utils.buildArgs(a, b, c))`;
    getMessageValueForKey.mockResolvedValue("Hi {0} {1} {2}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("emptyArgs() は 0 引数として扱われること", async () => {
    text = `log("MSG", emptyArgs())`;
    getMessageValueForKey.mockResolvedValue("Hello");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("emptyArgs() でプレースホルダーがある場合はエラーになること", async () => {
    text = `log("MSG", emptyArgs())`;
    getMessageValueForKey.mockResolvedValue("Hi {0}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(/Placeholder count.*argument count/);
  });

  it("helper + 例外引数（ex）が末尾にある場合は ex が除外されること", async () => {
    text = `log("MSG", buildArgs(requestUri), ex)`;
    getMessageValueForKey.mockResolvedValue("Hi {0}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("helper + locale 引数が末尾にある場合は locale が除外されること", async () => {
    text = `log("MSG", buildArgs(requestUri), Locale.JAPAN)`;
    getMessageValueForKey.mockResolvedValue("Hi {0}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("メソッド名の前にスペースがある場合（buildArgs (x)）も扱えること", async () => {
    text = `log("MSG", buildArgs (requestUri))`;
    getMessageValueForKey.mockResolvedValue("Hi {0}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("同一ファイルに複数 helper 呼び出しがある場合、それぞれ検証されること", async () => {
    text = `log("MSG1", buildArgs(a)); log("MSG2", createParams(a, b))`;
    getMessageValueForKey
      .mockResolvedValueOnce("Hi {0}")
      .mockResolvedValueOnce("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("同一ファイルで一方が一致・他方が不一致の場合、不一致のみエラーになること", async () => {
    text = `log("MSG1", buildArgs(a)); log("MSG2", createParams(a, b))`;
    getMessageValueForKey
      .mockResolvedValueOnce("Hi {0}")
      .mockResolvedValueOnce("Hi {0} {1} {2}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 1);
    expect(seen[0][0].message).toMatch(
      /Placeholder count \(3\).*argument count \(2\)/,
    );
  });

  it("配列リテラルが優先され、helper 呼び出し推論は適用されないこと", async () => {
    text = `log("MSG", new Object[] { "A", "B" })`;
    getMessageValueForKey.mockResolvedValue("Hi {0} {1}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });

  it("メソッド名に特殊文字（$）が含まれていても引数数推論できること", async () => {
    text = `log("MSG", build$Args(x))`;
    getMessageValueForKey.mockResolvedValue("Hi {0}");

    await validatePlaceholders(doc, collection);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].length, 0);
  });
});
