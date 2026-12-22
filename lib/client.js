const ProtomuxRPC = require('protomux-rpc')
const cenc = require('compact-encoding')
const HypercoreId = require('hypercore-id-encoding')
const SuspendResource = require('suspend-resource')
const safetyCatch = require('safety-catch')
const Signal = require('signal-promise')
const HyperswarmCapability = require('hyperswarm-capability')
const Backoff = require('./backoff.js')
const waitForRPC = require('./wait-for-rpc.js')
const Errors = require('./errors.js')
const ConcurrentLimiter = require('./concurrent-limiter.js')

const Handshake = HyperswarmCapability.Encoding

class ProtomuxRpcConnection extends SuspendResource {
  constructor(
    serverKey,
    dht,
    {
      stats,
      backoffValues,
      keyPair = null,
      suspended = false,
      relayThrough = null,
      maxConcurrent = 16,
      id,
      protocol,
      namespace = undefined,
      capability = null
    } = {}
  ) {
    super({ suspended })

    this.serverKey = HypercoreId.decode(serverKey)
    this.rpc = null
    this.dht = dht
    this.stats = stats || {
      connection: {
        attempts: 0,
        opened: 0
      },
      requests: {
        sent: 0,
        success: 0
      },
      events: {
        sent: 0
      }
    }

    this.keyPair = keyPair
    this.relayThrough = relayThrough
    this.backoffValues = backoffValues

    this.id = id || this.serverKey
    this.protocol = protocol

    this._cap = capability ? new HyperswarmCapability(namespace) : null
    this._capability = capability

    this._connecting = null
    this._backoff = new Backoff(this.backoffValues)

    this._pendingRPC = null
    this._suspendedSignal = new Signal()
    this._requestConcurrentLimiter = new ConcurrentLimiter({ maxConcurrent })

    this.ready().catch(safetyCatch)
  }

  async _suspend() {
    this._backoff.destroy()
    if (this.rpc) this.rpc.destroy()
    if (this._pendingRPC) this._pendingRPC.destroy()
    await this.connect() // flush
  }

  async _resume() {
    this._backoff = new Backoff(this.backoffValues)
    this._suspendedSignal.notify()
  }

  async _open() {
    // no need to set anything up (the connection is opened lazily)
  }

  async _close() {
    this._backoff.destroy()
    if (this.rpc) this.rpc.destroy()
    if (this._pendingRPC) this._pendingRPC.destroy()

    if (this._connecting) await this._connecting // Debounce
    this._suspendedSignal.notify() // flush any pending requests
    this._requestConcurrentLimiter.destroy()
  }

  get key() {
    return this.rpc?.stream.publicKey || null
  }

  get stream() {
    return this.rpc?.stream || null
  }

  async connect() {
    if (!this.opened) await this.ready()

    if (this._connecting) return this._connecting

    this._connecting = this._connect()

    try {
      await this._connecting
    } finally {
      this._connecting = null
    }
  }

  async _connect() {
    if (this.rpc && !this.rpc.closed) return

    this._backoff.reset()

    while (
      !this.closing &&
      !this.suspended &&
      !this.shouldBeSuspended &&
      !this._backoff.destroyed
    ) {
      if (this.dht.destroyed) throw Errors.DHT_DESTROYED()

      this.stats.connection.attempts++

      const socket = this.dht.connect(this.serverKey, {
        keyPair: this.keyPair,
        relayThrough: this.relayThrough
      })
      socket.on('error', safetyCatch)

      // if capability is enabled, wait for the following handshake to complete
      if (this._capability) {
        await socket.opened // never throws
        if (socket.destroying || this.closing) continue
      }

      const rpc = new ProtomuxRPC(socket, {
        id: this.id,
        protocol: this.protocol,
        valueEncoding: cenc.none,
        handshakeEncoding: this._capability ? Handshake : null,
        handshake: this._capability
          ? { capability: this._cap.generate(socket, this._capability) }
          : null
      })

      rpc.on('close', () => socket.destroy())

      // always set this so we can nuke it if we want
      this._pendingRPC = rpc

      // Only the first time, set it without waiting
      if (this.rpc === null) {
        this.rpc = rpc
      }
      this.emit('stream', rpc.stream)

      try {
        const handshake = await waitForRPC(rpc)
        if (this._capability) {
          if (
            !handshake?.capability ||
            !this._cap.verify(socket, this._capability, handshake.capability)
          ) {
            const err = Errors.INVALID_REMOTE_CAPABILITY()
            rpc.destroy(err)
            throw err
          }
        }
        this.stats.connection.opened++
        this._pendingRPC = null
        this.rpc = rpc
        break
      } catch (err) {
        safetyCatch(err)
        this._pendingRPC = null

        if (err.code === 'INVALID_REMOTE_CAPABILITY') {
          // do not retry
          throw err
        }

        if (this._backoff.destroyed) return

        await this._backoff.run()
      }
    }
  }

  async makeRequest(methodName, args, { requestEncoding, responseEncoding, timeout = 10000 } = {}) {
    if (!this.opened) await this.ready()

    // DEVNOTE: there is no need to track timers at object level (to clear them on close):
    // closing causes the RPC clients to close, causing the request to reject
    // which triggers the finally that clears the timeout
    const timeoutSignal = new Signal()
    const timer = setTimeout(() => {
      timeoutSignal.notify(Errors.REQUEST_TIMEOUT())
    }, timeout)
    const abortSignalPromise = timeoutSignal.wait()
    abortSignalPromise.catch(safetyCatch)

    try {
      return await this._requestConcurrentLimiter.execute(
        () => {
          return this._connectAndSendRequest(methodName, args, {
            requestEncoding,
            responseEncoding,
            rpcTimeout: timeout,
            abortSignalPromise
          })
        },
        { abortSignalPromise }
      )
    } finally {
      clearTimeout(timer)
    }
  }

  async event(methodName, args, { requestEncoding, timeout = 10000 } = {}) {
    if (!this.opened) await this.ready()

    // DEVNOTE: there is no need to track timers at object level (to clear them on close):
    // closing causes the RPC clients to close, causing the event to reject
    // which triggers the finally that clears the timeout
    const timeoutSignal = new Signal()
    const timer = setTimeout(() => {
      timeoutSignal.notify(Errors.REQUEST_TIMEOUT())
    }, timeout)
    const abortSignalPromise = timeoutSignal.wait()
    abortSignalPromise.catch(safetyCatch)

    try {
      return await this._requestConcurrentLimiter.execute(
        async () => {
          await this._connectAndWaitForReadyRpc({ abortSignalPromise })
          this.stats.events.sent++
          this.rpc.event(methodName, args, { requestEncoding })
        },
        { abortSignalPromise }
      )
    } finally {
      clearTimeout(timer)
    }
  }

  // this maybe can be abstracted to SuspendResource
  async _waitUntilNotSuspended() {
    while (this.suspended && !this.closing) {
      await this._suspendedSignal.wait()
      if (this.suspendChanging) await this.suspendChanging // To make sure the suspend finished
    }
  }

  async _connectAndWaitForReadyRpc({ abortSignalPromise }) {
    while ((!this.rpc || this.rpc.closed) && !this.closing) {
      await Promise.race([this.connect(), abortSignalPromise])
      await Promise.race([this._waitUntilNotSuspended(), abortSignalPromise])
    }

    if (this.closing) throw Errors.CLIENT_CLOSING()
  }

  async _connectAndSendRequest(
    methodName,
    args,
    { requestEncoding, responseEncoding, rpcTimeout, abortSignalPromise }
  ) {
    const expectedTimeLimit = Date.now() + rpcTimeout
    await this._connectAndWaitForReadyRpc({ abortSignalPromise })

    const expectedRpcTimeout = expectedTimeLimit - Date.now()
    if (expectedRpcTimeout <= 0) {
      throw Errors.REQUEST_TIMEOUT()
    }

    this.stats.requests.sent++
    const res = await this.rpc.request(methodName, args, {
      requestEncoding,
      responseEncoding,
      timeout: expectedRpcTimeout
    })
    this.stats.requests.success++
    return res
  }
}

module.exports = ProtomuxRpcConnection
