// Just enough RESP for ioredis's pub/sub: PING, INFO, HELLO, SUBSCRIBE,
// PSUBSCRIBE, PUNSUBSCRIBE, PUBLISH, QUIT.
//
// The event bus is the one piece of this that cannot be tested by reasoning
// about it — publish/subscribe either crosses a process boundary or it does
// not. There is no Redis in CI, so this stands in for one.
//
// ioredis 6 negotiates RESP3 (`HELLO 3`), which is why the handshake answers
// with a map and pushes are framed with `>` rather than `*`. Answering the
// handshake with an error instead makes ioredis treat it as fatal.
import { listen, type Socket, type TCPSocketListener, type TCPSocketListenOptions } from 'bun'

// `buf` is bytes, not a string: RESP bulk lengths count bytes, so slicing a
// decoded string by them mis-frames any payload with a multi-byte character.
type Conn = { subs: Set<string>; patterns: Set<string>; buf: Buffer }

/**
 * A Redis glob (`*`, `?`, `[...]`, `\\x`) as a RegExp. Redis matches the whole
 * channel name, so the expression is anchored at both ends.
 */
export function globToRegExp(pattern: string): RegExp {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string
    if (ch === '*') out += '[\\s\\S]*'
    else if (ch === '?') out += '[\\s\\S]'
    else if (ch === '\\' && i + 1 < pattern.length) {
      i++
      out += (pattern[i] as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    } else if (ch === '[') {
      const close = pattern.indexOf(']', i + 1)
      if (close === -1) {
        out += '\\['
        continue
      }
      // `[^...]` negates in both dialects, so the body carries over as is.
      const body = pattern.slice(i + 1, close)
      out += `[${body.replace(/\\/g, '\\\\')}]`
      i = close
    } else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

const bulk = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`

/**
 * Bind, retrying briefly if the port is momentarily unavailable.
 *
 * setup-env reserves the port by binding 0 and closing again, so there is a
 * short gap before this binds it for real. Failing there would abort the file
 * during load, which reports as a non-zero exit with no failing test to explain
 * it — the exact symptom the fixed port used to produce.
 */
// Typed with the TCP overload by name: `Parameters<typeof listen<T>>` resolves
// to the last overload, the unix-socket one, which has no `hostname`.
function listenRetrying<T>(
  options: TCPSocketListenOptions<T>,
  attempts = 40,
): TCPSocketListener<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return listen<T>(options)
    } catch (error) {
      if (attempt >= attempts) throw error
      Bun.sleepSync(25)
    }
  }
}

export function startFakeRedis(port: number) {
  const conns = new Map<Socket<Conn>, Conn>()

  const parse = (buf: Buffer): { args: string[][]; rest: Buffer } => {
    const args: string[][] = []
    const CR = 0x0d
    const lineEnd = (from: number) => buf.indexOf('\r\n', from)
    let i = 0
    for (;;) {
      if (buf[i] !== 0x2a /* '*' */) break
      const nlEnd = lineEnd(i)
      if (nlEnd === -1) break
      const n = Number(buf.toString('latin1', i + 1, nlEnd))
      let j = nlEnd + 2
      const parts: string[] = []
      let ok = true
      for (let k = 0; k < n; k++) {
        if (buf[j] !== 0x24 /* '$' */) { ok = false; break }
        const lenEnd = lineEnd(j)
        if (lenEnd === -1) { ok = false; break }
        const len = Number(buf.toString('latin1', j + 1, lenEnd))
        const start = lenEnd + 2
        if (buf.length < start + len + 2 || buf[start + len] !== CR) { ok = false; break }
        parts.push(buf.toString('utf8', start, start + len))
        j = start + len + 2
      }
      if (!ok) break
      args.push(parts)
      i = j
    }
    return { args, rest: buf.subarray(i) }
  }

  const server = listenRetrying<Conn>({
    hostname: '127.0.0.1',
    port,
    socket: {
      open(socket) {
        const state = { subs: new Set<string>(), patterns: new Set<string>(), buf: Buffer.alloc(0) }
        socket.data = state
        conns.set(socket, state)
      },
      close(socket) { conns.delete(socket) },
      data(socket, chunk) {
        const state = socket.data
        state.buf = Buffer.concat([state.buf, Buffer.from(chunk)])
        const { args, rest } = parse(state.buf)
        state.buf = rest
        for (const parts of args) {
          const cmd = (parts[0] ?? '').toUpperCase()
          // Decline RESP3 so pushes stay in RESP2 `*3` form, which is all this
          // fake speaks. ioredis falls back cleanly on an error here.
          if (cmd === 'HELLO') {
            // ioredis 6 speaks RESP3, so answer the handshake with a map and
            // push messages with `>` rather than `*`.
            socket.write(
              '%7\r\n$6\r\nserver\r\n$5\r\nredis\r\n$7\r\nversion\r\n$5\r\n7.0.0\r\n' +
                '$5\r\nproto\r\n:3\r\n$2\r\nid\r\n:1\r\n$4\r\nmode\r\n$10\r\nstandalone\r\n' +
                '$4\r\nrole\r\n$6\r\nmaster\r\n$7\r\nmodules\r\n*0\r\n',
            )
          }
          else if (cmd === 'HSET') socket.write(':1\r\n')
          else if (cmd === 'PING') socket.write('+PONG\r\n')
          else if (cmd === 'INFO') {
            const body = '# Server\r\nredis_version:7.0.0\r\nredis_mode:standalone\r\n'
            socket.write(`$${body.length}\r\n${body}\r\n`)
          } else if (cmd === 'SUBSCRIBE') {
            for (const ch of parts.slice(1)) {
              state.subs.add(ch)
              socket.write(`>3\r\n$9\r\nsubscribe\r\n${bulk(ch)}:${state.subs.size}\r\n`)
            }
          } else if (cmd === 'PSUBSCRIBE') {
            // Redis counts channels and patterns together in this reply.
            for (const pattern of parts.slice(1)) {
              state.patterns.add(pattern)
              socket.write(
                `>3\r\n${bulk('psubscribe')}${bulk(pattern)}:${state.subs.size + state.patterns.size}\r\n`,
              )
            }
          } else if (cmd === 'PUNSUBSCRIBE') {
            const targets = parts.length > 1 ? parts.slice(1) : [...state.patterns]
            for (const pattern of targets) {
              state.patterns.delete(pattern)
              socket.write(
                `>3\r\n${bulk('punsubscribe')}${bulk(pattern)}:${state.subs.size + state.patterns.size}\r\n`,
              )
            }
          } else if (cmd === 'PUBLISH') {
            const [, ch = '', payload = ''] = parts
            let n = 0
            for (const [other, st] of conns) {
              if (st.subs.has(ch)) {
                other.write(`>3\r\n$7\r\nmessage\r\n$${Buffer.byteLength(ch)}\r\n${ch}\r\n$${Buffer.byteLength(payload)}\r\n${payload}\r\n`)
                n++
              }
              // Like real Redis: a connection subscribed to the channel and to
              // a matching pattern gets both, one push per matching pattern.
              for (const pattern of st.patterns) {
                if (!globToRegExp(pattern).test(ch)) continue
                other.write(`>4\r\n${bulk('pmessage')}${bulk(pattern)}${bulk(ch)}${bulk(payload)}`)
                n++
              }
            }
            socket.write(`:${n}\r\n`)
          } else if (cmd === 'QUIT') { socket.write('+OK\r\n'); socket.end() }
          else socket.write('+OK\r\n')
        }
      },
    },
  })
  return { stop: () => server.stop(true) }
}
