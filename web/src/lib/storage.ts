// localStorage 统一守卫（r7 M-3）：Safari 隐私模式、企业策略禁存、
// 测试替身（defineProperty throw）都会让 getItem/setItem **同步 throw**。落在
// useState 初始化器里 = 整条路由白屏（r6 M3 AiChatFab、r7 M3 ResourceDataTable 同型
// 事故）；落在写操作审计旁路（client.ts reportWrite）里 = 写已生效却向用户报失败，
// 违背「审计是旁路，绝不反噬业务」的自誓。
// 纪律：组件/模块碰 localStorage 一律优先走这三个函数。F29-P3 更正旧稿「全仓唯一
// 出入口/守卫只此一份」的失实宣称——useTheme/useFavorites/useNavPrefs 共 10 处
// 历史直用自带等价 try/catch（无运行时缺陷），迁移前本文件不是唯一出入口。
// 读失败按「没有存过」返回 null（调用方本就有该分支）；写失败返回 false（调用方
// 至多丢跨刷新记忆，不改变本次会话行为）。

export function readLs(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writeLs(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

export function removeLs(key: string): boolean {
  try {
    localStorage.removeItem(key)
    return true
  } catch {
    return false
  }
}

/** 值班人审计署名补丁（Q1#11 收口）：4 处手写 `getItem ? {actor} : {}` 中 2 处漏裸读守卫。 */
export function actorFields(): { actor: string } | Record<string, never> {
  const a = readLs('k8s-oncall')
  return a ? { actor: a } : {}
}
