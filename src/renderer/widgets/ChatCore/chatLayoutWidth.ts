import { isWindowsDesktop } from "../../ui";

export function useChatWideMode(): boolean {
  return isWindowsDesktop();
}

export function chatWidthModeAttr(winWide: boolean): "win-wide" | "mac-compact" {
  return winWide ? "win-wide" : "mac-compact";
}

export function chatTranscriptWidthClass(winWide = isWindowsDesktop()): string {
  return winWide
    ? "max-w-[760px] @[960px]:max-w-[920px] @[1200px]:max-w-[1080px]"
    : "max-w-[760px]";
}

export function chatComposerWidthClass(winWide = isWindowsDesktop()): string {
  return winWide
    ? "max-w-[772px] @[960px]:max-w-[932px] @[1200px]:max-w-[1092px]"
    : "max-w-[772px]";
}
