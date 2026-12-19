import {
  createRedactionExit,
  type RedactionExit,
  type RedactionOptions,
} from "../../shared/redaction";

/** Create the thin renderer redaction exit for desktop logs and diagnostic exports. */
export function createRendererRedactionExit(options?: RedactionOptions): RedactionExit {
  return createRedactionExit("renderer", options);
}

export const rendererRedactionExit = createRendererRedactionExit();
export const redactDiagnosticForExport = (text: string) => rendererRedactionExit.diagnosticText(text);
export const redactDiagnosticValueForExport = <T>(value: T) => rendererRedactionExit.diagnosticValue(value);
export const redactDiagnosticLogLines = (lines: readonly string[]) =>
  lines.map((line) => rendererRedactionExit.diagnosticText(line));
export const redactBusinessContent = (text: string) => rendererRedactionExit.businessText(text);
export const createRendererDiagnosticStream = () => rendererRedactionExit.createDiagnosticStream();
export const createRendererBusinessStream = () => rendererRedactionExit.createBusinessStream();
export const createRendererTargetedPayload = <T>(value: T, recipient?: string) =>
  rendererRedactionExit.targeted(value, recipient);
