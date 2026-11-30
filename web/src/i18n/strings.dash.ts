// dash 字典：总览首屏「值班一屏」卡与「最近改动」卡（features/dashboard/DashboardPage.tsx）。
import type { Entry } from './strings'

export const STRINGS_DASH: Record<string, Entry> = {
  // 值班一屏：四类异常一行一问，每行直达对应过滤视图
  'dash:dutyTitle': { zh: '值班一屏', en: 'On-call overview' },
  'dash:dutySub': { zh: '异常汇总 · 点行直达对应视图', en: 'Anomalies at a glance · rows open their filtered views' },
  'dash:dutyNodes': { zh: '非 Ready 节点', en: 'Not-ready nodes' },
  'dash:dutyTerminal': { zh: '终态 Pod 积压', en: 'Terminal Pod backlog' },
  'dash:dutyWarn': { zh: 'Warning 事件', en: 'Warning events' },
  'dash:dutyWarnNone': { zh: '无 Warning 事件', en: 'No Warning events' },
  'dash:dutyWorkloads': { zh: '未认领异常工作负载', en: 'Unclaimed abnormal workloads' },
  'dash:dutyWorkloadsTitle': {
    zh: '在下方「工作负载」表开启「仅看异常」',
    en: 'Filters the workloads table below to anomalies',
  },

  // 最近改动：变更账面的首屏摘要（集群写，不含面板设置）
  'dash:changesTitle': { zh: '最近改动', en: 'Recent changes' },
  'dash:changesSub': { zh: '集群写 · 不含面板设置', en: 'Cluster writes · excluding panel settings' },
  'dash:changesEmpty': { zh: '近期无集群改动', en: 'No cluster writes recently' },
  'dash:viewAll': { zh: '查看全部', en: 'View all' },
}
