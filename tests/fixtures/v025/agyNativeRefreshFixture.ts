import { AgyNativeRefreshFileSchema } from "../../../src/account-gateway/agyNativeRefresh";

// Single current N-1 contract shared by A0 fixture conformance and A3 runtime
// writer/reader tests. It intentionally contains only account metadata,
// generations/epochs, hashes and paths — never token material.
export const nativeRefreshState = AgyNativeRefreshFileSchema;
