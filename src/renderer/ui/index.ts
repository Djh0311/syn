export {
  cn,
  Btn,
  Button,
  Seg,
  Dot,
  Tag,
  Card,
  SectionTitle,
  Bar,
  EmptyState,
  useDismiss,
  type BtnProps,
  type BtnVariant,
  type BtnSize,
} from "./primitives";

export {
  Modal,
  SideDrawer,
  ConfirmDialog,
  useConfirm,
  type ConfirmOptions,
} from "./modals";

export {
  RightPanelContext,
  GlobalHeaderNavButtons,
  desktopPlatform,
  isWindowsDesktop,
  isMacDesktop,
  useTitlebarInset,
  useLeftTitlebarInset,
  PageHeader,
  PageSubBar,
  PageFooterBar,
  type RightPanelMode,
} from "./shellChrome";

export { Switch, type SwitchProps } from "./Switch";
export { SearchInput, type SearchInputProps } from "./SearchInput";
export { AlertBanner, type AlertBannerProps, type AlertBannerVariant } from "./AlertBanner";
export { PageShell, type PageShellProps } from "./PageShell";

export {
  useResizableWidth,
  ResizableHandle,
  usePaneResize,
  SplitPane,
  type PaneResizeOptions,
  type PaneResizeResult,
  type SplitPaneProps,
} from "./SplitPane";

export { SelectMenu, type SelectMenuProps, type SelectOption } from "./SelectMenu";

export {
  AnchoredPopover,
  computeAnchoredPopoverPosition,
  type AnchoredPopoverProps,
  type PopoverAnchorRect,
  type PopoverLayoutInput,
  type PopoverLayoutResult,
} from "./AnchoredPopover";

export { TruncatedText, type TruncatedTextProps } from "./TruncatedText";
export { ErrorBoundary } from "./ErrorBoundary";
export { MacTrafficLights, useMacWindowState } from "./MacTrafficLights";

export {
  SAFE_TRIANGLE_DWELL_MS,
  isPointInEffortCorridor,
  useSafeTriangleCorridor,
  type Point,
  type RectLike,
} from "./safeTriangle";

export {
  toneText,
  toneBg,
  toneBorder,
  availabilityTone,
  loadTone,
  daysTone,
  StatTile,
  BarRow,
  Sparkline,
  Donut,
  DonutGauge,
  LevelBar,
  StatusStrip,
  CountdownBar,
  type Tone,
  type BarRowProps,
  type SparklineProps,
  type DonutProps,
} from "./StatTile";

export {
  reorderById,
  AppleSortable,
  AppleSortableList,
  AppleSortableGrid,
  useSortableItem,
  type AppleSortableProps,
  type AppleSortableRenderCtx,
  type AppleSortableItemProps,
} from "./AppleSortable";

export { useUiPersistedState, readUiPersisted, writeUiPersisted } from "./usePersistedState";

/** Chinese, human-scaled timestamps everywhere: 今天 16:21 / 11月26日 16:21 / 2025年11月26日 16:21. */
export { formatTime } from "../../shared/format";
