// The optional `code` on the shared error envelope is additive: an error that
// never sets one must serialize byte for byte as it did before the field
// existed, because every client in the field parses those bodies today.

import { expect, test } from 'bun:test'
import './setup-env'
import { AppError, badRequest, conflict, errorBody, notFound, validationFailed } from '../src/lib/errors'

test('an error with no code is exactly what it always was', () => {
  expect(JSON.stringify(errorBody(new AppError('boom', 500)))).toBe('{"error":"boom"}')
  expect(JSON.stringify(errorBody(notFound('Session')))).toBe('{"error":"Session not found"}')
  expect(JSON.stringify(errorBody(badRequest('nope')))).toBe('{"error":"nope"}')
  expect(JSON.stringify(errorBody(conflict('busy')))).toBe('{"error":"busy"}')
  expect(
    JSON.stringify(errorBody(new AppError('docker is down', 503, { recoveryCommands: ['a', 'b'] }))),
  ).toBe('{"error":"docker is down","recoveryCommands":["a","b"]}')
  expect(
    JSON.stringify(errorBody(validationFailed([{ path: 'id', message: 'Invalid UUID' }]))),
  ).toBe('{"error":"Validation failed","issues":[{"path":"id","message":"Invalid UUID"}]}')
})

test('an empty or absent code is not emitted', () => {
  expect(errorBody(new AppError('x', 400, { code: '' }))).toEqual({ error: 'x' })
  expect(errorBody(new AppError('x', 400, {}))).toEqual({ error: 'x' })
  expect('code' in errorBody(new AppError('x', 400))).toBe(false)
})

test('a code is added after everything else, and nothing else moves', () => {
  expect(
    JSON.stringify(
      errorBody(new AppError('draining', 503, { code: 'node_draining', recoveryCommands: ['x'] })),
    ),
  ).toBe('{"error":"draining","recoveryCommands":["x"],"code":"node_draining"}')
  const error = new AppError('busy', 409, { code: 'update_running' })
  expect(error.status).toBe(409)
  expect(error.code).toBe('update_running')
  expect(errorBody(error)).toEqual({ error: 'busy', code: 'update_running' })
})

test('the shared schema accepts bodies with and without a code, and rejects a non-string one', async () => {
  const { errorSchema } = await import('../src/features/projects/schema')
  expect(errorSchema.safeParse({ error: 'x' }).success).toBe(true)
  expect(errorSchema.safeParse({ error: 'x', recoveryCommands: ['a'] }).success).toBe(true)
  expect(errorSchema.safeParse({ error: 'x', code: 'node_draining' }).success).toBe(true)
  expect(errorSchema.safeParse({ error: 'x', code: 5 }).success).toBe(false)
})
