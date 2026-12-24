import type { MessageKeyUsageDiagnostics } from "../keyUsage/MessageKeyUsageDiagnostics";
import type { ValidationScheduler } from "./ValidationScheduler";
import type { Selection } from "./selection";
import type { SourceValidation } from "./sourceValidation";

/**
 * Services and edit markers scoped to a single extension activation.
 */
export interface ValidationSession {
  readonly scheduler: ValidationScheduler;
  readonly selection: Selection;
  readonly source: SourceValidation;
  readonly unused: MessageKeyUsageDiagnostics;
  readonly editedSources: Set<string>;
  readonly editedMessages: Set<string>;
}
