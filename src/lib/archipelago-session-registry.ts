import * as DC from 'discord.js'

import { IGuildSettingsRepository, INotificationRequestsRepository, ISessionRepository } from '../db/interfaces.js'
import { ArchipelagoRoomData } from '../types/archipelago-types.js'
import { ArchipelagoSession } from './archipelago-session.js'
import { logger } from './util/logger.js'
import { IOptionsProvider } from './interfaces/options-provider.js'
import { EventToDiscordHandler } from './event-to-discord-handler.js'
import { EventToDiscordFormatter } from './event-to-discord-formatter.js'

export type SessionFactory = (
  sessionId: number,
  channel: DC.TextChannel | DC.ThreadChannel,
  roomData: ArchipelagoRoomData,
) => Promise<ArchipelagoSession | null>

export interface CreateSessionOptions {
  // Retire any live session for the same room instead of refusing (new-run --force).
  replaceExisting?: boolean
}

// Invariant: at most one live ArchipelagoSession per AP room. Two sessions on
// the same room each hold their own socket and each forward every event, which
// posts everything twice.
export class ArchipelagoSessionRegistry {
  #sessions = new Map<number, ArchipelagoSession>()
  #channelToId = new Map<DC.Snowflake, number>()
  #idToChannel = new Map<number, DC.Snowflake>()
  // Secondary map: chat channels also route to a session (for commands + AP forwarding)
  #chatChannelToId = new Map<DC.Snowflake, number>()
  // Room URLs with a createSession() in flight, to close the window between the
  // callers' "does this room already have a session?" check and registration.
  #pendingRoomUrls = new Set<string>()

  constructor (
    private sessionRepo: ISessionRepository,
    private settingsRepo: IGuildSettingsRepository,
    private notificationRequestsRepo: INotificationRequestsRepository,
    private optionsProvider: IOptionsProvider,
    sessionFactory?: SessionFactory,
  ) {
    this.#sessionFactory = sessionFactory ?? ((id, channel, roomData) => this.#createSessionInstance(id, channel, roomData))
  }

  #sessionFactory: SessionFactory

  async initFromDb (discordClient: DC.Client) {
    logger.info('Initializing session registry from database')
    const existingSessions = await this.sessionRepo.getSessions()
    // If the DB holds more than one active row for a room (from an older
    // new-run --force, or a race between two pasted links), starting all of them
    // would connect several sockets to one room. Keep the newest, expire the rest.
    const newestIdByUrl = new Map<string, number>()
    for (const session of existingSessions) {
      const prev = newestIdByUrl.get(session.roomData.url)
      if (prev === undefined || session.id > prev) newestIdByUrl.set(session.roomData.url, session.id)
    }
    for (const session of existingSessions) {
      if (newestIdByUrl.get(session.roomData.url) !== session.id) {
        logger.warn(
          'Skipping duplicate session for a room that already has a newer session; marking it expired',
          { sessionId: session.id, keptSessionId: newestIdByUrl.get(session.roomData.url), url: session.roomData.url },
        )
        await this.sessionRepo.setSessionExpired(session.id).catch((err) => {
          logger.warn('Failed to expire duplicate session', { sessionId: session.id, error: err })
        })
        continue
      }
      try {
        const channel = await discordClient.channels.fetch(session.channelId)
        if (!channel) {
          logger.warn(
            'Could not find channel for session, skipping',
            { channelId: session.channelId, sessionId: session.id },
          )
          continue
        }
        if (!(channel.type === DC.ChannelType.PublicThread || channel.type === DC.ChannelType.GuildText)) {
          logger.warn(
            'Found channel for session but wasn\'t guild text or public thread channel',
            { channelId: session.channelId, sessionId: session.id },
          )
          continue
        }

        const newSession = await this.#sessionFactory(session.id, channel, session.roomData)
        // TODO: What to do if this call fails?
        if (!newSession) continue
        this.#sessions.set(session.id, newSession)
        this.#channelToId.set(channel.id, session.id)
        this.#idToChannel.set(session.id, channel.id)
        if (session.chatChannelId) {
          this.#chatChannelToId.set(session.chatChannelId, session.id)
        }
        logger.info(
          'Initialized existing session from db in registry',
          { sessionId: session.id, roomData: session.roomData, channelId: channel.id, chatChannelId: session.chatChannelId },
        )
      } catch (err) {
        logger.error('Failed to initialize session into registry from db', { error: err })
      }
    }
  }

  getSessionByChannelId (channelId: DC.Snowflake): ArchipelagoSession | null {
    const id = this.#channelToId.get(channelId) ?? this.#chatChannelToId.get(channelId)
    if (!id) return null
    return this.#sessions.get(id) ?? null
  }

  getSession (sessionId: number): ArchipelagoSession | null {
    return this.#sessions.get(sessionId) ?? null
  }

  getAllSessions (): ArchipelagoSession[] {
    return [...this.#sessions.values()]
  }

  #findSessionIdByRoomUrl (roomUrl: string): number | null {
    for (const [sessionId, session] of this.#sessions.entries()) {
      if (session.roomData.url === roomUrl) return sessionId
    }
    return null
  }

  getChannelIdByRoomUrl (roomUrl: string): DC.Snowflake | null {
    const sessionId = this.#findSessionIdByRoomUrl(roomUrl)
    if (!sessionId) return null
    return this.#idToChannel.get(sessionId) ?? null
  }

  async createSession (
    channel: DC.TextChannel | DC.ThreadChannel,
    roomData: ArchipelagoRoomData,
    { replaceExisting = false }: CreateSessionOptions = {},
  ) {
    if (this.#pendingRoomUrls.has(roomData.url)) {
      logger.warn('Refusing to create session: another session for this room is being created', { url: roomData.url })
      return null
    }
    const existingId = this.#findSessionIdByRoomUrl(roomData.url)
    if (existingId !== null && !replaceExisting) {
      logger.warn('Refusing to create session: room already has a live session', { url: roomData.url, existingSessionId: existingId })
      return null
    }

    this.#pendingRoomUrls.add(roomData.url)
    try {
      if (existingId !== null) {
        logger.info('Replacing existing session for room', { url: roomData.url, oldSessionId: existingId })
        await this.#retireSession(existingId)
      }
      const sessionId = await this.sessionRepo.addSession(channel.guildId, channel.id, roomData)
      const newSession = await this.#sessionFactory(sessionId, channel, roomData)
      if (!newSession) return null
      this.#sessions.set(sessionId, newSession)
      this.#channelToId.set(channel.id, sessionId)
      this.#idToChannel.set(sessionId, channel.id)
      logger.info('Created new session in registry', { sessionId, roomData, channelId: channel.id })
      return newSession
    } finally {
      this.#pendingRoomUrls.delete(roomData.url)
    }
  }

  // Stop a live session and unregister it, keeping its DB row (marked expired)
  // so its channels stay listed in .sessions but it isn't revived on restart.
  async #retireSession (sessionId: number) {
    const session = this.#sessions.get(sessionId)
    if (session) await session.dispose()
    this.#unregister(sessionId)
    await this.sessionRepo.setSessionExpired(sessionId).catch((err) => {
      logger.warn('Failed to mark replaced session expired', { sessionId, error: err })
    })
  }

  #unregister (sessionId: number) {
    const channelId = this.#idToChannel.get(sessionId)
    this.#sessions.delete(sessionId)
    this.#idToChannel.delete(sessionId)
    if (channelId) this.#channelToId.delete(channelId)
    for (const [chatChannelId, id] of this.#chatChannelToId) {
      if (id === sessionId) this.#chatChannelToId.delete(chatChannelId)
    }
  }

  /* Create an ArchipelagoSession instance representing a new or existing session from the database */
  async #createSessionInstance (sessionId: number, channel: DC.TextChannel | DC.ThreadChannel, roomData: ArchipelagoRoomData) {
    const eventFormatter = new EventToDiscordFormatter(channel.guildId, this.settingsRepo)
    const eventHandler = new EventToDiscordHandler(sessionId, {
      discordChannel: channel,
      formatter: eventFormatter,
      sessionRepo: this.sessionRepo,
      notificationRequestsRepo: this.notificationRequestsRepo,
    })
    return await ArchipelagoSession.makeSession(sessionId, roomData, {
      eventHandler,
      optionsProvider: this.optionsProvider,
      sessionRepo: this.sessionRepo,
    })
  }

  linkChatChannel (sessionId: number, chatChannelId: DC.Snowflake): void {
    this.#chatChannelToId.set(chatChannelId, sessionId)
  }

  async moveSessionToChannel (sessionId: number, newChannel: DC.TextChannel | DC.ThreadChannel): Promise<boolean> {
    const session = this.#sessions.get(sessionId)
    const oldChannelId = this.#idToChannel.get(sessionId)
    if (!session || !oldChannelId) {
      logger.warn('Failed to find session when moving to new channel', { sessionId })
      return false
    }
    try {
      await this.sessionRepo.updateChannelId(sessionId, newChannel.id)
    } catch (err) {
      logger.warn('Failed to update channel ID in database', { sessionId, newChannelId: newChannel.id, error: err })
      return false
    }
    this.#channelToId.delete(oldChannelId)
    this.#channelToId.set(newChannel.id, sessionId)
    this.#idToChannel.set(sessionId, newChannel.id)
    session.changeDiscordChannel(newChannel)
    logger.info('Moved session to new channel', { sessionId, oldChannelId, newChannelId: newChannel.id })
    return true
  }

  async removeSession (sessionId: number) {
    const channelIdToRemove = this.#idToChannel.get(sessionId)
    const session = this.#sessions.get(sessionId)
    if (!session || !channelIdToRemove) {
      logger.warn('Failed to find session or channel id when removing session in registry', { sessionId })
      return
    }

    try {
      await this.sessionRepo.removeSessionById(sessionId)
    } catch (err) {
      logger.warn('Failed to remove session from db', { sessionId, channelId: channelIdToRemove, error: err })
      return
    }

    await session.dispose()
    this.#unregister(sessionId)
  }
}
