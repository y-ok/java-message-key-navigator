import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import { referencedKeys } from "./inference";
import { javaFacts, type ConstantReferences } from "./javaFlow";
import { outputChannel } from "./outputChannel";
import { projectFlow } from "./projectFlow";
import {
  isApplicationJava,
  isGeneratedSource,
  prepareKotlin,
  relativeSourcePath,
  sourceExcludes,
} from "./source";
import { ignoreUnusedKey, unusedKeySettings } from "./unusedKeySettings";
import { isExcludedFile, messageKeyRanges, type PropertyRanges } from "./utils";

type MessageFile = { uri: vscode.Uri; keys: PropertyRanges };
type PendingAction = {
  delete: string;
  ignore?: string;
  key: string;
  version: number;
  warning: vscode.Diagnostic;
};

/**
 * Returns open local files, ignoring virtual documents such as Git diffs.
 */
function openFiles() {
  return (vscode.workspace.textDocuments ?? []).filter(
    (doc) => doc.uri.scheme === "file",
  );
}

/**
 * Formats the warning used to identify the key when offering a fix.
 *
 * @param key Decoded message key.
 */
function unusedMessage(key: string) {
  return `Potentially unused message key: '${key}'`;
}

/**
 * Renders a decoded key as a single inline code span. A delimiter longer
 * than any run of backticks keeps Markdown in the key literal.
 *
 * @param key Message key shown beside the hover actions.
 */
function inlineKey(key: string) {
  const label = key.replace(/[\t\n\f\r]/g, (char) =>
    JSON.stringify(char).slice(1, -1),
  );
  let width = 1;
  for (const [run] of label.matchAll(/`+/g)) {
    width = Math.max(width, run.length + 1);
  }
  const delimiter = "`".repeat(width);
  const padding = /^`|`$/.test(label) ? " " : "";
  return `${delimiter}${padding}${label}${padding}${delimiter}`;
}

/**
 * Tracks references by source file. A key is used across all selected message
 * files while at least one source file references it.
 */
export class UnusedMessageKeys
  implements vscode.CodeActionProvider, vscode.HoverProvider
{
  static readonly deleteCommand =
    "java-message-key-navigator.deleteUnusedMessageKey";
  static readonly ignoreCommand =
    "java-message-key-navigator.ignoreUnusedMessageKey";
  private readonly hoverLinks = new WeakMap<
    vscode.TextDocument,
    PendingAction
  >();
  private readonly quickFixes = new WeakMap<
    vscode.TextDocument,
    PendingAction
  >();
  private settings = unusedKeySettings();
  private scanVersion = 0;
  readonly diagnostics =
    vscode.languages.createDiagnosticCollection("unusedMessageKeys");
  private definitions = new Map<string, MessageFile>();
  private readonly published = new Map<string, vscode.Diagnostic[]>();
  readonly kotlinFiles = new Map<string, vscode.Uri>();
  private readonly dynamic = new Map<
    string,
    { prefix: string; suffix: string }[]
  >();
  private readonly sources = new Map<string, Set<string>>();
  private readonly constants = new Map<string, ConstantReferences>();
  private readonly counts = new Map<string, number>();
  private readonly unconfirmed = new Set<string>();
  private ready = false;
  private canHideHover?: boolean;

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
  private refreshPendingSources(files: readonly vscode.TextDocument[]) {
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
    this.settings = unusedKeySettings();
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
    this.sources.clear();
    this.dynamic.clear();
    this.constants.clear();
    this.counts.clear();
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
    return uri.scheme === "file" && this.sources.has(uri.fsPath);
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
  updateSource(path: string, text?: string, references?: Set<string>) {
    if (!this.settings.enabled) {
      return;
    }
    const wasEmpty = this.sources.size === 0;
    const previous = this.sources.get(path);
    const next =
      references ??
      (text === undefined ? new Set<string>() : referencedKeys(text, path));
    const kotlin = path.endsWith(".kt");
    const syntax =
      kotlin && text !== undefined
        ? projectFlow.kotlinIndex.read(path, text)
        : undefined;
    const facts =
      text === undefined ? undefined : (syntax?.facts ?? javaFacts(text));
    if (facts?.possibleKeys) {
      for (const key of facts.possibleKeys) {
        next.add(key);
      }
    }
    let constantsChanged = false;
    if (facts?.constants) {
      constantsChanged = !isDeepStrictEqual(
        this.constants.get(path),
        facts.constants,
      );
      this.constants.set(path, facts.constants);
    } else if (this.constants.size) {
      constantsChanged = this.constants.delete(path);
    }
    let patternsChanged = false;
    if (kotlin) {
      const patterns = syntax?.dynamic ?? [];
      if (patterns.length) {
        patternsChanged = !isDeepStrictEqual(this.dynamic.get(path), patterns);
        this.dynamic.set(path, patterns);
      } else {
        patternsChanged = this.dynamic.delete(path);
      }
    }
    if (text !== undefined) {
      this.sources.set(path, next);
    } else {
      this.sources.delete(path);
    }
    const refreshAll =
      this.unconfirmed.delete(path) ||
      wasEmpty !== (this.sources.size === 0) ||
      constantsChanged ||
      patternsChanged;
    const changed: string[] = [];
    for (const key of previous ?? []) {
      if (!next.has(key)) {
        const remaining = this.counts.get(key)! - 1;
        if (remaining) {
          this.counts.set(key, remaining);
        } else {
          this.counts.delete(key);
          changed.push(key);
        }
      }
    }
    for (const key of next) {
      if (!previous?.has(key)) {
        const count = this.counts.get(key) ?? 0;
        this.counts.set(key, count + 1);
        if (!count) {
          changed.push(key);
        }
      }
    }
    if (!this.ready) {
      return;
    }
    if (refreshAll) {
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
    try {
      const text = editor?.getText() ?? (await readFile(uri.fsPath, "utf8"));
      if (uri.fsPath.endsWith(".kt")) {
        await prepareKotlin();
      }
      this.updateSource(uri.fsPath, text);
    } catch (error) {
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
        !this.sources.has(uri.fsPath) &&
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
    if (!this.sources.size) {
      this.clearWarnings();
      return;
    }
    // Resolve after indexing so the order of callers and fields is immaterial.
    const reads = new Set<string>();
    const referenced = new Set<string>();
    for (const file of this.constants.values()) {
      for (const name of file.reads) {
        reads.add(name);
      }
    }
    for (const file of this.constants.values()) {
      for (const [name, key] of file.definitions) {
        if (reads.has(name)) {
          referenced.add(key);
        }
      }
    }
    const patterns = [...this.dynamic.values()].flat();
    for (const { uri, keys } of files) {
      const previous = this.published.get(uri.fsPath);
      const reusable = previous && new Map(previous.map((d) => [d.message, d]));
      const warnings: vscode.Diagnostic[] = [];
      for (const [key, { range }] of keys) {
        if (
          this.counts.has(key) ||
          referenced.has(key) ||
          this.settings.ignored.has(key) ||
          patterns.some(
            ({ prefix, suffix }) =>
              key.startsWith(prefix) && key.endsWith(suffix),
          )
        ) {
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
   * Resolves a warning by location and message, including when VS Code
   * supplies a copy of the diagnostic to a quick fix.
   *
   * @param uri Properties file containing the warning.
   * @param range Source range of the key.
   * @param message Expected diagnostic text.
   */
  private currentWarning(
    uri: vscode.Uri,
    range: vscode.Range,
    message: string,
  ) {
    if (this.unconfirmed.size) {
      return;
    }
    return this.diagnostics
      .get(uri)
      ?.find((item) => item.message === message && item.range.isEqual(range));
  }

  /**
   * Checks the current warning and source spelling before removing the
   * definition, including any continuation lines.
   *
   * @param document Properties editor containing the definition.
   * @param warning Warning selected through the hover or quick fix.
   */
  private deletionFor(
    document: vscode.TextDocument,
    warning: vscode.Diagnostic,
  ) {
    if (!this.currentWarning(document.uri, warning.range, warning.message)) {
      return;
    }
    const keys = messageKeyRanges(document);
    for (const [key, entry] of keys) {
      if (
        !entry.readOnly &&
        entry.range.isEqual(warning.range) &&
        warning.message === unusedMessage(key)
      ) {
        const edit = new vscode.WorkspaceEdit();
        const range =
          entry.commentStart === undefined
            ? new vscode.Range(
                document.lineAt(entry.range.start.line).range.start,
                document.lineAt(entry.lastLine).rangeIncludingLineBreak.end,
              )
            : new vscode.Range(
                entry.range.start,
                new vscode.Position(entry.lastLine, entry.commentStart),
              );
        edit.delete(document.uri, range);
        return { key, edit };
      }
    }
  }

  /**
   * Shows the key with separate one-time tokens for Delete and Ignore.
   * Neither command accepts a key or file path from the Markdown.
   *
   * @param document Properties editor under the pointer.
   * @param position Position where the hover was requested.
   */
  provideHover(document: vscode.TextDocument, position: vscode.Position) {
    const file = this.definitions.get(document.uri.fsPath);
    if (!file || !this.ready) {
      return;
    }
    for (const [key, { range, readOnly }] of file.keys) {
      if (!range.contains(position)) {
        continue;
      }
      const warning = this.currentWarning(
        document.uri,
        range,
        unusedMessage(key),
      );
      if (!warning) {
        return;
      }
      const actions = {
        delete: randomUUID(),
        ignore: randomUUID(),
        key,
        version: document.version,
        warning,
      };
      this.hoverLinks.set(document, actions);
      const { deleteCommand, ignoreCommand } = UnusedMessageKeys;
      const link = new vscode.MarkdownString(
        [
          inlineKey(key),
          !readOnly &&
            `[Delete](command:${deleteCommand}?${encodeURIComponent(JSON.stringify([actions.delete]))})`,
          `[Ignore](command:${ignoreCommand}?${encodeURIComponent(JSON.stringify([actions.ignore]))})`,
        ]
          .filter(Boolean)
          .join("\u2003"),
      );
      // The bundled VS Code typings predate per-command Markdown trust.
      Object.assign(link, {
        isTrusted: { enabledCommands: [deleteCommand, ignoreCommand] },
      });
      return new vscode.Hover(link, range);
    }
  }

  /**
   * Resolves an action against the original open document. Account for source
   * edits still waiting for debounced validation before acting on the warning.
   *
   * @param action Hover link that was clicked.
   * @param token Single-use identifier for this action.
   */
  async handleHover(action: "delete" | "ignore", token: unknown) {
    const files = openFiles();
    for (const document of files) {
      const actions =
        action === "delete" && this.quickFixes.get(document)?.delete === token
          ? this.quickFixes
          : this.hoverLinks;
      const link = actions.get(document);
      if (!link || link[action] !== token) {
        continue;
      }
      actions.delete(document);
      if (document.version !== link.version) {
        return;
      }
      this.refreshPendingSources(files);
      if (action === "ignore") {
        const isCurrent = () =>
          !document.isClosed &&
          document.version === link.version &&
          !!this.currentWarning(
            document.uri,
            link.warning.range,
            link.warning.message,
          );
        if (!isCurrent() || !(await ignoreUnusedKey(link.key, isCurrent))) {
          return;
        }
      } else {
        const deletion = this.deletionFor(document, link.warning);
        if (!deletion || !(await vscode.workspace.applyEdit(deletion.edit))) {
          return;
        }
      }
      // Older VS Code releases do not provide an action to hide the hover.
      const hideHover = "editor.action.hideHover";
      this.canHideHover ??= (await vscode.commands.getCommands(true)).includes(
        hideHover,
      );
      if (this.canHideHover) {
        await vscode.commands.executeCommand(hideHover);
      }
      return;
    }
  }

  /**
   * Offers a single, undoable editor change for a current unused-key warning.
   *
   * @param document Selected properties file.
   * @param range Location where the quick fix was requested.
   * @param context Diagnostics reported for that location.
   */
  provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext,
  ) {
    const warning = context.diagnostics.find(
      (diagnostic) =>
        diagnostic.code === "unusedMessageKey" &&
        diagnostic.range.intersection(range),
    );
    if (!warning) {
      return [];
    }
    const files = openFiles();
    this.refreshPendingSources(files);
    const deletion = this.deletionFor(document, warning);
    if (!deletion) {
      return [];
    }
    const action = new vscode.CodeAction(
      `Delete unused message key '${deletion.key}'`,
      vscode.CodeActionKind.QuickFix,
    );
    action.diagnostics = [warning];
    // An open source can gain a reference while the quick-fix menu is open.
    // In that case defer the edit until the command rechecks the warning.
    if (files.some((file) => this.tracksSource(file.uri))) {
      const token = randomUUID();
      this.quickFixes.set(document, {
        delete: token,
        version: document.version,
        warning,
        key: deletion.key,
      });
      action.command = {
        command: UnusedMessageKeys.deleteCommand,
        title: action.title,
        arguments: [token],
      };
    } else {
      action.edit = deletion.edit;
    }
    return [action];
  }
}
