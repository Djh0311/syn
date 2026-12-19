# Syn Cookie Bridge（1 键单站 Cookie 伴随扩展）

极简 Manifest V3 本地扩展，用于在需要把 Chrome 已登录态同步进 Syn 内置隔离浏览器的某个 Space 时，一键将**仅当前活动标签页所属站点**的 Cookie 发送给本机 Syn。

## 安装步骤（一次性）

1. 在 Chrome 地址栏打开 `chrome://extensions/`
2. 打开右上角 **开发者模式**
3. 点击 **加载已解压的扩展程序**，选择仓库内的 `extras/syn-cookie-bridge-extension/` 目录
4. 在 Syn 右侧「浏览器」面板点击 **导入 Cookie**，复制本机 `Bridge URL` 与 `Bridge Token`
5. 在目标网站标签页点击扩展图标，粘贴一次 URL 与 Token（自动保存至 `chrome.storage.local`），选择目标 Space 后点击 **1 键发送到 Syn**

## 安全约束

- 最小权限：`cookies`、`activeTab`、`storage`、`http://127.0.0.1/*`
- 仅调用 `chrome.cookies.getAll({ url: activeTab.url })`，绝不读取或批量上传其他网站 Cookie
- Syn 服务端对网银支付域与密码管理器域强制拦截，且审计日志严禁保存任何明文 Cookie 值
