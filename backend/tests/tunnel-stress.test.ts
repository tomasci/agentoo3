// Many exchanges at once over one link, with sizes, read pacing and
// cancellations drawn from a seeded generator: whatever the interleaving, every
// byte that should arrive does, a cancelled stream frees everything, and the
// link ends with no stream, call or timer left behind.

import { expect, test } from 'bun:test'
import {
  openRequestStream,
  openWebSocketChannel,
  serveRequestStreams,
  serveWebSocketChannels,
} from '../src/tunnel'
import { muxPair, patternBytes, settle, sha256 } from './tunnel-harness'

/** A small seeded generator: the same seed, the same run, on every machine. */
function rng(seed: number) {
  let x = seed >>> 0 || 1
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    return x / 2 ** 32
  }
}

for (const seed of [1, 2, 3]) {
  test(`mixed concurrent HTTP exchanges and channels all end correctly (seed ${seed})`, async () => {
    const random = rng(seed)
    const { hub, node, clock } = muxPair()

    serveRequestStreams(node, async (req) => new Response(req.body))
    serveWebSocketChannels(node, (upgrade) => {
      const channel = upgrade.accept()
      void (async () => {
        for await (const message of channel) await channel.send(message.data)
        await channel.close(1000, 'echo done')
      })()
    })

    const jobs: Array<Promise<void>> = []

    // HTTP: random sizes from empty to ~2 MiB, random read pacing, some cancelled part-way.
    for (let id = 0; id < 40; id++) {
      const size = Math.floor(random() ** 2 * 2 * 1024 * 1024)
      const body = patternBytes(size, seed * 1000 + id)
      const cancelAt = random() < 0.2 ? Math.floor(random() * Math.max(1, size)) : -1
      const pace = Math.floor(random() * 3)
      jobs.push(
        (async () => {
          const res = await openRequestStream(hub, {
            method: 'POST',
            path: `/echo?id=${id}`,
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                for (let off = 0; off < size; off += 37_000) {
                  controller.enqueue(body.slice(off, Math.min(size, off + 37_000)))
                }
                controller.close()
              },
            }),
          })
          const reader = res.body.getReader()
          const parts: Uint8Array[] = []
          let got = 0
          for (;;) {
            if (cancelAt >= 0 && got >= cancelAt) {
              await reader.cancel()
              return
            }
            const { done, value } = await reader.read()
            if (done) break
            parts.push(value)
            got += value.byteLength
            if (pace > 0) await settle(pace)
          }
          expect(got, `exchange ${id}`).toBe(size)
          expect(sha256(Buffer.concat(parts)), `exchange ${id}`).toBe(sha256(body))
        })(),
      )
    }

    // WebSocket: a handful of channels, each echoing a few messages of random sizes.
    for (let id = 0; id < 8; id++) {
      jobs.push(
        (async () => {
          const channel = await openWebSocketChannel(hub, { path: `/ws?id=${id}` })
          for (let m = 0; m < 4; m++) {
            const size = Math.floor(random() * 700_000)
            const binary = random() < 0.5
            const payload = patternBytes(size, seed * 7 + id * 13 + m)
            await channel.send(binary ? payload : Buffer.from(payload).toString('latin1'))
            const echoed = await channel.receive()
            expect(echoed?.binary).toBe(binary)
            const back = binary
              ? (echoed?.data as Uint8Array)
              : new Uint8Array(Buffer.from(String(echoed?.data), 'utf8'))
            const sent = binary
              ? payload
              : new Uint8Array(Buffer.from(Buffer.from(payload).toString('latin1'), 'utf8'))
            expect(sha256(back), `channel ${id} message ${m}`).toBe(sha256(sent))
          }
          await channel.close(1000, 'client done')
          await channel.closed
        })(),
      )
    }

    await Promise.all(jobs)
    await settle(8)

    expect(hub.streamCount).toBe(0)
    expect(node.streamCount).toBe(0)
    expect(hub.pendingCalls).toBe(0)
    expect(clock.pendingTimers).toBe(0)
    expect(hub.isClosed).toBe(false)
  })
}
