import { test } from 'vitest'
import assert from 'node:assert/strict'

import { ArchipelagoSession } from '../src/lib/archipelago-session.js'
import {
  FakeApClient, FakeSessionRepo, FakeWebhost, ROOM,
  liveItem, makeOptionsProvider, makeRecordingHandler, trackerItem,
} from './helpers/injected-fakes.js'

const SESSION_ID = 7

async function makeSession (repo: FakeSessionRepo, webhost: FakeWebhost) {
  const client = new FakeApClient()
  const { handler, calls } = makeRecordingHandler()
  const session = await ArchipelagoSession.makeSession(SESSION_ID, ROOM, {
    eventHandler: handler as any,
    optionsProvider: makeOptionsProvider(),
    sessionRepo: repo as any,
    createClient: () => client as any,
    webhostClient: webhost as any,
  })
  assert.ok(session)
  return { session, client, calls }
}

const sendItem = (client: FakeApClient, item: ReturnType<typeof liveItem>) =>
  client.messages.emit('itemSent', `${item.sender.name} sent ${item.name}`, item)

const posted = (calls: [string, any[]][]) => calls.filter(([m]) => m === 'itemSent').map(([, a]) => a[2].locationId)
const caughtUp = (calls: [string, any[]][]) => calls.filter(([m]) => m === 'caughtUp').map(([, a]) => a[1])
const replayed = (calls: [string, any[]][]) =>
  caughtUp(calls).flatMap(r => r.mode === 'replay' ? r.items.map((i: any) => i.item.locationId) : [])

test('catch-up replays items sent while offline', async () => {
  const repo = new FakeSessionRepo()
  const webhost = new FakeWebhost()
  webhost.itemsReceived = { 1: [trackerItem(2, 10)], 2: [] }
  repo.checkpoints.set(SESSION_ID, { 1: 1, 2: 0 })
  webhost.itemsReceived[1].push(trackerItem(2, 11))
  webhost.itemsReceived[2].push(trackerItem(1, 12))

  const { session, calls } = await makeSession(repo, webhost)
  await session.start('Alice')

  assert.deepEqual(replayed(calls).sort(), [11, 12])
  assert.deepEqual(repo.checkpoints.get(SESSION_ID), { 1: 2, 2: 1 })
})

test('an item posted live during login is not replayed by catch-up', async () => {
  const repo = new FakeSessionRepo()
  const webhost = new FakeWebhost()
  repo.checkpoints.set(SESSION_ID, { 1: 0, 2: 0 })
  const { session, client, calls } = await makeSession(repo, webhost)

  // Item lands live right after the socket opens; the tracker already has it
  // by the time catch-up fetches it.
  client.onLogin = async () => {
    webhost.itemsReceived[1].push(trackerItem(2, 20))
    await sendItem(client, liveItem(2, 1, 20))
  }
  await session.start('Alice')

  assert.deepEqual(posted(calls), [20])
  assert.deepEqual(replayed(calls), [], 'live item must not also be replayed')
  assert.deepEqual(repo.checkpoints.get(SESSION_ID), { 1: 1, 2: 0 })
})

test('a stale tracker does not roll the checkpoint back and re-post live items later', async () => {
  const repo = new FakeSessionRepo()
  const webhost = new FakeWebhost()
  repo.checkpoints.set(SESSION_ID, { 1: 0, 2: 0 })
  const { session, client, calls } = await makeSession(repo, webhost)

  // Live items arrive during login, but the webhost tracker is cached and
  // doesn't show them yet.
  client.onLogin = async () => {
    await sendItem(client, liveItem(2, 1, 30))
    await sendItem(client, liveItem(2, 1, 31))
  }
  await session.start('Alice')
  assert.deepEqual(posted(calls), [30, 31])
  assert.equal(repo.checkpoints.get(SESSION_ID)![1], 2, 'checkpoint must keep live counts, not the stale tracker count')

  // Reconnect later: the tracker has caught up and shows both items.
  client.onLogin = null
  webhost.itemsReceived[1].push(trackerItem(2, 30), trackerItem(2, 31))
  client.socket.disconnect()
  await session.start('Alice')

  assert.deepEqual(replayed(calls), [], 'items already posted live must not be replayed')
})

test('a live item before catch-up after a restart does not clobber the persisted checkpoint', async () => {
  const repo = new FakeSessionRepo()
  const webhost = new FakeWebhost()
  // 5 items already announced for Alice, 3 for Bob, before the restart.
  webhost.itemsReceived = {
    1: [10, 11, 12, 13, 14].map(l => trackerItem(2, l)),
    2: [40, 41, 42].map(l => trackerItem(1, l)),
  }
  repo.checkpoints.set(SESSION_ID, { 1: 5, 2: 3 })
  const { session, client, calls } = await makeSession(repo, webhost)

  // A live item for Alice arrives before catch-up runs.
  client.onLogin = async () => {
    webhost.itemsReceived[1].push(trackerItem(2, 15))
    await sendItem(client, liveItem(2, 1, 15))
  }
  await session.start('Alice')

  // Previously this live item persisted { 1: 1 } over the real checkpoint and
  // catch-up then replayed the room's whole history.
  for (const write of repo.checkpointWrites) {
    assert.ok((write[1] ?? 0) >= 5 && (write[2] ?? 0) >= 3, `checkpoint regressed: ${JSON.stringify(write)}`)
  }
  assert.deepEqual(caughtUp(calls), [], 'nothing was missed')
  assert.deepEqual(repo.checkpoints.get(SESSION_ID), { 1: 6, 2: 3 })
})

test('first connect establishes a baseline without replaying history', async () => {
  const repo = new FakeSessionRepo()
  const webhost = new FakeWebhost()
  webhost.itemsReceived = { 1: [trackerItem(2, 10), trackerItem(2, 11)], 2: [] }
  const { session, calls } = await makeSession(repo, webhost)
  await session.start('Alice')

  assert.deepEqual(caughtUp(calls), [])
  assert.deepEqual(repo.checkpoints.get(SESSION_ID), { 1: 2, 2: 0 })
})

test('dispose closes the socket and stops forwarding events', async () => {
  const repo = new FakeSessionRepo()
  const webhost = new FakeWebhost()
  const { session, client, calls } = await makeSession(repo, webhost)
  await session.start('Alice')
  assert.equal(client.socket.connected, true)

  await session.dispose()
  assert.equal(client.socket.connected, false, 'socket must be closed on dispose')
  // Let the fire-and-forget disconnected handler run.
  await new Promise(resolve => setImmediate(resolve))

  await sendItem(client, liveItem(2, 1, 50))
  await client.messages.emit('chat', 'hello', { name: 'Alice', alias: 'Alice' })

  const methods = calls.map(([m]) => m)
  assert.ok(!methods.includes('itemSent'))
  assert.ok(!methods.includes('chat'))
  assert.ok(!methods.includes('socketDisconnected'), 'a disposed session must not announce a disconnect or reconnect')
  assert.equal(client.logins, 1)
})
