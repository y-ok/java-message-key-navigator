/**
 * Include glob used when validating application sources across the workspace.
 */
export const KOTLIN_PATTERN = "**/*.kt";
export const JAVA_INCLUDE_PATTERN = "**/src/main/java/**/*.java";

/**
 * Exclude glob used to skip generated, build, and test sources.
 */
export const JAVA_EXCLUDE_PATTERN =
  "**/{test,tests,src/test/**,src/generated/**,build/**,out/**,target/**}/**";
