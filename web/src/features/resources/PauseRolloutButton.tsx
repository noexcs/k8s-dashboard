// 暂停/继续滚动 rollout 操作域（自 WorkloadDeployActions 拆出）：Deployment 的 spec.paused 开关。
// RBAC（update 本 kind）由父组件一次查好，这里只接 allowed 并自持提交 busy 态。
// M1（round-1 新手实测）：按钮不叫「恢复」——新手把它读成「恢复旧版本」并误触过。
// 改名「继续滚动」并给二次确认（与重启/回滚同一 AlertDialog 确认家族），文案点名
// 「不会恢复旧版本」并把回旧版的正确去向指向「历史」tab。
import { useState } from 'react'
import { Loader2, Pause, Play } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { patchObject } from '@/api/client'
import { useT } from '@/i18n'
import { itemPath, type AnyResourceDef } from '@/resources/registry'
import { GatedButton } from '@/components/GatedButton'
import { ActionMenuItem } from './WorkloadActions'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'

const PAUSABLE: Record<string, true> = { Deployment: true }

export function PauseRolloutButton({
  def,
  cluster,
  ns,
  name,
  paused,
  allowed,
  reason,
  menuMode = false,
  onResumeRequest,
}: {
  def: AnyResourceDef
  cluster: string
  ns: string
  name: string
  /** spec.paused（父组件从 yaml 解析；仅 Deployment 有意义） */
  paused: boolean | undefined
  /** update 本 kind 权限（父组件统一 RBAC 门控后传入） */
  allowed: boolean
  /** 禁用原因点名文案（父组件 deniedReason 派生） */
  reason?: string
  /** 渲染为「更多」菜单项（ghost），替代头部 outline 按钮 */
  menuMode?: boolean
  /** 菜单场景下继续滚动的确认框由宿主持有（菜单 Content 收起即卸载，对话框状态必须活在菜单外，
   *  同 SetImageButton.onRequest 口径）；传入后本组件不再自持确认框 */
  onResumeRequest?: () => void
}) {
  const t = useT()
  const queryClient = useQueryClient()
  const path = itemPath(def, ns, name)
  const [pauseBusy, setPauseBusy] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)

  const doPause = async () => {
    setPauseBusy(true)
    try {
      await patchObject(cluster, path, { spec: { paused: true } }, '暂停滚动更新（spec.paused=true）')
      toast.success(t('res:pauseDone'))
      // paused 显示值来自 ['yaml'] 查询（无 watch）：不失效则按钮永远停在「暂停」，
      // 用户找不到刚按出来的「继续滚动」入口
      void queryClient.invalidateQueries({ queryKey: ['yaml', cluster, path] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setPauseBusy(false)
    }
  }

  if (!PAUSABLE[def.kind] || paused === undefined) return null

  const run = () => {
    if (!paused) {
      void doPause()
      return
    }
    // 继续滚动 = 语义地雷排雷点：一律过 AlertDialog 二次确认
    if (onResumeRequest) onResumeRequest()
    else setConfirmOpen(true)
  }

  return (
    <>
      {menuMode ? (
        <ActionMenuItem
          allowed={allowed}
          reason={reason}
          busy={pauseBusy}
          onSelect={run}
          icon={paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
          label={paused ? t('res:resumeRollout') : t('res:pause')}
        />
      ) : (
        <GatedButton
          allowed={allowed}
          reason={reason}
          variant="outline"
          busy={pauseBusy}
          onClick={run}
        >
          {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
          {paused ? t('res:resumeRollout') : t('res:pause')}
        </GatedButton>
      )}
      {!onResumeRequest && confirmOpen && (
        <ResumeRolloutDialog open onOpenChange={setConfirmOpen} cluster={cluster} path={path} />
      )}
    </>
  )
}

/** 继续滚动确认框（重启/回滚同族 AlertDialog）：宿主持有 open 态（菜单场景），提交与反馈自含 */
export function ResumeRolloutDialog({
  open,
  onOpenChange,
  cluster,
  path,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  cluster: string
  path: string
}) {
  const t = useT()
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)

  const doResume = async () => {
    setBusy(true)
    try {
      await patchObject(cluster, path, { spec: { paused: false } }, '继续滚动发布（spec.paused=false）')
      toast.success(t('res:resumeDone'))
      void queryClient.invalidateQueries({ queryKey: ['yaml', cluster, path] })
      onOpenChange(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={v => !busy && onOpenChange(v)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('res:resumeRolloutTitle')}</AlertDialogTitle>
          <AlertDialogDescription>{t('res:resumeRolloutDesc')}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t('res:cancel')}</AlertDialogCancel>
          <AlertDialogAction
            onClick={e => {
              e.preventDefault()
              void doResume()
            }}
            disabled={busy}
          >
            {busy && <Loader2 className="size-3.5 animate-spin" />}
            {t('res:resumeRollout')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
