import {
  createRedactionExit,
  type RedactionExit,
  type RedactionOptions,
} from "../shared/redaction";
import { accountResponseMask, maskAccountSecrets } from "./accountVault";

function wrapGatewayStream(inner: { push(chunk: string): string; flush(): string }) {
  const maskBytes = accountResponseMask();
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  return {
    push(chunk: string): string {
      if (!chunk) return "";
      const safeBytes = maskBytes(Buffer.from(chunk, "utf8"));
      const safeText = decoder.decode(safeBytes, { stream: true });
      return safeText ? inner.push(safeText) : "";
    },
    flush(): string {
      const tailBytes = maskBytes();
      const tailText = decoder.decode(tailBytes, { stream: false }) + decoder.decode();
      const head = tailText ? inner.push(tailText) : "";
      return head + inner.flush();
    },
  };
}

/** Create the thin gateway redaction exit wired to account-vault secret masking. */
export function createGatewayRedactionExit(options?: RedactionOptions): RedactionExit {
  const userMask = options?.extraMask;
  const base = createRedactionExit("gateway", {
    ...options,
    extraMask: (text: string) => {
      const masked = maskAccountSecrets(text);
      return userMask ? userMask(masked) : masked;
    },
  });
  return {
    ...base,
    createDiagnosticStream: () => wrapGatewayStream(base.createDiagnosticStream()),
    createBusinessStream: () => wrapGatewayStream(base.createBusinessStream()),
  };
}

export const gatewayRedactionExit = createGatewayRedactionExit();
export const redactGatewayDiagnosticText = (text: string) => gatewayRedactionExit.diagnosticText(text);
export const redactGatewayDiagnosticValue = <T>(value: T) => gatewayRedactionExit.diagnosticValue(value);
export const redactGatewayBusinessText = (text: string) => gatewayRedactionExit.businessText(text);
export const redactGatewayBusinessValue = <T>(value: T) => gatewayRedactionExit.businessValue(value);
export const redactGatewayBusinessJson = (value: unknown) => gatewayRedactionExit.businessJson(value);
export const createGatewayDiagnosticStream = () => gatewayRedactionExit.createDiagnosticStream();
export const createGatewayBusinessStream = () => gatewayRedactionExit.createBusinessStream();
export const createGatewayTargetedPayload = <T>(value: T, recipient?: string) =>
  gatewayRedactionExit.targeted(value, recipient);
