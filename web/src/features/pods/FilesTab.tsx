// Pod 文件浏览（参考 CLI PVC/Pod File Browser 的 exec 通道方案）：
// 容器内跑 sh + ls/cat/head/base64/mv（GNU 与 busybox 都可用；distroless 无 sh →
// 与终端同款「容器无 shell」提示）。上传不依赖 stdin EOF（WS 无半关闭）：
// exec `head -c N | base64 -d > tmp && mv tmp target`，前端把 base64 精确 N 字节喂满
// head 即自然退出；分片 + 小间隔避免 WS 缓冲溢出。
import { useCallback, useEffect, useRef, useState } from 'react'
import { Download, File as FileIcon, FileText, Folder, Home, Loader2, RefreshCw, Upload, X } from 'lucide-react'
import { toast } from 'sonner'
import { downloadBlob } from '@/lib/download'
import { execCapture, execPod, type ExecHandle } from '@/api/exec'
import { tf, useT } from '@/i18n'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

interface FileEntry {
  name: string
  type: '-' | 'd' | 'l' | string
  size: number
  /** ls -l 原始日期段（busybox/GNU 格式不一，展示原文不硬解析） */
  when: string
  /** 符号链接目标 */
  linkTo?: string
}

/** 单引号安全转义（shell 通用）：'a'b → 'a'\''b' */
const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

const joinPath = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`)

function decode(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return out
}

const delay = (ms: number) => {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

/** 解析 ls -lA 行：perm links user group size month day time|year name[ -> target] */
function parseLsLine(line: string): FileEntry | null {
  if (!/^[dlcpsbStT-]/.test(line)) return null
  const parts = line.trim().split(/\s+/)
  if (parts.length < 8) return null
  let rest = parts.slice(8).join(' ')
  let linkTo: string | undefined
  const arrow = rest.lastIndexOf(' -> ')
  if (parts[0]!.startsWith('l') && arrow > 0) {
    linkTo = rest.slice(arrow + 4)
    rest = rest.slice(0, arrow)
  }
  return {
    name: rest,
    type: parts[0]![0]!,
    size: Number(parts[4]) || 0,
    when: `${parts[5]} ${parts[6]} ${parts[7]}`,
    linkTo,
  }
}

export function FilesTab({
  cluster,
  ns,
  pod,
  containers,
}: {
  cluster: string
  ns: string
  pod: string
  containers: string[]
}) {
  const t = useT()
  const [container, setContainer] = useState(containers[0] ?? '')
  const [path, setPath] = useState('/')
  const [entries, setEntries] = useState<FileEntry[] | null>(null)
  const [busy, setBusy] = useState(false)
  // F31-P5:单一布尔被 load/preview/download 三方共写——大文件下载在途时预览先返回,
  // finally 把还在跑的下载解成「空闲」(转圈停、Refresh/Upload 复活)。代数守卫管数据
  // 作废管不了「在途操作存在性」,改引用计数:谁 begin 谁 end,末个结束才落空闲
  const busyCount = useRef(0)
  const beginBusy = () => {
    busyCount.current += 1
    setBusy(true)
  }
  const endBusy = () => {
    busyCount.current = Math.max(0, busyCount.current - 1)
    if (busyCount.current === 0) setBusy(false)
  }
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ name: string; text?: string; binary?: boolean } | null>(null)
  const [uploading, setUploading] = useState(false)
  const [jump, setJump] = useState<string | null>(null)
  const uploadRef = useRef<HTMLInputElement>(null)
  // 世代门（Q1#7）：连点目录时旧目录的慢帧不得覆盖新目录列表；upload 完成后的 reload
  // 沿用开始时刻的世代——期间用户已导航则作废
  const loadGen = useRef(0)
  // 上传完成时要判断「用户还停在这个目录」（闭包里的 path 是上传开始时的旧值）
  const viewPathRef = useRef(path)
  viewPathRef.current = path
  // F42Web 复核 P3:守卫必须比「当前视图活值」——旧写法 ref 与比对两端都取上传开始
  // 时闭包值,恒真死代码,给后来人「身份已校验」的错误信心(入口 disabled 才是当时
  // 唯一防线)。container/path 渲染期刷入 ref,收尾比 ref 现值
  const uploadTargetRef = useRef<{ container: string; path: string; name: string } | null>(null)
  const liveViewRef = useRef({ container, path })
  liveViewRef.current = { container, path }
  const FMAX = 64 * 1024 * 1024
  // 上传的 exec handle 存 ref：切走页面时由 cleanup 关闭（Q1#7 exec WS 无取消路径）
  const upExecRef = useRef<ExecHandle | null>(null)
  // F35-2:握手期取消(handle 未到手时 upExecRef 帮不上)
  const upCtlRef = useRef<AbortController | null>(null)
  // execCapture 的取消源：导航/卸载时 abort，拔留在服务端的僵尸 exec（F3-P3）
  const execAbortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    execAbortRef.current = new AbortController()
    return () => {
      mountedRef.current = false
      execAbortRef.current?.abort()
      execAbortRef.current = null
      upCtlRef.current?.abort() // F35-2:掐断 CONNECTING 中的上传拨号
      upCtlRef.current = null
      upExecRef.current?.close()
      upExecRef.current = null
    }
  }, [])

  const load = useCallback(
    async (p: string, gen: number) => {
      beginBusy()
      setError(null)
      try {
        const r = await execCapture(cluster, ns, pod, container, ['sh', '-c', `ls -lA ${q(p)} 2>&1`], 60_000, execAbortRef.current?.signal)
        if (gen !== loadGen.current) return
        const text = new TextDecoder().decode(decode(r.chunks))
        // F5-P3:曾按输出子串判错——ls -lA 回显文件名,正常列表里有个文件名带
        // "No such file" 就整次误判失败。退出码即权威
        if (r.code !== 0) {
          setError(text.trim() || tf('pods:filesLsFailed', { code: r.code ?? -1 }))
          setEntries(null)
          return
        }
        const es = text
          .split('\n')
          .map(parseLsLine)
          .filter((e): e is FileEntry => e !== null)
        // 目录在前、名称排序（busybox --group-directories-first 不可移植，前端排）
        es.sort((a, b) => (a.type === 'd' ? 0 : 1) - (b.type === 'd' ? 0 : 1) || a.name.localeCompare(b.name))
        setEntries(es)
      } catch (e) {
        if (gen !== loadGen.current) return
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        // 代数作废的旧 load 也要减自己那笔(计数与 begin 严格配对,世代只管数据落不落)
        endBusy()
      }
    },
    [cluster, ns, pod, container],
  )

  useEffect(() => {
    void load(path, ++loadGen.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, container])

  const open = (e: FileEntry) => {
    setPreview(null)
    if (e.type === 'd') setPath(joinPath(path, e.name))
    else void previewFile(e)
  }

  // 预览代数守卫（F2Web P3）：同 load()，先点大文件 A 再点小文件 B，
  // 迟到的 A 响应不许覆盖 B 的预览
  const previewGen = useRef(0)
  const previewFile = async (e: FileEntry) => {
    const full = joinPath(path, e.name)
    const g = ++previewGen.current
    beginBusy()
    try {
      const r = await execCapture(cluster, ns, pod, container, ['sh', '-c', `head -c 65536 ${q(full)} 2>&1`], 60_000, execAbortRef.current?.signal)
      const bytes = decode(r.chunks)
      const binary = bytes.subarray(0, 800).includes(0)
      if (g !== previewGen.current) return
      // F5-P3:2>&1 把 stderr 混进 stdout——无读权限的文件曾把
      // "head: cannot open …: Permission denied" 渲染成文件内容。退出码不 0 即报错
      if (r.code !== 0) {
        toast.error(new TextDecoder().decode(bytes).trim() || tf('pods:filesReadFailed'))
        return
      }
      setPreview({ name: e.name, binary, text: binary ? undefined : new TextDecoder().decode(bytes) })
    } catch (err) {
      // F20-P3:与 download 同口径——切页/切容器触发的 AbortError 与卸载后
      // 晚到失败不弹假错误 toast(旧式只滤代数,切页瞬间必闪红)
      if (g !== previewGen.current) return
      if (err instanceof DOMException && err.name === 'AbortError') return
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      endBusy()
    }
  }

  const download = async (e: FileEntry) => {
    const full = joinPath(path, e.name)
    beginBusy()
    try {
      // F42-P3:整文件经 exec WS 到浏览器再 new Blob——2GB core dump 一次 cat
      // 把浏览器 OOM。先 wc -c 预检,超限拒（列表面 size 非全有值,服务端问最可靠）
      const sz = await execCapture(cluster, ns, pod, container, ['sh', '-c', `wc -c < ${q(full)}`], 30_000, execAbortRef.current?.signal)
      const size = Number.parseInt(new TextDecoder().decode(decode(sz.chunks)).trim(), 10)
      if (sz.code === 0 && Number.isFinite(size) && size > FMAX) {
        toast.error(tf('pods:filesTooLarge', { name: e.name, max: '64 MiB' }))
        return
      }
      const r = await execCapture(cluster, ns, pod, container, ['sh', '-c', `cat ${q(full)}`], 120_000, execAbortRef.current?.signal)
      if (r.code !== 0) throw new Error(new TextDecoder().decode(decode(r.chunks)).trim() || `exit ${r.code}`)
      const blob = new Blob([decode(r.chunks).buffer as ArrayBuffer])
      // F31-P7:统一走共享 downloadBlob(延迟 revoke)——click 后立即 revoke 在部分
      // 浏览器掐断下载,ExportButton.tsx:57-59 是本仓自己实测记录过的结论,此处曾自相矛盾
      downloadBlob(e.name, blob)
    } catch (err) {
      // 卸载/导航后的 AbortError 不弹（F3-P3：120s 大文件下载期间切页是常规动线）
      if (mountedRef.current && !(err instanceof DOMException && err.name === 'AbortError')) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    } finally {
      endBusy()
    }
  }

  // 上传：head -c N 计数退出（无 stdin EOF 依赖）；base64 分片喂入
  const uploadFile = async (file: File) => {
    // F42-P3:base64 膨胀 ~1.33× 全量驻留字符串、再按 128KB 分片过 exec WS——
    // 大文件不闸浏览器先冻死,64MB 原文件为硬上限（下载侧同闸）
    if (file.size > FMAX) {
      toast.error(tf('pods:filesTooLarge', { name: file.name, max: '64 MiB' }))
      if (uploadRef.current) uploadRef.current.value = ''
      return
    }
    const target = joinPath(path, file.name)
    const tmp = `/tmp/.k8s-upload-${Math.random().toString(36).slice(2, 8)}.b64`
    setUploading(true)
    uploadTargetRef.current = { container, path, name: file.name }
    try {
      const b64: string = await new Promise((res, rej) => {
        const fr = new FileReader()
        fr.onload = () => res((fr.result as string).split('\n').join(''))
        fr.onerror = () => rej(fr.error)
        fr.readAsDataURL(file)
      })
      const payload = b64.slice(b64.indexOf(',') + 1) // 去 data:...;base64, 前缀
      // F35-2:signal 覆盖握手期——卸载只 close 到手的 handle,在途拨号(≤90s)曾无人掐
      const ctl = new AbortController()
      upCtlRef.current = ctl
      const handle = await execPod(cluster, ns, pod, container, {
        tty: false,
        signal: ctl.signal,
        // F13-P2:发送途中关页 → WS 关 → 容器 stdin 提前 EOF,`head -c N` 截断
        // 退码仍 0、mv 照做——截断文件以真名落盘且前端 exit 0 谎报「上传成功」。
        // mv 前置字节数校验:截断/0 字节 tmp 永不得顶替目标
        command: ['sh', '-c', `head -c ${payload.length} | base64 -d > ${q(tmp)} && [ "$(wc -c < ${q(tmp)})" -eq ${payload.length} ] && mv ${q(tmp)} ${q(target)}`],
      })
      upCtlRef.current = null // 握手完成,取消职责移交 upExecRef
      // execPod 在途时切了页：cleanup 已跑完，这里再存的 handle 没人 close、后续
      // setState 全部落空（F3-P3）——立即关闭并放弃本次上传
      if (!mountedRef.current) {
        handle.close()
        return
      }
      upExecRef.current = handle
      // holder 对象而非裸变量：闭包赋值不参与 TS 控制流窄化（属性窄化在函数调用处重置）
      const exitRef: { v: { code: number | null; reason: string } | null } = { v: null }
      handle.onExit((code, reason) => (exitRef.v = { code, reason }))
      const CHUNK = 131072
      for (let i = 0; i < payload.length; i += CHUNK) {
        handle.send(payload.slice(i, i + CHUNK))
        if (exitRef.v) break // 提前失败（无 sh/无写权限）就别再灌数据
        await delay(50)
      }
      // head 收满 N 字节自行退出；等待收尾。F20-P3:20s 硬上限把慢盘迟到成功
      // 报成「上传失败」(a7a49d1 截断谎报成功的镜像)——放宽到 120s,超时也
      // 如实说「可能已落盘请核对」,不静默成功也不谎称失败
      for (let w = 0; w < 600 && !exitRef.v; w++) await delay(200)
      handle.close()
      upExecRef.current = null
      const exit = exitRef.v
      if (!exit) throw new Error(tf('pods:filesUploadTimeout', { name: file.name }))
      if (exit.code !== 0) {
        throw new Error(exit.reason || tf('pods:filesUploadFailed', { code: exit.code }))
      }
      // F21-P3:上传成功但页面已卸载——幽灵「上传成功」toast 贴在他页,
      // 与同文件 download 的 mounted 门同纪律
      // F42-P3:同纪律扩到「切容器/切目录」——比 liveViewRef 现值(非闭包旧值),
      // 成功 toast 与刷新只属上传开始时的那个视图;入口 disabled 是首道防线,此处兜底
      const t0 = uploadTargetRef.current
      const sameView =
        t0 !== null &&
        liveViewRef.current.container === t0.container &&
        liveViewRef.current.path === t0.path &&
        t0.name === file.name
      if (mountedRef.current && sameView) toast.success(tf('pods:filesUploaded', { name: file.name }))
      // F5-P3:曾用上传开始时的代数刷新——期间用户切目录再切回(loadGen 已前进),
      // 这次 load 被守卫静默作废:成功 toast 已弹、列表还是 mv 前旧账。
      // 仅当仍停在原目录时以当前代数刷新(作废其他在途 load)
      if (sameView && viewPathRef.current === path) void load(path, ++loadGen.current)
    } catch (e) {
      // F21-P3:卸载 cleanup close WS → onclose 必发 exit(null,'连接已断开') →
      // 本页抛「上传失败」;服务端 head 可能已收满 mv 成功——卸载后的失败
      // 无从证实,静默(刷新列表自证),不在新页面弹假失败
      if (!mountedRef.current) return
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      // 失败/中断路径同样释放 WS（成功路径已置 null，这里只兜漏网）
      upExecRef.current?.close()
      upExecRef.current = null
      setUploading(false)
    }
  }

  const crumbs = path.split('/').filter(Boolean)

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {containers.length > 1 && (
          // F42-P3:上传在途禁切容器——文件只会写进开始时的容器,切换后 toast/
          // 列表刷新全指错对象(守卫已挡假刷新,入口同禁才不诱导)
          <Select value={container} onValueChange={setContainer} disabled={uploading}>
            <SelectTrigger size="sm" className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {containers.map(c => (
                <SelectItem key={c} value={c}>
                  {c}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {/* 面包屑：/ 分段可点 */}
        <button className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground" title="/" onClick={() => setPath('/')}>
          <Home className="size-3.5" />
        </button>
        <nav className="flex min-w-0 flex-wrap items-center gap-0.5 text-[13px]">
          {crumbs.map((c, i) => (
            <span key={i} className="flex items-center gap-0.5">
              <span className="text-muted-foreground">/</span>
              <button
                className="max-w-40 truncate rounded px-1 font-mono hover:bg-muted hover:text-foreground"
                onClick={() => setPath('/' + crumbs.slice(0, i + 1).join('/'))}
              >
                {c}
              </button>
            </span>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-1.5">
          <Button variant="outline" size="sm" onClick={() => setJump(jump === null ? path : null)}>
            {t('pods:filesGo')}
          </Button>
          <Button variant="outline" size="icon" className="size-7" title={t('pods:filesRefresh')} onClick={() => void load(path, ++loadGen.current)} disabled={busy}>
            <RefreshCw className={busy ? 'size-3.5 animate-spin' : 'size-3.5'} />
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => uploadRef.current?.click()}
            disabled={busy || uploading}
          >
            {uploading ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
            {t('pods:filesUpload')}
          </Button>
          <input
            ref={uploadRef}
            type="file"
            className="hidden"
            onChange={e => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f) void uploadFile(f)
            }}
          />
        </div>
      </div>
      {jump !== null && (
        <form
          className="flex gap-2"
          onSubmit={ev => {
            ev.preventDefault()
            const v = jump.trim()
            setJump(null)
            if (v.startsWith('/')) setPath(v.replace(/\/+$/, '') || '/')
          }}
        >
          <Input value={jump} onChange={e => setJump(e.target.value)} placeholder="/etc/nginx" className="h-7 max-w-96 font-mono text-[13px]" autoFocus />
        </form>
      )}
      {error && <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 font-mono text-xs text-destructive">{error}</div>}
      {preview && (
        <div className="flex min-h-0 shrink-0 flex-col rounded-lg border bg-card">
          <div className="flex items-center gap-2 border-b px-3 py-1.5 text-[13px]">
            <FileText className="size-3.5 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate font-mono">{preview.name}</span>
            <button
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              onClick={() => setPreview(null)}
            >
              <X className="size-3.5" />
            </button>
          </div>
          <pre className="max-h-64 overflow-auto px-3 py-2 font-mono text-xs leading-relaxed">
            {preview.binary ? t('pods:filesBinary') : preview.text || t('pods:filesEmpty')}
          </pre>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto rounded-md border bg-card">
        <Table>
          <TableHeader className="sticky top-0 z-10 bg-card">
            <TableRow className="hover:bg-transparent">
              <TableHead className="h-8 text-xs">{t('pods:filesName')}</TableHead>
              <TableHead className="h-8 w-24 text-right text-xs">{t('pods:filesSize')}</TableHead>
              <TableHead className="h-8 w-36 text-xs">{t('pods:filesWhen')}</TableHead>
              <TableHead className="h-8 w-16" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {!entries ? (
              <TableRow>
                <TableCell colSpan={4} className="py-8 text-center text-[13px] text-muted-foreground">
                  {error ? '' : t('pods:loading')}
                </TableCell>
              </TableRow>
            ) : entries.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4} className="py-8 text-center text-[13px] text-muted-foreground">
                  {t('pods:filesEmptyDir')}
                </TableCell>
              </TableRow>
            ) : (
              entries.map(e => (
                <TableRow key={e.name} className="cursor-pointer h-8" onClick={() => open(e)}>
                  <TableCell className="max-w-0 truncate py-1 font-mono text-[13px]">
                    <span className="flex items-center gap-1.5">
                      {e.type === 'd' ? (
                        <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className={e.type === 'd' ? 'font-medium' : ''}>{e.name}</span>
                      {e.linkTo && <span className="truncate text-muted-foreground">→ {e.linkTo}</span>}
                    </span>
                  </TableCell>
                  <TableCell className="py-1 text-right font-mono text-xs text-muted-foreground">
                    {e.type === 'd' ? '-' : e.size >= 1048576 ? `${(e.size / 1048576).toFixed(1)}M` : e.size >= 1024 ? `${(e.size / 1024).toFixed(0)}K` : e.size}
                  </TableCell>
                  <TableCell className="py-1 text-xs text-muted-foreground">{e.when}</TableCell>
                  <TableCell className="py-1 text-right">
                    {e.type !== 'd' && (
                      <button
                        className="rounded p-1 text-muted-foreground hover:text-foreground"
                        title={t('pods:filesDownload')}
                        onClick={ev => {
                          ev.stopPropagation()
                          void download(e)
                        }}
                      >
                        <Download className="size-3.5" />
                      </button>
                    )}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}
