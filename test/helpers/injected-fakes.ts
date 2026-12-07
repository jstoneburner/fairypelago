// Minimal in-memory stand-ins for the AP client, webhost client, repos and the
// Discord event handler, so session/registry logic can be tested offline.
import type { ArchipelagoSession, SessionDeps } from '../../src/lib/archipelago-session.js'
import type { ArchipelagoRoomData } from '../../src/types/archipelago-types.js'
import { ArchipelagoMessageType } from '../../src/types/archipelago-types.js'

type Handler = (...args: any[]) => any

export class FakeEmitter {
  handlers = new Map<string, Handler[]>()
  on (event: string, fn: Handler) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn])
    return this
  }

  async emit (event: string, ...args: any[]) {
    for (const fn of this.handlers.get(event) ?? []) await fn(...args)
  }
}

export class FakeApClient {
  name = ''
  // Called inside login() after the socket is "connected", to simulate live
  // events that arrive before the session's post-login catch-up runs.
  onLogin: (() => Promise<void>) | null = null
  logins = 0

  socket = Object.assign(new FakeEmitter(), {
    connected: false,
    disconnect: () => {
      if (!this.socket.connected) return
      this.socket.connected = false
      this.socket.emit('disconnected').catch(() => undefined)
    },
  })

  messages = Object.assign(new FakeEmitter(), { say: async (_: string) => {} })

  package = {
    fetchPackage: async () => ({}),
    lookupItemName: (_game: string, id: number) => `item${id}`,
    lookupLocationName: (_game: string, id: number) => `loc${id}`,
  }

  async login (_url: string, slotName: string) {
    this.logins++
    this.name = slotName
    this.socket.connected = true
    if (this.onLogin) await this.onLogin()
  }
}

export interface FakeNetworkItem { item: number, location: number, player: number, flags: number }

export const PLAYERS = [
  { slotId: 1, slotName: 'Alice', game: 'GameA' },
  { slotId: 2, slotName: 'Bob', game: 'GameB' },
]

export class FakeWebhost {
  // Per-receiver received items as the tracker reports them.
  itemsReceived: Record<number, FakeNetworkItem[]> = { 1: [], 2: [] }
  wakes = 0

  async fetchInitialSessionData () {
    return {
      trackerId: 'tracker',
      port: 38281,
      players: PLAYERS.map(p => ({ slotId: p.slotId, slotName: p.slotName, game: p.game, download: null, team: 0 })),
      games: PLAYERS.map(p => ({ slotId: p.slotId, totalLocations: 100 })),
    }
  }

  async fetchSessionStatus () {
    return {
      port: 38281,
      lastRoomActivity: new Date(),
      lastPlayerActivity: {},
      lastPlayerConnection: {},
      checksDone: {},
      itemsReceived: structuredClone(this.itemsReceived),
      aliases: {},
      playerStatus: { 1: 'Playing', 2: 'Playing' },
    }
  }

  async wakeRoom () { this.wakes++ }
}

export class FakeSessionRepo {
  checkpoints = new Map<number, Record<number, number>>()
  checkpointWrites: Record<number, number>[] = []
  goals = new Map<number, number[]>()
  expired = new Set<number>()
  rows: { id: number, guildId: string, channelId: string, chatChannelId: string | null, roomData: ArchipelagoRoomData, createdAt: Date, expiredAt: Date | null }[] = []
  nextId = 1

  async addSession (guildId: string, channelId: string, roomData: ArchipelagoRoomData) {
    const id = this.nextId++
    this.rows.push({ id, guildId, channelId, chatChannelId: null, roomData, createdAt: new Date(), expiredAt: null })
    return id
  }

  async removeSession () {}
  async removeSessionById (id: number) { this.rows = this.rows.filter(r => r.id !== id) }
  async getSessions () { return this.rows.filter(r => !this.expired.has(r.id)) }
  async setSessionExpired (id: number) { this.expired.add(id) }
  async findSession () { return null }
  async findSessionById (id: number) { return this.rows.find(r => r.id === id) ?? null }
  async updateChannelId () {}
  async setChatChannelId () {}
  async getProgressCheckpoint (id: number) {
    const c = this.checkpoints.get(id)
    return c ? { ...c } : null
  }

  async setProgressCheckpoint (id: number, c: Record<number, number>) {
    this.checkpoints.set(id, { ...c })
    this.checkpointWrites.push({ ...c })
  }

  async getAnnouncedGoals (id: number) { return this.goals.get(id) ?? null }
  async setAnnouncedGoals (id: number, g: number[]) { this.goals.set(id, [...g]) }
}

export function makeOptionsProvider () {
  return {
    async getOptionsBySessionId () {
      return {
        whitelistedMessageTypes: Object.values(ArchipelagoMessageType).filter((v): v is ArchipelagoMessageType => typeof v === 'number'),
        enablePlayerIcons: false,
        enableGameIcons: false,
        enableItemIcons: false,
        enableAutojoin: true,
        hideFoundHints: false,
      }
    },
  }
}

// Records every handler call as [methodName, args].
export function makeRecordingHandler () {
  const calls: [string, any[]][] = []
  const handler = new Proxy({}, {
    get (_t, prop) {
      if (prop === 'then') return undefined
      return async (...args: any[]) => { calls.push([String(prop), args]) }
    },
  })
  return { handler, calls }
}

// Shape archipelago.js's Item exposes to the itemSent listener.
export function liveItem (senderSlot: number, receiverSlot: number, locationId: number, itemId = locationId) {
  const name = (slot: number) => PLAYERS.find(p => p.slotId === slot)!.slotName
  return {
    name: `item${itemId}`,
    locationId,
    locationName: `loc${locationId}`,
    sender: { slot: senderSlot, name: name(senderSlot), alias: name(senderSlot) },
    receiver: { slot: receiverSlot, name: name(receiverSlot), alias: name(receiverSlot) },
    progression: true,
    useful: false,
    filler: false,
    trap: false,
  }
}

export function trackerItem (senderSlot: number, locationId: number, itemId = locationId): FakeNetworkItem {
  return { item: itemId, location: locationId, player: senderSlot, flags: 0b001 }
}

export const ROOM: ArchipelagoRoomData = {
  url: 'https://archipelago.gg/room/abc',
  domain: 'archipelago.gg',
  roomId: 'abc',
} as ArchipelagoRoomData

export type { ArchipelagoSession, SessionDeps }
