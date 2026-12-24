import * as vscode from "vscode";
import { section, updateWorkspaceSetting } from "./workspaceSettings";

const enabledSetting = "enableUnusedKeyWarnings";
const ignoredSetting = "ignoredUnusedKeys";

/**
 * Reads the effective settings for the entire workspace. Keys are literal,
 * case-sensitive strings, including any leading or trailing whitespace.
 */
export function messageKeyUsageSettings() {
  const config = vscode.workspace.getConfiguration(section);
  const keys = config.get<string[]>(ignoredSetting, []);
  return {
    enabled: config.get<boolean>(enabledSetting, true),
    ignored: new Set(Array.isArray(keys) ? keys : []),
  };
}

/**
 * Checks for changes to either setting, including changes in the Settings UI.
 *
 * @param event Configuration change reported by VS Code.
 */
export function affectsUnusedKeys(event: vscode.ConfigurationChangeEvent) {
  return (
    event.affectsConfiguration(`${section}.${enabledSetting}`) ||
    event.affectsConfiguration(`${section}.${ignoredSetting}`)
  );
}

/**
 * Persists one setting. Diagnostics follow the VS Code configuration event
 * so a failed write never changes which keys are reported.
 *
 * @param name Setting being changed.
 * @param value Workspace override to save.
 */
async function save(
  name: typeof enabledSetting | typeof ignoredSetting,
  value: boolean | string[],
) {
  try {
    await updateWorkspaceSetting(name, value);
    return true;
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Could not update unused key warnings in workspace settings: ${error}`,
    );
    return false;
  }
}

/**
 * Asks for the scope only after the user clicks Ignore. Re-read the list
 * after confirmation to preserve other changes made while the dialog was open.
 *
 * @param key Decoded key from the current unused-key warning.
 * @param isCurrent Checks that the original warning is still valid.
 */
export async function ignoreUnusedKey(key: string, isCurrent: () => boolean) {
  const one = "Ignore This Key";
  const all = "Ignore All";
  const choice = await vscode.window.showInformationMessage(
    `Ignore ${JSON.stringify(key)} in all message files or turn off all unused key warnings? This changes workspace settings.`,
    { modal: true },
    one,
    all,
  );
  if (!choice || !isCurrent()) {
    return false;
  }
  if (choice === all) {
    return save(enabledSetting, false);
  }
  const { ignored } = messageKeyUsageSettings();
  ignored.add(key);
  const sortedKeys = [...ignored].sort(new Intl.Collator("en").compare);
  return save(ignoredSetting, sortedKeys);
}

/**
 * Restores one key or resumes detection without changing the individual
 * exclusions. Key names are stored separately from the picker labels.
 */
export async function manageIgnoredKeys() {
  const { enabled, ignored } = messageKeyUsageSettings();
  const items: (vscode.QuickPickItem & { key?: string })[] = [];
  if (!enabled) {
    items.push({
      label: "Enable Unused Key Warnings",
      description: "Keep individually ignored keys",
    });
  }
  for (const key of ignored) {
    items.push({ label: JSON.stringify(key), key });
  }
  if (!items.length) {
    void vscode.window.showInformationMessage(
      "No unused message keys are ignored in this workspace.",
    );
    return;
  }
  const selection = await vscode.window.showQuickPick(items, {
    placeHolder: "Select a key to stop ignoring it in this workspace",
  });
  if (!selection) {
    return;
  }
  if (selection.key === undefined) {
    await save(enabledSetting, true);
    return;
  }
  const current = messageKeyUsageSettings().ignored;
  if (current.delete(selection.key)) {
    await save(ignoredSetting, [...current]);
  }
}
