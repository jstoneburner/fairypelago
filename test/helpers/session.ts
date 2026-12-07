import { ArchipelagoSession } from '../../src/lib/archipelago-session.js'
import { SessionOptions } from '../../src/types/session-types.js'
import { ROOM, makeEventHandler, makeOptionsProvider, makeSessionRepo } from './fakes.js'

export async function buildSession (opts: {
  options?: Partial<SessionOptions>,
  checkpoint?: Record<number, number> | null,
  announcedGoals?: number[] | null,
} = {}) {
  const eventHandler = makeEventHandler()
  const optionsProvider = makeOptionsProvider(opts.options)
  const sessionRepo = makeSessionRepo({ checkpoint: opts.checkpoint, announcedGoals: opts.announcedGoals })
  const session = await ArchipelagoSession.makeSession(1, ROOM, { eventHandler, optionsProvider, sessionRepo })
  if (!session) throw new Error('makeSession returned null')
  return { session, eventHandler, optionsProvider, sessionRepo }
}
