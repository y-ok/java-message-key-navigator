import { strict as assert } from "assert";
import {
  inferAnnotationTargets,
  inferMethodPatterns,
  matchesInferredCompletionContext,
  messagePatterns,
} from "../../src/analysis/inference";

describe("inference", () => {
  it("inferMethodPatterns extracts literal-first-arg method paths and ignores comments", () => {
    const source = [
      `// infrastructureLogger.log("COMMENT_ONLY")`,
      `/* appLogger.warn("BLOCK_ONLY")`,
      `   continued */`,
      `String s = "text with appLogger.warn(\\"STR\\")";`,
      `infrastructureLogger.log("MSG.OK");`,
      `infrastructureLogger.log("MSG.MISS");`,
      `appLogger.warn('MSG.OK');`,
      `foo(bar, "ignored-second-arg");`,
      `messageSource.getMessage("MSG.OK");`,
    ].join("\n");

    const patterns = inferMethodPatterns(source, new Set(["MSG.OK"]));
    assert.deepStrictEqual(
      new Set(patterns),
      new Set(["appLogger.warn", "messageSource.getMessage"]),
    );
  });

  it("inferMethodPatterns handles escaped literal characters", () => {
    const source = `a.log("MSG\\\\.A\\n\\r\\t"); b.log("MSG\\\\.A\\n\\r\\t");`;
    const patterns = inferMethodPatterns(source, new Set(["MSG\\.A\n\r\t"]));
    assert.deepStrictEqual(patterns, ["a.log", "b.log"]);
  });

  it.each(["MSG\\u002eOK", "MSG\\056OK"])(
    "inferMethodPatterns decodes the Java escape in %s before looking up the key",
    (key) => {
      const source = `appLogger.warn("${key}");`;
      const patterns = inferMethodPatterns(source, new Set(["MSG.OK"]));
      assert.deepStrictEqual(patterns, ["appLogger.warn"]);
    },
  );

  it("recognizes a qualified MessageSource field shadowed by a parameter", () => {
    const source = `
      class Labels {
        private org.springframework.context.MessageSource messages;
        void show(OtherService messages, Locale locale) {
          this.messages.getMessage("unknown.field", null, locale);
          messages.getMessage("unknown.other", null, locale);
        }
      }
    `;

    assert.deepStrictEqual(inferMethodPatterns(source, new Set()), [
      "this.messages.getMessage",
    ]);
  });

  it("recognizes MessageSource parameters and local aliases without known keys", () => {
    const source = `
      class Labels {
        void show(MessageSource source, Locale locale) {
          MessageSource local = source;
          source.getMessage("unknown.parameter", null, locale);
          local.getMessage("unknown.local", null, locale);
        }
      }
    `;

    assert.deepStrictEqual(inferMethodPatterns(source, new Set()), [
      "source.getMessage",
      "local.getMessage",
    ]);
  });

  it("inferMethodPatterns handles zero-arg calls, malformed paths, and nested structures", () => {
    const source = [
      `fn();`,
      `.bad("X");`,
      `arr[idx].warn("K1");`,
      `ok.warn("K1", new Object[] { a, b }, map.get("x"));`,
    ].join("\n");
    const patterns = inferMethodPatterns(source, new Set(["K1"]));
    assert.ok(patterns.includes("ok.warn"));
  });

  it("inferAnnotationTargets infers only non-ambiguous annotation attributes", () => {
    const source = [
      `@pkg.LogStartEnd(start = "MSG_START", end = "MSG_END", exception = "MISS")`,
      `@LogStartEnd(start = "MSG_START")`,
      `@Other(flag = true)`,
      `@Bad(start = unknownVar)`,
    ].join("\n");

    const keys = new Set(["MSG_START", "MSG_END"]);
    const targets = inferAnnotationTargets(source, keys);
    assert.deepStrictEqual(
      targets,
      new Set(["LogStartEnd#start", "LogStartEnd#end"]),
    );
  });

  it("value の抽出パターンは名前付き属性と省略形の両方からキーだけを返す", () => {
    const patterns = messagePatterns(
      '@pkg.Label("MSG") class A {}',
      new Set(["MSG"]),
    );
    const pattern = patterns.find((item) => item.target === "Label#value")!;
    const text =
      '@Label(value="FIRST") class B {} @pkg.Label("SECOND") class C {} @Label(other="SKIP") class D {}';
    expect(Array.from(text.matchAll(pattern), (match) => match[1])).toEqual([
      "FIRST",
      "SECOND",
    ]);
  });

  it("inferAnnotationTargets skips malformed annotation forms", () => {
    const source = [
      `@1Bad(start="A")`,
      `@NoArgs`,
      `@Broken(start="A"`,
      `@Ann(noEq "A")`,
      `@Ann(bad-name="A")`,
      `@Ann('x' = "A")`,
      `@Ann(text='A')`,
      `@Ann(name(arr[0])="A")`,
      `@Ann(name{a}="A")`,
      `@Ann(data = "A", arr = { "B", "C" })`,
    ].join("\n");
    const targets = inferAnnotationTargets(source, new Set(["A"]));
    assert.ok(targets.has("Ann#data"));
    assert.strictEqual(targets.has("Ann#arr"), false);
  });

  it("matchesInferredCompletionContext matches method invocation context", () => {
    assert.strictEqual(
      matchesInferredCompletionContext(
        `infrastructureLogger.log("`,
        ["infrastructureLogger.log"],
        new Set(),
      ),
      true,
    );
    assert.strictEqual(
      matchesInferredCompletionContext(
        `foo.log("`,
        ["appLogger.log"],
        new Set(),
      ),
      true,
    );
  });

  it.each(["System.out", "java.lang.System.err"])(
    "does not complete %s.println even when another println method accepts keys",
    (receiver) => {
      const matches = matchesInferredCompletionContext(
        `${receiver}.println("MSG`,
        ["appLogger.println"],
        new Set(),
      );
      assert.strictEqual(matches, false);
    },
  );

  it("matchesInferredCompletionContext matches annotation assignment context", () => {
    assert.strictEqual(
      matchesInferredCompletionContext(
        `@LogStartEnd(start="`,
        [],
        new Set(["LogStartEnd#start"]),
      ),
      true,
    );
    assert.strictEqual(
      matchesInferredCompletionContext(
        `@a.b.LogStartEnd(end = "`,
        [],
        new Set(["LogStartEnd#end"]),
      ),
      true,
    );
  });

  it("matchesInferredCompletionContext returns false for unsupported contexts", () => {
    assert.strictEqual(
      matchesInferredCompletionContext(`plain text`, ["a.log"], new Set()),
      false,
    );
    assert.strictEqual(
      matchesInferredCompletionContext(`foo("`, [], new Set()),
      false,
    );
    assert.strictEqual(
      matchesInferredCompletionContext(`start="`, [], new Set(["A#start"])),
      false,
    );
    assert.strictEqual(
      matchesInferredCompletionContext(`@1Bad(start="`, [], new Set()),
      false,
    );
    assert.strictEqual(
      matchesInferredCompletionContext(`@LogStartEnd(="`, [], new Set()),
      false,
    );
    assert.strictEqual(
      matchesInferredCompletionContext(`@Ann(1a="`, [], new Set()),
      false,
    );
    assert.strictEqual(
      matchesInferredCompletionContext(`("`, ["x.y"], new Set()),
      false,
    );
    assert.strictEqual(
      matchesInferredCompletionContext(`foo "`, ["x.y"], new Set()),
      false,
    );
  });
});
