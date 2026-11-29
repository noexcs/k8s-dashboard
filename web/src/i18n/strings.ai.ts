// ai 字典：AI 助手（AiChat/AiChatFab/AiPage/server-transport）+ api/ai.ts。ns = ai
// 特殊文案：工具名/模型名/工具标签里的英文专名两种语言同值。
import type { Entry } from './strings'

export const STRINGS_AI: Record<string, Entry> = {
  // ---- 通用 ----
  'ai:assistant': { zh: 'AI 助手', en: 'AI Assistant' },
  'ai:thinking': { zh: '思考中…', en: 'Thinking…' },
  // r7 M-1：标题不再声明完成度（旧「已完成 N 步」把拒绝/失败/stale/停止未决全算完成，
  // 与行尾自述矛盾）——中性总数，未完成类目全在行尾分账（traceFails/traceDeniedSteps/traceStale/traceStopped）
  'ai:traceSummary': { zh: '共 {n} 步', en: '{n} steps total' },
  'ai:traceFails': { zh: '{n} 失败', en: '{n} failed' },
  // r6 新手B：run 未收尾时的中性计数（红「失败」会被中途当成集群故障）；title 讲可能原因
  'ai:traceUnfinished': { zh: '{n} 步未完成', en: '{n} steps unfinished' },
  'ai:traceUnfinishedHint': {
    zh: '可能原因：这些步骤被你拒绝了，或工具执行报错；等这次回答收尾才有定论',
    en: 'Possible causes: you denied these steps, or a tool errored; the verdict comes once this answer finishes',
  },
  // 收尾后纯拒绝（无真错）的中性台账——拒绝不是故障
  'ai:traceDeniedSteps': { zh: '{n} 步被你拒绝', en: '{n} steps denied by you' },
  // r7 M-1：stale 步行尾专句（断线/服务重启致未执行，「没做完」也「没做错」，更没作用于
  // 集群）；停止后冻在派发前的步骤同族中性计数
  'ai:traceStale': { zh: '{n} 步中断未生效', en: '{n} steps voided' },
  'ai:traceStaleHint': {
    zh: '断线或服务重启使这些步骤在执行前作废：没有改动集群；可展开参数确认后重新发起原请求',
    en: 'A disconnect or service restart voided these steps before they ran: the cluster was not changed; expand the parameters and re-issue the original request if still needed',
  },
  'ai:traceStopped': { zh: '{n} 步已停止', en: '{n} steps stopped' },
  'ai:retryRefill': { zh: '取回重发', en: 'Refill to retry' },
  'ai:scrollToEnd': { zh: '滚动到底部', en: 'Scroll to end' },
  'ai:thinkingDone': { zh: '已思考', en: 'Reasoned' },
  'ai:loading': { zh: '加载中…', en: 'Loading…' },
  'ai:close': { zh: '关闭', en: 'Close' },
  'ai:autoAllowedHint': { zh: '这些工具已获本会话免询授权，后续直接执行；授权事件已进审计。换权限档即失效。', en: 'These tools run without approval in this session. The grant is audited; switching permission mode revokes it.' },
  'ai:autoAllowedSuffix': { zh: '本会话免询', en: 'no-approval this session' },
  'ai:autoAllowFail': { zh: '免询授权登记失败，同名工具仍会逐次询问', en: 'Auto-allow registration failed; this tool will keep asking' },
  'ai:inboxTitle': { zh: '待批准收件箱', en: 'Approval inbox' },
  'ai:inboxExpire': { zh: '{min} 分钟后自动拒绝', en: 'auto-denies in {min} min' },
  'ai:fabPendingByCluster': { zh: '等 {list} 集群的写操作待你批准（10 分钟未裁决自动拒绝）', en: 'Writes awaiting your approval on {list} (auto-denied after 10 minutes)' },
  // r6 新手C：角标裸数字「9」没人看得懂——短单位入角标、完整口径入 title
  'ai:fabBadgeUnit': { zh: '待批', en: 'pending' },
  'ai:fabBadgeTitle': { zh: '{n} 项待批准', en: '{n} awaiting approval' },
  // r6 L6：pendingQ 错态统一口径（角标 title + 收件箱弹层内错态行共用）
  'ai:fabCountUnavailable': { zh: '待批准计数暂不可用（AI 服务暂不可达），数字可能过时', en: 'Pending-approval count is unavailable (AI service unreachable); the number may be stale' },
  'ai:running': { zh: 'AI 正在工作', en: 'AI is working' },
  // ---- 工具标签（TOOL_META 的 label 存 i18n key，渲染处经 t() 取值） ----
  // M6 人话层：动词开头的外行友好名（体检/看节点/查资源/数 Pod…）；API 路径/原始工具名
  // 只出现在副行（font-mono desc），不进主标题。未知工具回落原名（TOOL_META miss → name）。
  'ai:toolClusterOverview': { zh: '看集群总览', en: 'Cluster overview' },
  'ai:toolTop': { zh: '看资源占用', en: 'Resource usage' },
  'ai:toolListPods': { zh: '数 Pod', en: 'Count pods' },
  'ai:toolGetPod': { zh: '看 Pod 详情', en: 'View pod details' },
  'ai:toolPodLogs': { zh: '查日志', en: 'Read logs' },
  'ai:toolListEvents': { zh: '查事件', en: 'Check events' },
  'ai:toolListDeployments': { zh: '查 Deployment', en: 'List deployments' },
  'ai:toolHelmReleases': { zh: '查 Helm 应用', en: 'List Helm apps' },
  'ai:toolK8sGet': { zh: '查资源', en: 'Look up resources' },
  'ai:toolK8sRequest': { zh: '调集群接口', en: 'Call cluster API' },
  'ai:toolApplyYaml': { zh: '按 YAML 改配置', en: 'Apply YAML changes' },
  'ai:toolDeleteResource': { zh: '删除资源', en: 'Delete resource' },
  'ai:toolScale': { zh: '改副本数', en: 'Change replica count' },
  'ai:toolRollout': { zh: '控制发布', en: 'Control rollout' },
  'ai:toolWaitRollout': { zh: '等发布完成', en: 'Wait for rollout to finish' },
  'ai:toolPatchResource': { zh: '改部分配置', en: 'Change part of the config' },
  'ai:toolHelmInstall': { zh: '装应用', en: 'Install app' },
  'ai:toolHelmUpgrade': { zh: '升级应用', en: 'Upgrade app' },
  'ai:toolHelmUninstall': { zh: '卸载应用', en: 'Uninstall app' },
  'ai:toolHelmRollback': { zh: '回滚应用', en: 'Roll back app' },
  'ai:toolExecPod': { zh: '进容器执行', en: 'Run command in container' },
  'ai:toolNodeView': { zh: '看节点', en: 'Inspect node' },
  'ai:toolDrain': { zh: '排空节点', en: 'Drain node' },
  'ai:toolDiffYaml': { zh: '对比配置差异', en: 'Compare configs' },
  'ai:toolDiagnose': { zh: '体检', en: 'Run diagnostics' },
  'ai:toolInspectReport': { zh: '看巡检报告', en: 'View inspection report' },
  'ai:toolDispositionSet': { zh: '登记处置', en: 'Record disposition' },
  // ---- 新手A：批准卡标题下的「动作后果」人话行（高频 10 工具，见 MessageParts
  // TOOL_ACTION_TEXT；未收录工具回落参数摘要行）。与上方工具标签互补：标签是动作名，
  // 这里回答「批准之后我的服务会怎样」 ----
  'ai:actApplyYaml': {
    zh: '按下方 YAML 的内容新增或修改集群配置，内容即最终生效状态',
    en: 'adds or changes cluster config exactly as the YAML below — it becomes the live state',
  },
  'ai:actDeleteResource': {
    zh: '把该资源从集群中删除；由控制器管理的会自动重建，直接承载的数据不会回来',
    en: 'removes the resource from the cluster; controller-managed copies come back, data it holds does not',
  },
  'ai:actScale': {
    zh: '改变这个服务同时运行的实例数量（副本变少时容量随之变小）',
    en: 'changes how many instances of this service run at once (fewer replicas = less capacity)',
  },
  'ai:actPatchResource': {
    zh: '只改动该资源的几个字段，其余配置保持不变',
    en: 'changes only the listed fields of the resource, everything else stays as is',
  },
  'ai:actRollout': {
    zh: '改变服务的发布/运行方式（重启、回退或暂停更新）',
    en: 'changes how the service is released/runs (restart, roll back, or pause updates)',
  },
  // r7 新手A：rollout 批准卡按 action 分句（见 MessageParts rolloutActionKey）——泛句答不出
  // 「回到第几版、实例会不会重启」，细节旧版只藏在 JSON 参数里
  'ai:actRolloutUndo': {
    zh: '回退到上一个版本，全部实例会滚动重启一遍',
    en: 'rolls back to the previous version; all instances will roll-restart once',
  },
  'ai:actRolloutUndoRev': {
    zh: '回退到第 {r} 版，全部实例会滚动重启一遍',
    en: 'rolls back to revision {r}; all instances will roll-restart once',
  },
  'ai:actRolloutRestart': {
    zh: '全部实例会滚动重启一遍（配置不变，逐个重建）',
    en: 'restarts every instance in turn (rolling restart; the config itself does not change)',
  },
  'ai:actRolloutPause': {
    zh: '暂停发布：之后的新改动不会自动生效，直到有人恢复发布',
    en: 'pauses releases: later changes will not roll out until someone resumes',
  },
  'ai:actRolloutResume': {
    zh: '恢复发布：暂停期间积压的改动会开始滚动生效',
    en: 'resumes releases: changes held during the pause will start rolling out',
  },
  'ai:actDrain': {
    zh: '先阻止新任务调度到该节点，再把节点上正在运行的 Pod 逐个迁走',
    en: 'blocks new scheduling onto the node, then moves the pods running on it away one by one',
  },
  'ai:actExecPod': {
    zh: '直接进入容器内部运行命令，能看到并能改动容器里的数据',
    en: 'runs a command inside the container, with full access to its data',
  },
  'ai:actK8sRequest': {
    zh: '直接向集群接口发一个请求，具体影响以请求内容为准',
    en: 'sends one request straight to the cluster API; the impact is whatever the request does',
  },
  'ai:actHelmUpgrade': {
    zh: '按新配置更新整个应用，过程中服务可能滚动重启',
    en: 'updates the whole app to the new config; running services may roll-restart in the process',
  },
  'ai:actHelmUninstall': {
    zh: '卸载整个应用，它创建的所有资源会一并移除',
    en: 'uninstalls the whole app; every resource it created is removed with it',
  },
  // ---- 工具执行状态 ----
  'ai:approvedRunning': { zh: '已批准，执行中…', en: 'approved, running…' },
  // r6 新手A：长标签「同类操作本会话不再问」被读成交闸吓退外行——钮缩为短词，
  // 作用域约束移到卡内可见处（approveSessionNote）
  'ai:approveSession': { zh: '批准并记住', en: 'Approve & remember' },
  // M5：降为文字链后，tooltip 承担「这键到底干了什么」的人话解释
  'ai:approveSessionHint': {
    zh: '以后同类操作不再逐个问（仅本会话；新会话或换权限档后恢复逐个问）',
    en: 'Same-kind operations will run without asking for the rest of this session (new session or permission change resets it)',
  },
  // r6 新手A：卡内限定句——tooltip 外行不悬停，「记住」的有效范围与失效条件写进看得见处
  'ai:approveSessionNote': {
    zh: '「记住」只在这段对话里有效：期间同类操作直接执行；开新对话自动失效，恢复逐个确认。',
    en: '"Remember" is valid in this conversation only: same-kind steps then run without asking; starting a new conversation clears it and asks again.',
  },
  'ai:denyWithNoteHint': {
    zh: '拒绝时附一句理由：AI 知道原因后不会反复建议同一操作，理由会连同操作一起记入历史，给以后回看的人看',
    en: 'Deny with a one-line reason: the AI stops re-proposing it, and the reason is recorded in history alongside the operation, for whoever reviews it later',
  },
  'ai:approvalStalled': {
    zh: '已裁决，等待续流；若长时间无响应（审批过期/集群切换），请重新提问',
    en: 'decided, awaiting resume; if it stalls (approval expired / cluster switched), ask again',
  },
  'ai:denied': { zh: '已拒绝', en: 'Denied' },
  'ai:deniedBody': { zh: '用户拒绝了该操作，未执行', en: 'Denied by the user; not executed.' },
  'ai:failedLabel': { zh: '{label}失败', en: '{label} failed' },
  'ai:params': { zh: '参数', en: 'Parameters' },
  'ai:error': { zh: '错误', en: 'Error' },
  'ai:result': { zh: '结果', en: 'Result' },
  'ai:denyWithNote': { zh: '拒绝并说明', en: 'deny with reason' },
  'ai:denyNotePh': { zh: '为什么否决（给 AI 和以后回看的人看）', en: 'why denied (for the AI and whoever reviews later)' },
  'ai:staleLabel': { zh: '{label} · 中断未生效', en: '{label} · voided' },
  // r7 M-1：run 已收尾（停止/断流）时未派发步骤的行内中性标——没执行过，不演「执行中」
  'ai:stepStopped': { zh: '已停止', en: 'stopped' },
  'ai:noOutput': { zh: '无输出', en: 'No output' },
  // ---- 写确认批准卡 ----
  'ai:approvalTitle': { zh: '写操作需要批准：', en: 'Write operation requires approval: ' },
  'ai:approvalWarning': {
    zh: '批准后操作将直接生效于集群',
    en: 'Once approved, the operation takes effect on the cluster directly.',
  },
  // N1 降权措辞：参数实证不改集群（dryRun=true 预览 / 已知只读 action，见
  // MessageParts isReadOnlyIntent）时卡片降级；后端权限分级落地后作双保险保留
  'ai:approvalTitleReadonly': {
    zh: '只读操作需要确认：',
    en: 'Read-only operation requires confirmation: ',
  },
  'ai:approvalReadonlyNote': {
    zh: '不会改动集群',
    en: 'This will not change the cluster.',
  },
  // M1 第三档：读类工具（含 k8s_get/k8s_request GET）弹到批准卡 = smart 门拦下的敏感
  // 读取（secrets/decodeSecret），如实说「读敏感内容、不改集群」，不套写措辞
  'ai:approvalTitleSensitive': {
    zh: '敏感信息访问需要确认：',
    en: 'Sensitive data access needs confirmation: ',
  },
  'ai:approvalSensitiveNote': {
    zh: '会读取敏感内容（如密钥），不改动集群',
    en: 'Reads sensitive content (such as secrets). It does not change the cluster.',
  },
  // 批准卡参数人话摘要：exec_pod 命令行专门成人话句（命令本体退 mono 副行），其余工具拼高频项
  'ai:humanNs': { zh: '命名空间 {v}', en: 'namespace {v}' },
  'ai:humanName': { zh: '名称 {v}', en: 'name {v}' },
  'ai:humanPod': { zh: 'Pod {v}', en: 'pod {v}' },
  'ai:humanImage': { zh: '镜像 {v}', en: 'image {v}' },
  'ai:humanChart': { zh: 'Chart {v}', en: 'chart {v}' },
  'ai:humanReplicas': { zh: '副本数 {v}', en: 'replicas {v}' },
  'ai:humanExecContainer': {
    zh: '在 {pod} 的 {container} 容器里执行：',
    en: 'run in container {container} of pod {pod}:',
  },
  'ai:humanExecPod': { zh: '在 Pod {pod} 里执行：', en: 'run in pod {pod}:' },
  // 原始 JSON/参数折叠区开关（默认收起；YAML 主体预览例外保持展开——预览即批准对象）
  'ai:rawParamsShow': { zh: '展开原始参数', en: 'Show raw parameters' },
  'ai:rawParamsHide': { zh: '收起原始参数', en: 'Hide raw parameters' },
  'ai:deny': { zh: '拒绝', en: 'Deny' },
  'ai:approve': { zh: '批准执行', en: 'Approve & run' },
  // ---- M6 简单模式（人话层）----
  'ai:simpleMode': { zh: '简单模式', en: 'Plain mode' },
  'ai:simpleModeHint': {
    zh: '开启后 AI 用外行能懂的话回答：术语首次出现附一句解释、少用表格。只影响之后发送的消息。',
    en: 'When on, the AI answers in plain language: jargon explained in one sentence on first use, fewer tables. Applies to messages sent after the toggle.',
  },
  // 发送时追加到用户消息尾行的指令后缀；方括号前缀固定（气泡折叠附注按 [回答要求]/[Answer style] 识别回显）。
  // 新手C：补口径纪律——新手会把「没查到」听成「没发生」、把 A 页结论套到 B 页，
  // 要求在结论口径上收口（只改拼接文案，不改前端逻辑）
  // r7 新手C：补归因纪律——审计来源栏全是会话号，「有人把服务器锁了」式开场会把外行
  // 引去报错人；来源表述必须区分面板内批准 vs 面板外操作，只有会话号时不许指认到人
  'ai:simpleSuffix': {
    zh: '[回答要求] 请用外行能懂的话回答，术语首次出现时附一句解释，少用表格。全程中文，包括你的分析过程；不主动推销下一步操作，除非我问。结论必须注明查证范围（看过哪些页面/时间段）；没查到的不要断言未发生；不同页面、不同时点的结果可能不同，遇到冲突先对齐来源再下结论。描述变更来源时区分「通过本面板发起并批准」与「命令行等面板外操作」；审计记录只有会话号、没有人名时，直说对不到具体人；不要用「有人乱改/有人锁了机器」这类先定罪的开场。',
    en: '[Answer style] Answer in plain, non-jargon language; explain each technical term in one sentence on first use; avoid tables. Write entirely in Chinese, including your analysis; do not pitch next steps unless I ask. Every conclusion must state what was actually checked (which pages / time range); never assert something did not happen just because it was not found; results may differ across pages or moments — reconcile the sources before concluding. When describing who changed what, distinguish "initiated and approved through this panel" from "out-of-panel actions such as the command line"; if the audit trail shows only a session id and no name, say plainly it cannot be matched to a person; never open with accusations like "someone messed with it / someone locked the machine".',
  },
  // busy 态输入区提示：流式期 Enter 不发送（回车会被提交守卫吞掉，提示必须变字说明原因）
  'ai:busyInputHint': {
    zh: '正在生成回答，Enter 暂不发送；点停止可中断',
    en: 'Answer is generating — Enter does not send yet; press stop to interrupt',
  },
  // N3 发送钮两态原因（tooltip + aria-label 同步）：置灰要说为什么灰（新手连按 3 次以为
  // 没反应）；busy 态钮已变停止，说明「回答中、这钮能停」
  'ai:sendHintEmpty': {
    zh: '输入内容后可发送',
    en: 'Type a message to send',
  },
  'ai:sendHintBusy': {
    zh: '回答中，可点击停止',
    en: 'Answering — click to stop',
  },
  // 用户气泡下方折叠附注触发器：时间锚/资源上下文/回答要求行（默认收起，展开可见完整注入内容）。
  // 新手B：「注入」是系统视角黑话，改口「附带信息」；r7 新手B 再修：「屏幕信息」被读成
  // 偷截图——去掉「屏幕」，直接点名内容物（页面/时间/回答要求），展开区原样可查不变
  'ai:injectedLines': {
    zh: '随消息附带 {n} 行背景信息：当前页面、时间、回答要求（点开可查）',
    en: '{n} context lines attached: current page, time, answer rules (tap to view)',
  },
  // ---- M4 批准期间排队消息 ----
  'ai:queuedHint': { zh: '已排队 · 待当前待批准操作裁决后自动发送', en: 'Queued · sends once the pending approval is decided' },
  'ai:removeQueued': { zh: '撤回排队消息', en: 'Remove queued message' },
  // ---- 附件（拼进用户消息，经 tf() 取值） ----
  'ai:attachmentContent': {
    zh: '\n\n附件：\n\n### {name}\n```\n{content}\n```',
    en: '\n\nAttachment:\n\n### {name}\n```\n{content}\n```',
  },
  'ai:attachmentBinary': {
    zh: '\n\n附件：{name}（二进制或超过 50KB，未附内容）',
    en: '\n\nAttachment: {name} (binary or over 50KB, content not included)',
  },
  // ---- 附件卡（气泡内把附件块拆成卡展示，chatcn file-card 场景） ----
  'ai:attachLines': { zh: '文本附件 · {n} 行', en: 'Text attachment · {n} lines' },
  'ai:attachToggle': { zh: '查看内容', en: 'View content' },
  // ---- 会话历史 ----
  'ai:history': { zh: '历史会话', en: 'History' },
  'ai:noSessions': { zh: '暂无历史会话', en: 'No past sessions' },
  'ai:unnamedSession': { zh: '（未命名会话）', en: '(Unnamed session)' },
  'ai:currentSession': { zh: ' · 当前会话', en: ' · current' },
  'ai:newSession': { zh: '新会话', en: 'New session' },
  'ai:modeFloat': { zh: '悬浮（可拖动 / 缩放）', en: 'Float (drag & resize)' },
  'ai:modeDock': { zh: '停靠回右侧', en: 'Dock back to the right' },
  'ai:restoringSession': { zh: '恢复会话…', en: 'Restoring session…' },
  // ---- 加载 / 空态 ----
  'ai:loadingModels': { zh: '加载模型列表…', en: 'Loading models…' },
  'ai:serviceNotReady': { zh: 'AI 执行服务未就绪', en: 'AI exec service not ready' },
  'ai:serviceNotReadyDesc': {
    zh: 'AI 执行服务未启动或模型列表为空，请检查容器内 ai-exec 进程与 /ai 反向代理。',
    en: 'The AI exec service is not running or the model list is empty. Check the ai-exec process in the container and the /ai reverse proxy.',
  },
  'ai:emptyDesc': {
    // 主语前缀删（页头已说明是谁）；安全披露保留
    zh: '查询 / 变更 / 容器执行，操作直接生效；重大变更前先说明并预览',
    en: 'Query / modify / exec — changes take effect directly; major changes are explained and previewed first',
  },
  // ---- 错误（server-transport / api 执行期 t()、tf() 取值） ----
  'ai:unreachable': {
    zh: 'AI 执行服务不可达，请检查服务状态后重试。',
    en: 'AI exec service unreachable. Please check the service status and retry.',
  },
  'ai:unreachableShort': { zh: 'AI 执行服务不可达', en: 'AI exec service unreachable' },
  'ai:serverError': { zh: 'AI 执行服务异常（HTTP {status}）', en: 'AI exec service error (HTTP {status})' },
  'ai:apiError': { zh: 'AI 执行服务错误（HTTP {status}）', en: 'AI exec service error (HTTP {status})' },
}
