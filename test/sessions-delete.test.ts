import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ArchipelagoSessionRegistry } from '../src/lib/archipelago-session-registry.js'
import sessionsCommand from '../src/lib/commands/sessions.js'
import type { CommandExtraDeps } from '../src/types/command.js'
import { ap, makeOptionsProvider, makeSessionRepo, ROOM } from './helpers/fakes.js'

// The registry builds a Discord-backed handler per session; swap in a mock one.
vi.mock('../src/lib/event-to-discord-handler.js', async () => {
  const f = await import('./helpers/fakes.js')
  return { EventToDiscordHandler: vi.fn(function () { return f.makeEventHandler() }) }
})
vi.mock('../src/lib/event-to-discord-formatter.js', () => ({ EventToDiscordFormatter: vi.fn() }))

const CHANNEL = { id: 'chan-1', guildId: 'guild-1' }

function makeMessage () {
  return {
    member: { permissions: { has: () => true } },
    author: { id: 'admin' },
    guild: {},
    guildId: CHANNEL.guildId,
    reply: vi.fn(async () => ({})),
  }
}

async function setup () {
  const sessionRepo = makeSessionRepo()
  const registry = new ArchipelagoSessionRegistry(sessionRepo, {} as never, {} as never, makeOptionsProvider())
  const session = await registry.createSession(CHANNEL as never, ROOM)
  if (!session) throw new Error('createSession returned null')
  sessionRepo.findSessionById.mockResolvedValue({
    id: 1,
    guildId: CHANNEL.guildId,
    channelId: CHANNEL.id,
    chatChannelId: null,
    roomData: ROOM,
    createdAt: new Date(),
    expiredAt: null,
  } as never)
  const deps = { sessionRegistry: registry, sessionRepo } as unknown as CommandExtraDeps
  return { sessionRepo, registry, session, deps }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

// a47da67: `.sessions delete` used to delete only the DB row, leaving the live
// session in the registry with its reconnect loop hammering a dead room forever.
describe('.sessions delete (a47da67)', () => {
  it('removes a live session through the registry, disposing its reconnect loop', async () => {
    const { sessionRepo, registry, session, deps } = await setup()
    await session.start('Bob')
    const client = ap.clients[0]

    // Room dies; a reconnect is now pending.
    client.login.mockRejectedValue(new Error('ECONNREFUSED'))
    await client.dropConnection()

    await sessionsCommand.execute(makeMessage() as never, ['delete', '1'], undefined, deps)

    expect(sessionRepo.removeSessionById).toHaveBeenCalledWith(1)
    expect(registry.getSession(1)).toBeNull()
    expect(registry.getSessionByChannelId(CHANNEL.id)).toBeNull()

    // No zombie: the pending reconnect never fires a login.
    const callsAtDelete = client.login.mock.calls.length
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(client.login).toHaveBeenCalledTimes(callsAtDelete)
  })

  it('falls back to a direct DB delete when the session is not live in the registry', async () => {
    const { sessionRepo, registry, deps } = await setup()
    const removeSpy = vi.spyOn(registry, 'removeSession')
    vi.spyOn(registry, 'getSession').mockReturnValue(null)

    await sessionsCommand.execute(makeMessage() as never, ['delete', '1'], undefined, deps)

    expect(removeSpy).not.toHaveBeenCalled()
    expect(sessionRepo.removeSessionById).toHaveBeenCalledWith(1)
  })
})

describe('ArchipelagoSessionRegistry.removeSession', () => {
  it('disposes the session and clears every lookup', async () => {
    const { registry, session } = await setup()
    const dispose = vi.spyOn(session, 'dispose')
    registry.linkChatChannel(1, 'chat-1')

    await registry.removeSession(1)

    expect(dispose).toHaveBeenCalledTimes(1)
    expect(registry.getSession(1)).toBeNull()
    expect(registry.getSessionByChannelId(CHANNEL.id)).toBeNull()
    expect(registry.getSessionByChannelId('chat-1')).toBeNull()
  })

  it('keeps the live session (and does not dispose it) if the DB delete fails', async () => {
    const { sessionRepo, registry, session } = await setup()
    const dispose = vi.spyOn(session, 'dispose')
    sessionRepo.removeSessionById.mockRejectedValueOnce(new Error('db locked'))

    await registry.removeSession(1)

    expect(dispose).not.toHaveBeenCalled()
    expect(registry.getSession(1)).toBe(session)
  })
})
