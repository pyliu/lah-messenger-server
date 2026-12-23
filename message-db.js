const fs = require('fs')
const path = require('path')
const Database = require('better-sqlite3')
const utils = require(path.join(__dirname, 'utils.js'))

const isDev = process.env.NODE_ENV !== 'production'

class MessageDB {
  constructor (channel) {
    this.channel = String(channel)
    this.retry = 0

    this.dbDir = path.join(__dirname, 'db')
    if (!fs.existsSync(this.dbDir)) {
      fs.mkdirSync(this.dbDir)
    }
    this.filepath = path.join(this.dbDir, this.channel) + '.db'
    this.open()
  }

  open () {
    this.copyEmptyMessageTable()
    // this.createMessageTable()
    this.db = new Database(this.filepath, { verbose: isDev ? console.log : null })
  }

  close () {
    if (this.db) {
      this.db.close()
      this.db = null
    }
    this.watcher && this.watcher.close()
  }

  copyEmptyMessageTable () {
    try {
      if (!fs.existsSync(this.filepath)) {
        const samplePath = path.join(__dirname, 'dimension', 'message') + '.db'
        fs.copyFileSync(samplePath, this.filepath)
      }
    } catch (e) {
      console.warn('拷貝預設的訊息資料庫失敗，嘗試動態生成 ... ')
      this.createMessageTable()
    }
  }

  createMessageTable () {
    if (!fs.existsSync(this.filepath)) {
      const db = new Database(this.filepath, { verbose: isDev ? console.log : null })
      try {
        db.prepare(`
        CREATE TABLE IF NOT EXISTS "message" (
          "id" INTEGER,
          "title" TEXT,
          "content" TEXT NOT NULL,
          "priority" INTEGER NOT NULL DEFAULT 3,
          "create_datetime" TEXT NOT NULL,
          "expire_datetime" TEXT,
          "sender" TEXT NOT NULL,
          "from_ip" TEXT,
          "flag" INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY("id" AUTOINCREMENT)
        )
        `).run()
      } finally {
        db.close()
      }
    }
  }

  timestamp (date = 'full') {
    const now = new Date()
    const full = now.getFullYear() + '-' +
      ('0' + (now.getMonth() + 1)).slice(-2) + '-' +
      ('0' + now.getDate()).slice(-2) + ' ' +
      ('0' + now.getHours()).slice(-2) + ':' +
      ('0' + now.getMinutes()).slice(-2) + ':' +
      ('0' + now.getSeconds()).slice(-2)
    if (date === 'full') {
      // e.g. 2021-03-14 16:03:00
      return full
    } else if (date === 'date') {
      return full.split(' ')[0]
    } else {
      // e.g. 16:03:00
      return full.split(' ')[1]
    }
  }

  insertMessage (params, retry = 0) {
    try {
      const prepared = this.db.prepare(`
        INSERT INTO message(title, content, priority, create_datetime, expire_datetime, sender, from_ip, flag)
        VALUES ($title, $content, $priority, $create_datetime, $expire_datetime, $sender, $from_ip, $flag)
      `)
      const insertion = this.db.transaction((obj) => {
        return prepared.run(obj)
      })
      const info = insertion.deferred({
        ...{
          title: '',
          content: '',
          priority: 3,
          create_datetime: this.timestamp(),
          expire_datetime: '',
          sender: process.env.WEBSOCKET_ROBOT_NAME,
          from_ip: '',
          flag: 0
        },
        ...params
      })
      // info: { changes: 1, lastInsertRowid: xx }
      isDev && console.log(`新增 ${this.channel} 訊息成功`, info)
      return info
    } catch (e) {
      if (retry < 3) {
        const delay = parseInt(Math.random() * 1000)
        isDev && console.warn(`新增訊息失敗，${delay} ms 後重試 (${retry + 1})`)
        setTimeout(this.insertMessage.bind(this, params, retry + 1), delay)
      } else {
        console.error(`新增 ${this.channel} 訊息失敗`, e)
      }
    }
  }

  updateMessage (params, retry = 0) {
    try {
      const prepared = this.db.prepare(`
        UPDATE message SET title = $title, content = $content, priority = $priority
        WHERE id = $id
      `)
      const update = this.db.transaction((obj) => {
        return prepared.run(obj)
      })
      const info = update.deferred({
        ...{
          id: '',
          title: '',
          content: '',
          priority: 3
          // create_datetime: this.timestamp(),
          // expire_datetime: '',
          // sender: process.env.WEBSOCKET_ROBOT_NAME,
          // from_ip: '',
          // flag: 0
        },
        ...params
      })
      // info: { changes: 1, lastInsertRowid: xx }
      isDev && console.log(`更新 ${this.channel} 訊息成功`, info)
      return info
    } catch (e) {
      if (retry < 3) {
        const delay = parseInt(Math.random() * 1000)
        isDev && console.warn(`更新訊息失敗，${delay} ms 後重試 (${retry + 1})`)
        setTimeout(this.updateMessage.bind(this, params, retry + 1), delay)
      } else {
        console.error(`更新 ${this.channel} 訊息失敗`, e)
      }
    }
  }

  removeMesaage (id) {
    try {
      const prepared = this.db.prepare('DELETE FROM message WHERE id = $id')
      const deletion = this.db.transaction((id) => {
        return prepared.run({ id })
      })
      const result = deletion.deferred(id)
      // info: { changes: 1, lastInsertRowid: 0 }
      isDev && console.log(`移除 ${this.channel} 訊息 ${id} 成功`, result)
      return result
    } catch (e) {
      console.error(`移除 ${this.channel} 訊息 ${id} 失敗`, e)
    }
    return false
  }

  bumpMessage (id) {
    try {
      const targetId = parseInt(id) || 0
      const orig = this.getMessageById(targetId)
      if (!orig) {
        return { ok: false, reason: 'not_found' }
      }
      const latest = this.getLatestMessage()
      if (latest && Number(latest.id) === Number(orig.id)) {
        return { ok: false, reason: 'already_latest' }
      }
      const insertStmt = this.db.prepare(`
        INSERT INTO message(title, content, priority, create_datetime, expire_datetime, sender, from_ip, flag)
        VALUES ($title, $content, $priority, $create_datetime, $expire_datetime, $sender, $from_ip, $flag)
      `)
      const deleteStmt = this.db.prepare('DELETE FROM message WHERE id = ?')
      const selectStmt = this.db.prepare('SELECT * FROM message WHERE id = ?')
      const tx = this.db.transaction((row) => {
        const info = insertStmt.run({
          title: row.title ?? '',
          content: row.content ?? '',
          priority: row.priority ?? 3,
          create_datetime: row.create_datetime,
          expire_datetime: row.expire_datetime ?? '',
          sender: row.sender,
          from_ip: row.from_ip ?? '',
          flag: row.flag ?? 0
        })
        deleteStmt.run(row.id)
        const newId = Number(info.lastInsertRowid)
        const newRow = selectStmt.get(newId)
        return { oldId: row.id, newId, row: newRow }
      })
      const res = tx(orig)
      isDev && console.log(`頂起 ${this.channel} 訊息 #${res.oldId} -> #${res.newId} 成功`)
      return { ok: true, oldId: res.oldId, newId: res.newId, orig, row: res.row }
    } catch (e) {
      console.error(`頂起 ${this.channel} 訊息 ${id} 失敗`, e)
      return { ok: false, reason: 'db_error', error: e.message }
    }
  }

  restoreMessage (orig, newId = 0) {
    try {
      if (!orig || !orig.id) {
        return false
      }
      const deleteStmt = this.db.prepare('DELETE FROM message WHERE id = ?')
      const restoreStmt = this.db.prepare(`
        INSERT INTO message(id, title, content, priority, create_datetime, expire_datetime, sender, from_ip, flag)
        VALUES ($id, $title, $content, $priority, $create_datetime, $expire_datetime, $sender, $from_ip, $flag)
      `)
      const tx = this.db.transaction(() => {
        if (newId > 0) {
          deleteStmt.run(newId)
        }
        restoreStmt.run({
          id: orig.id,
          title: orig.title ?? '',
          content: orig.content ?? '',
          priority: orig.priority ?? 3,
          create_datetime: orig.create_datetime,
          expire_datetime: orig.expire_datetime ?? '',
          sender: orig.sender,
          from_ip: orig.from_ip ?? '',
          flag: orig.flag ?? 0
        })
      })
      tx()
      return true
    } catch (e) {
      console.error(`回滾 ${this.channel} 訊息 #${orig?.id} 失敗`, e)
      return false
    }
  }

  setMessageRead (id, currentFlag) {
    try {
      // current flag definition is 1 => private message, 2 => message read
      if ((currentFlag & 2) === 2) {
        isDev && console.log(`✔️ ${this.channel} #${id} 訊息已為已讀讀，略過不處理。`)
        return true
      }
      const updateFlag = currentFlag + 2
      const prepared = this.db.prepare('UPDATE message SET flag = $flag WHERE id = $id')
      const update = this.db.transaction((obj) => {
        return prepared.run(obj)
      })
      const result = update.deferred({ id, flag: updateFlag })
      // info: { changes: 1, lastInsertRowid: 0 }
      isDev && console.log(`🌟 將 ${this.channel} #${id} 訊息 設為已讀成功`, result)
      return result
    } catch (e) {
      console.error(`❌ 將 ${this.channel} #${id} 訊息 設為已讀失敗`, e)
    }
    return false
  }

  isMessageRead (id) {
    try {
      const message = this.db.prepare('SELECT * FROM message WHERE id = ? ORDER BY id DESC').get(id)
      return (parseInt(message?.flag) & 2) === 2
    } catch (e) {
      console.error(`❌ 讀取 ${this.channel} #${id} 訊息 已讀屬性(flag)失敗`, e)
    }
    return false
  }

  getLatestMessage () {
    return this.db.prepare('SELECT * FROM message ORDER BY id DESC').get()
  }

  getLatestMessagesByCount (count) {
    return this.db.prepare('SELECT * FROM (SELECT * FROM message WHERE sender <> \'system\' ORDER BY id DESC LIMIT ?) ORDER BY id ASC').all(parseInt(count, 10) || 10)
  }

  getMessagesByDate (date) {
    return this.db.prepare('SELECT * FROM message WHERE sender <> \'system\' AND create_datetime LIKE ? || \'%\' ORDER BY id DESC').all(date)
  }

  getPreviousMessagesByCount (headId, count) {
    return this.db.prepare('SELECT * FROM message WHERE sender <> \'system\' AND id < ? ORDER BY id DESC LIMIT ?').all(headId, parseInt(count) || 1)
  }

  getMessageById (id) {
    try {
      const stmt = this.db.prepare('SELECT * FROM message WHERE id = ?')
      return stmt.get(parseInt(id) || 0)
    } catch (error) {
      utils.error(error)
    }
    return undefined
  }

  getUnreadMessageCount (lastReadId) {
    return this.getUnreadMessageSummary(lastReadId).unread
  }

  getUnreadMessageSummary (lastReadId) {
    const parsed = typeof lastReadId === 'string' && /^\+?\d+$/.test(lastReadId.trim())
      ? Number(lastReadId)
      : lastReadId
    const last = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
    try {
      const summary = this.db.prepare(`
        SELECT COUNT(CASE WHEN id > ? THEN 1 END) AS unread,
               COALESCE(MAX(id), 0) AS latestId
        FROM message
        WHERE sender <> 'system'
      `).get(last)
      if (Number.isInteger(summary?.unread) && Number.isInteger(summary?.latestId)) {
        return { unread: summary.unread, latestId: summary.latestId, ok: true }
      }
    } catch (error) {
      utils.warn('查詢頻道未讀摘要失敗', error)
    }
    return { unread: 0, latestId: 0, ok: false }
  }

  remove (cb) {
    setTimeout(() => {
      fs.unlink(this.filepath, (err) => {
        const succeed = utils.isEmpty(err)
        if (!succeed) {
          console.warn(`刪除 ${this.filepath} 發生錯誤`, err)
        }
        cb(succeed)
      })
    }, parseInt(Math.random() * 600 + 400))
  }
}
module.exports = MessageDB
