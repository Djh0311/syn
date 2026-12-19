import { DESKTOP_ASAR_UNPACK_ARTIFACTS, DESKTOP_BUILD_ASSETS } from "./release-artifacts.mjs";

export default {
  appId: "com.syn.v2",
  productName: "Syn v2",
  executableName: "syn-v2",
  protocols: [{ name: "Syn v2", schemes: ["syn"] }],
  publish: null,
  npmRebuild: false,
  asar: true,
  asarUnpack: [...DESKTOP_ASAR_UNPACK_ARTIFACTS],
  files: [...DESKTOP_BUILD_ASSETS, "dist/main/**/*", "dist/renderer/**/*", "package.json", "!node_modules/**/*"],
  afterPack: "./build/after-pack.cjs",
  mac: {
    target: [{ target: "dmg", arch: ["arm64"] }, { target: "zip", arch: ["arm64"] }],
    icon: "build/icon.icns", identity: null, hardenedRuntime: false,
    gatekeeperAssess: false, notarize: false,
    extendInfo: {
      NSAppleEventsUsageDescription: "Syn 小桌宠需要读取当前浏览器标签页网址，以便一键保存网页链接到知识库。",
    },
  },
  win: { target: [{ target: "nsis", arch: ["x64"] }], icon: "build/icon.ico",
    signExecutable: false },
  nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true, shortcutName: "Syn v2" },
};
