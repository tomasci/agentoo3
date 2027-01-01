// The data export's archive layer on its own: tar.ts's headers, archive.ts's
// size-exact streamed entries and gzip stream, naming.ts's safe names, and the
// GET /export query. Archives built here are read back by two independent
// implementations — GNU tar and Python's tarfile — rather than by anything in
// this codebase, so "it parses" means a real extractor agrees.

import { afterAll, describe, expect, test } from 'bun:test'
import './setup-env'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  bytesEntry,
  coalesce,
  endOfArchive,
  gzipStream,
  jsonEntry,
  streamEntry,
} from '@/features/export/archive'
import { NameAllocator, safeSegment, stemFor, titleSlug } from '@/features/export/naming'
import { exportQuerySchema } from '@/features/export/schema'
import { entryHeader, paxRecord } from '@/features/export/tar'

const work = await mkdtemp(join(tmpdir(), 'agentoo-export-archive-'))
afterAll(async () => {
  await rm(work, { recursive: true, force: true })
})

const encoder = new TextEncoder()

function streamOf(...chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(typeof c === 'string' ? encoder.encode(c) : c)
      controller.close()
    },
  })
}

function failingStream(first: string, message: string): ReadableStream<Uint8Array> {
  let sent = false
  return new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(encoder.encode(first))
      } else {
        controller.error(new Error(message))
      }
    },
  })
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function run(
  cmd: string[],
  cwd?: string,
): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, out, err }
}

/** Write `bytes` as a .tar.gz, extract it with GNU tar into a fresh folder,
 * and list it with Python's tarfile as well. */
async function extract(name: string, bytes: Uint8Array) {
  const file = join(work, `${name}.tar.gz`)
  await writeFile(file, bytes)
  const dest = join(work, name)
  await mkdir(dest, { recursive: true })
  const gnu = await run(['tar', '-xzf', file, '-C', dest])
  const py = await run([
    'python3',
    '-I',
    '-c',
    'import json,sys,tarfile\n' +
      'with tarfile.open(sys.argv[1], "r:gz") as t:\n' +
      '  print(json.dumps([[m.name, m.size, m.mode] for m in t.getmembers()]))',
    file,
  ])
  return {
    file,
    dest,
    gnu,
    py,
    pyMembers: py.code === 0 ? (JSON.parse(py.out) as [string, number, number][]) : [],
  }
}

async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...(await listFiles(join(dir, entry.name), rel)))
    else out.push(rel)
  }
  return out.sort()
}

describe('tar headers', () => {
  test('a pax record counts its own length, digits included', () => {
    for (const value of ['a', 'x'.repeat(89), 'x'.repeat(90), 'x'.repeat(995), 'Привет/мир.txt']) {
      const record = paxRecord('path', value)
      const declared = Number(record.slice(0, record.indexOf(' ')))
      expect(declared).toBe(encoder.encode(record).length)
      expect(record.endsWith(`path=${value}\n`)).toBe(true)
    }
  })

  test('a short ASCII path is one block; a non-ASCII or overlong one gets a pax header first', () => {
    expect(entryHeader({ path: 'a/b.txt', size: 1 }).length).toBe(512)
    expect(entryHeader({ path: `${'d'.repeat(120)}/file.txt`, size: 1 }).length).toBe(512)
    expect(entryHeader({ path: 'a/отчёт.txt', size: 1 }).length).toBeGreaterThan(512)
    expect(entryHeader({ path: 'x'.repeat(300), size: 1 }).length).toBeGreaterThan(512)
    expect(entryHeader({ path: 'x'.repeat(300), size: 1 }).length % 512).toBe(0)
  })

  test('a negative or fractional size is refused rather than written', () => {
    expect(() => entryHeader({ path: 'a', size: -1 })).toThrow()
    expect(() => entryHeader({ path: 'a', size: 1.5 })).toThrow()
  })
})

describe('a whole archive, read back by GNU tar and Python', () => {
  const longDir = `${'deep-folder-name-'.repeat(8)}end`
  const files: [string, Uint8Array][] = [
    ['root/plain.txt', encoder.encode('hello\n')],
    ['root/empty.txt', new Uint8Array(0)],
    ['root/exact-block.bin', new Uint8Array(512).fill(7)],
    ['root/one-over.bin', new Uint8Array(513).fill(9)],
    [`root/${longDir}/split-by-prefix.txt`, encoder.encode('prefix\n')],
    [`root/${'n'.repeat(140)}/${'m'.repeat(120)}.txt`, encoder.encode('pax path\n')],
    ['root/Кириллица/отчёт за май.md', encoder.encode('# Отчёт\n')],
    ['root/emoji/🚀 launch.txt', encoder.encode('go\n')],
  ]

  test('every entry extracts with its exact name, bytes and mode', async () => {
    async function* entries() {
      for (const [path, data] of files) yield* bytesEntry(path, data)
      yield* bytesEntry('root/secret.env', encoder.encode('A=1\n'), { mode: 0o600 })
      yield* jsonEntry('root/doc.json', { a: 1, b: ['x'] })
      yield endOfArchive()
    }
    const bytes = await collect(gzipStream(entries()))
    const { dest, gnu, py, pyMembers } = await extract('whole', bytes)

    expect(gnu.err).toBe('')
    expect(gnu.code).toBe(0)
    expect(py.code).toBe(0)

    const extracted = await listFiles(dest)
    expect(extracted).toEqual([...files.map(([p]) => p), 'root/secret.env', 'root/doc.json'].sort())
    for (const [path, data] of files) {
      expect(new Uint8Array(await readFile(join(dest, path)))).toEqual(data)
    }
    expect(JSON.parse(await readFile(join(dest, 'root/doc.json'), 'utf8'))).toEqual({
      a: 1,
      b: ['x'],
    })

    const pyNames = pyMembers.map(([name]) => name).sort()
    expect(pyNames).toEqual(extracted)
    const modes = new Map(pyMembers.map(([name, , mode]) => [name, mode]))
    expect(modes.get('root/secret.env')).toBe(0o600)
    expect(modes.get('root/plain.txt')).toBe(0o644)
  })
})

describe('streamed entries', () => {
  async function archiveWith(path: string, size: number, source: ReadableStream<Uint8Array>) {
    let result: Awaited<ReturnType<typeof streamEntry>> extends AsyncGenerator<unknown, infer R>
      ? R
      : never
    async function* entries() {
      result = yield* streamEntry(path, size, source)
      // A second entry after it: it only extracts if the first one kept the
      // archive aligned.
      yield* bytesEntry('root/after.txt', encoder.encode('still aligned\n'))
      yield endOfArchive()
    }
    const bytes = await collect(gzipStream(entries()))
    // biome-ignore lint/style/noNonNullAssertion: set by the generator above before it finished
    return { bytes, result: result! }
  }

  test('a source of exactly the declared size is copied as is', async () => {
    const { bytes, result } = await archiveWith('root/a.txt', 6, streamOf('abc', 'def'))
    expect(result).toEqual({ written: 6, problem: undefined })
    const { dest, gnu } = await extract('stream-exact', bytes)
    expect(gnu.code).toBe(0)
    expect(await readFile(join(dest, 'root/a.txt'), 'utf8')).toBe('abcdef')
    expect(await readFile(join(dest, 'root/after.txt'), 'utf8')).toBe('still aligned\n')
  })

  test('a source that ends early is padded with zeros and reported', async () => {
    const { bytes, result } = await archiveWith('root/short.txt', 10, streamOf('abc'))
    expect(result.written).toBe(3)
    expect(result.problem).toContain('3 of 10')
    const { dest, gnu } = await extract('stream-short', bytes)
    expect(gnu.code).toBe(0)
    const body = new Uint8Array(await readFile(join(dest, 'root/short.txt')))
    expect(body.length).toBe(10)
    expect(new TextDecoder().decode(body.subarray(0, 3))).toBe('abc')
    expect([...body.subarray(3)].every((b) => b === 0)).toBe(true)
    expect(await readFile(join(dest, 'root/after.txt'), 'utf8')).toBe('still aligned\n')
  })

  test('a source that runs long is cut at the declared size and reported', async () => {
    const { bytes, result } = await archiveWith('root/long.txt', 4, streamOf('abcdefgh'))
    expect(result.written).toBe(4)
    expect(result.problem).toContain('grew')
    const { dest, gnu } = await extract('stream-long', bytes)
    expect(gnu.code).toBe(0)
    expect(await readFile(join(dest, 'root/long.txt'), 'utf8')).toBe('abcd')
    expect(await readFile(join(dest, 'root/after.txt'), 'utf8')).toBe('still aligned\n')
  })

  test('a source that fails part way is padded, and the failure is reported, not thrown', async () => {
    const { bytes, result } = await archiveWith(
      'root/broken.txt',
      8,
      failingStream('ab', 'disk went away'),
    )
    expect(result.written).toBe(2)
    expect(result.problem).toBe('disk went away')
    const { dest, gnu } = await extract('stream-broken', bytes)
    expect(gnu.code).toBe(0)
    expect((await readFile(join(dest, 'root/broken.txt'))).length).toBe(8)
    expect(await readFile(join(dest, 'root/after.txt'), 'utf8')).toBe('still aligned\n')
  })
})

describe('the gzip stream', () => {
  test('a failure in the generator errors the stream instead of ending it cleanly', async () => {
    async function* entries() {
      yield* bytesEntry('root/a.txt', encoder.encode('a'))
      throw new Error('database went away')
    }
    await expect(collect(gzipStream(entries()))).rejects.toThrow('database went away')
  })

  test('cancelling the stream stops the generator and runs its cleanup', async () => {
    let cleanedUp = false
    let produced = 0
    async function* entries() {
      try {
        for (let i = 0; i < 10_000; i++) {
          produced++
          yield* bytesEntry(`root/${i}.bin`, new Uint8Array(128 * 1024))
        }
      } finally {
        cleanedUp = true
      }
    }
    const reader = gzipStream(entries()).getReader()
    await reader.read()
    await reader.cancel()
    // The cancel reaches the generator through the coalescer; give the queued
    // return a moment to run.
    for (let i = 0; i < 20 && !cleanedUp; i++) await Bun.sleep(5)
    expect(cleanedUp).toBe(true)
    expect(produced).toBeLessThan(10_000)
  })

  test('small chunks are batched, large ones pass through', async () => {
    async function* source() {
      for (let i = 0; i < 300; i++) yield new Uint8Array(512)
      yield new Uint8Array(200_000)
    }
    const sizes: number[] = []
    for await (const chunk of coalesce(source(), 64 * 1024)) sizes.push(chunk.length)
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(300 * 512 + 200_000)
    expect(sizes.length).toBeLessThan(10)
    expect(sizes.at(-1)).toBe(200_000)
  })
})

describe('names inside the archive', () => {
  test('no segment can climb out of its folder or carry a separator', () => {
    for (const raw of ['..', '.', '', '../../etc/passwd', '/etc/cron.d/x', 'a\\b', '...', ' . ']) {
      const name = safeSegment(raw)
      expect(name).not.toBe('.')
      expect(name).not.toBe('..')
      expect(name.length).toBeGreaterThan(0)
      expect(name).not.toContain('/')
      expect(name).not.toContain('\\')
    }
    expect(safeSegment('../../etc/passwd')).toBe('.._.._etc_passwd')
  })

  test('what Windows refuses is replaced, and the rest of a name survives', () => {
    expect(safeSegment('report: Q1 <draft>?.pdf')).toBe('report_ Q1 _draft__.pdf')
    expect(safeSegment('Отчёт за май.docx')).toBe('Отчёт за май.docx')
    expect(safeSegment('CON')).toBe('_CON')
    expect(safeSegment('nul.txt')).toBe('_nul.txt')
    expect(safeSegment('trailing dot. ')).toBe('trailing dot')
    expect(safeSegment('tab\there\u0007bell')).toBe('tabherebell')
  })

  test('a long name is cut to a byte budget, keeping its extension and whole characters', () => {
    const long = `${'я'.repeat(200)}.png`
    const name = safeSegment(long)
    expect(encoder.encode(name).length).toBeLessThanOrEqual(120)
    expect(name.endsWith('.png')).toBe(true)
    expect(name).not.toContain('\uFFFD')
  })

  test('title slugs keep any script and fall back to the id prefix', () => {
    expect(titleSlug('Fix login (urgent)!')).toBe('fix-login-urgent')
    expect(titleSlug('Исправить вход')).toBe('исправить-вход')
    expect(stemFor('  ', 'ABCDEF01-2222-4333-8444-555555555555')).toBe('abcdef01')
    expect(stemFor('Deploy', 'abcdef01-2222-4333-8444-555555555555')).toBe('deploy-abcdef01')
  })

  test('the allocator numbers clashes per folder, ignoring case', () => {
    const names = new NameAllocator()
    expect(names.claim('a', 'shot.png')).toBe('shot.png')
    expect(names.claim('a', 'Shot.PNG')).toBe('Shot (2).PNG')
    expect(names.claim('a', 'shot.png')).toBe('shot (3).png')
    expect(names.claim('b', 'shot.png')).toBe('shot.png')
    expect(names.claim('a', 'README')).toBe('README')
    expect(names.claim('a', 'readme')).toBe('readme (2)')
  })
})

describe('GET /export query', () => {
  const ID = '11111111-2222-4333-8444-555555555555'

  test('no parameters means every part of every project', () => {
    const parsed = exportQuerySchema.parse({})
    expect(parsed.projectIds).toBeNull()
    expect(Object.values(parsed.include).every(Boolean)).toBe(true)
  })

  test('include picks parts, and the rest are off', () => {
    const parsed = exportQuerySchema.parse({ include: 'sessions,envFiles' })
    expect(parsed.include).toEqual({
      sessions: true,
      assets: false,
      envFiles: true,
      ideas: false,
      automations: false,
      system: false,
    })
  })

  test('an empty include, or an unknown part, is refused', () => {
    expect(exportQuerySchema.safeParse({ include: '' }).success).toBe(false)
    expect(exportQuerySchema.safeParse({ include: 'sessions,repos' }).success).toBe(false)
  })

  test('projects: absent is all, empty is none, ids are checked and deduplicated', () => {
    expect(exportQuerySchema.parse({ projects: '' }).projectIds).toEqual([])
    expect(exportQuerySchema.parse({ projects: `${ID},${ID.toUpperCase()}` }).projectIds).toEqual([
      ID,
    ])
    expect(exportQuerySchema.safeParse({ projects: 'not-a-uuid' }).success).toBe(false)
    expect(exportQuerySchema.safeParse({ projects: `${ID},../x` }).success).toBe(false)
  })
})
