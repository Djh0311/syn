import type { ErrorInfo } from "react";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { captureRendererException } from "./sentryRenderer";

export class TelemetryErrorBoundary extends ErrorBoundary {
  override componentDidCatch(error: Error, info: ErrorInfo) {
    captureRendererException("error_boundary", error, info.componentStack ?? undefined);
  }
}
