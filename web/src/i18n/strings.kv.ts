// kv 字典：ConfigMap/Secret 键值编辑器（表格行编辑/二进制只读行/YAML 预览/Secret 明文警告）。ns = kv
import type { Entry } from './strings'

export const STRINGS_KV: Record<string, Entry> = {
  // ---- 入口与标题 ----
  'kv:edit': { zh: '编辑键值', en: 'Edit key-value' },
  'kv:titleEdit': { zh: '编辑 {kind}：{name}', en: 'Edit {kind}: {name}' },
  'kv:desc': {
    zh: '表格直接编辑数据条目；其他字段（type、labels 等）原样保留，需要改动请走 YAML 页。',
    en: 'Rows edit the data entries directly; other fields (type, labels, ...) are preserved as-is — use the YAML tab to change them.',
  },
  'kv:immutableTitle': {
    zh: '{kind} 已设为 immutable（不可变），无法在此编辑；如需修改请删除后重建。',
    en: '{kind} is marked immutable and cannot be edited here; delete and recreate it to change it.',
  },

  // ---- 表格 ----
  'kv:keyPlaceholder': { zh: '键名', en: 'Key name' },
  'kv:valuePlaceholder': { zh: '值（支持多行）', en: 'Value (multi-line allowed)' },
  'kv:addRow': { zh: '添加条目', en: 'Add entry' },
  'kv:removeRow': { zh: '删除该条目', en: 'Remove entry' },
  'kv:noRows': { zh: '当前没有可编辑的条目', en: 'No editable entries' },

  // ---- 校验 ----
  'kv:keyInvalid': {
    zh: '键名不合法：以字母或 -._ 开头，只含字母、数字、-._',
    en: 'Invalid key: must start with a letter or -._ and contain only letters, digits, -._',
  },
  'kv:keyRequired': { zh: '键名不能为空', en: 'Key name is required' },
  'kv:keyDuplicate': { zh: '键名重复：{key}', en: 'Duplicate key: {key}' },

  // ---- 二进制只读行 ----
  'kv:binarySection': { zh: '二进制条目（只读）', en: 'Binary entries (read-only)' },
  'kv:binaryReadonly': { zh: '二进制，不可在此编辑', en: 'Binary, not editable here' },
  'kv:binaryBytes': { zh: '{n} 字节', en: '{n} bytes' },

  // ---- YAML 视图 ----
  'kv:yamlView': { zh: 'YAML 视图', en: 'YAML view' },
  'kv:yamlHint': {
    zh: '与表格实时同步的只读预览；要修改其他结构请到 YAML 页。',
    en: 'Read-only preview kept in sync with the table; edit the YAML tab to change other fields.',
  },

  // ---- Secret 明文警告 ----
  'kv:secretWarnTitle': { zh: '确认保存 Secret？', en: 'Save this Secret?' },
  'kv:secretWarnDesc': {
    zh: '明文 value 会经 TLS 传到 API server，并在服务端转为 base64 后存为集群 Secret。base64 不是加密：有该 ns 读权限的人都能看到明文，请确认这些值允许以明文形式存在于集群中。',
    en: 'Plaintext values travel over TLS to the API server and are stored as a cluster Secret (base64-encoded). base64 is not encryption: anyone with read access to this namespace can see the plaintext — make sure these values are safe to keep in the cluster.',
  },
  'kv:secretWarnConfirm': { zh: '确认保存', en: 'Save' },

  // ---- 保存影响面（引用工作负载的后果提示，数据来自消费者索引） ----
  'kv:cmImpactTitle': { zh: '确认保存 ConfigMap？', en: 'Save this ConfigMap?' },
  'kv:impactEnv': {
    zh: '{n} 个工作负载以环境变量引用：保存不会更新运行中 Pod 的环境变量，需重启其 Pod 生效',
    en: '{n} workloads read it via env vars — running Pods need a restart to pick up new values',
  },
  'kv:impactVolume': {
    zh: '挂载卷由 kubelet 同步后生效（约 1 分钟）',
    en: 'Mounted volumes take effect once kubelet syncs them (~1 min)',
  },

  // ---- 保存成功后的「重启引用方」快捷动作（P2-2：确认弹窗说了要重启，此前要逐个走 4N+ 击）----
  'kv:restartAction': { zh: '重启引用方', en: 'Restart referrers' },
  'kv:restartProgress': { zh: '正在重启引用方 {done}/{total}', en: 'Restarting referrers {done}/{total}' },
  'kv:restartDone': { zh: '已滚动重启 {n} 个引用方', en: 'Rolled restart on {n} referrer(s)' },
  'kv:restartPartial': { zh: '已重启 {done}/{total} 个引用方；{rest}', en: 'Restarted {done}/{total} referrer(s); {rest}' },
  'kv:restartSkippedN': { zh: '{n} 个无权限跳过', en: '{n} skipped (no permission)' },
  'kv:restartFailedN': { zh: '{n} 个失败', en: '{n} failed' },

  // ---- 保存 ----
  'kv:save': { zh: '保存', en: 'Save' },
  'kv:saved': { zh: '已保存 {name}', en: 'Saved {name}' },
  'kv:saveFailed': { zh: '保存失败：{error}', en: 'Save failed: {error}' },
  'kv:conflict': {
    zh: '资源已被他人修改（409 冲突），请关闭本窗口后重新打开编辑器。',
    en: 'The resource was modified by someone else (409 conflict). Close this dialog and reopen the editor.',
  },
}
