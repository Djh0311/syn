# 快速上手指南

## 1. 首次启动与默认本地知识库（无需 Obsidian）

首次启动 Syn 后，如果你尚未在设置中指定外部知识库目录，Syn 会自动创建本地数据目录 `~/.syn-v2/kb` 并一次性初始化以下脱敏样板文件：

```text
~/.syn-v2/kb/
├── README.md                        # 本地知识库使用说明
├── 我是谁.md                         # 当前生效的个人画像（初始占位，按需填写）
├── 我是谁.example.md                 # 脱敏个人画像样板
├── AGENTS.example.md                # 脱敏通用 AI 协作规范样板
└── 工作流/
    ├── 需求拆分与方案对齐.md          # 通用工作流 1
    ├── 代码实现与真证据验收.md        # 通用工作流 2
    └── 长对话总结与交接.md            # 通用工作流 3
```

- **无需安装 Obsidian**：所有文件均为标准 UTF-8 Markdown，可直接在 Syn「知识库」和「工作流」页面浏览、编辑或引用。
- **不覆写、不复活**：样板只会在首次初始化时写入一次；你修改或删除任何样板后，重启 Syn 绝不会覆写或重新生成。
- **已有 Obsidian Vault 的用户**：打开 **设置 → 通用与外观 → 知识库目录**，浏览选择现有 Vault 目录即可无缝切换，Syn 不会向外部既有目录自动写入样板。

## 2. 在设备页添加你的服务器（界面或对话两用）

进入左侧 **设备** 页：

1. **界面手动添加**：点击右上角 **「+ 添加服务器」**，只需填写 3 项：
   - **显示名**（必填）：例如 `生产网关`、`东京节点`
   - **SSH 别名或 IP**（必填）：例如 `prod-web`、`root@203.0.113.10` 或 `100.64.0.10`
   - **备注**（选填）：例如 `反向代理与站点托管`
2. **直接对 Syn 说话**：在任意对话里对 Syn 说：
   > 「帮我把这台服务器加进设备页：显示名 生产网关，SSH 别名 prod-web，备注 反向代理」
   Syn 会调用与界面完全同源的能力 `ops_remote_machine_upsert` 完成登记，并自动记录审计与撤销快照。

> **安全边界**：服务器清单接口严格校验字段，拒绝 SSH 参数注入（如 `-oProxyCommand=...`）、明文密码、私钥、Token 和凭据路径。SSH 登录鉴权请统一交给本机 `~/.ssh/config` 与 SSH Agent 管理。

## 3. 使用内置 Harness 模板

新建项目或在项目设置中打开「Harness 骨架」，可一键选择 **轻量通用（lite）**、**软件开发（sw）** 或 **视频创作（vid）** 模板，预览差异后生成纯文档协作目录。详见 [HARNESS.md](HARNESS.md)。

## 4. 体验官方示范 Skill

Syn 提供只读的 **Skill 管理页**，自动扫描本机标准 Skill 目录（如 `~/.agents/skills/`、`~/.claude/skills/`、`~/.codex/skills/` 与项目级 `.agents/skills/`）。

公开仓不打包任何私人 Skill，仅在 `extras/official-skills/syn-starter-brief/` 附带 1 份官方示范 Skill：

```bash
mkdir -p ~/.agents/skills
cp -r extras/official-skills/syn-starter-brief ~/.agents/skills/
```

复制后刷新 Syn 的 Skill 管理页即可看到 `syn-starter-brief`，并可照此格式编写自己的 Skill。
