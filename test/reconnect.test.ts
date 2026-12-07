import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { vi } from 'vitest'

import { SessionLoginAttemptResult } from '../src/types/session-types.js'
import { ap, FakeLoginError, makeStatus, webhost } from './helpers/fakes.js'
import { buildSession } from './helpers/session.js'

const client = () => ap.clients[0]
const loginSlots = () => client().login.mock.calls.map(c => c[1])

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

// ea66e96: a cold-start autojoin that fails with ServerDown never opens a socket,
// so no 'disconnected' fires. start() must kick off the reconnect loop itself,
// and with no known vessel each retry re-runs autojoin.
describe('cold-start autojoin when the room is down (ea66e96)', () => {
  it('enters the reconnect loop on ServerDown and re-runs autojoin until it connects', async () => {
    webhost.fetchSessionStatus.mockResolvedValue(null) // no status, no cached port
    const { session, eventHandler } = await buildSession()

    await session.start()

    expect(eventHandler.sessionFailedAutojoin).toHaveBeenCalledWith(session, SessionLoginAttemptResult.ServerDown)
    expect(client().login).not.toHaveBeenCalled()

    // First retry (1s): room still down.
    await vi.advanceTimersByTimeAsync(1000)
    expect(webhost.wakeRoom).toHaveBeenCalledTimes(1)
    expect(client().login).not.toHaveBeenCalled()

    // Room comes back; next retry (2s later) autojoins as the first slot.
    webhost.fetchSessionStatus.mockResolvedValue(makeStatus())
    await vi.advanceTimersByTimeAsync(2000)
    expect(loginSlots()).toEqual(['Alice'])
    expect(session.isSocketConnected).toBe(true)
    expect(eventHandler.socketConnected).toHaveBeenCalledTimes(1)

    // Connected: the loop stops.
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(client().login).toHaveBeenCalledTimes(1)
  })

  it('autojoin retry skips password-protected slots like the initial autojoin does', async () => {
    webhost.fetchSessionStatus.mockResolvedValue(null)
    const { session } = await buildSession()
    await session.start()

    webhost.fetchSessionStatus.mockResolvedValue(makeStatus())
    ap.loginImpl.mockImplementation(async (_c, _url, slot) => {
      if (slot === 'Alice') throw new FakeLoginError(['InvalidPassword'])
    })
    await vi.advanceTimersByTimeAsync(1000)

    expect(loginSlots()).toEqual(['Alice', 'Bob'])
    expect(session.getCurrentVessel()).toBe('Bob')
  })

  it('does not enter the reconnect loop when autojoin fails for a non-retryable reason', async () => {
    ap.loginImpl.mockRejectedValue(new FakeLoginError(['InvalidPassword']))
    const { session, eventHandler } = await buildSession()

    await session.start()

    expect(eventHandler.sessionFailedAutojoin).toHaveBeenCalledWith(session, SessionLoginAttemptResult.PasswordIncorrect)
    expect(loginSlots()).toEqual(['Alice', 'Bob', 'Cara'])

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(client().login).toHaveBeenCalledTimes(3)
    expect(webhost.wakeRoom).not.toHaveBeenCalled()
  })
})

// 57f5e58: InvalidSlot means the port was recycled to another room while ours
// slept. It must be retried (and the cached port dropped); InvalidPassword is a
// real auth failure and must not be.
describe('InvalidSlot vs InvalidPassword (57f5e58)', () => {
  it('treats InvalidSlot on cold-start autojoin as ServerDown and retries with a fresh port', async () => {
    ap.loginImpl.mockRejectedValueOnce(new FakeLoginError(['InvalidSlot']))
    const { session, eventHandler } = await buildSession()

    await session.start()
    expect(eventHandler.sessionFailedAutojoin).toHaveBeenCalledWith(session, SessionLoginAttemptResult.ServerDown)
    // InvalidSlot aborts autojoin rather than trying the next slot.
    expect(loginSlots()).toEqual(['Alice'])

    const fetchesBefore = webhost.fetchSessionStatus.mock.calls.length
    webhost.fetchSessionStatus.mockResolvedValue(makeStatus({ port: 40000 }))
    await vi.advanceTimersByTimeAsync(1000)

    // The status cache (20s TTL) was invalidated, so the 1s retry re-fetched the
    // port instead of reusing the recycled one.
    expect(webhost.fetchSessionStatus.mock.calls.length).toBeGreaterThan(fetchesBefore)
    expect(client().login.mock.calls[1][0]).toBe('archipelago.gg:40000')
    expect(session.isSocketConnected).toBe(true)
  })

  it('keeps retrying an established session on InvalidSlot with backoff capped at 60s', async () => {
    const { session, eventHandler } = await buildSession()
    await session.start('Bob')
    expect(loginSlots()).toEqual(['Bob'])

    ap.loginImpl.mockRejectedValue(new FakeLoginError(['InvalidSlot']))
    await client().dropConnection()
    expect(eventHandler.socketDisconnected).toHaveBeenCalledWith(session, false, true)

    // Expected delays before attempts 1..10.
    const delays = [1, 2, 4, 8, 16, 32, 60, 60, 60, 60].map(s => s * 1000)
    for (const [i, delay] of delays.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(client().login).toHaveBeenCalledTimes(1 + i)
      await vi.advanceTimersByTimeAsync(1)
      expect(client().login).toHaveBeenCalledTimes(2 + i)
    }
    // Reconnects as the known vessel, never falls back to autojoin.
    expect(new Set(loginSlots())).toEqual(new Set(['Bob']))
    // Channel is told once, when the backoff first hits the cap (attempt 7).
    expect(eventHandler.reconnectFailed).toHaveBeenCalledTimes(1)
    // Each retry nudges the dormant room awake.
    expect(webhost.wakeRoom).toHaveBeenCalledTimes(10)

    // Room comes back: next retry succeeds and the loop ends.
    ap.loginImpl.mockResolvedValue(undefined)
    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(session.isSocketConnected).toBe(true)
    expect(eventHandler.socketConnected).toHaveBeenLastCalledWith(session, true, undefined)
    const calls = client().login.mock.calls.length
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(client().login).toHaveBeenCalledTimes(calls)
  })

  // KNOWN GAP: #scheduleReconnect reschedules on every non-Success result, so a
  // PasswordIncorrect during an automatic reconnect retries forever (every 60s
  // once capped). Only the cold-start entry point gates on ServerDown. Marked
  // it.fails so it flips red, and can be switched to it(), once the loop only
  // reschedules on ServerDown.
  it.fails('stops the reconnect loop on InvalidPassword during an automatic reconnect', async () => {
    const { session } = await buildSession()
    await session.start('Bob')

    ap.loginImpl.mockRejectedValue(new FakeLoginError(['InvalidPassword']))
    await client().dropConnection()
    await vi.advanceTimersByTimeAsync(1000)
    expect(client().login).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(client().login).toHaveBeenCalledTimes(2)
  })

  // KNOWN GAP (same root cause): room down at launch, then comes back with every
  // slot password-protected. The cold-start retry's autojoin returns
  // PasswordIncorrect, which the loop keeps retrying silently.
  it.fails('stops cold-start retries once the room is up but every slot needs a password', async () => {
    webhost.fetchSessionStatus.mockResolvedValue(null)
    const { session } = await buildSession()
    await session.start()

    webhost.fetchSessionStatus.mockResolvedValue(makeStatus())
    ap.loginImpl.mockRejectedValue(new FakeLoginError(['InvalidPassword']))
    await vi.advanceTimersByTimeAsync(1000)
    expect(client().login).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(client().login).toHaveBeenCalledTimes(3)
  })

  it('returns PasswordIncorrect (not ServerDown) for InvalidPassword on a direct connect', async () => {
    ap.loginImpl.mockRejectedValue(new FakeLoginError(['InvalidPassword']))
    const { session } = await buildSession()
    expect(await session.start('Bob', 'wrong')).toBe(SessionLoginAttemptResult.PasswordIncorrect)
  })

  it('returns ServerDown for InvalidSlot on a direct connect', async () => {
    ap.loginImpl.mockRejectedValue(new FakeLoginError(['InvalidSlot']))
    const { session } = await buildSession()
    expect(await session.start('Bob')).toBe(SessionLoginAttemptResult.ServerDown)
  })
})

describe('dispose() stops a pending reconnect (a47da67)', () => {
  it('a disposed session never retries', async () => {
    const { session } = await buildSession()
    await session.start('Bob')

    ap.loginImpl.mockRejectedValue(new Error('ECONNREFUSED'))
    await client().dropConnection()
    await session.dispose()

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(client().login).toHaveBeenCalledTimes(1)
    expect(webhost.wakeRoom).not.toHaveBeenCalled()
  })

  it('a disposed session stops a reconnect chain that is already retrying', async () => {
    const { session } = await buildSession()
    await session.start('Bob')

    ap.loginImpl.mockRejectedValue(new Error('ECONNREFUSED'))
    await client().dropConnection()
    await vi.advanceTimersByTimeAsync(1000 + 2000)
    expect(client().login).toHaveBeenCalledTimes(3)

    await session.dispose()
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(client().login).toHaveBeenCalledTimes(3)
  })
})
