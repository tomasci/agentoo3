// The user side of a turn's conversation with the SDK (queue/turn-input.ts).

import { expect, test } from 'bun:test'
import './setup-env'
import { consumedUuids, TurnInput, userMessage } from '../src/queue/turn-input'

test('messages come out in the order they went in, including ones pushed while it waits', async () => {
  const input = new TurnInput()
  const stream = input.stream()[Symbol.asyncIterator]()
  input.push(userMessage('first', { human: true }))

  expect((await stream.next()).value?.message.content).toBe('first')
  const waiting = stream.next()
  input.push(userMessage('second', { human: true, priority: 'next' }))
  expect((await waiting).value?.message.content).toBe('second')
})

test('closing ends the stream once what was pushed has been read', async () => {
  const input = new TurnInput()
  input.push(userMessage('last words', { human: true }))
  input.close()
  input.close()

  const read: unknown[] = []
  for await (const m of input.stream()) read.push(m.message.content)
  expect(read).toEqual(['last words'])
  expect(input.closed).toBe(true)
})

test('closing wakes a reader that is waiting', async () => {
  const input = new TurnInput()
  const stream = input.stream()[Symbol.asyncIterator]()
  const waiting = stream.next()
  input.close()
  expect((await waiting).done).toBe(true)
})

test('nothing can be pushed once it is closed', () => {
  const input = new TurnInput()
  input.close()
  expect(() => input.push(userMessage('too late', { human: true }))).toThrow('Turn input is closed')
})

test('a message the operator typed is marked human; agentoo’s own words are not', () => {
  const typed = userMessage('hello', { human: true, priority: 'next' })
  expect(typed).toMatchObject({
    type: 'user',
    message: { role: 'user', content: 'hello' },
    parent_tool_use_id: null,
    priority: 'next',
    origin: { kind: 'human' },
  })
  const ours = userMessage('continue', { human: false })
  expect('origin' in ours).toBe(false)
  expect('priority' in ours).toBe(false)
})

test('every message gets its own uuid', () => {
  const a = userMessage('x', { human: true })
  const b = userMessage('x', { human: true })
  expect(a.uuid).toMatch(/^[0-9a-f-]{36}$/)
  expect(a.uuid).not.toBe(b.uuid)
})

test('consumedUuids reads the list, falls back to the single field, and ignores the rest', () => {
  expect(consumedUuids({ user_message_uuids: ['a', 'b'], user_message_uuid: 'b' })).toEqual(['a', 'b'])
  expect(consumedUuids({ user_message_uuid: 'c' })).toEqual(['c'])
  expect(consumedUuids({ user_message_uuids: ['a', 7, null] })).toEqual(['a'])
  expect(consumedUuids({ type: 'assistant' })).toEqual([])
  expect(consumedUuids(null)).toEqual([])
})
