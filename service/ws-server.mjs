/**
 * 极简 WebSocket 服务端（零依赖）
 * 只实现本项目需要的子集：握手、文本帧、ping/pong、close、掩码解析、16/64 位长度。
 */
import crypto from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const ROUTES = Symbol('polaris.ws.routes')

export function attachWebSocket(server, { path }, onConnection) {
  if (!server[ROUTES]) {
    server[ROUTES] = new Map()
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', 'http://localhost')
      const handler = server[ROUTES].get(url.pathname)
      console.log('[ws] upgrade request', url.pathname, handler ? 'matched' : 'no-route')
      socket.on('error', (e) => console.log('[ws] socket error:', e.message))
      if (!handler) {
        socket.destroy()
        return
      }
      const key = req.headers['sec-websocket-key']
      if (!key) {
        socket.destroy()
        return
      }
      const accept = crypto.createHash('sha1').update(key + GUID).digest('base64')
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '',
          '',
        ].join('\r\n')
      )
      const conn = new WSConn(socket)
      handler(conn, req)
    })
  }
  server[ROUTES].set(path, onConnection)
}

class WSConn {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.closed = false
    this.handlers = { message: [], close: [] }
    socket.on('data', (d) => this._onData(d))
    socket.on('close', () => this._closed())
    socket.on('error', () => this._closed())
  }

  on(event, fn) {
    this.handlers[event]?.push(fn)
    return this
  }

  _emit(event, ...args) {
    for (const fn of this.handlers[event] || []) {
      try {
        fn(...args)
      } catch (err) {
        console.error('[ws] handler error:', err.message)
      }
    }
  }

  _closed() {
    if (this.closed) return
    this.closed = true
    this._emit('close')
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (true) {
      const frame = this._readFrame()
      if (!frame) break
      if (frame.opcode === 0x1) {
        this._emit('message', frame.payload.toString('utf8'))
      } else if (frame.opcode === 0x8) {
        this.close()
        break
      } else if (frame.opcode === 0x9) {
        this._sendFrame(0xa, frame.payload)
      }
    }
  }

  _readFrame() {
    const b = this.buffer
    if (b.length < 2) return null
    const opcode = b[0] & 0x0f
    const masked = (b[1] & 0x80) !== 0
    let len = b[1] & 0x7f
    let offset = 2
    if (len === 126) {
      if (b.length < 4) return null
      len = b.readUInt16BE(2)
      offset = 4
    } else if (len === 127) {
      if (b.length < 10) return null
      len = Number(b.readBigUInt64BE(2))
      offset = 10
    }
    const maskLen = masked ? 4 : 0
    if (b.length < offset + maskLen + len) return null
    let payload = b.subarray(offset + maskLen, offset + maskLen + len)
    if (masked) {
      const mask = b.subarray(offset, offset + 4)
      const out = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3]
      payload = out
    }
    this.buffer = b.subarray(offset + maskLen + len)
    return { opcode, payload }
  }

  _sendFrame(opcode, payload) {
    if (this.closed || !this.socket.writable) return
    const len = payload.length
    let header
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len])
    } else if (len < 65536) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    this.socket.write(Buffer.concat([header, payload]))
  }

  send(text) {
    this._sendFrame(0x1, Buffer.from(String(text), 'utf8'))
  }

  close(code = 1000) {
    if (this.closed) return
    try {
      // 带 2 字节状态码的 close 帧（如 4401 登录失效），客户端能在 onclose 里读到 event.code
      const payload = Buffer.alloc(2)
      payload.writeUInt16BE(Number(code) || 1000, 0)
      this._sendFrame(0x8, payload)
      this.socket.end()
    } catch {}
    this._closed()
  }
}
