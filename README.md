# Java Message Key Navigator

[![GitHub release](https://img.shields.io/github/v/release/y-ok/java-message-key-navigator)](https://github.com/y-ok/java-message-key-navigator/releases)
[![CI](https://github.com/y-ok/java-message-key-navigator/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/y-ok/java-message-key-navigator/actions/workflows/ci.yml)
[![Coverage](https://codecov.io/gh/y-ok/java-message-key-navigator/branch/main/graph/badge.svg)](https://codecov.io/gh/y-ok/java-message-key-navigator)

**Java Message Key Navigator** is a VS Code extension for managing and validating externalized messages in **Java and Kotlin**.

See the actual message behind a key like `PLF2017` without opening a properties or YAML file. Find missing keys, detect placeholder mismatches, and navigate directly to message definitions.

![Select PLF2017 in Java, preview “Order shipped.” and jump to its definition in messages.properties](images/complete-and-preview.gif)

## Quick start

1. [Install the extension](https://marketplace.visualstudio.com/items?itemName=y-ok.java-message-key-navigator) in VS Code 1.85 or later.
2. Open your project folder. Press **F1** and run **Java Message Key Navigator: Manage Message Files**.
3. Select your message files and press **OK**. Type inside the quotes of a message call to see suggestions.

The picker searches each module’s `src/main/resources` folder. For other locations, right-click a file or folder in Explorer and choose **Add or Remove Message File** or **Add Message Folder**.

## Bean Validation

Select `ValidationMessages.properties` or any custom file containing a key such as `user.name.required=Name is required.`

```java
@NotBlank(message = "{user.name.required}")
```

Use a single `{key}` in `message`. Type `{` for suggestions, hover for a preview, or press **F12** to open the definition. Kotlin `@field:` annotations and custom constraints also work.

## Add a missing key

Hover over the warning, click **Add to properties file** or **Add to message file**, then choose a file. Enter the message and save.

![Add PLF500 to errors.properties and preview “Payment declined.” in Java](images/add-missing-key.gif)

## Check your messages

Run **Validate All Files** and open **View → Problems**.

| Warning or error | What to do |
| --- | --- |
| Undefined key | Check the spelling and selected files before adding it. |
| Placeholder mismatch | Pass one value for `{0}`, two for `{0}` and `{1}`. |
| Duplicate key | Keep one definition per file. Across files, the first matching file wins. |
| Potentially unused key | Check for runtime references before choosing **Delete**. Use **Ignore** to hide one or all unused-key warnings. |

Run **Manage Ignored Keys** to restore warnings.

## Workspace settings

For custom paths or multi-root workspaces, edit `settings.json`. Ignored keys are exact and case-sensitive.

```json
{
  "java-message-key-navigator.propertyFileGlobs": ["**/src/main/resources/i18n/*.{properties,yml,yaml}"],
  "java-message-key-navigator.enableUnusedKeyWarnings": true,
  "java-message-key-navigator.ignoredUnusedKeys": ["email.footer"]
}
```

## License and credits

[MIT License](LICENSE.txt) · Forked from [TOMATOofGOHAN/java-i18n-ally](https://github.com/y-ok/java-message-key-navigator/tree/e1a877e7bfc8bc742d12c083eda5dd88742f46f1).

Kotlin parsing uses [Tree-sitter](https://github.com/tree-sitter/tree-sitter) and [fwcd’s Kotlin grammar](LICENSE-tree-sitter-kotlin) compiled by Lumis. See the [MIT and BSD-3-Clause notices for @xmcl/asm](LICENSE-xmcl-asm).
