import { writeFile, findFiles, setupCatalog } from "../mocks/catalog";

import * as vscode from "vscode";

import {
  findPropertyLocation,
  getMessageValueForKey,
  getPropertyValue,
  loadPropertyDefinitions,
} from "../../src/workspace/catalog";

describe("utils.ts", () => {
  let globs: string[];
  beforeEach(() => {
    globs = [];
  });
  setupCatalog(() => globs);

  it.each([
    ["先頭の全角空白", "TEXT=　注文しました", "　注文しました"],
    ["末尾の半角空白", "TEXT=Hello   ", "Hello   "],
    ["エスケープした末尾の空白", "TEXT: Hello\\ ", "Hello "],
    [
      "区切り直後の改行しない空白と末尾のタブ・改ページ",
      "TEXT \t\f: \t\f\u00a0Hi\t\f",
      "\u00a0Hi\t\f",
    ],
    ["継続行の全角空白", "TEXT=first\\\r\n \t\f　続き", "first　続き"],
    ["区切り直後の空白のみの値", "TEXT=  \t\f", ""],
    ["値に含まれる等号", "TEXT \t= =value", "=value"],
    ["ファイル終端の未完の継続記号", "TEXT=Hello\\", "Hello"],
  ])("properties の%sを Java と同じ値で読み込む", async (_, text, expected) => {
    globs = ["messages.properties"];
    findFiles(writeFile("messages.properties", text));
    const uncached = await getMessageValueForKey("TEXT");
    await loadPropertyDefinitions();
    expect([uncached, getPropertyValue("TEXT")]).toEqual([expected, expected]);
  });

  it("キーの先頭と継続行の全角空白をキーに含め、定義範囲を元の位置に合わせる", async () => {
    globs = ["messages.properties"];
    findFiles(writeFile("messages.properties", " \t\f　part\\\n 　key=Found"));
    await loadPropertyDefinitions();
    const key = "　part　key";
    expect(getPropertyValue(key)).toBe("Found");
    expect((await findPropertyLocation(key, true))?.range).toEqual(
      new vscode.Range(new vscode.Position(0, 3), new vscode.Position(1, 5)),
    );
  });

  it("properties の値を一度だけ復号し、Unicode 表記の引数とバックスラッシュを区別する", async () => {
    globs = ["messages.properties"];
    findFiles(
      writeFile(
        "messages.properties",
        [
          "HELLO=\\u3053\\u3093\\u306b\\u3061\\u306f",
          "TOTAL=Total \\u007b0\\u007d",
          "RAW=\\\\u3053",
          "LINE=first\\nsecond\\tend",
          "EMOJI=\\uD83D\\uDE00",
        ].join("\n"),
      ),
    );
    expect(await getMessageValueForKey("HELLO")).toBe("こんにちは");
    await loadPropertyDefinitions();
    expect(getPropertyValue("HELLO")).toBe("こんにちは");
    expect(getPropertyValue("TOTAL")).toBe("Total {0}");
    expect(getPropertyValue("RAW")).toBe("\\u3053");
    expect(getPropertyValue("LINE")).toBe("first\nsecond\tend");
    expect(getPropertyValue("EMOJI")).toBe("😀");
  });
});
