import * as vscode from "vscode";
import { yamlPattern } from "../settings/messageFiles";
import { isExcludedFile } from "../workspace/catalog";
import { KOTLIN_PATTERN } from "../workspace/patterns";
import { MessageKeyCompletionProvider } from "./MessageKeyCompletionProvider";
import type { MessageKeyUsageActions } from "./MessageKeyUsageActions";
import { PropertiesDefinitionProvider } from "./PropertiesDefinitionProvider";
import { PropertiesHoverProvider } from "./PropertiesHoverProvider";
import { PropertiesQuickFixProvider } from "./PropertiesQuickFixProvider";

/**
 * Filters hover results so excluded files never trigger provider logic.
 */
class FilteredHoverProvider implements vscode.HoverProvider {
  constructor(private readonly base: vscode.HoverProvider) {}

  /**
   * Delegates hover resolution unless the document is excluded.
   *
   * @param document Document where hover was invoked.
   * @param position Hover position inside the document.
   * @param token Cancellation token from VS Code.
   */
  provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<vscode.Hover> {
    if (isExcludedFile(document.uri.fsPath)) {
      return undefined;
    }
    return this.base.provideHover(document, position, token);
  }
}

/**
 * Filters definition lookups so excluded files never trigger provider logic.
 */
class FilteredDefinitionProvider implements vscode.DefinitionProvider {
  constructor(private readonly base: vscode.DefinitionProvider) {}

  /**
   * Delegates definition resolution unless the document is excluded.
   *
   * @param document Document where definition lookup was invoked.
   * @param position Cursor position to resolve.
   * @param token Cancellation token from VS Code.
   */
  provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<vscode.Definition | vscode.LocationLink[]> {
    if (isExcludedFile(document.uri.fsPath)) {
      return undefined;
    }
    return this.base.provideDefinition(document, position, token);
  }
}

/**
 * Filters quick-fix actions so excluded files never trigger provider logic.
 */
class FilteredQuickFixProvider implements vscode.CodeActionProvider {
  constructor(private readonly base: vscode.CodeActionProvider) {}

  /**
   * Delegates code action creation unless the document is excluded.
   *
   * @param document Document where quick fixes were requested.
   * @param range Selected or diagnostic range for the action request.
   * @param context Code-action context including diagnostics.
   * @param token Cancellation token from VS Code.
   */
  provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<(vscode.CodeAction | vscode.Command)[]> {
    if (isExcludedFile(document.uri.fsPath)) {
      return [];
    }
    return this.base.provideCodeActions(document, range, context, token);
  }
}

/**
 * Filters completion requests so excluded files never trigger provider logic.
 */
class FilteredCompletionProvider implements vscode.CompletionItemProvider {
  constructor(private readonly base: vscode.CompletionItemProvider) {}

  /**
   * Delegates completion resolution unless the document is excluded.
   *
   * @param document Document where completion was requested.
   * @param position Caret position for completion lookup.
   * @param token Cancellation token from VS Code.
   * @param context Completion invocation context.
   */
  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    context: vscode.CompletionContext,
  ): vscode.ProviderResult<vscode.CompletionItem[] | vscode.CompletionList> {
    if (isExcludedFile(document.uri.fsPath)) {
      return undefined;
    }
    return this.base.provideCompletionItems(document, position, token, context);
  }
}

/**
 * Registers providers with separate selectors for source and message files.
 *
 * @param context Lifetime of the registrations.
 * @param actions Warning actions for message files.
 * @param propDiagnostics Current missing-key warnings for source hovers.
 * @param prepareDefinitionLookup Flush pending message edits before navigation.
 */
export function registerProviders(
  context: vscode.ExtensionContext,
  actions: MessageKeyUsageActions,
  propDiagnostics: vscode.DiagnosticCollection,
  prepareDefinitionLookup: () => Promise<void>,
) {
  const selector: vscode.DocumentSelector = [
    { language: "java", scheme: "file" },
    { pattern: KOTLIN_PATTERN, scheme: "file" },
  ];
  const propertySelector = {
    scheme: "file",
    pattern: "**/*.properties",
  } as const;
  const yamlSelector = { scheme: "file", pattern: yamlPattern };
  context.subscriptions.push(
    // Hover provider
    vscode.languages.registerHoverProvider(
      selector,
      new FilteredHoverProvider(
        new PropertiesHoverProvider(propDiagnostics, prepareDefinitionLookup),
      ),
    ),
    vscode.languages.registerHoverProvider(propertySelector, actions),
    vscode.languages.registerHoverProvider(yamlSelector, actions),
    // Definition provider
    vscode.languages.registerDefinitionProvider(
      selector,
      new FilteredDefinitionProvider(
        new PropertiesDefinitionProvider(prepareDefinitionLookup),
      ),
    ),
    // Code action provider (Quick Fix)
    vscode.languages.registerCodeActionsProvider(
      selector,
      new FilteredQuickFixProvider(new PropertiesQuickFixProvider()),
      {
        providedCodeActionKinds:
          PropertiesQuickFixProvider.providedCodeActionKinds,
      },
    ),
    vscode.languages.registerCodeActionsProvider(propertySelector, actions, {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    }),
    vscode.languages.registerCodeActionsProvider(yamlSelector, actions, {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    }),
    // Completion item provider
    vscode.languages.registerCompletionItemProvider(
      selector,
      new FilteredCompletionProvider(new MessageKeyCompletionProvider()),
      '"',
      "{",
    ),
  );
}
