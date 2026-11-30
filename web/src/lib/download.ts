/**
 * 触发一次浏览器 blob 下载。
 *
 * revoke 必须延迟一拍：click() 后同步 URL.revokeObjectURL 在部分浏览器会掐断下载
 * （导出按钮实测记录，原 ExportButton.tsx:57-59 注释；F31-P7 把全仓 6 处下载收编到
 * 这一个口径——此前 5 处立即 revoke 与这条实测结论自相矛盾，Pod 文件下载 blob 最大最危险）。
 */
export function downloadBlob(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
