import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { validatePlaceholders } from "../../src/validation/placeholderDiagnostics";
import { validateProperties } from "../../src/validation/keyDiagnostics";
import * as utils from "../../src/workspace/catalog";

jest.mock("vscode", () => {
  const actual = jest.requireActual("vscode");
  return {
    __esModule: true,
    ...actual,
    workspace: { getConfiguration: jest.fn(), findFiles: jest.fn() },
    DiagnosticSeverity: { Error: 0, Warning: 1 },
    Position: class {
      constructor(
        public line: number,
        public character: number,
      ) {}
      translate(lines: number, characters: number) {
        return new vscode.Position(
          this.line + lines,
          this.character + characters,
        );
      }
    },
    Range: class {
      constructor(
        public start: any,
        public end: any,
      ) {}
    },
    Diagnostic: class {
      public code: any;
      constructor(
        public range: any,
        public message: string,
        public severity: any,
      ) {
        this.code = undefined;
      }
    },
  };
});

jest.mock("../../src/workspace/outputChannel", () => ({
  __esModule: true,
  outputChannel: { appendLine: jest.fn() },
}));

export let directory: string;

export async function diagnose(source: string) {
  const document = {
    uri: { fsPath: "/src/Example.java" },
    languageId: "java",
    getText: () => source,
    positionAt(offset: number) {
      const lines = source.slice(0, offset).split("\n");
      return new vscode.Position(
        lines.length - 1,
        lines[lines.length - 1].length,
      );
    },
  } as vscode.TextDocument;
  const keys = { set: jest.fn() } as unknown as vscode.DiagnosticCollection;
  const placeholders = {
    set: jest.fn(),
  } as unknown as vscode.DiagnosticCollection;
  await validateProperties(document, keys, [], {
    reloadPropertyDefinitions: false,
  });
  await validatePlaceholders(document, placeholders);

  return [keys, placeholders].flatMap(({ set }) => {
    expect(set).toHaveBeenCalledWith(document.uri, expect.any(Array));
    return (set as jest.Mock).mock.calls[0][1] as vscode.Diagnostic[];
  });
}

export function describeJavaDiagnostics(tests: () => void) {
  describe("Java ソースからのメッセージ診断", () => {
    beforeAll(async () => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), "jmk-validation-"));
      const file = path.join(directory, "messages.properties");
      fs.writeFileSync(
        file,
        [
          "ready=Ready",
          "error.404=Not found",
          "greeting=Hello {0}",
          "START001=Start",
          "END001=End",
          "EXC001=Exception",
          "AUDIT001=Recorded {0}",
          "AUDIT002=Completed {0}",
          "order.created=Created",
          "order.cancelled=Cancelled",
        ].join("\n"),
      );
      (vscode.workspace.findFiles as jest.Mock).mockResolvedValue([
        { fsPath: file },
      ]);
      await utils.loadPropertyDefinitions(["messages.properties"]);
    });

    afterAll(() => {
      fs.rmSync(directory, { recursive: true, force: true });
    });

    tests();
  });
}
