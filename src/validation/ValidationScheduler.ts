import type * as vscode from "vscode";
import { outputChannel } from "../workspace/outputChannel";

/**
 * Serializes file events while keeping editor debounces independent.
 * One scheduler belongs to one activation of the extension.
 */
export class ValidationScheduler implements vscode.Disposable {
  private tail = Promise.resolve();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly messages = new Map<string, vscode.TextDocument>();

  get idle() {
    return this.tail;
  }
  get pending(): ReadonlyMap<string, unknown> {
    return this.timers;
  }
  get pendingMessages(): ReadonlyMap<string, vscode.TextDocument> {
    return this.messages;
  }

  /**
   * Runs a validation task after earlier queued tasks have finished.
   *
   * @param task Validation work to append to the queue.
   */
  enqueue(task: () => Promise<void>) {
    this.tail = this.tail.then(task).catch((err) => {
      outputChannel.appendLine(`[Error] Validation queue failed: ${err}`);
    });
    return this.tail;
  }

  /**
   * Replaces a pending document timer, retaining pending message edits for F12.
   *
   * @param uri Document to debounce.
   * @param delay Idle time in milliseconds.
   * @param task Operation to perform after the timer expires.
   * @param message Message editor for pending navigation requests.
   */
  schedule(
    uri: vscode.Uri,
    delay: number,
    task: () => void,
    message?: vscode.TextDocument,
  ) {
    this.cancel(uri);
    const path = uri.fsPath;
    if (message) {
      this.messages.set(path, message);
    }
    this.timers.set(
      path,
      setTimeout(() => {
        this.timers.delete(path);
        this.messages.delete(path);
        task();
      }, delay),
    );
  }

  /**
   * Cancels pending validation for a source document.
   *
   * @param uri Document whose validation timer should be cleared.
   */
  cancel(uri: vscode.Uri) {
    const cacheKey = uri.fsPath;
    const timer = this.timers.get(cacheKey);
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    this.messages.delete(cacheKey);
    this.timers.delete(cacheKey);
  }

  /**
   * Stops delayed editor work before the associated collections are released.
   */
  dispose() {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.messages.clear();
  }
}
