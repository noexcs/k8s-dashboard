// 列表行级「操作」基元（T3）：全站列表共用的操作列——列宽/触发钮/菜单形态唯一来源
// （44px 列、ghost icon-sm、MoreHorizontal size-3.5、align=end、min-w-32），
// 形态逐像素沿用 PodsListPage 原内联实现；单元格 stopPropagation 与尾列问 AI 同式，
// 行内点击不触发行导航。
// 渲染规约（固定，调用方不可调）：主操作在前；danger 项恒排菜单末尾，
// 主/危险两组之间自动加分隔线；danger 项走 destructive 红。
// RBAC 门：allowed=false 的项保留在菜单中但灰置（与详情页 GatedButton
// 「禁用而非隐藏」口径一致，灰置即权限事实的可见交代），灰置项挂 reason tooltip。
import type { ReactNode } from 'react'
import { MoreHorizontal } from 'lucide-react'
import { tf } from '@/i18n'
import type { K8sObject } from '@/api/types'
import type { Col } from '@/resources/registry'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

/** 单个行操作项：文案/图标由页面装配（kind 各异），危险级与 RBAC 门声明在此 */
export interface RowOp {
  key: string
  /** 已翻译的菜单文案 */
  label: string
  icon: ReactNode
  /** 危险级：true = destructive 红、恒排菜单末尾、前有分隔线 */
  danger?: boolean
  /** RBAC 门：false = 灰置（菜单项仍列出）；缺省 = 可用 */
  allowed?: boolean
  /** 灰置原因（deniedReason(SSAR 参数) 的点名文案，P2-2）：灰置项 hover 展示 */
  reason?: string
  onSelect: () => void
}

/**
 * 生成「操作」列（Col 形态，直接 append 进页面的 columns）：
 * 调用方按 kind 声明操作项集合（opsFor），本工厂只负责统一的触发与排序渲染。
 */
export function rowOpsCol<T extends K8sObject>(opsFor: (o: T) => RowOp[]): Col<T> {
  return {
    key: 'ops',
    label: 'res:colOps',
    width: '44px',
    render: o => {
      const ops = opsFor(o)
      const main = ops.filter(x => !x.danger)
      const danger = ops.filter(x => x.danger)
      const renderItem = (x: RowOp, destructive: boolean) => {
        const item = (
          <DropdownMenuItem
            key={x.key}
            variant={destructive ? 'destructive' : undefined}
            disabled={x.allowed === false}
            // 灰置项默认 data-disabled:pointer-events-none（悬停/选中都到不了项）——放开
            // 承接 hover 给 reason tooltip；选中仍被 Radix 的 disabled 判定拦截，点击无副作用
            className={x.allowed === false ? 'data-disabled:pointer-events-auto' : undefined}
            onSelect={x.onSelect}
          >
            {x.icon}
            {x.label}
          </DropdownMenuItem>
        )
        if (x.allowed !== false || !x.reason) return item
        return (
          <TooltipProvider key={x.key} delayDuration={300}>
            <Tooltip>
              <TooltipTrigger asChild>{item}</TooltipTrigger>
              <TooltipContent>{x.reason}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )
      }
      return (
        <span className="flex justify-end" onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-foreground"
                aria-label={tf('res:rowOpsMenu', { name: o.metadata.name })}
              >
                <MoreHorizontal className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-32 text-popover-foreground">
              {main.map(x => renderItem(x, false))}
              {main.length > 0 && danger.length > 0 && <DropdownMenuSeparator />}
              {danger.map(x => renderItem(x, true))}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      )
    },
  }
}
