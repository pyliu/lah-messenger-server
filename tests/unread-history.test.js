const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Database = require('better-sqlite3')
const RequestHandler = require('../request-handler.js')
const MessageDB = require('../message-db.js')
const MessageWatcher = require('../message-watcher.js')

function setupChannel (t, senders, channel = 'announcement_test_unread') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lah-unread-'))
  const filepath = path.join(dir, 'message.db')
  const db = new Database(filepath)
  const connections = [db]
  const openAttempts = []
  t.after(() => {
    for (const connection of connections) {
      if (connection.open) connection.close()
    }
    fs.unlinkSync(filepath)
    fs.rmdirSync(dir)
  })
  if (senders !== null) {
    db.exec(`
    CREATE TABLE message (
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, content TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 3, create_datetime TEXT NOT NULL,
      expire_datetime TEXT, sender TEXT NOT NULL, from_ip TEXT, flag INTEGER NOT NULL DEFAULT 0
    )
  `)
    const insert = db.prepare('INSERT INTO message (sender, title, content, create_datetime, flag) VALUES (?, ?, ?, ?, 1)')
    senders.forEach((sender, index) => insert.run(sender, `title-${index + 1}`, `message-${index + 1}`, '2026-12-23 10:00:00'))
  }
  db.close()

  // Keep the production query and serialization paths while redirecting each connection to an isolated database.
  const dbDir = path.resolve(__dirname, '../db')
  const existsSync = fs.existsSync
  t.mock.method(fs, 'existsSync', filepath => filepath === dbDir || existsSync(filepath))
  t.mock.method(MessageDB.prototype, 'open', function () {
    openAttempts.push(this.channel)
    assert.equal(this.channel, channel)
    this.db = new Database(filepath)
    connections.push(this.db)
  })

  const sent = []
  const client = {
    user: { userid: 'TEST_READER' },
    readyState: 1,
    send: raw => sent.push(JSON.parse(raw))
  }
  const wss = { clients: new Set([client]) }
  const watcher = Object.create(MessageWatcher.prototype)
  for (const key of ['wss', 'stickyChannels', 'lastBroadcastIdMap']) {
    const descriptor = Object.getOwnPropertyDescriptor(MessageWatcher, key)
    t.after(() => {
      if (descriptor) {
        Object.defineProperty(MessageWatcher, key, descriptor)
      } else {
        delete MessageWatcher[key]
      }
    })
  }
  MessageWatcher.wss = wss
  MessageWatcher.stickyChannels = []
  MessageWatcher.lastBroadcastIdMap = {}
  RequestHandler._instance = null
  const handler = new RequestHandler(wss, watcher)
  t.after(() => { RequestHandler._instance = null })

  function command (command, payload) {
    sent.length = 0
    assert.equal(handler.handle(client, JSON.stringify({
      type: 'command', channel: 'system', message: JSON.stringify({ command, channel, ...payload })
    })), true)
    return sent
  }
  return { channel, client, command, connections, handler, openAttempts, sent }
}

function assertFailedUnread (ack, channel, requestId) {
  assert.equal(ack.type, 'ack')
  assert.equal(ack.id, '-5')
  assert.equal(ack.channel, 'system')
  assert.equal(ack.message.command, 'unread')
  assert.equal(ack.message.success, false)
  const { payload } = ack.message
  assert.equal(payload.channel, channel)
  assert.equal(payload.unread, 0)
  assert.equal(Object.hasOwn(payload, 'latestId'), false)
  assert.equal(Object.hasOwn(payload, 'requestId'), requestId !== undefined)
  assert.equal(payload.requestId, requestId)
}

test('unread ACK reports zero unread and latestId for an empty channel', t => {
  const { channel, command } = setupChannel(t, [])
  const db = new MessageDB(channel)
  assert.deepEqual(db.getUnreadMessageSummary(0), { unread: 0, latestId: 0, ok: true })
  assert.equal(db.db.open, true)
  db.close()
  const [ack] = command('unread', {})
  assert.equal(ack.type, 'ack')
  assert.equal(ack.id, '-5')
  assert.equal(ack.channel, 'system')
  assert.deepEqual(ack.message, {
    command: 'unread', payload: { command: 'unread', channel, unread: 0, latestId: 0 },
    success: true, message: `${channel} 共 0 筆未讀訊息`
  })
})

test('unread ACK reports zero latestId for a system-only channel', t => {
  const { channel, command } = setupChannel(t, ['system', 'system'])
  const [ack] = command('unread', { last: 1 })
  assert.equal(ack.message.success, true)
  assert.equal(ack.message.payload.unread, 0)
  assert.equal(ack.message.payload.latestId, 0)
  const db = new MessageDB(channel)
  assert.deepEqual(db.getUnreadMessageSummary(1), { unread: 0, latestId: 0, ok: true })
  db.close()
})

test('unread counts from last and latestId excludes newer system rows', t => {
  const { channel, command } = setupChannel(t, ['TEST_AUTHOR', 'system', 'TEST_AUTHOR', 'system'])
  for (const [last, unread] of [[0, 2], [1, 1], [3, 0]]) {
    const db = new MessageDB(channel)
    assert.equal(db.getUnreadMessageCount(last), unread)
    db.close()
    const [ack] = command('unread', { last, legacyField: 'kept', unread: 99, latestId: 99 })
    assert.equal(ack.message.success, true)
    assert.equal(ack.message.payload.unread, unread)
    assert.equal(ack.message.payload.latestId, 3)
    assert.equal(ack.message.payload.last, last)
    assert.equal(ack.message.payload.legacyField, 'kept')
  }
})

test('unread echoes requestId with its original value and omits null or missing values', t => {
  const { command } = setupChannel(t, [])
  for (const requestId of ['request-17', 0, false, '']) {
    const [ack] = command('unread', { requestId })
    assert.equal(ack.message.payload.requestId, requestId)
  }
  for (const payload of [{}, { requestId: null }, { requestId: undefined }]) {
    const [ack] = command('unread', payload)
    assert.equal(Object.hasOwn(ack.message.payload, 'requestId'), false)
  }
})

for (const channel of ['announcement_test_unread', 'TEST_READER']) {
  test(`latest marks ${channel} history without prepending and preserves ascending order`, t => {
    const { command } = setupChannel(t, ['TEST_AUTHOR', 'system', 'TEST_AUTHOR', 'system'], channel)
    const latest = command('latest', { count: 2 })
    assert.deepEqual(latest.map(message => message.id), [1, 3])
    latest.forEach((message, index) => {
      assert.equal(message.type, 'remote')
      assert.equal(message.channel, channel)
      assert.equal(message.prepend, false)
      assert.deepEqual(message.attachments, [])
      const id = [1, 3][index]
      if (channel.startsWith('announcement')) {
        assert.equal(message.message.content, `message-${id}`)
        assert.equal(message.message.title, `title-${id}`)
      } else {
        assert.equal(message.message, `<p>message-${id}</p>`)
        assert.equal(message.sender, 'TEST_AUTHOR')
        assert.equal(message.flag, 1)
        assert.equal(message.remove, `title-${id}`)
      }
      assert.equal(message.history, true)
    })
  })
}

test('previous still prepends and a live message does not contain history', t => {
  const { channel, client, command, handler, sent } = setupChannel(t, ['TEST_AUTHOR'], 'TEST_READER')
  const [previous, ack] = command('previous', { headId: 2, count: 1 })
  assert.equal(previous.type, 'remote')
  assert.equal(previous.prepend, true)
  assert.equal(ack.id, '-4')

  sent.length = 0
  assert.equal(handler.handle(client, JSON.stringify({
    type: 'mine', channel, sender: 'TEST_AUTHOR', message: 'live message'
  })), true)
  const [live] = sent
  assert.equal(live.type, 'remote')
  assert.equal(live.message, '<p>live message</p>')
  assert.equal(live.prepend, false)
  assert.equal(Object.hasOwn(live, 'history'), false)
})

test('summary treats illegal cursors as zero and accepts decimal safe integers', t => {
  const { channel } = setupChannel(t, ['TEST_AUTHOR', 'system', 'TEST_AUTHOR'])
  const db = new MessageDB(channel)
  for (const cursor of [-1, 1.5, Infinity, NaN, true, {}, null, undefined, 'abc', '1tail', '1e0', '0x1', '1.0', '9007199254740992', Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(db.getUnreadMessageSummary(cursor), { unread: 2, latestId: 3, ok: true }, String(cursor))
  }
  assert.deepEqual(db.getUnreadMessageSummary(' 001 '), { unread: 1, latestId: 3, ok: true })
  assert.deepEqual(db.getUnreadMessageSummary(String(Number.MAX_SAFE_INTEGER)), { unread: 0, latestId: 3, ok: true })
  db.close()
})

test('unread preserves the original cursor in ACK but rejects trailing junk and overflow', t => {
  const { command } = setupChannel(t, ['TEST_AUTHOR', 'system', 'TEST_AUTHOR'])
  for (const last of ['1tail', '9007199254740992']) {
    const [ack] = command('unread', { last })
    assert.equal(ack.message.payload.last, last)
    assert.equal(ack.message.payload.unread, 2)
  }
})

test('unread and latest release successful connections and close is idempotent', t => {
  const { channel, command, connections } = setupChannel(t, ['TEST_AUTHOR'])
  command('unread', {})
  assert.equal(connections.at(-1).open, false)
  command('latest', {})
  assert.equal(connections.at(-1).open, false)
  const db = new MessageDB(channel)
  db.close()
  assert.equal(db.db, null)
  assert.doesNotThrow(() => db.close())
})

test('summary returns safe zeros if its table or result fields are absent', t => {
  const { channel } = setupChannel(t, null)
  const db = new MessageDB(channel)
  assert.deepEqual(db.getUnreadMessageSummary(1), { unread: 0, latestId: 0, ok: false })
  assert.equal(db.getUnreadMessageCount(1), 0)
  assert.equal(db.db.open, true)
  t.mock.method(db.db, 'prepare', () => ({ get: () => ({ unread: 1 }) }))
  assert.deepEqual(db.getUnreadMessageSummary(1), { unread: 0, latestId: 0, ok: false })
  assert.equal(db.getUnreadMessageCount(1), 0)
  assert.equal(db.db.open, true)
  db.close()
})

test('a missing SQLite table preserves empty wire results and closes both connections', t => {
  const { channel, command, connections } = setupChannel(t, null)
  const [ack] = command('unread', { requestId: false, unread: 99, latestId: 99 })
  assertFailedUnread(ack, channel, false)
  assert.equal(connections.at(-1).open, false)
  assert.deepEqual(command('latest', {}), [])
  assert.equal(connections.at(-1).open, false)
})

test('unread and latest handle database construction failures', t => {
  const { channel, command, connections } = setupChannel(t, [])
  t.mock.method(MessageDB.prototype, 'open', () => { throw new Error('open failed') })
  const [ack] = command('unread', { requestId: 0 })
  assertFailedUnread(ack, channel, 0)
  assert.deepEqual(command('latest', {}), [])
  assert.equal(connections.length, 1)
})

test('unread and latest handle query or field exceptions and release connections', t => {
  const { channel, command, connections } = setupChannel(t, ['TEST_AUTHOR'], 'TEST_READER')
  t.mock.method(MessageDB.prototype, 'getUnreadMessageSummary', () => { throw new Error('query failed') })
  const [ack] = command('unread', { requestId: null })
  assertFailedUnread(ack, channel)
  assert.equal(connections.at(-1).open, false)
  t.mock.method(MessageDB.prototype, 'getLatestMessagesByCount', () => [{ id: 1 }])
  assert.deepEqual(command('latest', {}), [])
  assert.equal(connections.at(-1).open, false)
})

test('unread rejects a successful query if closing its connection throws', t => {
  const { channel, command, connections } = setupChannel(t, ['TEST_AUTHOR'])
  const close = MessageDB.prototype.close
  const mockClose = t.mock.method(MessageDB.prototype, 'close', function () {
    close.call(this)
    throw new Error('close failed')
  })
  const [ack] = command('unread', { requestId: 'close-1', unread: 99, latestId: 99 })
  assertFailedUnread(ack, channel, 'close-1')
  assert.equal(mockClose.mock.callCount(), 1)
  assert.equal(connections.at(-1).open, false)
})

test('missing and blank channel commands never open a database', t => {
  const { command, openAttempts } = setupChannel(t, [])
  for (const channel of [undefined, null, '', '  \t ']) {
    const [ack] = command('unread', { channel, requestId: '', unread: 99, latestId: 99 })
    assertFailedUnread(ack, channel ?? null, '')
    assert.deepEqual(command('latest', { channel }), [])
  }
  assert.deepEqual(openAttempts, [])
})

for (const senders of [[], ['system', 'system']]) {
  test(`latest emits no remote for a channel with ${senders.length} system rows and no user messages`, t => {
    const { command, connections } = setupChannel(t, senders)
    assert.deepEqual(command('latest', {}), [])
    assert.equal(connections.at(-1).open, false)
  })
}

test('latest applies its limit before ordering the most recent user rows ascending', t => {
  const { command } = setupChannel(t, ['TEST_AUTHOR', 'TEST_AUTHOR', 'system', 'TEST_AUTHOR', 'TEST_AUTHOR', 'system'])
  assert.deepEqual(command('latest', { count: 2 }).map(message => message.id), [4, 5])
})
