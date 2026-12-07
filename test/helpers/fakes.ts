// Test doubles for the Archipelago websocket client, the webhost HTTP API, and
// the Discord-facing event handler. Wired in via vi.mock() in test/setup.ts so
// production code under test talks to these instead of the network.
import { vi } from 'vitest'

import type { WebhostInitialSessionData, WebhostSessionStatus, WebhostPlayerStatus } from '../../src/lib/archipelago-webhost-client.js'
import type { IEventHandler } from '../../src/lib/interfaces/event-handler.js'
import type { IOptionsProvider } from '../../src/lib/interfaces/options-provider.js'
import type { ISessionRepository } from '../../src/db/interfaces.js'
import type { SessionOptions } from '../../src/types/session-types.js'
import { ArchipelagoMessageType } from '../../src/types/archipelago-types.js'

type Handler = (...args: any[]) => unknown

// ---------- archipelago.js ----------

export class FakeLoginError extends Error {
  constructor (public errors: string[]) {
    super(`Login refused: ${errors.join(', ')}`)
  }
}

export type LoginImpl = (client: FakeArchipelagoClient, url: string, slotName: string) => Promise<void>

export const ap = {
  clients: [] as FakeArchipelagoClient[],
  // Default: every login succeeds.
  loginImpl: vi.fn<LoginImpl>(async () => {}),
}

export class FakeArchipelagoClient {
  name = ''
  socket = {
    connected: false,
    handlers: new Map<string, Handler[]>(),
    on (event: string, fn: Handler) {
      const list = this.handlers.get(event) ?? []
      list.push(fn)
      this.handlers.set(event, list)
      return this
    },
    disconnect: vi.fn(),
  }

  messages = {
    handlers: new Map<string, Handler[]>(),
    on (event: string, fn: Handler) {
      const list = this.handlers.get(event) ?? []
      list.push(fn)
      this.handlers.set(event, list)
      return this
    },
    say: vi.fn(async () => {}),
  }

  package = {
    lookupItemName: (_game: string, id: number) => `Item ${id}`,
    lookupLocationName: (_game: string, id: number) => `Location ${id}`,
    fetchPackage: vi.fn(async () => ({})),
  }

  login = vi.fn(async (url: string, slotName: string) => {
    await ap.loginImpl(this, url, slotName)
    this.name = slotName
    this.socket.connected = true
  })

  constructor () {
    ap.clients.push(this)
  }

  /** Simulate the AP server dropping the websocket. */
  async dropConnection () {
    this.socket.connected = false
    for (const fn of this.socket.handlers.get('disconnected') ?? []) await fn()
  }
}

// ---------- webhost API ----------

export const webhost = {
  initialData: null as WebhostInitialSessionData | null,
  fetchInitialSessionData: vi.fn(async (_roomId: string) => webhost.initialData),
  fetchSessionStatus: vi.fn<(roomId: string) => Promise<WebhostSessionStatus | null>>(async () => null),
  wakeRoom: vi.fn(async (_roomId: string) => {}),
}

export class FakeWebhostClient {
  fetchInitialSessionData = webhost.fetchInitialSessionData
  fetchSessionStatus = webhost.fetchSessionStatus
  wakeRoom = webhost.wakeRoom
}

export const PLAYERS = [
  { slotId: 1, slotName: 'Alice', game: 'Game A' },
  { slotId: 2, slotName: 'Bob', game: 'Game B' },
  { slotId: 3, slotName: 'Cara', game: 'Game C' },
]

export function makeInitialData (): WebhostInitialSessionData {
  return {
    trackerId: 'tracker-1',
    port: 38281,
    players: PLAYERS.map(p => ({ ...p, team: 0, alias: null, download: null })),
    games: PLAYERS.map(p => ({ slotId: p.slotId, name: p.game, totalLocations: 100, dataPackage: { checksum: 'x', version: 1 } })),
  }
}

/** flags: 0b001 progression, 0b010 useful, 0b100 trap, 0 filler */
export interface FakeItem { item: number, location: number, player: number, flags: number }

export function makeStatus (opts: {
  port?: number,
  itemsReceived?: Record<number, FakeItem[]>,
  playerStatus?: Record<number, WebhostPlayerStatus>,
} = {}): WebhostSessionStatus {
  const itemsReceived: Record<number, FakeItem[]> = {}
  const playerStatus: Record<number, WebhostPlayerStatus> = {}
  for (const p of PLAYERS) {
    itemsReceived[p.slotId] = opts.itemsReceived?.[p.slotId] ?? []
    playerStatus[p.slotId] = opts.playerStatus?.[p.slotId] ?? 'Playing'
  }
  return {
    port: opts.port ?? 38281,
    lastRoomActivity: new Date(0),
    lastPlayerActivity: {},
    lastPlayerConnection: {},
    checksDone: {},
    itemsReceived: itemsReceived as WebhostSessionStatus['itemsReceived'],
    aliases: {},
    playerStatus,
  }
}

/** n items received by `receiver`, sent by `sender`, all with the given flags. */
export function items (n: number, sender: number, flags = 0b001, start = 0): FakeItem[] {
  return Array.from({ length: n }, (_, i) => ({ item: start + i, location: 1000 + start + i, player: sender, flags }))
}

// ---------- bot-side deps ----------

export function makeEventHandler () {
  return {
    changeDiscordChannel: vi.fn(),
    sessionIdle: vi.fn(async () => {}),
    sessionFailedAutojoin: vi.fn(async () => {}),
    socketDisconnected: vi.fn(async () => {}),
    socketConnected: vi.fn(async () => {}),
    caughtUp: vi.fn<IEventHandler['caughtUp']>(async () => {}),
    reconnectFailed: vi.fn(async () => {}),
    portChanged: vi.fn(async () => {}),
    botShutdown: vi.fn(async () => {}),
    adminCommand: vi.fn(async () => {}),
    chat: vi.fn(async () => {}),
    collected: vi.fn(async () => {}),
    connected: vi.fn(async () => {}),
    countdown: vi.fn(async () => {}),
    disconnected: vi.fn(async () => {}),
    goaled: vi.fn(async () => {}),
    allGoaled: vi.fn(async () => {}),
    itemCheated: vi.fn(async () => {}),
    itemHinted: vi.fn(async () => {}),
    itemSent: vi.fn(async () => {}),
    released: vi.fn(async () => {}),
    serverChat: vi.fn(async () => {}),
    tagsUpdated: vi.fn(async () => {}),
    tutorial: vi.fn(async () => {}),
    userCommand: vi.fn(async () => {}),
  } satisfies IEventHandler
}

export const ALL_MESSAGE_TYPES = Object.values(ArchipelagoMessageType)
  .filter((v): v is ArchipelagoMessageType => typeof v === 'number')

export function makeOptionsProvider (overrides: Partial<SessionOptions> = {}) {
  const options: SessionOptions = {
    whitelistedMessageTypes: ALL_MESSAGE_TYPES,
    enablePlayerIcons: false,
    enableGameIcons: false,
    enableItemIcons: false,
    enableAutojoin: true,
    hideFoundHints: false,
    ...overrides,
  }
  return {
    options,
    getOptionsBySessionId: vi.fn(async () => options),
    getOptionsByGuildId: vi.fn(async () => options),
    setOptionsBySessionId: vi.fn(async () => {}),
    setOptionsByGuildId: vi.fn(async () => {}),
  } satisfies IOptionsProvider & { options: SessionOptions }
}

export function makeSessionRepo (init: {
  checkpoint?: Record<number, number> | null,
  announcedGoals?: number[] | null,
} = {}) {
  const state = {
    checkpoint: init.checkpoint ?? null as Record<number, number> | null,
    announcedGoals: init.announcedGoals ?? null as number[] | null,
  }
  return {
    state,
    addSession: vi.fn(async () => 1),
    removeSession: vi.fn(async () => {}),
    removeSessionById: vi.fn(async () => {}),
    getSessions: vi.fn(async () => []),
    setSessionExpired: vi.fn(async () => {}),
    findSession: vi.fn(async () => null),
    findSessionById: vi.fn(async () => null),
    updateChannelId: vi.fn(async () => {}),
    setChatChannelId: vi.fn(async () => {}),
    getProgressCheckpoint: vi.fn(async () => state.checkpoint),
    setProgressCheckpoint: vi.fn(async (_id: number, cp: Record<number, number>) => { state.checkpoint = { ...cp } }),
    getAnnouncedGoals: vi.fn(async () => state.announcedGoals),
    setAnnouncedGoals: vi.fn(async (_id: number, ids: number[]) => { state.announcedGoals = [...ids] }),
  } satisfies ISessionRepository & { state: unknown }
}

export const ROOM = { url: 'https://archipelago.gg/room/abc', domain: 'archipelago.gg', roomId: 'abc' }

export function resetFakes () {
  ap.clients.length = 0
  ap.loginImpl.mockReset()
  ap.loginImpl.mockImplementation(async () => {})
  webhost.initialData = makeInitialData()
  webhost.fetchInitialSessionData.mockClear()
  webhost.fetchSessionStatus.mockReset()
  webhost.fetchSessionStatus.mockImplementation(async () => makeStatus())
  webhost.wakeRoom.mockClear()
}
