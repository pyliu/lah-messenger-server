const path = require('path')
const utils = require(path.join(__dirname, 'utils.js'))
const MessageDB = require(path.join(__dirname, 'message-db.js'))
const ChannelDB = require(path.join(__dirname, 'channel-db.js'))

class RequestHandler {
  constructor (wss, messageWatcher) {
    // singleton
    if (!RequestHandler._instance) {
      RequestHandler._instance = this
      // WebSocket Server
      this.wss = wss
      // MessageWatcher
      this.watcher = messageWatcher
    }
    return RequestHandler._instance
  }

  handle (ws, incomingRaw) {
    let incoming
    try {
      incoming = JSON.parse(incomingRaw)
    } catch (e) {
      utils.warn('無法解析客戶端 JSON 訊息', incomingRaw)
      return false
    }

    utils.log('收到客戶端訊息', incoming)

    if (!incoming || (incoming.channel === undefined && incoming.message?.channel === undefined)) {
      utils.warn('沒有頻道資訊，無法處理此訊息', incoming)
      return false
    }

    if (typeof incoming === 'object' && incoming.type) {
      switch (incoming.type) {
        case 'command':
          // handle system command
          return this.handleCommandRequest(ws, incoming.message)
        case 'mine':
          // client side sends message
          return this.handleClientRequest(ws, incoming)
        default:
          return false
      }
    } else {
      utils.warn(`${incoming} is not a valid json object, skip the request ... `, `RAW: ${incomingRaw}`)
    }
    return false
  }

  handleCommandRequest (ws, message) {
    const json = typeof message === 'string' ? JSON.parse(message) : message
    const cmd = json.command
    switch (cmd) {
      case 'register':
        return this.executeRegisterCommand(ws, json)
      case 'mychannel':
        return this.executeQueryJoinChannelCommand(ws)
      case 'online':
        return this.executeQueryOnlineCommand(ws, json)
      case 'latest':
        return this.executeQueryLatestMessageCommand(ws, json)
      case 'previous':
        return this.executeQueryPreviousMessageCommand(ws, json)
      case 'set_read':
        return this.executeChannelSetReadCommand(ws, json)
      case 'check_read':
        return this.executeChannelCheckReadCommand(ws, json)
      case 'unread':
        return this.executeChannelUnreadCommand(ws, json)
      case 'remove_message':
        return this.executeRemoveMessageCommand(ws, json)
      case 'edit_message':
        return this.executeEditMessageCommand(ws, json)
      case 'bump_message':
        return this.executeBumpMessageCommand(ws, json)
      case 'current_channel':
        return this.executeCurrentChannelCommand(ws, json)
      case 'remove_channel':
        return this.executeRemoveChannelCommand(ws, json)
      case 'update_current_channel':
        return this.executeUpdateCurrentChannelCommand(ws, json)
      case 'update_user':
        return this.executeUpdateUserCommand(ws, json)
      default:
        utils.warn(`不支援的命令 ${cmd}`)
    }
    return false
  }

  reconcileUserConnections (wss, targetUserId, preferredDept = '', preferredDomain = '') {
    if (!wss?.clients || !targetUserId) {
      return
    }
    const sameUserClients = [...wss.clients].filter(client => client.user?.userid === targetUserId)
    if (sameUserClients.length <= 1) {
      return
    }
    // 優先採用桌面端 (domain !== 'tyland') 的有效課室，避免舊版或未登入完成的網頁端 (domain === 'tyland') 預設 fallback 'inf' 汙染課室
    let authoritativeDept = ''
    if (preferredDept && (preferredDomain !== 'tyland' || preferredDept !== 'inf')) {
      authoritativeDept = preferredDept
    }
    if (!authoritativeDept) {
      const desktopClient = sameUserClients.find(c => c.user?.domain !== 'tyland' && c.user?.dept)
      if (desktopClient) {
        authoritativeDept = desktopClient.user.dept
      }
    }
    if (!authoritativeDept) {
      const nonInfClient = sameUserClients.find(c => c.user?.dept && c.user.dept !== 'inf')
      if (nonInfClient) {
        authoritativeDept = nonInfClient.user.dept
      }
    }
    if (authoritativeDept) {
      sameUserClients.forEach((client) => {
        if (client.user && client.user.dept !== authoritativeDept) {
          if (client.user.domain === 'tyland' || !client.user.dept || preferredDomain !== 'tyland') {
            client.user.dept = authoritativeDept
          }
        }
      })
    }
  }

  executeRegisterCommand (ws, args) {
    /** expected args json format
      {
        command: 'register',
        ip: '192.168.24.2',
        domain: 'HBWEB',
        userid: 'HB0541',
        username: 'WHOAMI',
        dept: 'inf',
        channel: 'chat'
      }
     */
    const valid = typeof args === 'object'
    // inject client information into ws instance, currently it should contain ip, domain and username from remote client
    valid && (ws.user = { ...args, timestamp: +new Date() })
    // 開發測試模式 (WS_ALLOW_ANONYMOUS=true)：缺少 userid / username 時以 DEV 補上
    if (valid && utils.allowAnonymous()) {
      !ws.user.userid && (ws.user.userid = 'DEV')
      !ws.user.username && (ws.user.username = 'DEV')
    }

    if (valid && ws.user?.userid) {
      this.reconcileUserConnections(ws.wss, ws.user.userid, ws.user.dept, ws.user.domain)
    }

    const message = valid ? `遠端客戶端資料 (${ws.user.ip}, ${ws.user.domain}, ${ws.user.userid}, ${ws.user.username}, ${ws.user.dept}) 已儲存於 ws 物件中` : '無法完成 register 命令，因為格式不符'
    utils.log(message)
    !valid && utils.warn('收到參數', args)
    utils.log('WS中的使用者資訊', ws.user)

    utils.sendAck(ws, {
      command: 'register',
      payload: ws.user,
      success: valid,
      message
    }, -1)

    // send user_connected command to all ws clients
    const connected_user = ws.user
    ws.wss?.clients?.forEach((ws) => {
      utils.sendCommand(ws, {
        command: 'user_connected',
        payload: connected_user,
        message: `${connected_user.username} 已上線`
      })
    })

    return valid
  }

  executeQueryJoinChannelCommand (ws) {
    !ws.user && utils.warn('無法完成 mychannel 命令，因為無使用者資訊')
    const db = new ChannelDB()
    ws.user && db.getChannelByParticipant(ws.user.userid, (row) => {
      utils.log(`找到 ${ws.user.userid} 參與頻道資訊`, row)
      utils.sendAck(ws, {
        command: 'mychannel',
        payload: { action: 'add', ...row },
        success: true,
        message: `找到 ${row.id} 頻道`
      }, -2)
    })
    return Boolean(ws.user)
  }

  executeCurrentChannelCommand (ws, json) {
    utils.log('已收到 current_channel 命令訊息', json)
  }

  executeRemoveChannelCommand (ws, json) {
    // const channel = json.channel
    /*
      json example: {
        id: 10,
        name: 'DONTCARE',
        participants: [ '0541', 'HB0542' ],
        type: 0
      }
    */
    const id = json.id
    const toBeRemoved = new MessageDB(id)
    // find online participants' ws to send ACK
    const participants = [...ws.wss.clients].filter((client, idx, arr) => {
      return json.participants.includes(client.user.userid)
    })
    toBeRemoved.remove((success) => {
      participants.forEach((participant) => {
        utils.sendAck(participant, {
          command: 'remove_channel',
          payload: json,
          success,
          message: success ? `已移除 ${id} / ${json.name} 頻道` : `移除 ${id} / ${json.name} 頻道失敗，請稍後再試`
        }, -3)
      })
    })
  }

  executeQueryPreviousMessageCommand (ws, json) {
    const channel = String(json.channel)
    const count = parseInt(json.count) || 1
    const headId = json.headId
    const channelDB = new MessageDB(channel)
    const messages = channelDB.getPreviousMessagesByCount(headId, count)
    const hasMessage = messages && messages.length > 0
    if (hasMessage) {
      messages.forEach((message, idx, arr) => {
        if (channel.startsWith('announcement')) {
          ws.send(utils.packMessage(message, {
            channel,
            id: message.id,
            prepend: true,
            attachments: utils.listAttachments(channel, message.id)
          }))
        } else {
          ws.send(utils.packMessage(message.content, {
            id: message.id,
            sender: message.sender,
            date: message.create_datetime.split(' ')[0],
            time: message.create_datetime.split(' ')[1],
            from: message.ip,
            channel,
            prepend: true,
            flag: message.flag,
            remove: message.title,
            attachments: utils.listAttachments(channel, message.id)
          }))
        }
      })
    }
    utils.sendAck(ws, {
      command: 'previous',
      payload: json,
      success: hasMessage,
      message: hasMessage ? `已完成 ${channel} 歷史訊息讀取` : '已無歷史訊息'
    }, -4)
    return true
  }

  executeChannelUnreadCommand (ws, json) {
    const { channel: requestedChannel = null, requestId, ...requestPayload } = json
    let channel = ''
    let summary
    try {
      channel = String(requestedChannel ?? '')
      if (channel.trim()) {
        const channelDB = new MessageDB(channel)
        try {
          summary = channelDB.getUnreadMessageSummary(json.last)
        } finally {
          channelDB.close()
        }
      }
    } catch (error) {
      summary = undefined
      utils.warn('處理頻道未讀命令失敗', error)
    }
    const success = summary?.ok === true
    const unread = success ? summary.unread : 0
    const payload = { ...requestPayload, channel: requestedChannel, unread }
    if (success) {
      payload.latestId = summary.latestId
    } else {
      delete payload.latestId
    }
    if (requestId !== null && requestId !== undefined) {
      payload.requestId = requestId
    }
    utils.sendAck(ws, {
      command: 'unread',
      payload,
      success,
      message: `${channel} 共 ${unread} 筆未讀訊息`
    }, -5)
    return true
  }

  parseCascadeInfo (val) {
    if (!val) { return null }
    let parsed = val
    if (typeof val === 'string') {
      try {
        parsed = JSON.parse(val)
      } catch (e) {
        return null
      }
    }
    if (parsed && typeof parsed === 'object' && parsed.to && parsed.id) {
      return {
        to: String(parsed.to),
        id: parseInt(parsed.id) || parsed.id
      }
    }
    return null
  }

  stripReplyHeader (text) {
    if (!text || typeof text !== 'string') { return text || '' }
    const regex = /^<h6(\s+.+)*><span(\s+.+)*>.+<\/span>(.*)<\/h6>/i
    return text.replace(regex, '').replace(/^\n+/, '')
  }

  executeRemoveMessageCommand (ws, json) {
    /** expected json
     {
        command: 'remove_message',
        channel: 'inf',
        id: '23'
      }
     */
    const targetChannel = String(json.channel)
    const targetId = parseInt(json.id) || 0
    const messageDB = new MessageDB(targetChannel)
    const origMsg = messageDB.getMessageById(targetId)
    const cascadeInfo = this.parseCascadeInfo(json.cascade) || this.parseCascadeInfo(origMsg?.title)
    const result = messageDB.removeMesaage(targetId)
    messageDB.close()
    if (result !== false) {
      utils.removeAttachments(targetChannel, targetId)
    }
    let cascadeRemoved = false
    if (result !== false && cascadeInfo && cascadeInfo.to && cascadeInfo.id && String(cascadeInfo.to) !== targetChannel) {
      const cascadeChannel = String(cascadeInfo.to)
      const cascadeTargetId = parseInt(cascadeInfo.id) || 0
      if (cascadeTargetId > 0) {
        const cascadeDB = new MessageDB(cascadeChannel)
        const cRes = cascadeDB.removeMesaage(cascadeTargetId)
        cascadeDB.close()
        if (cRes !== false) {
          utils.removeAttachments(cascadeChannel, cascadeTargetId)
          cascadeRemoved = true
        }
      }
    }
    const allConnectedWs = [...ws.wss.clients]
    const ackPayload = {
      ...json,
      id: targetId,
      cascade: cascadeInfo || '',
      cascadeHandled: true
    }
    allConnectedWs.forEach((thisWs) => {
      utils.sendAck(thisWs, {
        command: 'remove_message',
        payload: ackPayload,
        cascadeHandled: true,
        success: result !== false,
        message: `${targetChannel} 移除 #${targetId} 訊息${result !== false ? '成功' : '失敗'}`
      }, -6)
    })
    if (cascadeRemoved && cascadeInfo) {
      const cascadeChannel = String(cascadeInfo.to)
      const cascadeTargetId = parseInt(cascadeInfo.id) || 0
      const cascadeAckPayload = {
        command: 'remove_message',
        channel: cascadeChannel,
        id: cascadeTargetId,
        cascade: '',
        cascadeHandled: true
      }
      allConnectedWs.forEach((thisWs) => {
        utils.sendAck(thisWs, {
          command: 'remove_message',
          payload: cascadeAckPayload,
          cascadeHandled: true,
          success: true,
          message: `${cascadeChannel} 連動移除 #${cascadeTargetId} 訊息成功`
        }, -6)
      })
    }
    return true
  }

  executeBumpMessageCommand (ws, json) {
    const targetChannel = String(json.channel || '')
    const targetId = parseInt(json.id) || 0
    const operatorId = String(json.sender || ws.user?.userid || '')
    const allConnectedWs = ws.wss?.clients ? [...ws.wss.clients] : [ws]
    const operatorClients = operatorId
      ? allConnectedWs.filter(client => client.user?.userid === operatorId)
      : []
    const ackTargets = operatorClients.length > 0 ? operatorClients : [ws]

    const sendBumpAck = (success, message, extraPayload = {}) => {
      ackTargets.forEach((client) => {
        utils.sendAck(client, {
          command: 'bump_message',
          payload: {
            command: 'bump_message',
            channel: targetChannel,
            id: targetId,
            ...extraPayload
          },
          success,
          message
        }, -14)
      })
    }

    if (!(targetChannel === 'announcement' || targetChannel.startsWith('announcement_'))) {
      sendBumpAck(false, '僅公告頻道支援頂起操作')
      return false
    }
    if (targetId <= 0) {
      sendBumpAck(false, '無效的公告編號')
      return false
    }

    const messageDB = new MessageDB(targetChannel)
    const bumpRes = messageDB.bumpMessage(targetId)
    if (!bumpRes.ok) {
      messageDB.close()
      const errMsg = bumpRes.reason === 'already_latest'
        ? '此公告已在最前'
        : (bumpRes.reason === 'not_found' ? `找不到 ${targetChannel} 公告 #${targetId}` : `頂起公告 #${targetId} 失敗`)
      sendBumpAck(false, errMsg)
      return false
    }

    const moveRes = utils.moveAttachments(targetChannel, bumpRes.oldId, bumpRes.newId)
    if (!moveRes.ok) {
      messageDB.restoreMessage(bumpRes.orig, bumpRes.newId)
      messageDB.close()
      sendBumpAck(false, `搬移公告附件失敗，已取消頂起 #${targetId}`)
      return false
    }
    messageDB.close()

    const removeAckPayload = {
      command: 'remove_message',
      channel: targetChannel,
      id: bumpRes.oldId,
      cascade: '',
      cascadeHandled: true
    }
    allConnectedWs.forEach((thisWs) => {
      utils.sendAck(thisWs, {
        command: 'remove_message',
        payload: removeAckPayload,
        cascadeHandled: true,
        success: true,
        message: `${targetChannel} 移除 #${bumpRes.oldId} 訊息成功`
      }, -6)
    })

    this.watcher?.broadcastChannelMessage(targetChannel, bumpRes.row)

    sendBumpAck(true, `${targetChannel} 公告 #${bumpRes.oldId} 已推至最前 (#${bumpRes.newId})`, {
      oldId: bumpRes.oldId,
      newId: bumpRes.newId
    })
    return true
  }

  executeQueryOnlineCommand (ws, json) {
    const channel = String(json.channel)
    // assume the channel belongs to chatting room
    const depts = ['adm', 'inf', 'reg', 'sur', 'val', 'acc', 'hr', 'supervisor']
    // 查詢前先同步同一使用者跨連線 (桌面端與網頁端) 的課室資訊
    const seenUserIds = new Set()
    ws.wss?.clients?.forEach((client) => {
      const uid = client.user?.userid
      if (uid && !seenUserIds.has(uid)) {
        seenUserIds.add(uid)
        this.reconcileUserConnections(ws.wss, uid)
      }
    })
    // default get all connected clients
    let filteredClients = [...ws.wss.clients]
    if (depts.includes(channel)) {
      filteredClients = filteredClients.filter((client) => {
        return client.user && client.user.dept === channel
      })
    }
    // sort filtered client with its register timestamp
    filteredClients.sort((a, b) => {
      const aTs = parseInt(a.user?.timestamp)
      const bTs = parseInt(b.user?.timestamp)
      if (aTs && bTs) {
        // bigger ts at array front
        if (bTs > aTs) { return 1 }
        if (bTs < aTs) { return -1 }
      }
      return 0
    })
    // prepare ack payload info
    const ackUsers = filteredClients.map(client => client.user)
    utils.sendAck(ws, {
      command: 'online',
      payload: { ...json, users: ackUsers },
      success: ackUsers.length > 0,
      message: `找到 ${ackUsers.length} 已連線使用者`
    }, -7)
    return true
  }

  executeChannelSetReadCommand (ws, json) {
    // json.command === 'set_read'
    /** expected json
     {
        command: 'set_read',
        channel: 'HA8001XXXX',
        id: '123',
        flag: 0,
        sender: 'HA1001XXXX',
        cascade: true // if send message back to the sender to set the message in his channel
      }
     */
    const targetChannel = String(json.channel)
    const targetId = parseInt(json.id) || 0
    const flag = parseInt(json.flag) || 0
    const sender = json.sender
    const messageDB = new MessageDB(targetChannel)
    const result = messageDB.setMessageRead(targetId, flag)
    // send ack to the message sender's all connected clients ...
    const senderClients = [...ws.wss.clients].filter((client) => {
      return client.user?.userid === sender
    })

    senderClients.forEach((client) => {
      utils.sendAck(client, {
        command: 'set_read',
        payload: json,
        success: result !== false,
        cascade: json.cascade,
        message: `於 ${targetChannel} 頻道設定 #${targetId} 訊息已讀${result !== false ? '成功' : '失敗'}`
      }, -8)
    })

    return true
  }

  executeChannelCheckReadCommand (ws, json) {
    // json.command === 'set_read'
    /** expected json
     {
        command: 'check_read',
        channel: 'HA8001XXXX',
        id: '123',
        sender: 'HA1001XXXX',
        senderChannelMessageId: '158',
        senderChannelMessageFlag: 0
      }
     */
    const senderChannel = String(json.sender)
    const senderMessageId = parseInt(json.senderChannelMessageId) || 0
    const senderMessageFlag = parseInt(json.senderChannelMessageFlag) || 0
    const targetChannel = String(json.channel)
    const targetId = parseInt(json.id) || 0
    const sender = json.sender
    const messageDB = new MessageDB(targetChannel)
    const result = messageDB.isMessageRead(targetId)
    // send ack to the message sender's all connected clients ...
    const senderClients = [...ws.wss.clients].filter((client) => {
      return client.user?.userid === sender
    })

    senderClients.forEach((client) => {
      utils.sendAck(client, {
        command: 'check_read',
        payload: json,
        success: result !== false,
        message: `於 ${senderChannel} 頻道設定 #${senderMessageId} 訊息已讀${result !== false ? '成功' : '失敗'}`
      }, -9)
    })

    if (result !== false) {
      // set sender channel message read
      const messageDB = new MessageDB(senderChannel)
      !messageDB.setMessageRead(senderMessageId, senderMessageFlag) && utils.warn(`設定 ${senderChannel} 頻道訊息 #${senderMessageId} 已讀失敗`)
    }

    return true
  }

  executeEditMessageCommand (ws, json) {
    // json.command === 'edit_message'
    /** expected json
      {
        command: 'edit_message',
        channel: channel_id,
        id: id_to_be_updated,
        sender: sender_id,
        payload: { ... }, // announcement / message json
        // in private channel, it needs to edit the pm as well; parsed json expect: { to: 'HAXXXX', id: xxxx }
        cascade: { to: 'HAXXXX', id: xxxx }
      }
     */
    const senderChannel = String(json.sender || json.payload?.sender || ws.user?.userid || '')
    const targetChannel = String(json.channel)
    const targetId = parseInt(json.id) || 0
    const messageDB = new MessageDB(targetChannel)
    const origMsg = messageDB.getMessageById(targetId)
    const cascadeInfo = this.parseCascadeInfo(json.cascade) || this.parseCascadeInfo(origMsg?.title) || this.parseCascadeInfo(json.payload?.title)

    let nextTitle
    if (cascadeInfo) {
      nextTitle = JSON.stringify(cascadeInfo)
    } else if (targetChannel.startsWith('announcement')) {
      nextTitle = (json.payload?.title && json.payload.title !== '⚠ 標題遺失')
        ? json.payload.title
        : (origMsg?.title || '⚠ 標題遺失')
    } else {
      nextTitle = (json.payload?.title && json.payload.title !== '⚠ 標題遺失')
        ? json.payload.title
        : ((origMsg?.title && origMsg.title !== '⚠ 標題遺失') ? origMsg.title : 'dontcare')
    }

    const nextPriority = json.payload?.priority === 0
      ? 0
      : (cascadeInfo ? 4 : (json.payload?.priority || origMsg?.priority || 3))
    const rawContent = json.payload?.message || json.payload?.content || '⚠ 內容遺失'

    const result = messageDB.updateMessage({
      id: targetId,
      title: nextTitle,
      content: rawContent,
      priority: nextPriority
      // sender: json.sender,
      // from_ip: json.payload.from_ip || '',
      // flag: json.payload.flag || 0
    })
    messageDB.close()

    let renderedMessage = rawContent
    if (!targetChannel.startsWith('announcement')) {
      try {
        const packed = JSON.parse(utils.packMessage(rawContent, { channel: targetChannel, id: targetId }))
        renderedMessage = packed.message
      } catch (e) {}
    }

    const ackJson = {
      ...json,
      id: targetId,
      sender: senderChannel,
      cascade: cascadeInfo || '',
      cascadeHandled: true,
      payload: {
        ...(json.payload || {}),
        id: targetId,
        channel: targetChannel,
        title: nextTitle,
        priority: nextPriority,
        message: renderedMessage
      }
    }

    // send ack to all connected clients (matching executeRemoveMessageCommand behavior)
    // so all clients of the sender and viewers in this channel get the updated message
    const allConnectedWs = [...ws.wss.clients]
    allConnectedWs.forEach((thisWs) => {
      utils.sendAck(thisWs, {
        command: 'edit_message',
        payload: ackJson,
        cascadeHandled: true,
        success: result !== false,
        message: `於 ${targetChannel} 頻道更新 #${targetId} 訊息${result !== false ? '成功' : '失敗'}`
      }, -10)
    })

    if (result !== false && cascadeInfo && cascadeInfo.to && cascadeInfo.id && String(cascadeInfo.to) !== targetChannel) {
      const cascadeChannel = String(cascadeInfo.to)
      const cascadeTargetId = parseInt(cascadeInfo.id) || 0
      if (cascadeTargetId > 0) {
        const cleanContent = this.stripReplyHeader(rawContent)
        const cascadeDB = new MessageDB(cascadeChannel)
        const cascadeOrig = cascadeDB.getMessageById(cascadeTargetId)
        const cascadeTitle = (cascadeOrig?.title && cascadeOrig.title !== '⚠ 標題遺失') ? cascadeOrig.title : 'dontcare'
        const cascadeResult = cascadeDB.updateMessage({
          id: cascadeTargetId,
          title: cascadeTitle,
          content: cleanContent,
          priority: 3
        })
        cascadeDB.close()

        let renderedCascadeMessage = cleanContent
        try {
          const packedCascade = JSON.parse(utils.packMessage(cleanContent, { channel: cascadeChannel, id: cascadeTargetId }))
          renderedCascadeMessage = packedCascade.message
        } catch (e) {}

        const cascadeAckJson = {
          command: 'edit_message',
          channel: cascadeChannel,
          id: cascadeTargetId,
          sender: senderChannel,
          cascade: '',
          cascadeHandled: true,
          payload: {
            ...(json.payload || {}),
            id: cascadeTargetId,
            channel: cascadeChannel,
            sender: senderChannel,
            title: cascadeTitle,
            priority: 3,
            message: renderedCascadeMessage
          }
        }

        allConnectedWs.forEach((thisWs) => {
          utils.sendAck(thisWs, {
            command: 'edit_message',
            payload: cascadeAckJson,
            cascadeHandled: true,
            success: cascadeResult !== false,
            message: `於 ${cascadeChannel} 頻道連動更新 #${cascadeTargetId} 訊息${cascadeResult !== false ? '成功' : '失敗'}`
          }, -10)
        })
      }
    }

    return true
  }

  executeUpdateCurrentChannelCommand (ws, json) {
    /*
      json example: {
        command: "update_current_channel",
        channel: channel,
        userid: this.adAccount
      }
    */
    utils.log('執行使用者目前的頻道指令', json)
    // find all ws clients of this user
    const userClients = [...ws.wss.clients].filter((client) => {
      return client.user?.userid === json.userid
    })
    let message = `無法找到 ${json.userid} 的 ws ... `
    if (userClients.length > 0) {
      userClients.forEach((client) => {
        if (client.user) {
          client.user.channel = json.channel
        }
      })
      const userPayload = ws.user || userClients[0].user
      message = `已更新 ${json.userid} 目前 channel 到 ${json.channel}`

      // 全域推播頻道異動給其他人
      ws.wss?.clients?.forEach((client) => {
        if (client.user?.userid !== json.userid) {
          utils.sendCommand(client, {
            command: 'user_channel_changed',
            payload: userPayload,
            message: `${userPayload.username} 已切換頻道`
          })
        }
      })

      // 發送 ACK 給該使用者的所有連線
      userClients.forEach((client) => {
        utils.sendAck(client, {
          command: 'update_current_channel',
          payload: { ...userPayload, command: 'update_current_channel' },
          success: true,
          message
        }, -11)
      })
    } else {
      utils.sendAck(ws, {
        command: 'update_current_channel',
        payload: { userid: json.userid, channel: json.channel, command: 'update_current_channel' },
        success: false,
        message
      }, -11)
    }
  }

  executeUpdateUserCommand (ws, json) {
    /** expected json
      {
        command: 'update_user',
        id: 'HA1001XXXX',
        info: {
          id: 'ID to be updated',
          name: 'Name to be updated',
          dept: 'Dept to be updated',
          ext: 'Ext to be updated',
          ip: 'IP to be updated',
          work: 'Work to be updated'
        }
      }
     */
    // target user id
    const targetUserId = json.id
    // find online user's all ws clients
    const targetClients = [...ws.wss.clients].filter((client) => {
      return client.user?.userid === targetUserId
    })
    if (targetClients.length > 0) {
      targetClients.forEach((client) => {
        if (client.user && json.info) {
          if (json.info.dept) { client.user.dept = json.info.dept }
          if (json.info.name) { client.user.username = json.info.name }
          if (json.info.ip) { client.user.ip = json.info.ip }
        }
        utils.sendCommand(client, {
          command: 'update_user',
          payload: json.info
        })
      })
      const updatedUser = targetClients[0].user
      if (updatedUser) {
        ws.wss?.clients?.forEach((client) => {
          utils.sendCommand(client, {
            command: 'user_connected',
            payload: updatedUser,
            message: `${updatedUser.username} 資料已更新`
          })
        })
      }
      utils.log(`傳送系統訊息至 ${targetUserId} (${targetClients.length} 個連線)`)
    } else {
      utils.warn(`${targetUserId} 沒在線上，無法更新快取登入資訊!`, json)
    }
    return true
  }

  executeQueryLatestMessageCommand (ws, json) {
    try {
      const channel = String(json.channel ?? '')
      if (!channel.trim()) return true

      const count = parseInt(json.count, 10) || 30
      const channelDB = new MessageDB(channel)
      let messages
      try {
        messages = channelDB.getLatestMessagesByCount(count)
      } finally {
        channelDB.close()
      }
      for (const message of messages) {
        if (channel.startsWith('announcement')) {
          ws.send(utils.packMessage(message, { channel, id: message.id, history: true, attachments: utils.listAttachments(channel, message.id) }))
        } else {
          ws.send(utils.packMessage(message.content, {
            id: message.id,
            sender: message.sender,
            date: message.create_datetime.split(' ')[0],
            time: message.create_datetime.split(' ')[1],
            from: message.ip,
            channel,
            history: true,
            flag: message.flag,
            remove: message.title,
            attachments: utils.listAttachments(channel, message.id)
          }))
        }
      }
    } catch (error) {
      utils.warn('處理頻道最新訊息命令失敗', error)
    }
    return true
  }

  handleClientRequest (ws, json) {
    if (json.channel === 'chat') {
      // skip message from announcement channel
      utils.log(`收到客戶端送給 ${json.channel} 頻道訊息，略過不處理。`, json)
      return false
    }
    // insert client sent message to the channel db; expected info: { changes: 1, lastInsertRowid: xx }
    const info = utils.insertMessageChannel(json.channel, json)
    if (info.changes === 1) {
      // 主動即時廣播推播至所有符合條件的連線 (零延遲、不依賴 node-watch 檔案監聽)
      this.watcher?.broadcastChannelMessage(json.channel)

      // send ACK back to user to add talk record in own channel when sent private message
      if (!json.channel?.startsWith('announcement') && !['chat', 'lds', 'inf', 'reg', 'val', 'adm', 'acc', 'hr', 'sur', 'supervisor'].includes(json.channel)) {
        utils.sendAck(ws, {
          command: 'private_message',
          payload: {
            ...json,
            insertedId: info.lastInsertRowid,
            flag: 1,
            remove: { to: json.channel, id: info.lastInsertRowid }
          },
          success: true,
          message: `已新增訊息到 ${json.channel} 頻道，該訊息 ID 為 ${info.lastInsertRowid}`
        }, -99)
      }
    }
    return true
  }
}
module.exports = RequestHandler
