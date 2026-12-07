import { beforeEach, vi } from 'vitest'

import { resetFakes } from './helpers/fakes.js'

vi.mock('archipelago.js', async () => {
  const f = await import('./helpers/fakes.js')
  return { Client: f.FakeArchipelagoClient, LoginError: f.FakeLoginError }
})

vi.mock('../src/lib/archipelago-webhost-client.js', async () => {
  const f = await import('./helpers/fakes.js')
  return { ArchipelagoWebhostClient: f.FakeWebhostClient }
})

// The real logger writes rotating files under logs/; keep tests side-effect free.
vi.mock('../src/lib/util/logger.js', () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  return { logger: l, fileLogger: l, consoleLogger: l }
})

beforeEach(() => {
  resetFakes()
})
