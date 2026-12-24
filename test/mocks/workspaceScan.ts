import {
  openTextDocument,
  findFiles,
  getConfiguration,
  createFileSystemWatcher,
  mockWorkspace,
  getCommandHandler,
  makeJavaDoc,
  context,
} from "./extension";
import {
  directory,
  file,
  command,
  describeUnusedKeys,
} from "./messageWorkspace";

import * as fs from "fs";
import * as path from "path";
import type { Uri } from "vscode";

import * as PropertyValidator from "../../src/validation/keyDiagnostics";
import * as diagnostic from "../../src/validation/placeholderDiagnostics";
import { activate } from "../../src/extension";
import * as utils from "../../src/workspace/catalog";

export let main: string;
export let page: string;
export let other: string;
export let code: Map<string, string>;
export const validate = jest.mocked(PropertyValidator.validateProperties);
export const placeholders = jest.mocked(diagnostic.validatePlaceholders);
export async function index(paths = [file], enabled = true) {
  const globs = paths.map((p) => path.basename(p));
  getConfiguration.mockReturnValue({
    get: (name: string, fallback: unknown) =>
      name === "propertyFileGlobs"
        ? globs
        : name === "enableUnusedKeyWarnings"
          ? enabled
          : fallback,
  });
  findFiles.mockImplementation(async (glob: string) => {
    const files =
      glob === "**/*.kt"
        ? [page]
        : glob.endsWith(".java")
          ? [main, other]
          : paths.filter((p) => path.basename(p) === glob);
    return files.map((fsPath) => ({ fsPath }));
  });
  await activate(context);
  mockWorkspace.workspaceFolders = [{ uri: { fsPath: directory } }];
  await getCommandHandler(command)();
  const keys = validate.mock.calls[0][1];
  const counts = placeholders.mock.calls[0][1];
  openTextDocument.mockClear();
  findFiles.mockClear();
  jest.mocked(utils.loadPropertyDefinitions).mockClear();
  return { keys, counts };
}

export function watcher(target: string) {
  const index = createFileSystemWatcher.mock.calls.findIndex(
    ([glob]) => glob === path.basename(target),
  );
  return createFileSystemWatcher.mock.results[index].value;
}

export function opened() {
  return openTextDocument.mock.calls.map(([uri]) => uri.fsPath);
}

export const uri = (fsPath: string) => ({ fsPath, scheme: "file" }) as Uri;
export const scan = () => getCommandHandler(command)();

export async function start() {
  for (const [name, text] of code) {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, text);
  }
  findFiles.mockImplementation(async (glob: string) => {
    if (glob === "messages.properties") {
      return [uri(file)];
    }
    return [...code.keys()]
      .filter((name) => glob.endsWith(path.extname(name)))
      .map(uri);
  });
  openTextDocument.mockImplementation(async ({ fsPath }) => {
    const text = fs.readFileSync(fsPath, "utf8");
    return {
      ...makeJavaDoc(fsPath, () => text),
      languageId: fsPath.endsWith(".kt") ? "kotlin" : "java",
      positionAt: (offset: number) => {
        const lines = text.slice(0, offset).split(/\r\n|\n|\r/);
        return {
          line: lines.length - 1,
          character: lines.at(-1)!.length,
        };
      },
    };
  });
  await activate(context);
  mockWorkspace.workspaceFolders = [{ uri: uri(directory) }];
  await scan();
  openTextDocument.mockClear();
  return {
    keys: validate.mock.calls[0][1],
    counts: placeholders.mock.calls[0][1],
  };
}

export function describeDefinitionChanges(tests: () => void) {
  describeUnusedKeys(() => {
    describe("メッセージ保存時の差分検証", () => {
      beforeEach(() => {
        main = path.join(directory, "src/main/java/Service.java");
        other = path.join(directory, "src/main/java/Other.java");
        page = path.join(directory, "src/main/kotlin/Page.kt");
        code = new Map([
          [main, 'messageSource.getMessage("MSG001", null, locale);'],
          [
            page,
            'fun run() = messageSource.getMessage("MSG001", null, locale)',
          ],
          [other, 'messageSource.getMessage("OTHER", null, locale);'],
        ]);
        openTextDocument.mockImplementation(async ({ fsPath }) => ({
          uri: { fsPath, scheme: "file" },
          languageId: fsPath === page ? "kotlin" : "java",
          getText: () => code.get(fsPath),
          positionAt: (character: number) => ({ line: 0, character }),
        }));
        validate.mockImplementation(
          jest.requireActual("../../src/validation/keyDiagnostics")
            .validateProperties,
        );
        placeholders.mockImplementation(
          jest.requireActual("../../src/validation/placeholderDiagnostics")
            .validatePlaceholders,
        );
      });

      tests();
    });
  });
}

export function describeWorkspaceScan(tests: () => void) {
  describeDefinitionChanges(() => {
    describe("一括検証でのソースの再利用", tests);
  });
}
