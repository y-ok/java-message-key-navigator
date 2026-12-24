import { diagnose, describeJavaDiagnostics } from "../mocks/sourceDiagnostics";

import { zipSync } from "fflate";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LibraryIndex } from "../../src/workspace/javaLibraries";
import { projectFlow } from "../../src/analysis/ProjectFlow";

describeJavaDiagnostics(() => {
  describe("外部ライブラリのメッセージ呼び出し", () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "jmk-libs-"));
    });
    afterEach(() => {
      projectFlow.reset();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    // javac -g:none でコンパイルした demo.Audit。テスト実行時の JDK は不要。
    // write(code) → relay(100,code) → messages.getMessage(k,null,null)
    // process(log) → write(log.start())、display(code) → label(messages,0L,code)
    // text(id) は null 判定と文字列連結だけを行う。
    const auditClass = Buffer.from(
      `
yv66vgAAAEEAQwoAAgADBwAEDAAFAAYBABBqYXZhL2xhbmcvT2JqZWN0AQAGPGluaXQ+AQADKClW
CgAIAAkHAAoMAAsADAEACmRlbW8vQXVkaXQBAAVyZWxheQEAJyhJTGphdmEvbGFuZy9TdHJpbmc7
KUxqYXZhL2xhbmcvU3RyaW5nOwkACAAODAAPABABAAhtZXNzYWdlcwEAK0xvcmcvc3ByaW5nZnJh
bWV3b3JrL2NvbnRleHQvTWVzc2FnZVNvdXJjZTsLABIAEwcAFAwAFQAWAQApb3JnL3NwcmluZ2Zy
YW1ld29yay9jb250ZXh0L01lc3NhZ2VTb3VyY2UBAApnZXRNZXNzYWdlAQBLKExqYXZhL2xhbmcv
U3RyaW5nO1tMamF2YS9sYW5nL09iamVjdDtMamF2YS91dGlsL0xvY2FsZTspTGphdmEvbGFuZy9T
dHJpbmc7CwAYABkHABoMABsAHAEAEGRlbW8vTG9nU3RhcnRFbmQBAAVzdGFydAEAFCgpTGphdmEv
bGFuZy9TdHJpbmc7CgAIAB4MAB8AIAEABXdyaXRlAQAmKExqYXZhL2xhbmcvU3RyaW5nOylMamF2
YS9sYW5nL1N0cmluZzsKAAgAIgwAIwAkAQAFbGFiZWwBAFIoTG9yZy9zcHJpbmdmcmFtZXdvcmsv
Y29udGV4dC9NZXNzYWdlU291cmNlO0pMamF2YS9sYW5nL1N0cmluZzspTGphdmEvbGFuZy9TdHJp
bmc7CQAIACYMACcAEAEABmdsb2JhbAgAKQEABG5vbmUSAAAAKwwALAAgAQAXbWFrZUNvbmNhdFdp
dGhDb25zdGFudHMBAARDb2RlAQAHcHJvY2VzcwEAFShMZGVtby9Mb2dTdGFydEVuZDspVgEAB2Rp
c3BsYXkBAAVwbGFpbgEABHRleHQBAA1TdGFja01hcFRhYmxlAQAQQm9vdHN0cmFwTWV0aG9kcwgA
NgEABlVzZXIgAQ8GADgKADkAOgcAOwwALAA8AQAkamF2YS9sYW5nL2ludm9rZS9TdHJpbmdDb25j
YXRGYWN0b3J5AQCYKExqYXZhL2xhbmcvaW52b2tlL01ldGhvZEhhbmRsZXMkTG9va3VwO0xqYXZh
L2xhbmcvU3RyaW5nO0xqYXZhL2xhbmcvaW52b2tlL01ldGhvZFR5cGU7TGphdmEvbGFuZy9TdHJp
bmc7W0xqYXZhL2xhbmcvT2JqZWN0OylMamF2YS9sYW5nL2ludm9rZS9DYWxsU2l0ZTsBAAxJbm5l
ckNsYXNzZXMHAD8BACVqYXZhL2xhbmcvaW52b2tlL01ldGhvZEhhbmRsZXMkTG9va3VwBwBBAQAe
amF2YS9sYW5nL2ludm9rZS9NZXRob2RIYW5kbGVzAQAGTG9va3VwACEACAACAAAAAgAAAA8AEAAA
AAkAJwAQAAAACAABAAUABgABAC0AAAARAAEAAQAAAAUqtwABsQAAAAAAAQAfACAAAQAtAAAAFAAD
AAIAAAAIKhBkK7YAB7AAAAAAAAEACwAMAAEALQAAABsABAAEAAAADyxOKrQADS0BAbkAEQQAsAAA
AAAAAQAuAC8AAQAtAAAAGAACAAIAAAAMKiu5ABcBALYAHVexAAAAAAAJACMAJAABAC0AAAAWAAQA
BAAAAAoqLQEBuQARBACwAAAAAAABADAAIAABAC0AAAAWAAQAAgAAAAoqtAANCSu4ACGwAAAAAAAB
ADEAIAABAC0AAAAYAAQAAgAAAAyyACUrAQG5ABEEALAAAAAAAAEAMgAgAAEALQAAACMAAQACAAAA
DivHAAYSKLArugAqAACwAAAAAQAzAAAAAwABBwACADQAAAAIAAEANwABADUAPQAAAAoAAQA+AEAA
QgAZ
`,
      "base64",
    );

    it("実際の class から中継、ローカル変数、静的メソッドと属性を追跡する", async () => {
      const jar = path.join(dir, "audit.jar");
      fs.writeFileSync(
        jar,
        zipSync({
          "demo/Audit.class": auditClass,
          "demo/Unused.class": new Uint8Array([0]),
        }),
      );
      const libraries = new LibraryIndex();
      const use =
        'import demo.Audit; import demo.LogStartEnd; @LogStartEnd(start="START_X") class Use { void run(Audit a){a.write("NEW"); a.display("UNKNOWN"); a.plain("GLOBAL"); a.text("plain");} }';
      projectFlow.update("Use.java", use);
      await projectFlow.resolve((types) => libraries.read([jar], types));
      expect((await diagnose(use)).map((d) => d.message)).toEqual(
        ["NEW", "UNKNOWN", "GLOBAL", "START_X"].map((k) =>
          expect.stringContaining(k),
        ),
      );
      const again = await libraries.read(
        [jar],
        new Set(["demo.Audit", "demo.LogStartEnd"]),
      );
      expect(again).toContainEqual([
        "MessageSource.getMessage",
        "demo.Audit#label/3:2",
      ]);
    });

    it("参照型の追加時は該当する JAR だけを読み、削除・再追加時は解析済みの結果を使う", async () => {
      const first = path.join(dir, "audit.jar");
      const second = path.join(dir, "labels.jar");
      fs.writeFileSync(
        first,
        zipSync({
          "demo/Audit.class": auditClass,
          "META-INF/MANIFEST.MF": Buffer.from("Manifest-Version: 1.0\n"),
        }),
      );
      fs.writeFileSync(
        second,
        zipSync({
          "demo/Labels.java": Buffer.from(
            "package demo; class Labels {void label(String key){messageSource.getMessage(key,null,null);} }",
          ),
          "demo/TraceAspect.java": Buffer.from(
            "package demo; class TraceAspect {void run(Trace t){messageSource.getMessage(t.code(),null,null);} }",
          ),
        }),
      );
      const libraries = new LibraryIndex();
      const files = [first, second];
      const types = new Set(["demo.Audit"]);
      const audit = ["MessageSource.getMessage", "demo.Audit#label/3:2"];
      const label = ["MessageSource.getMessage", "demo.Labels#label/1:0"];
      const aspect = ["MessageSource.getMessage", "demo.Trace#code"];
      const initial = await libraries.read(files, types);
      expect(initial).toContainEqual(audit);
      expect(initial).toContainEqual(aspect);
      expect(initial).not.toContainEqual(label);

      const read = jest.spyOn(fs.promises, "readFile");
      try {
        types.add("demo.Missing");
        expect(await libraries.read(files, types)).toEqual(initial);
        expect(read).not.toHaveBeenCalled();

        types.add("demo.Labels");
        const both = await libraries.read(files, types);
        expect(both).toEqual(expect.arrayContaining([audit, label, aspect]));
        expect(read.mock.calls.map(([file]) => file)).toEqual([second]);

        read.mockClear();
        types.delete("demo.Audit");
        expect(await libraries.read(files, types)).toEqual([label, aspect]);
        types.add("demo.Audit");
        expect(await libraries.read(files, types)).toEqual(both);
        expect(read).not.toHaveBeenCalled();
      } finally {
        read.mockRestore();
      }
    });

    it("参照型の増減に応じて展開サイズの上限を再評価し、上限外になった解析結果を除く", async () => {
      const jar = path.join(dir, "limited.jar");
      fs.writeFileSync(
        jar,
        zipSync({
          "demo/Large.java": new Uint8Array(4 * 1024 * 1024 + 1),
          "demo/Audit.class": auditClass,
        }),
      );
      const libraries = new LibraryIndex();
      const types = new Set(["demo.Large", "demo.Audit"]);
      expect(await libraries.read([jar], types)).toEqual([]);
      types.delete("demo.Large");
      expect(await libraries.read([jar], types)).toContainEqual([
        "MessageSource.getMessage",
        "demo.Audit#label/3:2",
      ]);
      types.add("demo.Large");
      expect(await libraries.read([jar], types)).toEqual([]);
    });

    it("ソース JAR を優先し、更新されたソースの解析結果でキャッシュを置き換える", async () => {
      const jar = path.join(dir, "audit.jar");
      const source = path.join(dir, "audit-sources.jar");
      fs.writeFileSync(jar, zipSync({ "demo/Audit.class": auditClass }));
      const write = (method: string) =>
        fs.writeFileSync(
          source,
          zipSync({
            "demo/Audit.java": Buffer.from(
              `package demo; class Audit { void ${method}(String key){messageSource.getMessage(key,null,null);} }`,
            ),
          }),
        );
      const libraries = new LibraryIndex();
      const types = new Set(["demo.Audit"]);
      write("translate");
      expect(await libraries.read([jar], types)).toEqual([
        ["MessageSource.getMessage", "demo.Audit#translate/1:0"],
      ]);
      write("changedName");
      expect(await libraries.read([jar], types)).toEqual([
        ["MessageSource.getMessage", "demo.Audit#changedName/1:0"],
      ]);
    });

    it("破損したライブラリや大きいエントリがあっても別のソースから属性を検出する", async () => {
      const files = ["bad.jar", "huge.jar", "aspect-sources.jar"].map((name) =>
        path.join(dir, name),
      );
      fs.writeFileSync(files[0], "not a zip file");
      fs.writeFileSync(files[1], "");
      fs.truncateSync(files[1], 17 * 1024 * 1024);
      fs.writeFileSync(
        files[2],
        zipSync({
          "demo/TraceAspect.java": Buffer.from(
            "package demo; class TraceAspect {void run(Trace t){messageSource.getMessage(t.code(),null,null);} }",
          ),
          "demo/Trace.java": new Uint8Array(5 * 1024 * 1024),
        }),
      );
      expect(
        await new LibraryIndex().read(files, new Set(["demo.Trace"])),
      ).toEqual([["MessageSource.getMessage", "demo.Trace#code"]]);
    });
  });
});
