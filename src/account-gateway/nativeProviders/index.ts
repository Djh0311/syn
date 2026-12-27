import { fail } from "../../infra/gateway/storage";
import type { QuotaEntry } from "../quotaCache";
import {
  collectDevinNativeQuota,
  createDevinNativeLoginFlow,
  prepareManagedDevinHome,
  renewDevinNativeAuth,
  type NativeProviderContext,
} from "./devinProvider";
import {
  collectFactoryNativeQuota,
  GatewayFactoryPrepareHomeRequest,
  GatewayFactoryPrepareHomeResponse,
  prepareManagedFactoryHome,
  removeManagedFactoryHome,
  renewFactoryNativeAuth,
  startFactoryNativeDeviceLogin,
} from "./factoryProvider";
import {
  collectCursorNativeQuota,
  createCursorNativeBrowserLogin,
  GatewayCursorPrepareHomeRequest,
  GatewayCursorPrepareHomeResponse,
  prepareManagedCursorHome,
  removeManagedCursorHome,
  renewCursorNativeAuth,
} from "./cursorProvider";

export {
  collectCursorNativeQuota,
  collectDevinNativeQuota,
  collectFactoryNativeQuota,
  createCursorNativeBrowserLogin,
  createDevinNativeLoginFlow,
  GatewayCursorPrepareHomeRequest,
  GatewayCursorPrepareHomeResponse,
  GatewayFactoryPrepareHomeRequest,
  GatewayFactoryPrepareHomeResponse,
  prepareManagedCursorHome,
  prepareManagedDevinHome,
  prepareManagedFactoryHome,
  removeManagedCursorHome,
  removeManagedFactoryHome,
  renewCursorNativeAuth,
  renewDevinNativeAuth,
  renewFactoryNativeAuth,
  startFactoryNativeDeviceLogin,
  type NativeProviderContext,
};

export const EXTRA_NATIVE_PROVIDER_IDS = ["devin", "factory", "cursor"] as const;
export type ExtraNativeProviderId = (typeof EXTRA_NATIVE_PROVIDER_IDS)[number];

export function isExtraNativeProvider(provider: string): provider is ExtraNativeProviderId {
  return (EXTRA_NATIVE_PROVIDER_IDS as readonly string[]).includes(provider);
}

export async function renewExtraNativeProvider(
  provider: ExtraNativeProviderId,
  ctx: NativeProviderContext,
  accountId: string,
  leadMs?: number,
): Promise<void> {
  if (provider === "devin") return renewDevinNativeAuth(ctx, accountId);
  if (provider === "factory") return renewFactoryNativeAuth(ctx, accountId, leadMs);
  if (provider === "cursor") return renewCursorNativeAuth(ctx, accountId, leadMs);
  fail("Unknown native provider", 400);
}

export async function collectExtraNativeProviderQuota(
  provider: ExtraNativeProviderId,
  ctx: NativeProviderContext,
  accountId: string,
): Promise<QuotaEntry> {
  if (provider === "devin") return collectDevinNativeQuota(ctx, accountId);
  if (provider === "factory") return collectFactoryNativeQuota(ctx, accountId);
  if (provider === "cursor") return collectCursorNativeQuota(ctx, accountId);
  fail("Unknown native provider", 400);
}
