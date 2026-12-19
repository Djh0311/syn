---
name: syn-starter-brief
description: Official starter Skill for Syn. Turns a brief user idea into a focused, verifiable task checklist with explicit scope boundaries and real-evidence acceptance criteria.
---

# Syn Starter Brief（官方示范 Skill）

这是 Syn 公开版附带的唯一官方示范 Skill，用于演示如何编写一个可被 Syn「Skill 管理页」自动识别与复用的 Markdown Skill（不含任何私人配置或业务数据）。

## 何时使用

当用户用一句话提出新需求、功能改动或排障任务，尚未明确拆解范围与验收标准时使用本 Skill。

## 执行步骤

1. **提炼目标与边界**：
   - 用 1–2 句话复述目标；
   - 明确列出「本次只做什么」与「本次不扩展什么」。
2. **先核对现状**：
   - 只读查阅目标目录、现有配置与已有测试；
   - 确认可复用的组件或约束，避免重复造轮子。
3. **输出 3–6 步可执行清单**：
   - 每一步注明涉及模块与预期产出；
   - 如有关键架构分叉或高风险改动，先列推荐方案请用户确认。
4. **真证据收尾**：
   - 写清必须运行的验证命令（类型检查、静态检查、自动化测试）；
   - 交付时附实际命令输出与改动文件链接，不用口头自述代替验收。

## 如何在本机启用

将本目录复制到 `~/.agents/skills/syn-starter-brief/`（或任意项目的 `.agents/skills/syn-starter-brief/`）后，刷新 Syn 的「Skill 管理页」即可查看。
