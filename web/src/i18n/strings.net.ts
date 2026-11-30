// net 字典：网络类资源列表列头（web/src/resources/registry.tsx 列定义）。ns = net
// 端口/地址数等与 Endpoints 共用的列头留 res 不动，只收 EndpointSlice 新列。
import type { Entry } from './strings'

export const STRINGS_NET: Record<string, Entry> = {
  'net:colSvc': { zh: '服务', en: 'Service' },
  'net:colEndpointCount': { zh: '端点数', en: 'Endpoints' },
  'net:colReadyCount': { zh: '就绪数', en: 'Ready' },
}
