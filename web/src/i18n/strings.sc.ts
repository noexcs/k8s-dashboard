// sc 字典:存储供给列表新增列文案(StorageClass「默认」徽章、PV「声明」列、PVC「卷」列)。ns = sc
import type { Entry } from '@/i18n/strings'

export const STRINGS_SC: Record<string, Entry> = {
  'sc:colClaim': { zh: '声明', en: 'Claim' },
  'sc:colVolume': { zh: '卷', en: 'Volume' },
  'sc:valDefault': { zh: '默认', en: 'Default' },
}
