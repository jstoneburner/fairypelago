import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ArchipelagoMessageType } from '../src/types/archipelago-types.js'
import { ALL_MESSAGE_TYPES, ap, items, makeStatus, webhost } from './helpers/fakes.js'
import { buildSession } from './helpers/session.js'

const PROG = 0b001
const USEFUL = 0b010
const TRAP = 0b100
const FILLER = 0

// Slots: 1 Alice, 2 Bob, 3 Cara
const ZERO = { 1: 0, 2: 0, 3: 0 }

type Received = Record<number, ReturnType<typeof items>>
const serve = (itemsReceived: Received, playerStatus = {}) =>
  webhost.fetchSessionStatus.mockResolvedValue(makeStatus({ itemsReceived, playerStatus }))

// PR #1: on (re)connect, diff the webhost tracker snapshot against the persisted
// progressCheckpoint; replay <=20 missed items individually, summarize >20, and
// apply the same whitelist / goaled-player filters as the live itemSent path.
describe('reconnect catch-up (PR #1)', () => {
  it('first connect with no checkpoint records a baseline and posts nothing', async () => {
    serve({ 1: items(5, 2), 2: items(3, 1) })
    const { session, eventHandler, sessionRepo } = await buildSession({ checkpoint: null })

    await session.start('Alice')

    expect(eventHandler.caughtUp).not.toHaveBeenCalled()
    expect(sessionRepo.state.checkpoint).toEqual({ 1: 5, 2: 3, 3: 0 })
  })

  it('replays only items past the checkpoint, individually, with names resolved', async () => {
    serve({ 1: items(5, 2), 2: items(1, 3, USEFUL, 50) })
    const { session, eventHandler, sessionRepo } = await buildSession({ checkpoint: { 1: 3, 2: 0, 3: 0 } })

    await session.start('Alice')

    expect(eventHandler.caughtUp).toHaveBeenCalledTimes(1)
    expect(eventHandler.caughtUp).toHaveBeenCalledWith(session, {
      mode: 'replay',
      items: [
        { receiver: 'Alice', item: { name: 'Item 3', location: 'Location 1003', sender: 'Bob', tiers: ['progression'], senderSlot: 2, locationId: 1003 } },
        { receiver: 'Alice', item: { name: 'Item 4', location: 'Location 1004', sender: 'Bob', tiers: ['progression'], senderSlot: 2, locationId: 1004 } },
        { receiver: 'Bob', item: { name: 'Item 50', location: 'Location 1050', sender: 'Cara', tiers: ['useful'], senderSlot: 3, locationId: 1050 } },
      ],
    })
    expect(sessionRepo.state.checkpoint).toEqual({ 1: 5, 2: 1, 3: 0 })
  })

  it('posts nothing when nothing was missed', async () => {
    serve({ 1: items(4, 2) })
    const { session, eventHandler } = await buildSession({ checkpoint: { 1: 4, 2: 0, 3: 0 } })
    await session.start('Alice')
    expect(eventHandler.caughtUp).not.toHaveBeenCalled()
  })

  it('replays exactly 20 missed items individually', async () => {
    serve({ 1: items(12, 2), 2: items(8, 1) })
    const { session, eventHandler } = await buildSession({ checkpoint: ZERO })

    await session.start('Alice')

    const result = eventHandler.caughtUp.mock.calls[0][1]
    expect(result.mode).toBe('replay')
    expect(result.mode === 'replay' && result.items).toHaveLength(20)
  })

  it('summarizes 21+ missed items by receiver', async () => {
    serve({ 1: items(15, 2), 2: items(6, 1) })
    const { session, eventHandler, sessionRepo } = await buildSession({ checkpoint: ZERO })

    await session.start('Alice')

    expect(eventHandler.caughtUp).toHaveBeenCalledWith(session, {
      mode: 'summary',
      totalItems: 21,
      byReceiver: [{ receiver: 'Alice', count: 15 }, { receiver: 'Bob', count: 6 }],
    })
    expect(sessionRepo.state.checkpoint).toEqual({ 1: 15, 2: 6, 3: 0 })
  })

  it('counts the threshold after filtering, not before', async () => {
    // 25 missed, but 10 are filler and filler is not whitelisted -> 15 -> replay.
    serve({ 1: [...items(15, 2, PROG), ...items(10, 2, FILLER, 100)] })
    const { session, eventHandler } = await buildSession({
      checkpoint: ZERO,
      options: { whitelistedMessageTypes: ALL_MESSAGE_TYPES.filter(t => t !== ArchipelagoMessageType.ItemSentFiller) },
    })

    await session.start('Alice')

    const result = eventHandler.caughtUp.mock.calls[0][1]
    expect(result.mode).toBe('replay')
    expect(result.mode === 'replay' && result.items).toHaveLength(15)
  })

  it('respects the whitelist for each item tier', async () => {
    serve({
      1: [
        { item: 1, location: 1, player: 2, flags: PROG },
        { item: 2, location: 2, player: 2, flags: USEFUL },
        { item: 3, location: 3, player: 2, flags: FILLER },
        { item: 4, location: 4, player: 2, flags: TRAP },
        { item: 5, location: 5, player: 2, flags: PROG | USEFUL },
      ],
    })
    const { session, eventHandler, sessionRepo } = await buildSession({
      checkpoint: ZERO,
      options: {
        whitelistedMessageTypes: [ArchipelagoMessageType.ItemSentProgression, ArchipelagoMessageType.ItemSentTrap],
      },
    })

    await session.start('Alice')

    const result = eventHandler.caughtUp.mock.calls[0][1]
    const names = result.mode === 'replay' ? result.items.map(i => i.item.name) : []
    // useful-only and filler are dropped; prog+useful counts as progression.
    expect(names).toEqual(['Item 1', 'Item 4', 'Item 5'])
    // Filtered items still advance the checkpoint so they never resurface.
    expect(sessionRepo.state.checkpoint).toEqual({ 1: 5, 2: 0, 3: 0 })
  })

  it('advances the checkpoint and posts nothing when every missed item is filtered', async () => {
    serve({ 1: items(4, 2, FILLER) })
    const { session, eventHandler, sessionRepo } = await buildSession({
      checkpoint: ZERO,
      options: { whitelistedMessageTypes: [ArchipelagoMessageType.ItemSentProgression] },
    })

    await session.start('Alice')

    expect(eventHandler.caughtUp).not.toHaveBeenCalled()
    expect(sessionRepo.state.checkpoint).toEqual({ 1: 4, 2: 0, 3: 0 })
  })

  it('skips every item received by a goaled player', async () => {
    serve({ 1: items(2, 2), 3: items(3, 1, PROG, 10) }, { 3: 'Goaled' })
    const { session, eventHandler, sessionRepo } = await buildSession({ checkpoint: ZERO, announcedGoals: [3] })

    await session.start('Alice')

    const result = eventHandler.caughtUp.mock.calls[0][1]
    expect(result.mode === 'replay' && result.items.map(i => i.receiver)).toEqual(['Alice', 'Alice'])
    expect(sessionRepo.state.checkpoint).toEqual({ 1: 2, 2: 0, 3: 3 })
  })

  it("skips a goaled sender's non-progression items but keeps their progression", async () => {
    serve({
      1: [
        { item: 1, location: 1, player: 3, flags: FILLER },
        { item: 2, location: 2, player: 3, flags: USEFUL },
        { item: 3, location: 3, player: 3, flags: TRAP },
        { item: 4, location: 4, player: 3, flags: PROG },
      ],
    }, { 3: 'Goaled' })
    const { session, eventHandler } = await buildSession({ checkpoint: ZERO, announcedGoals: [3] })

    await session.start('Alice')

    const result = eventHandler.caughtUp.mock.calls[0][1]
    expect(result.mode === 'replay' && result.items.map(i => i.item.name)).toEqual(['Item 4'])
  })

  it('posts catch-up after the reconnect message', async () => {
    serve({ 1: items(1, 2) })
    const { session, eventHandler } = await buildSession({ checkpoint: ZERO })
    await session.start('Alice')
    expect(eventHandler.socketConnected.mock.invocationCallOrder[0])
      .toBeLessThan(eventHandler.caughtUp.mock.invocationCallOrder[0])
  })

  describe('across an automatic reconnect', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it('replays only what was missed while offline, not items already seen live', async () => {
      serve({ 1: items(2, 2) })
      const { session, eventHandler, sessionRepo } = await buildSession({ checkpoint: null })
      await session.start('Alice')
      expect(sessionRepo.state.checkpoint).toEqual({ 1: 2, 2: 0, 3: 0 })
      const client = ap.clients[0]

      // One item arrives live and is broadcast through the normal path.
      const itemSent = client.messages.handlers.get('itemSent')![0]
      await itemSent('Bob sent Item 2 to Alice', {
        sender: { slot: 2 }, receiver: { slot: 1 }, progression: true, useful: false, filler: false, trap: false,
      })
      expect(eventHandler.itemSent).toHaveBeenCalledTimes(1)
      expect(sessionRepo.state.checkpoint).toEqual({ 1: 3, 2: 0, 3: 0 })

      // Bot drops; two more items land while it is offline.
      ap.loginImpl.mockRejectedValue(new Error('ECONNREFUSED'))
      await client.dropConnection()
      serve({ 1: items(5, 2) })
      await vi.advanceTimersByTimeAsync(1000)
      expect(eventHandler.caughtUp).not.toHaveBeenCalled()

      // Room is reachable again on the next retry.
      ap.loginImpl.mockResolvedValue(undefined)
      await vi.advanceTimersByTimeAsync(2000)

      expect(eventHandler.socketConnected).toHaveBeenLastCalledWith(session, true, undefined)
      expect(eventHandler.caughtUp).toHaveBeenCalledTimes(1)
      const result = eventHandler.caughtUp.mock.calls[0][1]
      expect(result.mode === 'replay' && result.items.map(i => i.item.name)).toEqual(['Item 3', 'Item 4'])
      expect(sessionRepo.state.checkpoint).toEqual({ 1: 5, 2: 0, 3: 0 })
    })
  })
})
