import { readFile } from "node:fs/promises";
import * as vscode from "vscode";
import { referencedKeys } from "../analysis/inference";
import { javaFacts } from "../analysis/java/javaFlow";
import { messageLinks } from "../workspace/ranges";
import { UsageIndex } from "./UsageIndex";
import { outputChannel } from "../workspace/outputChannel";
import { projectFlow } from "../analysis/ProjectFlow";
import {
  isApplicationJava,
  isGeneratedSource,
  prepareKotlin,
  relativeSourcePath,
  sourceExcludes,
} from "../workspace/sourceFiles";
import { messageKeyUsageSettings } from "../settings/messageKeyUsageSettings";
import {
  isExcludedFile,
  messageKeyRanges,
  type PropertyRanges,
} from "../workspace/catalog";

type MessageFile = { uri: vscode.Uri; keys: PropertyRanges };
/**
 * Returns open local files, ignoring virtual documents such as Git diffs.
 */
export function openFiles() {
  return (vscode.workspace.textDocuments ?? []).filter(
    (doc) => doc.uri.scheme === "file",
  );
}

/**
 * Formats the warning used to identify the key when offering a fix.
 *
 * @param key Decoded message key.
 */
export function unusedMessage(key: string) {
  return `Potentially unused message key: '${key}'`;
}

/**
 * Tracks references by source file. A key is used across all selected message
 * files while at least one source file references it.
 */
export class MessageKeyUsageDiagnostics {
  private readonly usage = new UsageIndex();
  private settings = messageKeyUsageSettings();
  private scanVersion = 0;
  readonly diagnostics =
    vscode.languages.createDiagnosticCollection("unusedMessageKeys");
  private definitions = new Map<string, MessageFile>();
  private readonly published = new Map<string, vscode.Diagnostic[]>();
  readonly kotlinFiles = new Map<string, vscode.Uri>();
  private readonly unconfirmed = new Set<string>();
  private ready = false;

  /**
   * Shares pending editor changes with both deletion entry points.
   *
   * @param pendingSources Documents waiting for validation.
   */
  constructor(private readonly pendingSources: ReadonlyMap<string, unknown>) {}

  /**
   * Refreshes references edited since the last scan before offering a deletion.
   *
   * @param files Local documents that may still have pending source edits.
   */
  refreshPendingSources(files: readonly vscode.TextDocument[]) {
    for (const source of files) {
      if (
        this.pendingSources.has(source.uri.fsPath) &&
        this.tracksSource(source.uri)
      ) {
        this.updateSource(source.uri.fsPath, source.getText());
      }
    }
  }

  /**
   * Replaces the selected definitions, preserving unsaved editor content.
   *
   * @param files Effective definitions from the properties loader.
   */
  setDefinitions(files: Map<vscode.Uri, PropertyRanges>) {
    const next = new Map<string, MessageFile>();
    const changed = new Set<MessageFile>();
    for (const [uri, keys] of files) {
      const file = { uri, keys };
      next.set(uri.fsPath, file);
      if (this.definitions.get(uri.fsPath)?.keys !== keys) {
        changed.add(file);
      }
    }
    for (const [path, file] of this.definitions) {
      if (!next.has(path) && this.published.delete(path)) {
        this.diagnostics.delete(file.uri);
      }
    }
    this.definitions = next;
    this.refreshOpenProperties(changed);
  }

  /**
   * Refreshes individual exclusions without scanning sources again. Disabling
   * cancels the current scan and removes only the unused-key diagnostics.
   *
   * @returns Whether detection was resumed and needs a fresh source scan.
   */
  reloadSettings() {
    const wasEnabled = this.settings.enabled;
    this.settings = messageKeyUsageSettings();
    if (!this.settings.enabled) {
      this.begin();
      return false;
    }
    if (!wasEnabled) {
      this.refreshOpenProperties();
      return true;
    }
    this.publish();
    return false;
  }

  /**
   * Overlays unsaved properties when files load or detection resumes.
   *
   * @param changed Files with new ranges from the property loader.
   */
  private refreshOpenProperties(changed = new Set<MessageFile>()) {
    if (!this.settings.enabled) {
      return;
    }
    for (const doc of openFiles()) {
      const file = this.definitions.get(doc.uri.fsPath);
      if (file && (doc.isDirty || changed.has(file) || !this.ready)) {
        file.keys = messageKeyRanges(doc);
        changed.add(file);
      }
    }
    this.publish(changed);
  }

  /**
   * Refreshes the selected file from its editor, including unsaved edits.
   *
   * @param document Properties document opened, focused or changed.
   * @param ranges Ranges already parsed for an editor change.
   * @returns Whether this file participates in unused-key detection.
   */
  updateProperties(document: vscode.TextDocument, ranges?: PropertyRanges) {
    const file = this.definitions.get(document.uri.fsPath);
    if (!file || !this.settings.enabled) {
      return false;
    }
    file.keys = ranges ?? messageKeyRanges(document);
    this.publish([file]);
    return true;
  }

  /**
   * Suppresses warnings until the workspace has been completely indexed.
   */
  begin() {
    this.scanVersion++;
    this.ready = false;
    this.clearWarnings();
    this.usage.clear();
    this.unconfirmed.clear();
  }

  /**
   * Indicates whether a workspace search must include references outside
   * the application source directories.
   */
  get needsScan() {
    return this.settings.enabled && !this.ready && this.definitions.size > 0;
  }

  /**
   * Checks whether edits belong to an indexed workspace source.
   *
   * @param uri Editor URI, excluding historical revisions.
   */
  tracksSource(uri: vscode.Uri) {
    return uri.scheme === "file" && this.usage.tracks(uri.fsPath);
  }

  /**
   * Block stale actions until the saved references have been restored.
   *
   * @param uri Source closed with edits since its last scan.
   */
  invalidateSource(uri: vscode.Uri) {
    if (this.tracksSource(uri)) {
      this.unconfirmed.add(uri.fsPath);
    }
  }

  /**
   * Replaces one file's references or removes them after deletion. Store even
   * keys without definitions so adding a definition needs no new source scan.
   *
   * @param path Source file path.
   * @param text Current source, or undefined for a deleted file.
   * @param references Possible keys already collected by source validation.
   */
  updateSource(
    path: string,
    text?: string,
    references?: ReturnType<typeof referencedKeys>,
  ) {
    if (!this.settings.enabled) {
      return;
    }
    const source =
      references ??
      (text === undefined ? undefined : referencedKeys(text, path));
    let next = source?.keys;
    const kotlin = path.endsWith(".kt");
    const syntax =
      kotlin && text !== undefined
        ? projectFlow.kotlinIndex.read(path, text)
        : undefined;
    const facts =
      text === undefined ? undefined : (syntax?.facts ?? javaFacts(text));
    if (facts?.possibleKeys) {
      // Possible method arguments must never expand as constraint descriptors.
      next = new Set(next);
      for (const key of facts.possibleKeys) {
        next.add(key);
      }
    }

    // Resolution may fail for ambiguous owners or declarations outside
    // the application tree. Retain their qualified reads for the usage pass.
    const constants =
      source?.fields || source?.unresolved || facts?.constantReads
        ? {
            definitions: source?.fields ?? new Map<string, string>(),
            reads: facts?.constantReads ?? new Set<string>(),
            messageReads: source?.unresolved,
          }
        : undefined;
    const { changed, refreshAll } = this.usage.update(
      path,
      next,
      constants,
      kotlin ? (syntax?.dynamic ?? []) : undefined,
      source?.ambiguous,
      source?.validation,
    );
    const confirmed = this.unconfirmed.delete(path);
    if (!this.ready) {
      return;
    }
    if (confirmed || refreshAll) {
      this.publish();
    } else if (changed.length) {
      // A key can occur in several message files, including fallback files.
      this.publish(
        [...this.definitions.values()].filter((file) =>
          changed.some((key) => file.keys.has(key)),
        ),
      );
    }
  }

  /**
   * Indexes a source file outside the regular validation pass. Suppress all
   * unused warnings if a source could not be read.
   *
   * @param uri Source file to inspect.
   * @param editor Current editor if the source is open.
   */
  private async readSource(uri: vscode.Uri, editor?: vscode.TextDocument) {
    const version = this.scanVersion;
    try {
      const text = editor?.getText() ?? (await readFile(uri.fsPath, "utf8"));
      if (uri.fsPath.endsWith(".kt")) {
        await prepareKotlin();
      }
      if (version === this.scanVersion) {
        this.updateSource(uri.fsPath, text);
      }
    } catch (error) {
      if (version !== this.scanVersion) {
        return;
      }
      this.unconfirmed.add(uri.fsPath);
      this.clearWarnings();
      outputChannel.appendLine(
        `[Error] Could not index ${uri.fsPath}: ${error}`,
      );
    }
  }

  /**
   * Completes a full scan with test sources and nonstandard layouts.
   * Files already parsed by normal validation are never reopened here.
   *
   * @param javaFiles Java files discovered by the current workspace scan.
   */
  async finish(javaFiles?: readonly vscode.Uri[]) {
    if (!this.needsScan) {
      return;
    }
    const version = this.scanVersion;
    const files =
      javaFiles ??
      (await vscode.workspace.findFiles("**/*.java", sourceExcludes));
    if (version !== this.scanVersion) {
      return;
    }
    const open = new Map(openFiles().map((doc) => [doc.uri.fsPath, doc]));
    for (const uri of [...files, ...this.kotlinFiles.values()]) {
      if (
        !this.usage.tracks(uri.fsPath) &&
        !isGeneratedSource(relativeSourcePath(uri))
      ) {
        await this.readSource(uri, open.get(uri.fsPath));
        if (version !== this.scanVersion) {
          return;
        }
      }
    }
    this.ready = true;
    this.publish();
  }

  /**
   * Refreshes a source outside the standard Java watcher without revalidating
   * the rest of the workspace.
   *
   * @param uri Created or changed source file.
   */
  async refreshSource(uri: vscode.Uri) {
    const relative = relativeSourcePath(uri);
    if (
      !this.ready ||
      (isApplicationJava(relative) && !isExcludedFile(uri.fsPath)) ||
      isGeneratedSource(relative)
    ) {
      return;
    }
    const editor = openFiles().find((doc) => doc.uri.fsPath === uri.fsPath);
    await this.readSource(uri, editor);
  }

  /**
   * Discards previously published ranges when the source index is incomplete.
   */
  private clearWarnings() {
    this.published.clear();
    this.diagnostics.clear();
  }

  /**
   * Updates the affected files, reusing diagnostics whose keys and ranges
   * still match. VS Code replaces all diagnostics for a URI on each set.
   *
   * @param files Files affected by definition or reference changes.
   */
  private publish(files: Iterable<MessageFile> = this.definitions.values()) {
    if (!this.ready || this.unconfirmed.size) {
      return;
    }
    if (this.usage.empty) {
      this.clearWarnings();
      return;
    }
    const links: Map<string, string[]>[] = [];
    for (const file of this.definitions.values()) {
      const edges = messageLinks.get(file.keys);
      if (edges) {
        links.push(edges);
      }
    }
    const { used, selectionChanged } = this.usage.usageCheck((key) => {
      for (const file of this.definitions.values()) {
        if (file.keys.has(key)) {
          return true;
        }
      }
      return false;
    }, links);
    if (selectionChanged) {
      // The alternatives may be defined in different message files.
      files = this.definitions.values();
    }
    for (const { uri, keys } of files) {
      const previous = this.published.get(uri.fsPath);
      const reusable = previous && new Map(previous.map((d) => [d.message, d]));
      const warnings: vscode.Diagnostic[] = [];
      for (const [key, { range }] of keys) {
        if (this.settings.ignored.has(key) || used(key)) {
          continue;
        }
        const message = unusedMessage(key);
        const existing = reusable?.get(message);
        if (existing?.range.isEqual(range)) {
          warnings.push(existing);
          continue;
        }
        const warning = new vscode.Diagnostic(
          range,
          message,
          vscode.DiagnosticSeverity.Warning,
        );
        warning.code = "unusedMessageKey";
        warning.source = "Java Message Key Navigator";
        warnings.push(warning);
      }
      if (
        previous &&
        previous.length === warnings.length &&
        warnings.every((warning, index) => warning === previous[index])
      ) {
        continue;
      }
      if (warnings.length) {
        this.published.set(uri.fsPath, warnings);
        this.diagnostics.set(uri, warnings);
      } else if (previous) {
        this.published.delete(uri.fsPath);
        this.diagnostics.delete(uri);
      }
    }
  }

  /**
   * Exposes the selected definition only after reference discovery finishes.
   *
   * @param path Absolute message file path.
   */
  activeFile(path: string) {
    return this.ready ? this.definitions.get(path) : undefined;
  }

  /**
   * Resolves a warning by location and message, including when VS Code
   * supplies a copy of the diagnostic to a quick fix.
   *
   * @param uri Properties file containing the warning.
   * @param range Source range of the key.
   * @param message Expected diagnostic text.
   */
  currentWarning(uri: vscode.Uri, range: vscode.Range, message: string) {
    if (this.unconfirmed.size) {
      return;
    }
    return this.diagnostics
      .get(uri)
      ?.find((item) => item.message === message && item.range.isEqual(range));
  }
}
