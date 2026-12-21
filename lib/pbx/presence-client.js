/**
 * A small client for the presence store, a Valkey or Redis server. It does
 * one thing: read a few keys in one transaction, within a time limit. An
 * install with no presence store loads no client library for it.
 *
 * One connection is shared. A reply that is late, or cannot be read, closes
 * it, since the replies after it could be taken for the wrong ones.
 */
import net from 'node:net';
import tls from 'node:tls';

const CRLF = '\r\n';
const bulk = (arg) => `$${Buffer.byteLength(String(arg))}${CRLF}${arg}${CRLF}`;
const encode = (args) => `*${args.length}${CRLF}${args.map(bulk).join('')}`;

/** An error the server sent as a reply. */
export class ReplyError extends Error {}

/**
 * Read one reply at `at`. `{ value, next }`, or null while it is not all there.
 * Protocol version 2: this client never asks for 3.
 */
export function parseReply(buffer, at = 0) {
  const end = buffer.indexOf(CRLF, at);
  if (end < 0) return null;
  const type = String.fromCharCode(buffer[at]);
  const line = buffer.toString('utf8', at + 1, end);
  const next = end + 2;
  switch (type) {
    case '+': return { value: line, next };
    case '-': return { value: new ReplyError(line), next };
    case ':': return { value: Number(line), next };
    case '$': {
      const length = Number(line);
      if (length < 0) return { value: null, next };
      if (buffer.length < next + length + 2) return null;
      return { value: buffer.toString('utf8', next, next + length), next: next + length + 2 };
    }
    case '*': {
      const count = Number(line);
      if (count < 0) return { value: null, next };
      const value = [];
      let from = next;
      for (let i = 0; i < count; i += 1) {
        const item = parseReply(buffer, from);
        if (!item) return null;
        value.push(item.value);
        from = item.next;
      }
      return { value, next: from };
    }
    default: throw new Error(`unknown reply type ${JSON.stringify(type)}`);
  }
}

export class PresenceClient {
  /** @param {string} url  redis:// or rediss://, with the user and password */
  constructor(url, { replyMs = 100, connectMs = 2000, retryMs = 250 } = {}) {
    const { protocol, hostname, port, username, password } = new URL(url);
    if (protocol !== 'redis:' && protocol !== 'rediss:') throw new Error('PRESENCE_STORE_URL must be a redis:// or rediss:// URL');
    this.target = { host: hostname.replace(/^\[|\]$/g, ''), port: Number(port) || 6379 };
    this.secure = protocol === 'rediss:';
    this.user = decodeURIComponent(username) || 'default';
    this.password = decodeURIComponent(password);
    this.replyMs = replyMs;
    this.connectMs = connectMs;
    this.retryMs = retryMs;
    this.socket = null;
    this.waiting = [];
    this.buffer = Buffer.alloc(0);
    this.failedAt = 0;
  }

  /**
   * Run these commands in one transaction.
   * @param {Array<Array<string|number>>} commands
   * @returns {Promise<any[]>} one reply for each. Rejects if any failed
   */
  async transaction(commands) {
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`the presence store did not answer in ${this.replyMs} ms`);
        reject(err);
        // A connection still being made is left to finish: the next read may use it.
        if (this.socket?.ready) this.close(err);
      }, this.replyMs);
    });
    late.catch(() => {});
    try {
      const work = this.connected().then(() => this.send([['MULTI'], ...commands, ['EXEC']]));
      work.catch(() => {});
      const replies = (await Promise.race([work, late])).at(-1);
      if (replies instanceof Error) throw replies;
      if (!Array.isArray(replies)) throw new Error('the presence store ran no transaction');
      const failed = replies.find((reply) => reply instanceof Error);
      if (failed) throw failed;
      return replies;
    } finally {
      clearTimeout(timer);
    }
  }

  connected() {
    if (this.socket) return this.socket.opening;
    if (Date.now() - this.failedAt < this.retryMs) return Promise.reject(new Error('the presence store could not be reached'));
    const servername = net.isIP(this.target.host) ? undefined : this.target.host;
    const socket = this.secure ? tls.connect({ ...this.target, servername }) : net.connect(this.target);
    // The connection never keeps a process alive that has nothing else to do.
    socket.unref();
    socket.setNoDelay(true);
    socket.setTimeout(this.connectMs, () => {
      if (!socket.ready) this.close(new Error('the presence store took too long to connect'), socket);
    });
    socket.on('data', (chunk) => this.received(socket, chunk));
    socket.on('error', (err) => this.close(err, socket));
    socket.on('close', () => this.close(new Error('the presence store closed the connection'), socket));
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    socket.opening = new Promise((resolve, reject) => {
      socket.abandon = reject;
      socket.once(this.secure ? 'secureConnect' : 'connect', () => {
        const signIn = this.password ? [['AUTH', this.user, this.password]] : [];
        this.send([...signIn, ['CLIENT', 'SETNAME', 'llm-agent']]).then((replies) => {
          const refused = replies.find((reply) => reply instanceof Error);
          if (refused) throw refused;
          socket.ready = true;
          socket.setTimeout(0);
          resolve();
        }).catch((err) => this.close(err, socket));
      });
    });
    socket.opening.catch(() => {});
    return socket.opening;
  }

  /** Send these in one write. Resolves with a reply for each. */
  send(commands) {
    return new Promise((resolve, reject) => {
      if (!this.socket) {
        reject(new Error('the presence store closed the connection'));
        return;
      }
      this.waiting.push({ want: commands.length, replies: [], resolve, reject });
      this.socket.write(commands.map(encode).join(''));
    });
  }

  received(socket, chunk) {
    if (socket !== this.socket) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      let at = 0;
      while (at < this.buffer.length) {
        const reply = parseReply(this.buffer, at);
        if (!reply) break;
        at = reply.next;
        const first = this.waiting[0];
        if (!first) throw new Error('the presence store sent a reply nobody asked for');
        first.replies.push(reply.value);
        if (first.replies.length === first.want) {
          this.waiting.shift();
          first.resolve(first.replies);
        }
      }
      this.buffer = this.buffer.subarray(at);
    } catch (err) {
      this.close(err, socket);
    }
  }

  /** Drop the connection. What waited on it fails, and the next read makes a new one. */
  close(err = new Error('closed'), socket = this.socket) {
    if (!socket || socket !== this.socket) return;
    this.socket = null;
    if (!socket.ready) this.failedAt = Date.now();
    const waiting = this.waiting.splice(0);
    socket.abandon?.(err);
    for (const { reject } of waiting) reject(err);
    socket.destroy();
  }
}
