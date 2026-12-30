import * as P from "./protocol";

/**
 * Single source of truth for concise single-line capability descriptions and
 * classification metadata shared by L3 kernel (router, capabilityCatalog) and L4 (CLI, MCP).
 */
export const CAPABILITY_SUMMARIES: Readonly<Record<string, string>> = {
  ops_devices: "列出已纳管的本机与远程主机状态摘要",
  ops_device_detail: "查看指定主机的系统服务与巡检详情（参数：id）",
  ops_scan_run: "触发全机队或指定主机状态巡检",
  ops_kb_summary_write: "汇总最新巡检结果并写入运维摘要",
  ops_certs_check: "检查受管域名 TLS 证书到期状态",
  ops_certs_sync: "同步/刷新运维证书状态",
  ops_monitors: "查看监控项配置与状态",
  ops_alerts: "查看当前运维告警列表",
  ops_alerts_dispatch: "手动分发待发送运维告警",
  ops_config_get: "读取运维监控与主机配置",
  ops_config_update: "更新运维监控与主机配置",
  ops_remote_machines_list: "列出设备页已登记的远程服务器清单（不含任何密钥）",
  ops_remote_machine_upsert:
    "在设备页新增或更新一台远程服务器（参数：name 显示名、host SSH 别名或 IP、可选 note 备注/id/fallbackHost；仅保存非敏感主机元数据，禁止传明文密码或私钥）",
  ops_remote_machine_delete: "从设备页移除一台已登记的远程服务器（参数：id）",
  ops_schedules: "查看主机上的运维定时任务列表",
  ops_backup_card: "查看本机与远端备份状态卡",
  ops_backup_run: "在本机立即执行 Syn 增量备份（默认写入本机备份目录，支持 verify=true 校验完整性）",
  ops_service_logs: "读取指定主机服务日志（参数：host, service）",
  ops_service_action:
    "对指定机器（本机 mac/win-wsl 或已配置的远程主机）上的 systemd-system / systemd-user / docker / launchd 服务执行 status / restart / start / stop 操作",
  ops_dev_state: "查看开发态资源与清理前清单",
  ops_dev_state_clean: "清理开发态资源或归档历史报告",
  g4_call:
    "调用 G4 调度池（位于已配置的远程主机或本机 CLI）：支持 health / status / describe / accounts / instances / ledger / queue / results / history 只读查询，以及 wake / stop / cancel / hold / unhold / submit 调度控制",
  cloud_compute_tasks: "查询云沙盒与 G4 云任务账本，可按需对账远端状态",
  cloud_task_dispatch: "经敏感项目与外发许可校验后派发 Simular Box、InstaBox 或 G4 云任务",
  cloud_task_finish: "对账、收集、取消或验收云任务并检查资源回收状态",
  intel_radar_query:
    "查询或维护情报雷达 Intel Radar（位于已配置的远程主机）：支持 status / digest_status / claim_status / candidates / timers 查询，以及 collect 触发采集与 restart_timers 重启定时器",
  doctor: "检查节点内核与后端健康状态",
  get_startup_context: "读取当前对话开工画像与查证引导",
  get_cross_project_overview: "跨项目按需分层只读查询：在干的活、项目现态与产物定位、跨机与项目工具清单、自动化实态与产物健康",
  kb_search: "搜索知识库 .md 笔记（参数：query）",
  kb_read: "读取知识库 .md 笔记（参数：path）",
  kb_write: "写入或更新知识库文档（禁直写《体检.md》《想法台账.md》）",
  workflows_list: "查看知识库工作流清单",
  renewals_list: "查看资产续费台账与到期提醒",
  record_project_fact: "记录用户确认的项目状态并核销旧待办（不代授权）",
  get_morning_report: "读取指定日期晨报摘要（参数：date）",
  list_distill_materials: "查看归档沉淀素材列表",
  get_distill_digest: "只读聚合 08:00 晨报三类归档素材与 UNKNOWN 回溯清单",
  resolve_distill_item: "原地确认、改落点或忽略待确认沉淀条目",
  undo_morning_change: "撤销晨报中的某次自动变更",
  decide_morning_item: "处理晨报中的待决条目",
  instruct_morning_item: "用自然语言批示单条晨报事项（推进/返工/暂缓/修改/撤回）",
  instruct_morning_batch: "按编号一口气批量批示多条晨报事项",
  list_overview_items: "查看知识库总览追踪事项",
  refresh_overview: "刷新每日汇总与总览视图",
  distill_thread: "读取指定对话的归档覆盖状态（只读，不产生待确认队列）",
  gateway_status: "查看账号网关运行模式、密库与 MCP 状态",
  gateway_account_alias: "设置网关账号别名",
  gateway_account_set_preferred: "设置某引擎首选账号",
  gateway_account_lock: "锁定或解锁指定网关账号",
  gateway_account_pool_toggle: "启用或移出网关账号池",
  gateway_account_delete: "删除指定网关账号（需落槌确认）",
  gateway_account_login: "发起网关账号登录流程",
  gateway_account_import: "从本机凭据导入网关账号",
  gateway_account_reset_quota: "重置账号冷却/额度标记",
  gateway_quota_refresh: "刷新网关账号实时额度",
  gateway_accounts_list: "列出网关所有纳管账号与余量",
  gateway_live_feed: "查看网关最近路由事件与账号切换流",
  cancel_auto_resume: "取消对话的自动恢复排队",
  gateway_login_status: "查询网关登录会话状态（参数：sessionId）",
  gateway_login_cancel: "取消进行中的网关登录会话（参数：sessionId）",
  gateway_account_set_order: "调整指定引擎账号优先级顺序",
  gateway_quotas: "查看各账号渠道额度汇总",
  gateway_routing: "查看网关当前路由策略、各引擎账号顺序、可用模型与 MCP 连接状态",
  gateway_realtime_state: "只读汇总网关号池健康、余量与入口状态",
  list_nodes: "列出本机与已配对远程节点及在线状态",
  query_remote_tools: "按名称查询已配对目标的实际工具及跨机只读可用性（参数：targetNode, name）",
  invoke_remote_tool: "复核配对、在线、实际工具、两端项目目录、权限与占用后调用目标只读工具（参数：targetNode, name, sourceProjectId, targetProjectId, input）",
  list_entries: "列出可用 AI 入口与探测状态（agy/codex/claude/opencode/omp/lenny）",
  list_projects: "列出项目及对话状态",
  get_project: "查看项目详情、活跃对话与改动文件（参数：projectId）",
  create_project: "创建新项目（参数：name, cwd）",
  update_project: "更新项目名称或目录（参数：projectId）",
  get_project_git_info: "查看项目 Git 分支与工作树状态（参数：projectId）",
  get_thread_worktree: "查看对话隔离工作树信息（参数：threadId）",
  merge_thread_worktree: "合并对话隔离工作树回主分支（参数：threadId）",
  abort_thread_worktree_merge: "中止冲突中的工作树合并（参数：threadId）",
  thread_worktree_cleanup: "清理已完成合并的对话工作树（参数：threadId）",
  discard_thread_worktree: "丢弃对话工作树改动（参数：threadId）",
  fork_thread: "从指定消息处分叉新对话（参数：threadId）",
  compact_thread: "压缩对话上下文（参数：threadId）",
  handoff_thread: "将对话交接给其他入口/模型继续（参数：threadId）",
  list_threads: "列出对话（可按 projectId 过滤）",
  read_thread: "读取对话消息（tail/beforeItemId/itemId/userOnly）",
  spawn_subagent: "派发受控子代理并投递任务书（非敏感默认走纯苦力池）",
  create_thread: "在项目中新建对话（参数：projectId, entryId）",
  send_message:
    "向对话发送消息（支持可选 delivery: auto 自动｜steer 立即插话/打断｜queue 排队等说完发；默认 auto 输出中排队、思考/调工具中直接插话；参数：threadId, text, delivery?）",
  queue_message: "将消息加入对话排队队列（排队等当前回答说完后自动发送，不打断输出；参数：threadId, text）",
  steer_thread: "向运行中对话立即插话 / 打断转向（steer / interrupt，立刻中断当前轮并注入新消息；参数：threadId, text）",
  wait_threads: "等待指定对话完成或出错",
  cancel_thread: "中断正在运行的对话（参数：threadId）",
  update_thread: "更新对话标题、归档或元数据（参数：threadId）",
  list_terminals: "列出活跃项目终端会话",
  read_terminal: "读取终端输出内容（参数：terminalId）",
  list_schedules: "列出所有定时调度任务",
  create_schedule: "创建定时调度任务",
  update_schedule: "更新定时调度任务",
  run_schedule: "立即触发执行指定定时任务（参数：scheduleId）",
  delete_schedule: "删除指定定时任务（参数：scheduleId）",
  list_tools: "列出工具箱已登记工具",
  create_tool: "向工具箱登记新工具",
  update_tool: "更新工具箱工具配置（参数：toolId）",
  start_tool: "启动常驻工具（参数：toolId）",
  stop_tool: "停止运行中的常驻工具（参数：toolId）",
  run_tool: "运行工具箱一键工具（toolId/工具名）",
  delete_tool: "删除工具箱工具（参数：toolId）",
  read_tool_logs: "读取工具箱工具运行日志（参数：toolId）",
  list_bots: "列出全部助手 Bot 及其状态",
  send_bot_message: "向指定助手 Bot 发送消息（参数：botId, text）",
  notify_user: "向桌面端发送通知提醒",
  open_file_preview: "在桌面端打开指定文件预览",
  list_commands: "列出内核可用命令清单",
  invoke_command: "按 commandId 调用内核命令",
  list_capabilities: "列出本机内核注册的能力描述符",
  list_capability_catalog: "检索跨机统一能力与工具目录",
  invoke_capability: "按 capability id 与 input 调用任意能力",
  list_gavel_tickets: "列出待处理或历史落槌确认单",
  reject_gavel_ticket: "拒绝指定落槌确认单（参数：id）",
  list_redlines: "列出不可逾越安全红线规则",
  list_audit_log: "查看最近操作审计日志",
  undo_action: "撤销支持回退的审计动作（参数：id）",
  list_trash: "查看回收站待清理项",
  restore_trash_item: "从回收站恢复指定项目（参数：id）",
  list_tokens: "列出已签发调用口令",
  issue_token: "签发受控调用口令",
  revoke_token: "吊销指定调用口令",
  approve_whoami_proposal: "审批个人画像修改建议（参数：id）",
  delete_project: "删除项目（参数：projectId）",
  delete_bot: "删除助手 Bot（参数：botId）",
  delete_trash_item: "永久删除回收站条目（需落槌确认，参数：id）",
  purge_expired_trash: "清理已过期回收站条目",
  recover_module: "尝试恢复降级状态的内核模块（参数：id）",
  list_modules: "查看所有内核模块健康状态",
  list_jobs: "查看后台任务队列状态",
  retry_job: "重试失败的后台任务（参数：id）",
  cancel_job: "取消排队中的后台任务（参数：id）",
  get_settings: "读取安全设置与运行时偏好",
  update_settings: "更新安全设置与运行时偏好",
  get_unified_config: "读取统一配置层（4 个共享域、全局规则、本机本地配置与版本历史）",
  update_unified_config: "提交统一配置层共享域变更（需 baseRev 且主写机在线）或更新本机 local 配置",
  rollback_unified_config: "将统一配置层回滚至指定历史版本（生成递增新 revision）",
  list_mcp_connections: "列出 Syn 托管的外部 MCP 连接",
  create_mcp_connection: "新增外部 MCP 连接",
  update_mcp_connection: "更新外部 MCP 连接配置（参数：id）",
  delete_mcp_connection: "删除外部 MCP 连接（参数：id）",
  probe_mcp_connection: "探测外部 MCP 连接可用性与工具列表",
  replay_notifications: "重放通知投递队列",
  ack_notifications: "确认已消费的通知游标",
  dispatch_notification: "主动派发一条通知消息",
  get_gavel_ticket: "查看指定落槌确认单详情（参数：id）",
  create_bot: "创建新的助手 Bot",
  update_bot: "更新助手 Bot 配置（参数：botId）",
  create_workflow: "创建知识库工作流",
  update_workflow: "更新知识库工作流（参数：id）",
  delete_workflow: "删除知识库工作流（参数：id）",
  create_renewal: "新增续费台账条目",
  update_renewal: "更新续费台账条目（参数：id）",
  delete_renewal: "删除续费台账条目（参数：id）",
  mark_renewal_renewed: "标记续费项已完成续费（参数：id）",
  reconcile_gateway_renewals: "从网关账号半自动生成待确认续费台账行",
  read_queue: "查看对话当前排队消息（参数：threadId）",
  mutate_queue: "编辑或取消对话排队消息（参数：threadId, mutation）",
  set_session_mcp: "设置对话级启用的 MCP 列表（参数：threadId）",
  usage_ledger: "查看本地模型调用成本账本",
  usage_agy_metering: "查看 AGY 渠道消耗与用量统计",
  usage_summary: "汇总指定时间范围的用量统计（参数：range）",
  list_discussion_rooms: "列出当前节点上的多模型讨论组，支持包含已归档讨论组",
  read_discussion_room: "读取指定多模型讨论组的成员配置、模式与历史消息",
  create_discussion_room: "创建新的多模型讨论组（支持盲评会诊或自由 @ 追问模式，2-6 名成员）",
  fleet_upgrade_plan: "规划并预检双机无痕升级方案与摘要",
  fleet_upgrade_desktop_receipt: "核对 Windows 桌面接手与本次安装记录",
  fleet_upgrade_status: "查询双机无痕升级当前进度与历史",
  fleet_upgrade_execute: "执行双机无痕升级（需落槌确认）",
  fleet_upgrade_check_feed: "检查远端发布目录中的 Syn 最新版本清单",
  upgrade_apply: "切换 Syn 的生效版本",
  upgrade_rollback: "回退 Syn 至上一生效版本",
  desktop_upgrade_status: "查看 Syn 桌面端成对升级版本、备份与 D2 文件占用状态",
  desktop_upgrade_apply: "通过 D2 占用检测与 D3 事务成对替换桌面端可执行文件与 app.asar（不改源码不 push）",
  desktop_upgrade_rollback: "通过 D2 占用检测与成对校验回退 Syn 桌面端至上一正常版本",
  manus_submit: "提交 Manus 云端异步外包任务",
  manus_status: "查询 Manus 异步任务状态与交付产物",
  manus_reply: "回复处于等待输入状态的 Manus 任务",
  manus_download: "安全下载 Manus 任务产物至受控目录",
  manus_config_get: "查看 Manus 密钥配置状态与接口地址",
  manus_config_set: "更新或清除加密存储的 Manus API Key",
  manus_config_test: "测试 Manus API 连接可用性",
  manus_tasks_list: "列出本机有界 Manus 任务账本记录",
  browser_inspect: "采集内置浏览器 @N 快照或差分",
  browser_act: "在内置浏览器执行多步操作",
  gateway_apikey_providers_list: "列出多渠道纯 API Key 通用网关配置",
  gateway_apikey_provider_upsert: "新增或更新纯 API Key 通用网关渠道（密钥加密存储）",
  gateway_apikey_provider_delete: "删除指定的纯 API Key 通用网关渠道及其加密密钥（需落槌确认）",
  gateway_apikey_provider_fetch_models: "从纯 API Key 渠道动态拉取可用模型清单",
  gateway_apikey_provider_test: "测试纯 API Key 通用网关渠道连通性",
  gateway_apikey_provider_verify: "对纯 API Key 渠道运行内置模型盲测验真探针",
  gateway_apikey_group_policy_update: "更新纯 API Key 分组的模型顺延顺序与开关策略（如 pure_labor）",
  agent_updates_status: "查看全家 6 家 Agent 本体与 ACP 版本及自动升级策略",
  agent_updates_check: "联网检查全家 Agent 本体与 ACP 官方最新版本",
  agent_updates_policy_set: "更新空闲自动升级总开关与单家锁版本策略",
  agent_updates_upgrade: "安全升级指定或全部未锁定 Agent（含冒烟校验与失败回退）",
  gateway_mcp_align_remote: "将存在传输方式冲突的本地 stdio MCP 一键对齐为远端 HTTP/SSE（参数：serviceId）",
  opencode_auth_status: "查询本机 OpenCode 安装状态、版本与已存外部供应商凭证",
  official_accounts: "查询本机 OpenCode 供应商账号或 OMP 独立配置",
  official_account_select: "切换本机 OpenCode 供应商账号或新对话的 OMP 默认配置",
  official_account_remove: "通过官方 CLI 精确移除 OpenCode 单条凭证或 OMP 单供应商账号（不直接改写凭据文件）",
  entry_model_visibility_get: "读取直连入口模型的用户显式开关覆写表（参数：entryId?）",
  entry_model_visibility_update: "更新或重置直连入口模型的用户显式开关并广播刷新（参数：entryId, updates?, resetToDefault?）",
  get_project_harness_plan: "只读获取指定项目的计划总纲、阶段进度、待办清单与想法箱（参数：projectId）",
  kb_recall_status: "查看 02-Topics 剪藏主动召回开关、30 天零引用计数与预算配置",
  kb_recall_proactive: "记录外层技能主动选用外部剪藏路径，用于 30 天零引用自动停推计数",
  kb_recall_cite: "记录外部剪藏在真实成品中的引用，自动维持或恢复主动召回开关",
  evolution_owner_correction: "本人按来源纠偏并恢复关联待决通知",
  propose_ai_idea: "经高门槛权重与元工程自嗨过滤向项目想法箱提交 AI 高权提案",
};

export function formatCapabilitySummary(rawDescription: string | undefined, id: string): string {
  const candidate =
    rawDescription && rawDescription.trim() && rawDescription !== id
      ? rawDescription
      : CAPABILITY_SUMMARIES[id];
  const normalized = (candidate ?? id).replace(/\s+/g, " ").trim();
  return normalized || id;
}

export function resolveCapabilityModuleId(id: string): string {
  if (["cloud_compute_tasks", "cloud_task_dispatch", "cloud_task_finish"].includes(id)) return "machines";
  if (id.startsWith("ops_") || ["g4_call", "intel_radar_query"].includes(id)) return "machines";
  if (
    id === "doctor" ||
    id === "list_modules" ||
    id === "recover_module" ||
    id === "get_cross_project_overview"
  ) {
    return "core";
  }
  if (/tool(?:s|_|$)|toolbox/.test(id)) return "toolbox";
  if (/bot|schedule/.test(id)) return "automation";
  if (/workflow|renewal/.test(id)) return "workflows";
  if (/terminal/.test(id)) return "terminal";
  if (id === "propose_ai_idea" || id === "evolution_owner_correction") return "evolution";
  if (/record_project_fact|morning|overview|distill|kb_|startup_context|whoami/.test(id)) return "memory";
  if (id === "spawn_subagent" || id === "cancel_auto_resume" || /project|thread|file_preview|message/.test(id)) return "conversations";
  if (/notification|notify/.test(id)) return "notifications";
  if (/gateway|entries|entry_model_visibility|opencode_auth|official_account|usage/.test(id)) return "gateway";
  if (/node/.test(id)) return "machines";
  if (/settings|mcp_connection|unified_config/.test(id)) return "settingsMcp";
  if (/job/.test(id)) return "jobs";
  return "governance";
}

export function inferCapabilityMutating(id: string): boolean {
  if (id.startsWith("ops_")) return !P.opsReads.has(id);
  if (
    Object.values(P.gatewayAccountCapabilities).some((cap) => cap === id) ||
    id === "gateway_login_cancel" ||
    id === "gateway_account_set_order" ||
    id === "gateway_apikey_group_policy_update"
  ) {
    return true;
  }
  return !/^(list_|get_|kb_(?:search|read)$|read_|wait_|doctor$|workflows_list|renewals_list|usage_|gateway_|probe_mcp_)/.test(
    id,
  );
}

export function fixedCapabilityGavelCategory(
  id: string,
  input: Record<string, unknown> = {},
): P.GavelCategory | undefined {
  if (id === "ops_dev_state_clean") {
    return input?.action === "archive_reports" ? "archive_item" : "destructive_delete";
  }
  if (
    [
      "upgrade_apply",
      "upgrade_rollback",
      "desktop_upgrade_apply",
      "desktop_upgrade_rollback",
      "gateway.upgrades.rollback",
      "gateway.upgrades.stage-verify",
    ].includes(id)
  ) {
    return "architecture_or_service_switch";
  }
  if (
    ["gateway_account_delete", "gateway.accounts.delete", "gateway_apikey_provider_delete"].includes(id) ||
    id === "delete_trash_item" ||
    (["start_tool", "run_tool"].includes(id) &&
      /\b(?:rm|unlink|Remove-Item|del)\s/i.test(String(input.command ?? input.data ?? "")))
  ) {
    return "destructive_delete";
  }
  return undefined;
}
