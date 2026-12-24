/**
 * A property value and the source coordinates of its key before decoding.
 * The first definition and the physical end of a continued line are tracked
 * separately from the line where this definition starts.
 */
export type PropertyEntry = {
  key: string;
  value: string;
  line: number;
  lastLine: number;
  start: number;
  keyLength: number;
  firstLine: number;
  hasSeparator: boolean;
  readOnly?: boolean;
  commentStart?: number;
};

/**
 * A repeated key may belong to a YAML group without a message value.
 */
export type DuplicateKey = Pick<
  PropertyEntry,
  "key" | "line" | "lastLine" | "start" | "keyLength" | "firstLine"
>;

/**
 * Format-independent definition data. Offsets refer to the original text,
 * while keys and values have already been decoded by the format parser.
 */
export interface MessageSnapshot {
  readonly lines: string[];
  readonly entries: Map<string, PropertyEntry>;
  readonly duplicates: DuplicateKey[];
  readonly problem?: { line: number; start: number; message: string };
}
