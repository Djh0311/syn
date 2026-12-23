/** Shared presentation metadata only; skill identities and invocation names stay unchanged. */
export interface SkillDisplay {
  displayName: string;
  summaryZh: string;
  keywords: readonly string[];
}

const entries: ReadonlyArray<readonly [string, string, string, string]> = [
  ["agy-customizations", "定制智能体", "调整 Antigravity 的规则、技能与个人偏好。", "customize settings 配置 自定义"],
  ["antigravity_guide", "Antigravity 使用指南", "了解 Antigravity 的常用功能与操作方法。", "guide help 指南 入门"],
  ["document_deliverables", "制作交付文档", "把工作成果整理成清晰、便于分享的文档。", "document deliverables 文档 报告 交付"],
  ["generative_ui", "生成交互界面", "根据需求制作可操作的界面与可视化内容。", "generative ui 界面 可视化"],
  ["mcp-app-development", "开发工具应用", "开发连接智能体工具的 MCP 交互应用。", "mcp app development 应用 开发"],
  ["native_swarm", "多智能体协作", "把任务分给多个智能体并协同完成。", "native swarm agents 多代理 协作"],
  ["native_swarm_coordination", "协调协作任务", "安排多个智能体的分工、依赖与交接。", "swarm coordination 协调 分工"],
  ["native_swarm_sizing", "选择协作规模", "根据任务难度确定合适的智能体数量。", "swarm sizing 规模 人数"],
  ["permissioned-github", "按授权操作 GitHub", "在明确授权范围内处理 GitHub 仓库与协作事项。", "github permission 仓库 权限"],
  ["run-workflow", "执行工作流", "按既定步骤运行工作流并跟进结果。", "run workflow 工作流 流程"],
  ["swarm_monitor", "查看协作进度", "查看多个智能体的运行状态与任务进展。", "swarm monitor 监控 进度"],
  ["swarm_narrator", "播报协作进展", "把多智能体的工作过程整理成易读的进展说明。", "swarm narrator 播报 讲解"],
  ["swarm_pane", "协作任务面板", "通过面板查看和管理多智能体任务。", "swarm pane panel 面板"],
  ["ui-plugin-navigation", "查找界面与插件", "找到需要的界面入口与插件功能。", "ui plugin navigation 导航 入口"],
  ["migrate-agent-settings", "迁移智能体设置", "将已有智能体配置迁移到新的使用环境。", "migrate agent settings 迁移 配置"],
  ["migrate-workflows", "迁移工作流", "整理并迁移现有工作流以便继续使用。", "migrate workflows 迁移 流程"],
  ["automation", "安排自动任务", "创建和管理按计划自动执行的任务。", "automation schedule 自动化 定时"],
  ["conversations", "管理对话记录", "查找、整理和继续已有的对话。", "conversations chat 对话 历史"],
  ["memory", "管理长期记忆", "保存与查找后续工作需要记住的信息。", "memory recall 记忆 笔记"],
  ["plugin", "使用插件", "发现和使用扩展智能体能力的插件。", "plugin extension 插件 扩展"],
  ["theme", "调整界面主题", "设置界面的配色与外观。", "theme appearance 主题 外观"],
  ["skill-creator", "创建与改进技能", "把可复用的经验整理成智能体技能。", "skill creator 技能 创建"],
  ["chrome-devtools", "浏览器开发调试", "借助 Chrome 开发者工具检查页面与运行问题。", "chrome devtools browser 浏览器 调试"],
  ["a11y-debugging", "排查无障碍问题", "检查页面的键盘操作、读屏与无障碍体验。", "a11y accessibility debugging 无障碍"],
  ["cookie-debugging", "排查登录与 Cookie", "定位 Cookie、会话与登录状态异常。", "cookie session debugging 登录 会话"],
  ["debug-optimize-lcp", "优化页面首屏速度", "排查最大内容绘制耗时并改善首屏加载。", "lcp performance optimize 首屏 性能"],
  ["memory-leak-debugging", "排查内存泄漏", "查找内存持续增长的原因并验证修复效果。", "memory leak debugging 内存 泄漏"],
  ["troubleshooting", "排查运行故障", "逐步定位异常原因并核实解决办法。", "troubleshooting diagnose 故障 排查"],
  ["ego-browser", "操作与检查网页", "在浏览器中操作网页并核实页面表现。", "ego browser 网页 浏览器"],
  ["framer", "搭建 Framer 网站", "在 Framer 中制作和调整网站页面。", "framer website 网站 建站"],
  ["framer-code-components", "制作 Framer 组件", "为 Framer 页面编写可复用的交互组件。", "framer code components 组件 代码"],
  ["human-writing", "写得自然易读", "调整文章表达，让文字清楚、自然、有重点。", "human writing 写作 润色"],
  ["leader", "统筹任务交付", "拆解目标、协调分工并跟进最终交付。", "leader planning 统筹 管理"],
  ["monid", "查找数据与工具", "查找并调用网页数据采集与外部服务工具。", "monid data tools search 数据 工具 采集"],
  ["neat-freak", "整理项目代码", "清理冗余实现，让项目结构更清晰。", "neat freak cleanup 整理 清理"],
  ["product-refactor", "改进产品结构", "梳理产品流程与实现，逐步完成重构。", "product refactor 产品 重构"],
  ["storage-analyzer", "分析磁盘占用", "查明空间用在哪里并找出可清理内容。", "storage analyzer disk 存储 磁盘"],
  ["create-verification-skill", "建立验收流程", "为项目建立可重复执行的验证与验收步骤。", "create verification 验证 验收"],
  ["maintain-verification-skill", "维护验收流程", "随项目变化更新验证步骤与验收依据。", "maintain verification 维护 验收"],
  ["douyin-interact-bridge-skill", "制作抖音互动内容", "将互动作品接入抖音互动玩法与运行环境。", "douyin interact bridge 抖音 互动"],
  ["flow-director", "统筹视频制作", "组织视频创意、分镜与生成步骤。", "flow director video 视频 导演"],
  ["flow-generate", "生成视频片段", "根据描述生成需要的视频画面。", "flow generate video 视频 生成"],
  ["flow-ingredients", "准备视频素材", "整理视频生成所需的角色、场景与参考素材。", "flow ingredients assets 素材 参考"],
  ["flow-scene-builder", "编排视频场景", "搭建场景与镜头，让视频片段连贯呈现。", "flow scene builder 场景 分镜"],
  ["flow-tools", "使用视频制作工具", "调用 Flow 工具完成视频制作中的具体操作。", "flow tools video 工具 视频"],
  ["imagegen", "生成与编辑图片", "根据文字或参考图制作和修改图片。", "image generate edit 图片 绘图"],
  ["openai-docs", "查阅 OpenAI 文档", "查询 OpenAI 产品与开发接口的官方说明。", "openai docs api 文档 接口"],
  ["skill-installer", "安装智能体技能", "查找并安装可复用的智能体技能。", "skill installer install 技能 安装"],
  ["douyin-canvas2d-convert", "转换二维互动作品", "将 Canvas 2D 作品适配到抖音互动环境。", "douyin canvas2d convert 二维 抖音"],
  ["douyin-threejs-convert", "转换三维互动作品", "将 Three.js 作品适配到抖音互动环境。", "douyin threejs convert 三维 抖音"],
  ["gamedock-cli", "管理互动游戏工程", "使用 GameDock 工具管理互动游戏的构建与运行。", "gamedock cli game 游戏 构建"],
];

function normalize(value: string): string {
  return value.trim().toLowerCase().replace(/[ _]+/g, "-");
}

const catalog = new Map(entries.map(([name, displayName, summaryZh, keywords]) => [
  normalize(name), { displayName, summaryZh, keywords: [name, ...keywords.split(" ")] },
]));

function conciseDescription(description: string): string {
  const cleaned = description
    .replace(/<[^>]*>/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/[`*_#]+/g, "")
    .replace(/\s+/g, " ").trim();
  // Trigger and orchestration instructions belong in SKILL.md, never in a card.
  const beforeTriggers = cleaned.split(/(?:\b(?:use (?:this skill )?when|triggers?|must be used|invoke|when to use)\b|触发条件|触发词|使用时机|何时使用)\s*[:：]?/i)[0]?.trim() ?? "";
  const sentences = beforeTriggers.match(/[^。！？.!?]+[。！？.!?]?/g) ?? [];
  const sentence = sentences.find((part) => /[\u3400-\u9fff]/.test(part)) ?? sentences[0] ?? "";
  const chars = Array.from(sentence.trim());
  return chars.length > 100 ? chars.slice(0, 99).join("").replace(/\s+\S*$/, "") + "…" : chars.join("") || "暂无简明用途说明";
}

export function resolveSkillDisplay(skill: { name: string; description?: string; path?: string }): SkillDisplay {
  const byName = catalog.get(normalize(skill.name));
  const parts = skill.path?.replace(/\\/g, "/").split("/");
  const folder = parts?.at(-1)?.toLowerCase() === "skill.md" ? parts.at(-2) : undefined;
  const found = byName ?? (folder ? catalog.get(normalize(folder)) : undefined);
  if (found) return { ...found, keywords: [...found.keywords] };
  return {
    displayName: skill.name,
    summaryZh: conciseDescription(skill.description ?? ""),
    keywords: [skill.name, ...skill.name.split(/[-_ ]+/)],
  };
}
