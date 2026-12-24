import { applyEdit, onChangeDocCb, mockWorkspace } from "../mocks/extension";
import {
  directory,
  file,
  unused,
  propertiesDoc,
  actions,
  propertyHover,
  hoverLinks,
} from "../mocks/messageWorkspace";
import {
  main,
  page,
  other,
  code,
  uri,
  scan,
  start,
  describeWorkspaceScan,
} from "../mocks/workspaceScan";

import * as fs from "fs";
import * as path from "path";

describeWorkspaceScan(() => {
  describe("制約キーの回帰検証", () => {
    const java = "package demo; import jakarta.validation.constraints.*; ";
    const kotlin = "package demo\nimport jakarta.validation.constraints.*\n";
    const constants =
      'package demo; public interface Keys { String MSG="{user.id}", CODE="user.id"; }';
    const form = (expression: string, fields = "") =>
      java +
      "class Form { " +
      fields +
      " @NotBlank(message=" +
      expression +
      ") String id; }";
    const model = (expression: string, fields = "") =>
      kotlin +
      fields +
      "\ndata class Form(@field:NotBlank(message=" +
      expression +
      ") val id:String)";
    const custom =
      'package demo; @jakarta.validation.Constraint(validatedBy={}) @interface Required { String message() default "{default.key}"; }';
    const collision = "user.id=User\n{user.id}=Literal\n";

    async function check(source: string, properties: string, extra = "") {
      code.clear();
      const target = source.startsWith(kotlin) ? page : main;
      code.set(target, source);
      if (extra) {
        code.set(extra.startsWith(kotlin) ? page : other, extra);
      }
      fs.writeFileSync(file, properties);
      const { keys } = await start();
      return {
        warnings: (unused.get(file) ?? []).map((d) => d.message),
        diagnostics: keys.get(uri(target)),
      };
    }

    it.each([
      [
        "Java の別ファイルで連結",
        form("Keys.MSG"),
        constants.replace('"{user.id}"', '"{" + "user.id" + "}"'),
      ],
      [
        "Java の静的ワイルドカード",
        form("MSG").replace(
          "class Form",
          "import static demo.Keys.*; class Form",
        ),
        constants,
      ],
      [
        "Java の定数の別名",
        form("CODE", "static final String CODE=Keys.MSG;"),
        constants,
      ],
      ["Java の外部定数を含む連結", form('"{" + Keys.CODE + "}"'), constants],
      ["Java の文字と文字列の連結", form("'{' + \"user.id\" + '}'"), ""],
      [
        "Java の継承した定数",
        form("MSG").replace("class Form", "class Form implements Keys"),
        constants,
      ],
      [
        "Java の独自制約の既定値",
        custom.replace(
          'String message() default "{default.key}"',
          'String MSG="{user.id}"; String message() default MSG',
        ) + " class Form { @Required String id; }",
        "",
      ],
      [
        "Kotlin の連結",
        model('"{" + CODE + "}"', 'const val CODE="user.id"'),
        "",
      ],
      [
        "Kotlin の部分テンプレート",
        model('"{user.$CODE}"', 'const val CODE="id"'),
        "",
      ],
      [
        "Kotlin のテンプレート定数",
        model("MSG", 'const val CODE="user.id"\nconst val MSG="{${CODE}}"'),
        "",
      ],
      ["Kotlin から Java", model("Keys.MSG"), constants],
      [
        "Java から Kotlin",
        form("Keys.MSG"),
        kotlin + 'object Keys { const val MSG="{user.id}" }',
      ],
      [
        "Kotlin の繰り返し制約",
        kotlin +
          'data class Form(@field:Pattern.List(value=[Pattern(regexp="[a-z]+", message="{user.id}")]) val id:String)',
        "",
      ],
    ])("%s で参照したキーを削除候補にしない", async (_, source, extra) => {
      expect(
        await check(source, "user.id=User\nunused=Unused\n", extra),
      ).toEqual({
        warnings: ["Potentially unused message key: 'unused'"],
        diagnostics: [],
      });
    });

    it("外部参照と公開定数のある Kotlin を同じ検証中に二重解析しない", async () => {
      const { Parser } =
        jest.requireActual<typeof import("web-tree-sitter")>("web-tree-sitter");
      const parse = jest.spyOn(Parser.prototype, "parse");
      try {
        const source = model("Keys.MSG", 'const val LABEL = "id"');
        code.delete(main);
        code.delete(page);
        code.set(other, constants);
        code.set(page, source);
        fs.writeFileSync(file, "user.id=User\n");
        await start();
        expect(unused.get(file) ?? []).toEqual([]);
        expect(
          parse.mock.calls.filter(([text]) => text === source),
        ).toHaveLength(1);
      } finally {
        parse.mockRestore();
      }
    });

    it("同じファイルのクラス名で修飾した定数も参照に含める", async () => {
      const source = form("Form.MSG", 'static final String MSG="{user.id}";');
      const { warnings } = await check(source, collision);
      expect(warnings).toEqual(["Potentially unused message key: '{user.id}'"]);
    });

    it("定数の宣言を変更・削除したら参照元の未使用判定も更新する", async () => {
      const source = model("Keys.MSG");
      const properties = "user.id=User\nother.id=Other\n";
      const { warnings } = await check(source, properties, constants);
      expect(warnings).toEqual(["Potentially unused message key: 'other.id'"]);
      fs.writeFileSync(other, constants.replace("{user.id}", "{other.id}"));
      await scan();
      expect(unused.get(file)?.map((d) => d.message)).toEqual([
        "Potentially unused message key: 'user.id'",
      ]);
      fs.writeFileSync(other, "package demo; interface Keys {}");
      await scan();
      expect(unused.get(file)?.map((d) => d.message)).toEqual([
        "Potentially unused message key: 'user.id'",
        "Potentially unused message key: 'other.id'",
      ]);
    });

    describe("使用中の定義の誤削除防止", () => {
      const extra = "unused=Unused\n";
      const expected = ["Potentially unused message key: 'unused'"];
      const defined = "user.id=User\n";
      const keysClass =
        'package demo; public class Keys { public static final String MSG="{user.id}"; }';
      const nested =
        'package demo; public class Outer { public static class Keys { public static final String MSG="{user.id}"; } }';
      const companion =
        kotlin +
        'class Keys { companion object { const val MSG="{user.id}" } }';
      const msg = 'const val MSG="{user.id}"';
      const pattern = "jakarta.validation.constraints.Pattern";
      const list = (outer: string, inner: string) =>
        kotlin +
        "data class Form(@field:" +
        outer +
        ".List(value=[" +
        inner +
        '(regexp=".+", message="{user.id}")]) val id:String)';
      const warnings = () => (unused.get(file) ?? []).map((d) => d.message);

      it("複数の候補がある Kotlin の定数参照でも使用中の定義を削除させない", async () => {
        code.clear();
        code.set(page, model("Keys.MSG"));
        for (const id of ["user.id", "other.id"]) {
          code.set(
            path.join(directory, id, "src/main/kotlin/Keys.kt"),
            companion.replace("user.id", id),
          );
        }
        fs.writeFileSync(file, defined + "other.id=Other\n" + extra);
        await start();
        expect(warnings()).toEqual(expected);
      });

      it("Kotlin から一括インポートした Java の独自制約でキーとリテラルを区別する", async () => {
        const result = await check(
          model('"{user.id}"', "import checks.*").replace(
            "NotBlank",
            "Required",
          ),
          collision,
          custom.replace("package demo;", "package checks;"),
        );
        expect(result.warnings).toEqual([
          "Potentially unused message key: '{user.id}'",
        ]);
      });

      it("Java から Kotlin の数値定数を参照しても加算と連結を区別する", async () => {
        const result = await check(
          form('"{user." + (Keys.CODE + 2) + "}"'),
          "user.3=User\n" + extra,
          kotlin + "object Keys { const val CODE=1 }",
        );
        expect(result.warnings).toEqual(expected);
      });

      it("Kotlin の通常のメソッドに Java の数値定数を渡してもメッセージとみなさない", async () => {
        const result = await check(
          kotlin + "fun run() { report(Keys.CODE) }",
          "123=Unused\n",
          "package demo; public interface Keys { int CODE=123; }",
        );
        expect(result.warnings).toEqual([
          "Potentially unused message key: '123'",
        ]);
      });

      it("文言の変更で参照されるようになったキーでは変更前の削除リンクも無効になる", async () => {
        const saved = "label=Label\nuser.id=User\n";
        await check(form('"{user.id}"'), saved);
        const doc = propertiesDoc(saved);
        const link = hoverLinks(doc);
        const warning = unused.get(file)![0];
        const draft = propertiesDoc(saved.replace("User", "{label}"));
        mockWorkspace.textDocuments = [draft];
        jest.useFakeTimers();
        try {
          onChangeDocCb!({
            document: draft,
            contentChanges: [{ text: draft.getText() }],
          });
          await jest.advanceTimersByTimeAsync(500);
          expect(warnings()).toEqual([]);
          expect(actions(draft.getText(), warning)).toEqual([]);
          await link.click();
          expect(applyEdit).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      });

      it("同じクラス内の制約と通常メソッドで参照先を区別する", async () => {
        const source = form(
          '"{user.id}"',
          'void run() { messageSource.getMessage("label",new Object[]{name}, locale); }',
        );
        const result = await check(
          source,
          "user.id={detail}\nlabel=Name {0}\ndetail=Detail\n0=Zero\n",
        );
        expect(result.warnings).toEqual([
          "Potentially unused message key: '0'",
        ]);
      });

      it("同じキーの参照を通常メソッドから制約に変えると間接参照先を保護する", async () => {
        const plain = 'messageSource.getMessage("user.id", null, locale);';
        const values = "user.id={detail}\ndetail=Detail\n" + extra;
        const first = await check(plain, values);
        expect(first.warnings).toEqual([
          "Potentially unused message key: 'detail'",
          ...expected,
        ]);
        fs.writeFileSync(main, form('"{user.id}"'));
        await scan();
        expect(warnings()).toEqual(expected);
      });

      it.each([
        ["1行", ' {companion object {const val MSG = "{user.id}"}}'],
        ["複数行", " {\n companion object {\n " + msg + "\n }\n}"],
      ])(
        "同一クラスの companion object が%sでも使用中の定数を削除させない",
        async (_, body) => {
          const source = model("MSG") + body;
          const result = await check(source, defined + extra);
          expect(result.warnings).toEqual(expected);
          expect(result.diagnostics).toEqual([]);
          expect(propertyHover(propertiesDoc(defined + extra))).toBeUndefined();
        },
      );

      it("同一行の companion object にある未定義キーを参照位置で警告する", async () => {
        const result = await check(
          model("MSG") + ' {companion object {const val MSG = "{user.id}"}}',
          extra,
        );
        expect(result.diagnostics).toMatchObject([
          {
            code: "undefinedMessageKey",
            message: expect.stringContaining("'user.id'"),
          },
        ]);
        expect(result.warnings).toEqual(expected);
      });

      it("同一行の companion object では同名のトップレベル定数よりクラスの宣言を優先する", async () => {
        const result = await check(
          model("MSG", 'const val MSG="{unused}"') +
            ' {companion object {const val MSG = "{user.id}"}}',
          defined + extra,
        );
        expect(result.warnings).toEqual(expected);
      });

      it("通常のアノテーションが参照する波括弧付きリテラルの文言を制約として展開しない", async () => {
        const result = await check(
          'class Form { @Log(message="{user.id}") String id; }',
          "user.id=Unused\n{user.id}=Log {user.id}\n",
        );
        expect(result.warnings).toEqual([
          "Potentially unused message key: 'user.id'",
        ]);
      });

      it("同じファイルに1行の companion object が複数あっても宣言先を混同しない", async () => {
        const a =
          model("MSG") + ' {companion object {const val MSG = "{user.id}"}}';
        const b = a
          .slice(a.indexOf("data class"))
          .replace("Form", "Second")
          .replace("user.id", "address.id");
        const result = await check(
          a + "\n" + b,
          defined + "address.id=Address\n" + extra,
        );
        expect(result.warnings).toEqual(expected);
        expect(result.diagnostics).toEqual([]);
      });

      it("編集中の不正な数値があっても他の有効な制約を見落とさない", async () => {
        const result = await check(
          form('"{user.id}"', "static final int OTHER=08;"),
          defined + extra,
        );
        expect(result.warnings).toEqual(expected);
      });

      it("独自制約の複合メッセージに含まれる参照を保護する", async () => {
        const result = await check(
          java +
            'class Form { @Required(message="Missing {user.id}") String id; }',
          defined + extra,
          custom,
        );
        expect(result.warnings).toEqual(expected);
      });

      it("別モジュールの候補から間接的に参照するキーも保護する", async () => {
        code.clear();
        code.set(main, form("Keys.MSG"));
        for (const id of ["user.id", "other.id"]) {
          code.set(
            path.join(directory, id, "src/main/java/Keys.java"),
            keysClass.replace("user.id", id),
          );
        }
        fs.writeFileSync(
          file,
          "user.id={label}\nother.id={detail}\nlabel=Label\ndetail=Detail\n" +
            extra,
        );
        await start();
        expect(warnings()).toEqual(expected);
      });

      it("参照先のモジュールを確定できないときも両候補を保護する", async () => {
        code.clear();
        code.set(main, form("Keys.MSG"));
        for (const id of ["user.id", "other.id"]) {
          code.set(
            path.join(directory, id, "src/main/java/Keys.java"),
            keysClass.replace("user.id", id),
          );
        }
        fs.writeFileSync(file, defined + "other.id=Other\n" + extra);
        await start();
        expect(warnings()).toEqual(expected);
      });

      it("同じ名前でも別モジュールの参照されていない定数は使用中にしない", async () => {
        code.clear();
        code.set(main, form("Keys.MSG"));
        code.set(other, keysClass);
        code.set(
          path.join(directory, "tool/src/main/java/Keys.java"),
          keysClass.replace("user.id", "unused"),
        );
        fs.writeFileSync(file, defined + extra);
        await start();
        expect(warnings()).toEqual(expected);
      });

      it("定数の変更後に再検証しても使用中のキーを削除せず、不要なものだけに警告する", async () => {
        const result = await check(
          form("Keys.MSG"),
          defined + extra,
          keysClass,
        );
        expect(result.warnings).toEqual(expected);
        fs.writeFileSync(other, keysClass.replace("user.id", "unused"));
        await scan();
        expect(warnings()).toEqual([
          "Potentially unused message key: 'user.id'",
        ]);
        await scan();
        expect(warnings()).toEqual([
          "Potentially unused message key: 'user.id'",
        ]);
      });

      it("コメント付きの未完成なインポートで定義名を推測しない", async () => {
        const result = await check(
          "import /*editing*/ ; class Form { @NotNull(message=UNKNOWN) String id; }",
          extra,
        );
        expect(result.warnings).toEqual(expected);
        expect(result.diagnostics).toEqual([]);
      });

      it("通常のメソッドで数値をキーとみなさない", async () => {
        const result = await check(
          kotlin + "fun run() { report(123) }",
          "123=Unused\n",
        );
        expect(result.warnings).toEqual([
          "Potentially unused message key: '123'",
        ]);
      });

      it("Kotlin の不明な定数式を誤って有効なキーとして解決しない", async () => {
        const result = await check(
          model("MSG", 'const val MSG="{user.$UNKNOWN}"'),
          extra,
        );
        expect(result.warnings).toEqual(expected);
        expect(result.diagnostics).toEqual([]);
      });

      it("パッケージなしの companion object にも対応する", async () => {
        code.clear();
        code.set(
          page,
          "import jakarta.validation.constraints.NotBlank\ndata class Form(@field:NotBlank(message=Keys.MSG) val id:String)",
        );
        code.set(
          path.join(directory, "src/main/kotlin/Keys.kt"),
          "class Keys { companion object { " + msg + " } }",
        );
        fs.writeFileSync(file, defined + extra);
        await start();
        expect(warnings()).toEqual(expected);
      });

      it("Java の整数リテラルを含むキーでは数字の綴りでなく実際の値を参照する", async () => {
        const result = await check(
          form('"{user." + 0x10 + "}"'),
          "user.16=Valid\nuser.0x10=Unused\n",
        );
        expect(result.warnings).toEqual([
          "Potentially unused message key: 'user.0x10'",
        ]);
      });

      it("到達する循環参照だけを保護し、エスケープ・式言語・使われない定義は除外する", async () => {
        const values = [
          "user.id={middle} ${el} \\\\{escaped\\\\}",
          "middle={end}",
          "end={middle}",
          "el=Expression",
          "escaped=Literal",
          "orphan={self}",
          "self={orphan}",
        ].join("\n");
        const result = await check(form('"{user.id}"'), values);
        expect(result.warnings).toEqual(
          ["el", "escaped", "orphan", "self"].map(
            (id) => "Potentially unused message key: '" + id + "'",
          ),
        );
      });

      it("通常メソッドの MessageFormat の引数番号は参照として展開しない", async () => {
        const result = await check(
          'messageSource.getMessage("user.id", new Object[]{name}, locale);',
          "user.id=User {0}\n0=Zero\n",
        );
        expect(result.warnings).toEqual([
          "Potentially unused message key: '0'",
        ]);
      });

      it.each(["user.id", "address.id"])(
        "独立したモジュールの同名の定数も保護する %s",
        async (key) => {
          code.clear();
          for (const [module, id] of [
            ["alpha", "user.id"],
            ["beta", key],
          ]) {
            const dir = path.join(directory, module, "src/main/java/demo");
            code.set(path.join(dir, "Form.java"), form("Keys.MSG"));
            code.set(
              path.join(dir, "Keys.java"),
              keysClass.replace("user.id", id),
            );
          }
          fs.writeFileSync(
            file,
            defined + (key === "user.id" ? "" : "address.id=Address\n") + extra,
          );
          await start();
          expect(warnings()).toEqual(expected);
        },
      );

      it.each([
        ["src/main/java", "generated-src", keysClass],
        [
          "src/test/java",
          "src/test/java",
          keysClass.replace('"{user.id}"', '"{" + "user.id" + "}"'),
        ],
      ])("%s から %s の定数を使う", async (appDir, keysDir, source) => {
        code.clear();
        code.set(main, "class Application {}");
        code.set(
          path.join(directory, appDir, "demo/Form.java"),
          form("Keys.MSG"),
        );
        code.set(path.join(directory, keysDir, "demo/Keys.java"), source);
        fs.writeFileSync(file, defined + extra);
        await start();
        expect(warnings()).toEqual(expected);
      });

      it("ワイルドカードインポートの独自制約は同名のリテラルより実際のキーを優先する", async () => {
        const source =
          'package demo; import checks.*; class Form { @Required(message="{user.id}") String id; }';
        const result = await check(
          source,
          collision,
          custom.replace("package demo;", "package checks;"),
        );
        expect(result.warnings).toEqual([
          "Potentially unused message key: '{user.id}'",
        ]);
      });

      it.each([
        [
          "Java のパッケージ一括インポート",
          form("Keys.MSG").replace("class Form", "import shared.*; class Form"),
          keysClass.replace("package demo;", "package shared;"),
        ],
        [
          "Kotlin のパッケージ一括インポート",
          model("MSG", "import shared.*"),
          "package shared\n" + msg,
        ],
        [
          "Kotlin で Java 定数を一括インポート",
          model("MSG", "import demo.Keys.*"),
          keysClass,
        ],
        [
          "親クラスのフィールド",
          form("MSG").replace("class Form", "class Form extends Keys"),
          keysClass,
        ],
        [
          "親インタフェースを介した定数",
          form("MSG").replace("class Form", "class Form implements Child"),
          constants + " interface Child extends Keys {}",
        ],
        ["入れ子の型の修飾名", form("Outer.Keys.MSG"), nested],
        [
          "入れ子の型のインポート",
          form("Keys.MSG").replace(
            "class Form",
            "import demo.Outer.Keys; class Form",
          ),
          nested,
        ],
        [
          "Kotlin の入れ子の型",
          model("Outer.Keys.MSG"),
          kotlin + "object Outer { object Keys { " + msg + " } }",
        ],
        [
          "Kotlin の複数行の入れ子の型",
          model("Outer.Keys.MSG"),
          kotlin + "object Outer {\n object Keys {\n " + msg + "\n }\n}\n",
        ],
        ["companion object", model("Keys.MSG"), companion],
        ["明示的な Companion の参照", model("Keys.Companion.MSG"), companion],
        [
          "定数の前方参照",
          form(
            "Form.CODE",
            'static final String CODE=Form.MSG; static final String MSG="{user.id}";',
          ),
          "",
        ],
        ["コメントを含む参照", form("Keys./* comment */MSG"), keysClass],
        ["Java テキストブロック", form('"""\n{user.id}\\\n"""'), ""],
        ["Kotlin の括弧付き定数", model("(MSG)", msg), ""],
        [
          "Kotlin の括弧付き連結",
          model('"{" + (CODE) + "}"', 'const val CODE="user.id"'),
          "",
        ],
        ["Kotlin の括弧付きリテラル", model('("{user.id}")'), ""],
        ["繰り返し制約の内側が完全修飾名", list("Pattern", pattern), ""],
        ["繰り返し制約の外側が完全修飾名", list(pattern, "Pattern"), ""],
        ["固定文言中の参照", form('"Wrong: {user.id}"'), ""],
      ])("%s の参照は削除対象にしない", async (_, source, declaration) => {
        code.clear();
        const kt = source.startsWith(kotlin);
        code.set(kt ? page : main, source);
        if (
          declaration.startsWith(kotlin) ||
          declaration.startsWith("package shared\n")
        ) {
          code.set(
            path.join(directory, "src/main/kotlin/Keys.kt"),
            declaration,
          );
        } else if (declaration) {
          code.set(other, declaration);
        }
        fs.writeFileSync(file, defined + extra);
        const { keys } = await start();
        expect(warnings()).toEqual(expected);
        expect(keys.get(uri(kt ? page : main))).toEqual([]);
      });

      it.each([
        [form('"{user." + 0xffffffffL + "}"'), "user.4294967295"],
        [form('"{user." + (1 + 2) + "}"'), "user.3"],
        [model('"{user." + 1 + "}"'), "user.1"],
        [model('"{user." + (1 + 2) + "}"'), "user.3"],
        [form('"{user." + 1 + "}"'), "user.1"],
        [
          form('"{user." + NUMBER + "}"', "static final int NUMBER=1;"),
          "user.1",
        ],
        [model('"{user.$CODE}"', "const val CODE=1"), "user.1"],
        [form('"{user name}"'), "user\\ name"],
        [model('"{user name}"'), "user\\ name"],
      ])("定数式や補完で挿入したキーの参照 %s", async (source, key) => {
        const result = await check(source, key + "=User\n" + extra);
        expect(result.warnings).toEqual(expected);
        expect(result.diagnostics).toEqual([]);
      });

      it.each([
        [form('"{user.id}"'), "user.id={common.error}"],
        [
          java + "class Form { @NotBlank String id; }",
          "jakarta.validation.constraints.NotBlank.message={common.error}",
        ],
        [form('"{user.id}"'), "user.id=Missing {common.error}"],
      ])(
        "使用中の文言から参照するキーを保護する %s %s",
        async (source, value) => {
          const result = await check(
            source,
            value + "\ncommon.error=Required\n" + extra,
          );
          expect(result.warnings).toEqual(expected);
        },
      );
    });

    it("繰り返し制約の省略したメッセージは使用中とする", async () => {
      const source =
        kotlin +
        'data class Form(@field:Pattern.List(value=[Pattern(regexp=".+")]) val id:String)';
      const { warnings } = await check(
        source,
        "jakarta.validation.constraints.Pattern.message=Pattern\nunused=Unused\n",
      );
      expect(warnings).toEqual(["Potentially unused message key: 'unused'"]);
    });

    it("別ファイルの独自制約では波括弧なしの定義を参照する", async () => {
      const source =
        'package demo; class Form { @Required(message="{user.id}") String id; }';
      const { warnings } = await check(source, collision, custom);
      expect(warnings).toEqual(["Potentially unused message key: '{user.id}'"]);
    });

    it("通常のアノテーションでは別ファイルの定数の波括弧もキーに含める", async () => {
      const source =
        "package demo; @interface Log { String message(); } class Form { @Log(message=Keys.MSG) String id; }";
      const { warnings } = await check(source, collision, constants);
      expect(warnings).toEqual(["Potentially unused message key: 'user.id'"]);
    });

    it("別ファイルの定数で未定義の制約キーを参照した位置に追加を案内する", async () => {
      const source = form("Keys.MSG");
      const { diagnostics } = await check(source, "other=Other\n", constants);
      expect(diagnostics).toMatchObject([
        {
          code: "undefinedMessageKey",
          message: expect.stringContaining("'user.id'"),
          range: {
            start: { character: source.indexOf("Keys.MSG") },
            end: {
              character: source.indexOf("Keys.MSG") + "Keys.MSG".length,
            },
          },
        },
      ]);
    });

    it.each([form('"user.id"'), model('"user.id"')])(
      "波括弧のない標準制約の固定文言を使用中のキーに含めない %s",
      async (source) => {
        const { warnings } = await check(source, "user.id=User\n");
        expect(warnings).toEqual(["Potentially unused message key: 'user.id'"]);
      },
    );

    it("Kotlin の制約に渡した定数の波括弧付き定義は未使用とする", async () => {
      const { warnings } = await check(
        model("MSG", 'const val MSG="{user.id}"'),
        collision,
      );
      expect(warnings).toEqual(["Potentially unused message key: '{user.id}'"]);
    });
  });
});
