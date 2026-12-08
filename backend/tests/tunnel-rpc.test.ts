// RPC in both directions: results, timeouts, unknown methods, and handler
// failures that must not leak anything about this side.

import { expect, test } from 'bun:test'
import {
  FrameTooLargeError,
  MAX_HEADER_BYTES,
  RpcError,
  RpcErrorCode,
  RpcTimeoutError,
  TunnelClosedError,
  TunnelError,
} from '../src/tunnel'
import { muxPair, muxWithRawPeer, settle } from './tunnel-harness'

test('either side can call the other, concurrently, and each answer finds its caller', async () => {
  const { hub, node } = muxPair()
  node.handle('node.add', (params) => {
    const { a, b } = params as { a: number; b: number }
    return a + b
  })
  hub.handle('hub.echo', async (params) => {
    await settle(1)
    return { echoed: params }
  })

  const [sum1, sum2, echoed, undefinedResult] = await Promise.all([
    hub.call('node.add', { a: 1, b: 2 }),
    hub.call('node.add', { a: 40, b: 2 }),
    node.call('hub.echo', { hello: 'world', list: [1, 2] }),
    (async () => {
      node.handle('node.void', () => undefined)
      return hub.call('node.void')
    })(),
  ])
  expect(sum1).toBe(3)
  expect(sum2).toBe(42)
  expect(echoed).toEqual({ echoed: { hello: 'world', list: [1, 2] } })
  expect(undefinedResult).toBeUndefined()
  expect(hub.pendingCalls).toBe(0)
  expect(node.pendingCalls).toBe(0)
})

test('a call that gets no answer rejects with a distinct timeout error, and its timer is gone', async () => {
  const { hub, node, clock } = muxPair()
  node.handle('slow', () => new Promise(() => {}))

  const outcome = hub.call('slow', undefined, { timeoutMs: 5000 }).catch((e: unknown) => e)
  await settle()
  clock.advance(4999)
  await settle()
  expect(hub.pendingCalls).toBe(1)
  clock.advance(1)
  const error = await outcome

  expect(error).toBeInstanceOf(RpcTimeoutError)
  expect(error).not.toBeInstanceOf(RpcError)
  expect((error as RpcTimeoutError).code).toBe('rpc_timeout')
  expect((error as RpcTimeoutError).method).toBe('slow')
  expect(hub.pendingCalls).toBe(0)
  expect(clock.pendingTimers).toBe(0)
})

test('the default timeout is 30 s, and a result after the timeout is ignored', async () => {
  const { hub, node, clock } = muxPair()
  let release: (() => void) | undefined
  node.handle(
    'late',
    () =>
      new Promise((resolve) => {
        release = () => resolve('too late')
      }),
  )
  const outcome = hub.call('late').catch((e: unknown) => e)
  await settle()
  clock.advance(29_999)
  await settle()
  expect(hub.pendingCalls).toBe(1)
  clock.advance(1)
  expect(await outcome).toBeInstanceOf(RpcTimeoutError)
  release?.()
  await settle()
  expect(hub.isClosed).toBe(false)
  expect(hub.pendingCalls).toBe(0)
})

test('a result that arrives in time cancels the timer', async () => {
  const { hub, node, clock } = muxPair()
  node.handle('quick', () => 'ok')
  expect(await hub.call('quick', undefined, { timeoutMs: 1000 })).toBe('ok')
  expect(clock.pendingTimers).toBe(0)
})

test('an unknown method answers unknown_method', async () => {
  const { hub } = muxPair()
  const error = await hub.call('no.such.method').catch((e: unknown) => e)
  expect(error).toBeInstanceOf(RpcError)
  expect((error as RpcError).code).toBe(RpcErrorCode.UnknownMethod)
  expect((error as RpcError).code).toBe('unknown_method')
})

test('a handler that throws answers handler_error with nothing of the failure in it', async () => {
  const { hub, node, nodeTransport } = muxPair()
  const wire: string[] = []
  nodeTransport.onSend = (frame) => wire.push(new TextDecoder().decode(frame))
  const logged: Array<Record<string, unknown> | undefined> = []
  node.handle('boom', () => {
    const error = new Error('db password is hunter2 at /srv/secret/path.ts:12')
    error.stack = 'Error: boom\n    at secretFunction (/srv/secret/path.ts:12:3)'
    throw error
  })
  node.handle('async.boom', async () => {
    throw new TypeError('internal detail')
  })

  for (const method of ['boom', 'async.boom']) {
    const error = await hub.call(method).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RpcError)
    expect((error as RpcError).code).toBe('handler_error')
    expect((error as RpcError).message).toBe('the handler failed')
    expect(String((error as RpcError).stack)).not.toContain('secret')
  }
  const everything = wire.join('')
  for (const leak of [
    'hunter2',
    'secret',
    'path.ts',
    'stack',
    'TypeError',
    'internal detail',
    '    at ',
  ]) {
    expect(everything).not.toContain(leak)
  }
  void logged
})

test("the real error goes to this side's log", async () => {
  const warnings: string[] = []
  const { hub, node } = muxPair({
    node: { log: { warn: (m, meta) => warnings.push(`${m} ${JSON.stringify(meta)}`) } },
  })
  node.handle('boom', () => {
    throw new Error('the real reason')
  })
  await hub.call('boom').catch(() => {})
  expect(warnings.join('\n')).toContain('the real reason')
})

test('a handler may fail on purpose with its own code and message', async () => {
  const { hub, node } = muxPair()
  node.handle('find', () => {
    throw new RpcError('not_found', 'no such project')
  })
  node.handle('bad.code', () => {
    throw new RpcError('Has Spaces!', 'x')
  })
  const found = await hub.call('find').catch((e: unknown) => e)
  expect(found).toBeInstanceOf(RpcError)
  expect(found).toMatchObject({ code: 'not_found', message: 'no such project' })
  // A code that could not be switched on safely is replaced.
  const bad = await hub.call('bad.code').catch((e: unknown) => e)
  expect(bad).toMatchObject({ code: 'handler_error', message: 'the handler failed' })
})

test('a result too big for a frame answers an error instead of leaving the caller to time out', async () => {
  const { hub, node } = muxPair()
  node.handle('huge', () => 'x'.repeat(MAX_HEADER_BYTES))
  const cyclic: Record<string, unknown> = {}
  cyclic.me = cyclic
  node.handle('cyclic', () => cyclic)
  for (const method of ['huge', 'cyclic']) {
    const error = await hub.call(method).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RpcError)
    expect((error as RpcError).code).toBe(RpcErrorCode.ResultUnsendable)
  }
})

test('params too big or unserialisable reject at once and leave nothing pending', async () => {
  const { hub, clock } = muxPair()
  await expect(hub.call('m', 'x'.repeat(MAX_HEADER_BYTES))).rejects.toBeInstanceOf(
    FrameTooLargeError,
  )
  await expect(hub.call('m', { n: 1n })).rejects.toBeInstanceOf(TunnelError)
  expect(hub.pendingCalls).toBe(0)
  expect(clock.pendingTimers).toBe(0)
})

test('an aborted call rejects and the late answer is ignored', async () => {
  const { hub, node } = muxPair()
  node.handle('slow', async () => {
    await settle(2)
    return 'done'
  })
  const controller = new AbortController()
  const outcome = hub
    .call('slow', undefined, { signal: controller.signal })
    .catch((e: unknown) => e)
  controller.abort()
  expect(await outcome).toMatchObject({ code: 'rpc_aborted' })
  await settle(4)
  expect(hub.pendingCalls).toBe(0)
  expect(hub.isClosed).toBe(false)
  await expect(hub.call('slow', undefined, { signal: controller.signal })).rejects.toMatchObject({
    code: 'rpc_aborted',
  })
})

test('too many calls at once are answered busy rather than run', async () => {
  const { hub, node } = muxPair({ node: { maxInflightRpc: 2 } })
  const release: Array<() => void> = []
  node.handle('hold', () => new Promise<string>((resolve) => release.push(() => resolve('ok'))))
  const first = hub.call('hold')
  const second = hub.call('hold')
  await settle()
  const third = await hub.call('hold').catch((e: unknown) => e)
  expect(third).toMatchObject({ code: RpcErrorCode.Busy })
  for (const r of release) r()
  expect(await first).toBe('ok')
  expect(await second).toBe('ok')
  // Capacity is back.
  const fourth = hub.call('hold')
  await settle()
  release.at(-1)?.()
  expect(await fourth).toBe('ok')
})

test('a malformed rpc request that still has an id is answered bad_request', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  mux.handle('m', () => 'x')
  peer.send({ t: 'rpc', id: 5, method: '' } as never)
  await settle()
  expect(peer.ofType('rpc_result').map((f) => f.header)).toEqual([
    {
      t: 'rpc_result',
      id: 5,
      ok: false,
      error: { code: 'bad_request', message: 'malformed rpc request' },
    },
  ])
  expect(mux.isClosed).toBe(false)
})

test('a result for a call nobody made is ignored', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  peer.send({ t: 'rpc_result', id: 999, ok: true, result: 1 })
  await settle()
  expect(mux.isClosed).toBe(false)
})

test('registering a method twice is an error, and unregistering frees the name', async () => {
  const { hub, node } = muxPair()
  const off = node.handle('m', () => 1)
  expect(() => node.handle('m', () => 2)).toThrow(/already registered/)
  expect(await hub.call('m')).toBe(1)
  off()
  await expect(hub.call('m')).rejects.toMatchObject({ code: 'unknown_method' })
  node.handle('m', () => 3)
  expect(await hub.call('m')).toBe(3)
})

test('a method named like an Object.prototype member is unknown, not found on the prototype', async () => {
  const { hub } = muxPair()
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    await expect(hub.call(name)).rejects.toMatchObject({ code: 'unknown_method' })
  }
})

test('a call in flight when the link closes rejects with the closed error', async () => {
  const { hub, node, hubTransport } = muxPair()
  node.handle('hang', () => new Promise(() => {}))
  const outcome = hub.call('hang').catch((e: unknown) => e)
  await settle()
  hubTransport.close(1011, 'boom')
  expect(await outcome).toBeInstanceOf(TunnelClosedError)
})
