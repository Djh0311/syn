import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertBanner } from "./AlertBanner";
import { Btn, Card } from "./primitives";

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[Syn ErrorBoundary]", error, info);
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <AlertBanner as="main" variant="error" bare dismissible={false} className="grid min-h-dvh place-items-center p-4">
        <Card className="max-w-sm space-y-4 p-6">
          <h1 className="font-medium">工作台显示出了点问题</h1>
          <p className="text-sm text-muted-foreground">可以先重新尝试渲染。如果还是打不开，请重新加载窗口。</p>
          <div className="flex gap-2">
            <Btn variant="solid" onClick={() => this.setState({ failed: false })}>
              重新尝试渲染
            </Btn>
            <Btn variant="outline" onClick={() => window.location.reload()}>
              重新加载窗口
            </Btn>
          </div>
        </Card>
      </AlertBanner>
    );
  }
}
