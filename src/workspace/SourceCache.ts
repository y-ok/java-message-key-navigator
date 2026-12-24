import * as vscode from "vscode";
import { javaSnapshot } from "../analysis/java/javaAst";
import type { KotlinIndex } from "../analysis/kotlin/KotlinIndex";
import { projectFlow } from "../analysis/ProjectFlow";
import { diskRevision } from "./catalog";
import { isSource, type SourceDocument } from "./sourceFiles";

// Cap retained text at 8 MiB of UTF-16 and allow at most 16,384 small files.
// Larger workspaces continue to validate uncached files normally.
const maxCharacters = 4 * 1024 * 1024;
const minimumCharge = 256;

/**
 * Retains immutable text instead of holding closed VS Code editors alive.
 */
export class SourceSnapshot implements SourceDocument {
  private java?: ReturnType<typeof javaSnapshot>;
  private kotlin?: ReturnType<KotlinIndex["localSyntax"]>;
  private starts?: number[];
  revision?: ReturnType<typeof diskRevision>;

  /**
   * Captures one local source revision for validation.
   *
   * @param uri Source file in the workspace.
   * @param languageId Language selected by VS Code.
   * @param text Source including the original line endings.
   */
  constructor(
    readonly uri: vscode.Uri,
    readonly languageId: string,
    private readonly text: string,
  ) {}

  /**
   * Shares local syntax with the validators, leaving dependency resolution
   * and all diagnostics to the current scan.
   */
  prepareSyntax() {
    const path = this.uri.fsPath;
    if (path.endsWith(".kt")) {
      this.kotlin = projectFlow.kotlinIndex.localSyntax(
        path,
        this.text,
        this.kotlin,
      );
    } else {
      this.java = javaSnapshot(this.text, this.java);
    }
  }

  /**
   * Returns the exact text associated with the syntax tree.
   */
  getText() {
    return this.text;
  }

  /**
   * Indexes line starts only when diagnostics or type lookups need a position.
   *
   * @param offset UTF-16 offset within the current source.
   */
  positionAt(offset: number) {
    this.starts ??= [
      0,
      ...Array.from(
        this.text.matchAll(/\r\n|\r|\n/g),
        (m) => m.index + m[0].length,
      ),
    ];
    let low = 0;
    let high = this.starts.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (this.starts[mid] <= offset) {
        low = mid;
      } else {
        high = mid;
      }
    }
    return new vscode.Position(low, offset - this.starts[low]);
  }
}

/**
 * Reuses local source snapshots between full scans. A document that was
 * already open can supply syntax but never certifies the contents on disk.
 */
export class SourceCache {
  private readonly files = new Map<string, SourceSnapshot>();
  private characters = 0;

  /**
   * Releases all snapshots when no message files are configured.
   */
  clear() {
    this.files.clear();
    this.characters = 0;
  }

  /**
   * Discards the previous revision when a file changes or leaves the scan.
   *
   * @param path Absolute source path.
   */
  delete(path: string) {
    const prior = this.files.get(path);
    if (prior) {
      this.characters -= Math.max(minimumCharge, prior.getText().length);
      this.files.delete(path);
    }
  }

  /**
   * Prefers open documents, including unsaved edits. Only reuse disk text
   * when file identity and timestamps still match, even after a missed event.
   *
   * @param uri Source found by this scan.
   * @param editor Current open document for the same path, if any.
   */
  async read(
    uri: vscode.Uri,
    editor?: vscode.TextDocument,
  ): Promise<SourceDocument> {
    if (uri.scheme !== "file") {
      return vscode.workspace.openTextDocument(uri);
    }
    const path = uri.fsPath;
    const cached = this.files.get(path);
    const live = editor?.isClosed ? undefined : editor;
    let revision: ReturnType<typeof diskRevision>;
    if (!live) {
      try {
        revision = diskRevision(path, cached?.revision);
      } catch {
        // An inaccessible local path may still be readable through VS Code.
      }
      if (revision && cached?.revision === revision) {
        return cached;
      }
    }
    const document = live ?? (await vscode.workspace.openTextDocument(uri));
    if (!isSource(document)) {
      this.delete(path);
      return document;
    }
    const text = document.getText();
    // The file may have been opened for editing while the request was pending.
    if (document.isDirty) {
      revision = undefined;
    }
    if (cached) {
      if (cached.getText() === text) {
        cached.revision = revision;
        return cached;
      }
      this.delete(path);
    }
    const charge = Math.max(minimumCharge, text.length);
    if (this.characters + charge > maxCharacters) {
      return document;
    }
    const snapshot = new SourceSnapshot(uri, document.languageId, text);
    snapshot.revision = revision;
    this.files.set(path, snapshot);
    this.characters += charge;
    return snapshot;
  }
}
