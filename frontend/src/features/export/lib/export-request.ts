import type { GetApiExportSummaryStatus200 } from '@/shared/api/generated/types/GetApiExportSummary'

export type ExportSummary = GetApiExportSummaryStatus200
export type ExportProjectSummary = ExportSummary['projects'][number]

/**
 * What an export can carry, in the order the dialog lists them. The values
 * are GET /api/export's own `include` words (backend features/export/
 * schema.ts), so they cannot be renamed here alone.
 */
export const EXPORT_PARTS = [
  'sessions',
  'assets',
  'envFiles',
  'ideas',
  'automations',
  'system',
] as const
export type ExportPart = (typeof EXPORT_PARTS)[number]

/** The parts that live in a project's folder; `system` is the one that does not. */
export const PROJECT_PARTS: readonly ExportPart[] = [
  'sessions',
  'assets',
  'envFiles',
  'ideas',
  'automations',
]

export interface ExportSelection {
  parts: ReadonlySet<ExportPart>
  /** Null while the project list is unknown (still loading, or it failed):
   * the export then covers every project, which is what it says it does. */
  projectIds: ReadonlySet<string> | null
}

export interface ExportTotals {
  sessions: number
  assetCount: number
  assetBytes: number
  envFiles: number
  ideas: number
  automations: number
}

/** What the chosen projects add up to, for the counts beside each part. */
export function totalsFor(
  projects: readonly ExportProjectSummary[],
  projectIds: ReadonlySet<string> | null,
): ExportTotals {
  const totals: ExportTotals = {
    sessions: 0,
    assetCount: 0,
    assetBytes: 0,
    envFiles: 0,
    ideas: 0,
    automations: 0,
  }
  for (const p of projects) {
    if (projectIds && !projectIds.has(p.id)) continue
    totals.sessions += p.sessions
    totals.assetCount += p.assets.count
    totals.assetBytes += p.assets.bytes
    totals.envFiles += p.envFiles
    totals.ideas += p.ideas
    totals.automations += p.automations
  }
  return totals
}

/** Whether the selection would export anything at all — the server refuses a
 * request for nothing, so the button should not offer one. */
export function canExport(selection: ExportSelection): boolean {
  if (selection.parts.has('system')) return true
  const wantsProjects = PROJECT_PARTS.some((part) => selection.parts.has(part))
  return wantsProjects && (selection.projectIds === null || selection.projectIds.size > 0)
}

/**
 * GET /api/export's URL for a selection. `projects` is left off when every
 * known project is chosen (the server reads that as "all of them", which also
 * keeps the link short however many projects there are), and sent empty when
 * none are — an export of the system folder alone.
 */
export function exportDownloadUrl(
  selection: ExportSelection,
  allProjectIds: readonly string[],
): string {
  const include = EXPORT_PARTS.filter((part) => selection.parts.has(part))
  const params = [`include=${include.join(',')}`]

  const chosen = selection.projectIds
  const everyProject = chosen === null || allProjectIds.every((id) => chosen.has(id))
  const wantsProjects = PROJECT_PARTS.some((part) => selection.parts.has(part))
  if (wantsProjects && !everyProject) {
    params.push(`projects=${allProjectIds.filter((id) => chosen.has(id)).join(',')}`)
  }
  return `/api/export?${params.join('&')}`
}

/**
 * Hand the URL to the browser's own download manager. A programmatic anchor
 * click rather than fetch + blob, for the reason the transcript export gives
 * (sessions/components/session-page.tsx), and one more: an export can be
 * gigabytes, and a blob would hold all of it in this tab's memory before
 * saving a byte.
 */
export function startDownload(url: string): void {
  const a = document.createElement('a')
  a.href = url
  a.download = ''
  a.click()
}
