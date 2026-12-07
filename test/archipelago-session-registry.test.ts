import { test } from 'vitest'
import assert from 'node:assert/strict'
import * as DC from 'discord.js'

import { ArchipelagoSessionRegistry } from '../src/lib/archipelago-session-registry.js'
import type { ArchipelagoRoomData } from '../src/types/archipelago-types.js'
import { FakeSessionRepo, ROOM, makeOptionsProvider } from './helpers/injected-fakes.js'

class FakeSession {
  disposed = 0
  constructor (readonly sessionId: number, readonly roomData: ArchipelagoRoomData) {}
  async dispose () { this.disposed++ }
}

function setup () {
  const repo = new FakeSessionRepo()
  const created: FakeSession[] = []
  const factory = async (id: number, _channel: any, roomData: ArchipelagoRoomData) => {
    // Yield so concurrent createSession calls genuinely interleave.
    await new Promise(resolve => setImmediate(resolve))
    const s = new FakeSession(id, roomData)
    created.push(s)
    return s as any
  }
  const registry = new ArchipelagoSessionRegistry(repo as any, {} as any, {} as any, makeOptionsProvider(), factory)
  return { repo, registry, created }
}

const channel = (id: string) => ({ id, guildId: 'guild', type: DC.ChannelType.GuildText }) as any

test('refuses a second session for a room that already has one', async () => {
  const { registry, created } = setup()
  assert.ok(await registry.createSession(channel('a'), ROOM))
  assert.equal(await registry.createSession(channel('b'), ROOM), null)
  assert.equal(created.length, 1)
  assert.equal(registry.getAllSessions().length, 1)
})

test('two concurrent creates for the same room produce one session', async () => {
  const { registry, created } = setup()
  const results = await Promise.all([
    registry.createSession(channel('a'), ROOM),
    registry.createSession(channel('b'), ROOM),
  ])
  assert.equal(results.filter(Boolean).length, 1)
  assert.equal(created.length, 1)
})

test('replaceExisting disposes and expires the old session', async () => {
  const { registry, repo, created } = setup()
  const first = await registry.createSession(channel('a'), ROOM)
  const second = await registry.createSession(channel('b'), ROOM, { replaceExisting: true })
  assert.ok(first && second)
  assert.equal(created[0].disposed, 1)
  assert.ok(repo.expired.has(created[0].sessionId))
  assert.equal(registry.getSessionByChannelId('a'), null)
  assert.equal(registry.getSessionByChannelId('b'), second)
  assert.deepEqual(registry.getAllSessions(), [second])
})

test('different rooms can each have a session', async () => {
  const { registry } = setup()
  const other = { ...ROOM, url: 'https://archipelago.gg/room/xyz', roomId: 'xyz' }
  assert.ok(await registry.createSession(channel('a'), ROOM))
  assert.ok(await registry.createSession(channel('b'), other))
  assert.equal(registry.getAllSessions().length, 2)
})

test('initFromDb starts only the newest session when the DB has duplicates for a room', async () => {
  const { registry, repo, created } = setup()
  await repo.addSession('guild', 'old', ROOM)
  const newestId = await repo.addSession('guild', 'new', ROOM)
  const discord = { channels: { fetch: async (id: string) => channel(id) } } as any

  await registry.initFromDb(discord)

  assert.deepEqual(created.map(s => s.sessionId), [newestId])
  assert.ok(repo.expired.has(1))
  assert.equal(registry.getSessionByChannelId('old'), null)
})

test('removeSession disposes the session and frees the room', async () => {
  const { registry, created } = setup()
  const s = await registry.createSession(channel('a'), ROOM)
  await registry.removeSession(s!.sessionId)
  assert.equal(created[0].disposed, 1)
  assert.ok(await registry.createSession(channel('b'), ROOM), 'room can be recreated after removal')
})
