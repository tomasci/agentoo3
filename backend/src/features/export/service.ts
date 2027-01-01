// "Export all data": every project's text data, and optionally its uploaded
// files and env files, as one .tar.gz with a folder per project. See
// backend/README.md's "Exporting everything" for the layout as a reader of
// the archive sees it.
//
// What goes in is built from the same service functions the API already
// answers with — exportSession for a transcript, listIdeas and friends for an
// idea, the public DTOs for SSH keys, Jira connections and Telegram settings.
// Two reasons. A session file in the archive is then byte-for-byte the format
// GET /sessions/{id}/export downloads, so anything that reads one reads the
// other. And nothing leaves through this route that the API does not already
// hand out: the Jira API token, the Telegram bot token and SSH private keys
// have no field in any of those DTOs, which is exactly the guarantee this
// unauthenticated API depends on (see jira_connections in db/schema.ts).
//
// What never goes in: repositories, worktrees and anything else under a
// project's checkout. Those are git's to carry, and are most of the bytes.
//
// It is not a snapshot. Sessions can be running while the export streams, and
// the export reads one session (or idea) at a time rather than holding one
// transaction open for as long as a client takes to download it. Each file is
// consistent in itself; the archive as a whole is "as things were while it
// was being written".

import { lstat, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { and, asc, count, eq, inArray, isNull, sum } from 'drizzle-orm'
import { db } from '@/db/client'
import {
  automationRuns,
  automations,
  ideaFiles,
  ideas,
  libraryItemVersions,
  projects,
  sessionFiles,
  sessions,
} from '@/db/schema'
import { env } from '@/env'
import {
  openIdeaFile as openIdeaBlob,
  open as openSessionBlob,
} from '@/features/attachments/storage'
import { listAutomations } from '@/features/automations/service'
import { checkEnvFilePath } from '@/features/env-files/path-rules'
import { listEnvFiles, listStoredPaths } from '@/features/env-files/service'
import { listIdeaFiles } from '@/features/ideas/files'
import {
  listIdeaBlocks,
  listIdeaComments,
  listIdeaGroups,
  listIdeaPrompts,
  listIdeaRuns,
  listIdeas,
} from '@/features/ideas/service'
import { listConnections } from '@/features/jira/connections'
import { getProjectJira } from '@/features/jira/project-settings'
import { getSuggestion, listSuggestions } from '@/features/learning/suggestions'
import { getProjectLibrary } from '@/features/library/service'
import { exportSession, listSessions } from '@/features/sessions/service'
import { listSshKeys } from '@/features/ssh-keys/service'
import { getSystemSettings } from '@/features/system/settings'
import { listAllowedUsers } from '@/features/telegram/bindings'
import { getTelegramSettingsDto } from '@/features/telegram/settings'
import { badRequest, notFound } from '@/lib/errors'
import { logger } from '@/lib/logger'
import { VERSION } from '@/lib/version'
import { bytesEntry, endOfArchive, jsonEntry, streamEntry } from './archive'
import { datePrefix, NameAllocator, safeSegment, stemFor } from './naming'
import {
  type ExportInclude,
  type ExportQuery,
  type ExportSummaryDto,
  PROJECT_PARTS,
} from './schema'

type ProjectRow = typeof projects.$inferSelect

const encoder = new TextEncoder()

// --- the summary the dialog shows -------------------------------------------

const asNumber = (value: unknown): number => Number(value ?? 0)

/** How much of each part every project would contribute — one grouped query
 * per part, not one per project, plus a walk of each project's env folder
 * (there is no table for those; see env-files/service.ts). */
export async function exportSummary(): Promise<ExportSummaryDto> {
  const rows = await db
    .select({ id: projects.id, name: projects.name, slug: projects.slug })
    .from(projects)
    .orderBy(asc(projects.name), asc(projects.id))

  const [sessionCounts, sessionAssets, ideaAssets, ideaCounts, automationCounts, envCounts] =
    await Promise.all([
      db
        .select({ projectId: sessions.projectId, n: count() })
        .from(sessions)
        .groupBy(sessions.projectId),
      db
        .select({ projectId: sessions.projectId, n: count(), bytes: sum(sessionFiles.sizeBytes) })
        .from(sessionFiles)
        .innerJoin(sessions, eq(sessionFiles.sessionId, sessions.id))
        .where(and(isNull(sessionFiles.deletedAt), eq(sessionFiles.status, 'ready')))
        .groupBy(sessions.projectId),
      db
        .select({ projectId: ideas.projectId, n: count(), bytes: sum(ideaFiles.sizeBytes) })
        .from(ideaFiles)
        .innerJoin(ideas, eq(ideaFiles.ideaId, ideas.id))
        .where(and(isNull(ideaFiles.deletedAt), eq(ideaFiles.status, 'ready')))
        .groupBy(ideas.projectId),
      db.select({ projectId: ideas.projectId, n: count() }).from(ideas).groupBy(ideas.projectId),
      db
        .select({ projectId: automations.projectId, n: count() })
        .from(automations)
        .groupBy(automations.projectId),
      Promise.all(rows.map(async (r) => [r.id, (await listStoredPaths(r.slug)).length] as const)),
    ])

  const byProject = <T extends { projectId: string }>(list: T[]) =>
    new Map(list.map((r) => [r.projectId, r]))
  const sessionsBy = byProject(sessionCounts)
  const sessionAssetsBy = byProject(sessionAssets)
  const ideaAssetsBy = byProject(ideaAssets)
  const ideasBy = byProject(ideaCounts)
  const automationsBy = byProject(automationCounts)
  const envBy = new Map(envCounts)

  return {
    projects: rows.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      sessions: asNumber(sessionsBy.get(r.id)?.n),
      assets: {
        count: asNumber(sessionAssetsBy.get(r.id)?.n) + asNumber(ideaAssetsBy.get(r.id)?.n),
        bytes: asNumber(sessionAssetsBy.get(r.id)?.bytes) + asNumber(ideaAssetsBy.get(r.id)?.bytes),
      },
      envFiles: envBy.get(r.id) ?? 0,
      ideas: asNumber(ideasBy.get(r.id)?.n),
      automations: asNumber(automationsBy.get(r.id)?.n),
    })),
  }
}

// --- preparing a download ----------------------------------------------------

export interface PreparedExport {
  /** The one folder everything in the archive sits under, so extracting it
   * never scatters files into whatever directory it was opened in. */
  rootName: string
  fileName: string
  include: ExportInclude
  projects: ProjectRow[]
  exportedAt: Date
}

/** `20270101-120000`, UTC: sortable, and the same on every operator's box. */
function timestamp(date: Date): string {
  const iso = date.toISOString()
  return `${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 19).replaceAll(':', '')}`
}

/**
 * Everything that can fail with a clean 4xx, checked before the response
 * starts — once the first byte of the archive has gone out, the status code
 * is already 200, and a problem can only be reported inside the archive (see
 * exportArchive).
 */
export async function prepareExport(query: ExportQuery, now = new Date()): Promise<PreparedExport> {
  const { include, projectIds } = query
  const wantsProjects = PROJECT_PARTS.some((part) => include[part])

  if (projectIds !== null && projectIds.length === 0 && !include.system) {
    throw badRequest('Nothing to export: no projects were chosen and system data was left out')
  }

  let rows: ProjectRow[] = []
  if (wantsProjects && (projectIds === null || projectIds.length > 0)) {
    rows = await db
      .select()
      .from(projects)
      .where(projectIds === null ? undefined : inArray(projects.id, projectIds))
      .orderBy(asc(projects.name), asc(projects.id))
    if (projectIds !== null) {
      const found = new Set(rows.map((r) => r.id))
      const missing = projectIds.find((id) => !found.has(id))
      if (missing) throw notFound(`Project ${missing}`)
    }
  }

  const rootName = `agentoo-export-${timestamp(now)}`
  return { rootName, fileName: `${rootName}.tar.gz`, include, projects: rows, exportedAt: now }
}

// --- the manifest -----------------------------------------------------------

// Every path below is relative to the archive's root folder.

interface ManifestAsset {
  id: string
  originalFilename: string
  mimeType: string
  sizeBytes: number
  checksum: string
  createdAt: string
  /** Null when assets were left out, or the file could not be read. */
  file: string | null
}

interface ManifestSession {
  id: string
  title: string | null
  createdAt: string
  file: string | null
  assets: ManifestAsset[]
}

interface ManifestIdea {
  id: string
  title: string
  file: string | null
  assets: ManifestAsset[]
}

interface ManifestProject {
  id: string
  name: string
  slug: string
  folder: string
  sessions: ManifestSession[]
  envFiles: string[]
  ideas: ManifestIdea[]
  automations: { id: string; name: string; file: string }[]
}

interface Counts {
  projects: number
  sessions: number
  assets: number
  assetBytes: number
  envFiles: number
  ideas: number
  automations: number
  systemFiles: number
}

interface ExportContext {
  prepared: PreparedExport
  names: NameAllocator
  /** What could not be exported and why: one line each, in the manifest. An
   * export carries on past a missing file or a session deleted mid-export;
   * it does not silently pretend they were never there. */
  warnings: string[]
  counts: Counts
}

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

function warn(ctx: ExportContext, message: string): void {
  ctx.warnings.push(message)
  logger.warn(`Export ${ctx.prepared.rootName}: ${message}`)
}

/** Archive entry name for a path relative to the root folder. */
const inRoot = (ctx: ExportContext, path: string) => `${ctx.prepared.rootName}/${path}`

// --- sections ----------------------------------------------------------------

/**
 * One uploaded file, streamed from disk. True when an entry was written, even
 * one that had to be padded out (that is warned about, and still worth having
 * over nothing); false when the file could not be opened at all.
 */
async function* assetEntry(
  ctx: ExportContext,
  path: string,
  label: string,
  createdAt: string,
  open: () => Promise<
    { file: { sizeBytes: number }; stream: ReadableStream<Uint8Array> } | undefined
  >,
): AsyncGenerator<Uint8Array, boolean> {
  let opened: Awaited<ReturnType<typeof open>>
  try {
    opened = await open()
  } catch (error) {
    warn(ctx, `${label} was left out: ${describe(error)}`)
    return false
  }
  if (!opened) {
    warn(ctx, `${label} was left out: it is missing from disk`)
    return false
  }
  const result = yield* streamEntry(inRoot(ctx, path), opened.file.sizeBytes, opened.stream, {
    mtime: new Date(createdAt),
  })
  if (result.problem) warn(ctx, `${label} (${path}) may be incomplete: ${result.problem}`)
  ctx.counts.assets++
  ctx.counts.assetBytes += result.written
  return true
}

function projectDocument(
  project: ProjectRow,
  library: unknown,
  jira: unknown,
): Record<string, unknown> {
  return {
    kind: 'agentoo.project-export',
    formatVersion: 1,
    // Field by field, not the ProjectDto: that one carries `path`, the
    // absolute directory on this server, which means nothing anywhere else —
    // the same reason exportSession leaves out worktreePath.
    project: {
      id: project.id,
      name: project.name,
      slug: project.slug,
      source: project.source,
      sourceName: project.sourceName,
      remoteUrl: project.remoteUrl,
      defaultBranch: project.defaultBranch,
      sshKeyId: project.sshKeyId,
      status: project.status,
      createdAt: project.createdAt.toISOString(),
      updatedAt: project.updatedAt.toISOString(),
    },
    library,
    jira,
  }
}

async function* sessionsSection(
  ctx: ExportContext,
  project: ProjectRow,
  folder: string,
  manifest: ManifestProject,
): AsyncGenerator<Uint8Array> {
  const { include } = ctx.prepared
  // Oldest first, so the folder and the manifest read in the order work
  // happened; listSessions' own order is by latest activity.
  const list = (await listSessions(project.id)).sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  )

  // Every live file of the project in one query. Listed even when assets are
  // left out, so the manifest still says which files a session had.
  const fileRows = await db
    .select({
      id: sessionFiles.id,
      sessionId: sessionFiles.sessionId,
      originalFilename: sessionFiles.originalFilename,
      mimeType: sessionFiles.mimeType,
      sizeBytes: sessionFiles.sizeBytes,
      checksum: sessionFiles.checksum,
      status: sessionFiles.status,
      createdAt: sessionFiles.createdAt,
    })
    .from(sessionFiles)
    .innerJoin(sessions, eq(sessionFiles.sessionId, sessions.id))
    .where(and(eq(sessions.projectId, project.id), isNull(sessionFiles.deletedAt)))
    .orderBy(asc(sessionFiles.createdAt), asc(sessionFiles.id))
  const filesBySession = new Map<string, typeof fileRows>()
  for (const row of fileRows) {
    const bucket = filesBySession.get(row.sessionId) ?? []
    bucket.push(row)
    filesBySession.set(row.sessionId, bucket)
  }

  for (const session of list) {
    const files = filesBySession.get(session.id) ?? []
    if (!include.sessions && files.length === 0) continue

    const stem = ctx.names.claim(
      `${folder}/sessions`,
      `${datePrefix(session.createdAt)}-${stemFor(session.title, session.id)}`,
    )
    const label = `Session "${session.title ?? session.id}"`
    const record: ManifestSession = {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      file: null,
      assets: [],
    }

    if (include.sessions) {
      try {
        const doc = await exportSession(session.id)
        const path = `${folder}/sessions/${stem}.json`
        yield* jsonEntry(inRoot(ctx, path), doc, { mtime: new Date(doc.session.updatedAt) })
        record.file = path
        ctx.counts.sessions++
      } catch (error) {
        warn(ctx, `${label} was left out: ${describe(error)}`)
      }
    }

    for (const file of files) {
      const createdAt = file.createdAt.toISOString()
      const asset: ManifestAsset = {
        id: file.id,
        originalFilename: file.originalFilename,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        checksum: file.checksum,
        createdAt,
        file: null,
      }
      if (include.assets) {
        const assetsDir = `${folder}/assets/${stem}`
        const path = `${assetsDir}/${ctx.names.claim(assetsDir, safeSegment(file.originalFilename))}`
        const fileLabel = `"${file.originalFilename}" of session "${session.title ?? session.id}"`
        if (file.status !== 'ready') {
          warn(ctx, `${fileLabel} was left out: it is marked ${file.status}`)
        } else if (
          yield* assetEntry(ctx, path, fileLabel, createdAt, () =>
            openSessionBlob(session.id, file.id),
          )
        ) {
          asset.file = path
        }
      }
      record.assets.push(asset)
    }
    manifest.sessions.push(record)
  }
}

async function* envFilesSection(
  ctx: ExportContext,
  project: ProjectRow,
  folder: string,
  manifest: ManifestProject,
): AsyncGenerator<Uint8Array> {
  for (const file of await listEnvFiles(project.id)) {
    // The store only ever holds paths this accepts, but disk state can
    // outlive whatever wrote it — the same re-check materialize.ts makes
    // before copying these into a worktree. A path that fails it is never
    // turned into an archive entry name.
    const check = checkEnvFilePath(file.path)
    if (!check.ok) {
      warn(ctx, `Env file "${file.path}" of ${project.name} was left out: ${check.reason}`)
      continue
    }
    const path = `${folder}/env/${file.path}`
    // 0600 like the store itself: tar restores modes, and these are secrets.
    yield* bytesEntry(inRoot(ctx, path), encoder.encode(file.content), {
      mtime: new Date(file.updatedAt),
      mode: 0o600,
    })
    manifest.envFiles.push(path)
    ctx.counts.envFiles++
  }
}

async function* ideasSection(
  ctx: ExportContext,
  project: ProjectRow,
  folder: string,
  manifest: ManifestProject,
): AsyncGenerator<Uint8Array> {
  const { include } = ctx.prepared
  for (const idea of await listIdeas(project.id)) {
    const label = `Idea "${idea.title}"`
    let files: Awaited<ReturnType<typeof listIdeaFiles>>['files'] = []
    try {
      files = (await listIdeaFiles(idea.id)).files
    } catch (error) {
      warn(ctx, `${label}: its files could not be listed: ${describe(error)}`)
    }
    if (!include.ideas && files.length === 0) continue

    const stem = ctx.names.claim(`${folder}/ideas`, stemFor(idea.title, idea.id))
    const record: ManifestIdea = { id: idea.id, title: idea.title, file: null, assets: [] }

    if (include.ideas) {
      try {
        const [groups, blocks, comments, prompts, runs] = await Promise.all([
          listIdeaGroups(idea.id),
          listIdeaBlocks(idea.id),
          listIdeaComments(idea.id),
          listIdeaPrompts(idea.id),
          listIdeaRuns(idea.id),
        ])
        const path = `${folder}/ideas/${stem}.json`
        yield* jsonEntry(
          inRoot(ctx, path),
          {
            kind: 'agentoo.idea-export',
            formatVersion: 1,
            idea,
            groups,
            blocks,
            comments,
            prompts,
            runs,
            // `matchedExisting` describes one upload request, not the file.
            assets: files.map(({ matchedExisting: _, ...file }) => file),
          },
          { mtime: new Date(idea.updatedAt) },
        )
        record.file = path
        ctx.counts.ideas++
      } catch (error) {
        warn(ctx, `${label} was left out: ${describe(error)}`)
      }
    }

    for (const file of files) {
      const asset: ManifestAsset = {
        id: file.id,
        originalFilename: file.originalFilename,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        checksum: file.checksum,
        createdAt: file.createdAt,
        file: null,
      }
      if (include.assets) {
        // Next to the idea's own JSON, in a folder of the same name.
        const assetsDir = `${folder}/ideas/${stem}`
        const path = `${assetsDir}/${ctx.names.claim(assetsDir, safeSegment(file.originalFilename))}`
        const fileLabel = `"${file.originalFilename}" of idea "${idea.title}"`
        if (file.status !== 'ready') {
          warn(ctx, `${fileLabel} was left out: it is marked ${file.status}`)
        } else if (
          yield* assetEntry(ctx, path, fileLabel, file.createdAt, () =>
            openIdeaBlob(idea.id, file.id),
          )
        ) {
          asset.file = path
        }
      }
      record.assets.push(asset)
    }
    manifest.ideas.push(record)
  }
}

async function* automationsSection(
  ctx: ExportContext,
  project: ProjectRow,
  folder: string,
  manifest: ManifestProject,
): AsyncGenerator<Uint8Array> {
  const list = await listAutomations(project.id)
  if (list.length === 0) return

  // Every run, not listAutomationRuns' capped page: an export is the one
  // place the whole history is wanted.
  const runs = await db
    .select()
    .from(automationRuns)
    .where(
      inArray(
        automationRuns.automationId,
        list.map((a) => a.id),
      ),
    )
    .orderBy(asc(automationRuns.scheduledFor), asc(automationRuns.id))

  for (const automation of list) {
    const stem = ctx.names.claim(`${folder}/automations`, stemFor(automation.name, automation.id))
    const path = `${folder}/automations/${stem}.json`
    yield* jsonEntry(
      inRoot(ctx, path),
      {
        kind: 'agentoo.automation-export',
        formatVersion: 1,
        automation,
        runs: runs
          .filter((r) => r.automationId === automation.id)
          .map((r) => ({
            id: r.id,
            scheduledFor: r.scheduledFor.toISOString(),
            startedAt: r.startedAt.toISOString(),
            status: r.status,
            sessionId: r.sessionId,
            prompt: r.prompt,
            error: r.error,
          })),
      },
      { mtime: new Date(automation.updatedAt) },
    )
    manifest.automations.push({ id: automation.id, name: automation.name, file: path })
    ctx.counts.automations++
  }
}

/** One project section, run so that a failure inside it costs that part of
 * that project and nothing else. */
async function* guarded(
  ctx: ExportContext,
  what: string,
  section: AsyncGenerator<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  try {
    yield* section
  } catch (error) {
    warn(ctx, `${what} stopped early: ${describe(error)}`)
  }
}

async function* projectSection(
  ctx: ExportContext,
  project: ProjectRow,
  manifestProjects: ManifestProject[],
): AsyncGenerator<Uint8Array> {
  const { include } = ctx.prepared
  const folder = `projects/${ctx.names.claim('projects', safeSegment(project.slug, project.id))}`
  const manifest: ManifestProject = {
    id: project.id,
    name: project.name,
    slug: project.slug,
    folder,
    sessions: [],
    envFiles: [],
    ideas: [],
    automations: [],
  }
  manifestProjects.push(manifest)
  ctx.counts.projects++

  const [library, jira] = await Promise.all([
    getProjectLibrary(project.id).catch((error) => {
      warn(ctx, `${project.name}: its agents and skills could not be read: ${describe(error)}`)
      return null
    }),
    getProjectJira(project.id).catch((error) => {
      warn(ctx, `${project.name}: its Jira settings could not be read: ${describe(error)}`)
      return null
    }),
  ])
  yield* jsonEntry(inRoot(ctx, `${folder}/project.json`), projectDocument(project, library, jira), {
    mtime: project.updatedAt,
  })

  const name = `Project "${project.name}"`
  if (include.sessions || include.assets) {
    yield* guarded(ctx, `${name}: sessions`, sessionsSection(ctx, project, folder, manifest))
  }
  if (include.envFiles) {
    yield* guarded(ctx, `${name}: env files`, envFilesSection(ctx, project, folder, manifest))
  }
  if (include.ideas || include.assets) {
    yield* guarded(ctx, `${name}: ideas`, ideasSection(ctx, project, folder, manifest))
  }
  if (include.automations) {
    yield* guarded(ctx, `${name}: automations`, automationsSection(ctx, project, folder, manifest))
  }
}

// --- the system folder ----------------------------------------------------------

interface LibraryFile {
  abs: string
  rel: string[]
  size: number
  mtime: Date
}

/**
 * Every regular file under LIBRARY_DIR: agents, skills with whatever files
 * they carry, and the prompt files. `lstat`, never `stat`, so a symlink is
 * skipped rather than followed out of the library; `.git` (the installer
 * makes the library a repository) is history, not library.
 */
async function walkLibrary(dir: string, rel: string[] = []): Promise<LibraryFile[]> {
  let names: string[]
  try {
    names = (await readdir(dir)).sort()
  } catch {
    return []
  }
  const out: LibraryFile[] = []
  for (const name of names) {
    if (name === '.git') continue
    const abs = join(dir, name)
    const st = await lstat(abs).catch(() => undefined)
    if (!st) continue
    if (st.isDirectory()) out.push(...(await walkLibrary(abs, [...rel, name])))
    else if (st.isFile()) out.push({ abs, rel: [...rel, name], size: st.size, mtime: st.mtime })
  }
  return out
}

async function* systemJson(
  ctx: ExportContext,
  path: string,
  load: () => Promise<unknown>,
): AsyncGenerator<Uint8Array> {
  let value: unknown
  try {
    value = await load()
  } catch (error) {
    warn(ctx, `${path} was left out: ${describe(error)}`)
    return
  }
  yield* jsonEntry(inRoot(ctx, path), value, { mtime: ctx.prepared.exportedAt })
  ctx.counts.systemFiles++
}

async function* systemSection(ctx: ExportContext): AsyncGenerator<Uint8Array> {
  // A directory's name is claimed once, the first time a file inside it is
  // seen, and reused for every later file — claiming it per file would hand
  // the second file a "skills (2)" of its own.
  const dirs = new Map<string, string>([['', 'system/library']])
  const archiveDir = (rel: string[]): string => {
    const key = rel.join('/')
    const known = dirs.get(key)
    if (known !== undefined) return known
    const parent = archiveDir(rel.slice(0, -1))
    const dir = `${parent}/${ctx.names.claim(parent, safeSegment(rel.at(-1) ?? 'folder', 'folder'))}`
    dirs.set(key, dir)
    return dir
  }

  for (const file of await walkLibrary(resolve(env.LIBRARY_DIR))) {
    const dir = archiveDir(file.rel.slice(0, -1))
    const path = `${dir}/${ctx.names.claim(dir, safeSegment(file.rel.at(-1) ?? 'file'))}`
    const result = yield* streamEntry(inRoot(ctx, path), file.size, Bun.file(file.abs).stream(), {
      mtime: file.mtime,
    })
    if (result.problem) warn(ctx, `${path} may be incomplete: ${result.problem}`)
    ctx.counts.systemFiles++
  }

  yield* systemJson(ctx, 'system/settings.json', async () => ({
    system: await getSystemSettings(),
    telegram: await getTelegramSettingsDto(),
  }))
  yield* systemJson(ctx, 'system/ssh-keys.json', listSshKeys)
  yield* systemJson(
    ctx,
    'system/jira-connections.json',
    async () => (await listConnections()).connections,
  )
  yield* systemJson(ctx, 'system/telegram-users.json', async () =>
    // Field by field, as GET /telegram/users answers.
    (await listAllowedUsers()).map((user) => ({
      telegramUserId: user.telegramUserId,
      label: user.label,
      displayName: user.displayName,
      defaultMode: user.defaultMode,
      autoLink: user.autoLink,
      autoLinkAutomations: user.autoLinkAutomations,
      createdAt: user.createdAt.toISOString(),
    })),
  )
  yield* systemJson(ctx, 'system/learning/suggestions.json', async () => {
    const heads = [
      ...(await listSuggestions('pending')),
      ...(await listSuggestions('applied')),
      ...(await listSuggestions('rejected')),
    ]
    const full = []
    for (const head of heads) full.push(await getSuggestion(head.id))
    return full
  })
  yield* systemJson(ctx, 'system/learning/library-versions.json', async () =>
    (
      await db
        .select()
        .from(libraryItemVersions)
        .orderBy(
          asc(libraryItemVersions.kind),
          asc(libraryItemVersions.name),
          asc(libraryItemVersions.version),
        )
    ).map((v) => ({
      kind: v.kind,
      name: v.name,
      version: v.version,
      source: v.source,
      suggestionId: v.suggestionId,
      createdAt: v.createdAt.toISOString(),
      markdown: v.markdown,
    })),
  )
}

// --- the archive -----------------------------------------------------------------

/** The note at the archive's root when anything is missing from it — next to
 * the projects and system folders, where someone opening the archive sees it
 * without knowing to look inside manifest.json. */
function warningsText(ctx: ExportContext, complete: boolean): string {
  const lead = complete
    ? 'Some items could not be exported. Everything else in this archive is complete.'
    : 'This export stopped early and is INCOMPLETE: everything after the first line below is missing.'
  return `${lead}\n\n${ctx.warnings.map((w) => `- ${w}`).join('\n')}\n`
}

/**
 * The export as tar chunks, in order: each project's folder, the system
 * folder, then WARNINGS.txt (only when something is missing) and
 * `manifest.json` — last because both list what could not be exported, which
 * is only known once everything else has been tried.
 *
 * The archive always ends validly, even when something fails that no section
 * caught. A failure inside the response stream cannot be relied on to reach
 * the browser: Bun ends the chunked response normally when its body stream
 * errors, so the download would be reported as complete while the .tar.gz is
 * cut off. Finishing the archive instead, with the failure written at its
 * root, says plainly what happened. That only works because no entry can
 * fail half written: jsonEntry and bytesEntry hold their whole body before
 * the header goes out, and streamEntry pads a body that fails part way.
 */
export async function* exportArchive(prepared: PreparedExport): AsyncGenerator<Uint8Array> {
  const ctx: ExportContext = {
    prepared,
    names: new NameAllocator(),
    warnings: [],
    counts: {
      projects: 0,
      sessions: 0,
      assets: 0,
      assetBytes: 0,
      envFiles: 0,
      ideas: 0,
      automations: 0,
      systemFiles: 0,
    },
  }
  const started = Date.now()
  const parts = Object.entries(prepared.include)
    .filter(([, on]) => on)
    .map(([part]) => part)
  logger.info(
    `Export ${prepared.rootName} started: ${prepared.projects.length} project(s), ${parts.join(', ')}`,
  )

  let finished = false
  try {
    const manifestProjects: ManifestProject[] = []
    let complete = true
    try {
      for (const project of prepared.projects) {
        yield* projectSection(ctx, project, manifestProjects)
      }
      if (prepared.include.system) {
        yield* guarded(ctx, 'System data', systemSection(ctx))
      }
    } catch (error) {
      complete = false
      logger.error(`Export ${prepared.rootName} stopped early`)
      logger.error(error)
      ctx.warnings.unshift(
        `The export stopped early (${describe(error)}); everything after this point is missing.`,
      )
    }

    if (ctx.warnings.length > 0) {
      yield* bytesEntry(inRoot(ctx, 'WARNINGS.txt'), encoder.encode(warningsText(ctx, complete)), {
        mtime: prepared.exportedAt,
      })
    }
    yield* jsonEntry(
      inRoot(ctx, 'manifest.json'),
      {
        kind: 'agentoo.export',
        formatVersion: 1,
        exportedAt: prepared.exportedAt.toISOString(),
        generator: { app: 'agentoo', version: VERSION },
        complete,
        include: prepared.include,
        counts: ctx.counts,
        warnings: ctx.warnings,
        projects: manifestProjects,
        system: prepared.include.system ? { folder: 'system' } : null,
      },
      { mtime: prepared.exportedAt },
    )
    yield endOfArchive()
    finished = true
    logger.info(
      `Export ${prepared.rootName} finished in ${Math.round((Date.now() - started) / 1000)}s: ` +
        `${ctx.counts.sessions} session(s), ${ctx.counts.assets} asset(s), ` +
        `${ctx.warnings.length} warning(s)`,
    )
  } finally {
    // Reached without `finished` only when the client went away and the
    // stream was cancelled part way.
    if (!finished) logger.info(`Export ${prepared.rootName} was cancelled by the client`)
  }
}
