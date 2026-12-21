/**
 * A stand-in for the presence store, on this machine, that holds what call
 * control would have written. It answers only the commands the API server
 * sends, as the real server does.
 */
import net from 'node:net';

const CRLF = '\r\n';
const bulk = (value) => (value === null || value === undefined ? `$-1${CRLF}` : `$${Buffer.byteLength(String(value))}${CRLF}${value}${CRLF}`);
const array = (items) => `*${items.length}${CRLF}${items.join('')}`;

/**
 * @param {object} [opts]
 * @param {string} [opts.password]  refuse any other
 */
export async function presenceStandIn({ password = 'pw' } = {}) {
  const store = {
    data: {},
    seen: [], // the commands, in the order they came
    delayMs: 0,
    pieces: false, // send each reply one byte at a time
    sockets: new Set(),
  };
  const answer = ([name, ...args]) => {
    const value = store.data[args[0]];
    switch (name.toUpperCase()) {
      case 'GET': return bulk(value);
      case 'HGET': return bulk(value?.[args[1]]);
      case 'SMISMEMBER': return array(args.slice(1).map((member) => `:${value?.has(member) ? 1 : 0}${CRLF}`));
      case 'ZMSCORE': return array(args.slice(1).map((member) => bulk(value?.[member])));
      default: return `-NOPERM this user has no permissions to run the '${name.toLowerCase()}' command${CRLF}`;
    }
  };
  const server = net.createServer((socket) => {
    store.sockets.add(socket);
    socket.on('close', () => store.sockets.delete(socket));
    socket.on('error', () => {});
    let text = '';
    let signedIn = false;
    let queued = null;
    const handle = (command) => {
      const name = command[0].toUpperCase();
      store.seen.push(command);
      if (name === 'AUTH') {
        signedIn = command[2] === password;
        return signedIn ? `+OK${CRLF}` : `-WRONGPASS invalid username-password pair or user is disabled.${CRLF}`;
      }
      if (!signedIn) return `-NOAUTH Authentication required.${CRLF}`;
      if (name === 'CLIENT') return `+OK${CRLF}`;
      if (name === 'MULTI') { queued = []; return `+OK${CRLF}`; }
      if (name === 'EXEC') { const run = queued; queued = null; return array(run.map(answer)); }
      if (queued) { queued.push(command); return `+QUEUED${CRLF}`; }
      return answer(command);
    };
    socket.on('data', (chunk) => {
      text += chunk.toString('utf8');
      let out = '';
      for (;;) {
        const head = /^\*(\d+)\r\n/.exec(text);
        if (!head) break;
        let rest = text.slice(head[0].length);
        const command = [];
        while (command.length < Number(head[1])) {
          const size = /^\$(\d+)\r\n/.exec(rest);
          if (!size || rest.length < size[0].length + Number(size[1]) + 2) break;
          command.push(rest.slice(size[0].length, size[0].length + Number(size[1])));
          rest = rest.slice(size[0].length + Number(size[1]) + 2);
        }
        if (command.length < Number(head[1])) break;
        text = rest;
        out += handle(command);
      }
      const send = () => {
        if (!store.pieces) { socket.write(out); return; }
        for (const byte of Buffer.from(out)) socket.write(Buffer.from([byte]));
      };
      if (store.delayMs) setTimeout(send, store.delayMs);
      else send();
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  return {
    store,
    url: `redis://api:${password}@127.0.0.1:${port}`,
    /** Say who is on a call, as call control does. */
    fill(organisationId, { busy = [], ended = {}, took = {} } = {}) {
      store.data['pres:ready'] = '7';
      store.data[`pres:o:${organisationId}:busy`] = new Set(busy);
      store.data[`pres:o:${organisationId}:ended`] = ended;
      store.data[`pres:o:${organisationId}:took`] = took;
    },
    /** Say what these handsets say of themselves, and until when: `{ dnd: { id: ms }, call: { id: ms } }`. */
    handsets(organisationId, { dnd = {}, call = {} } = {}) {
      store.data[`pres:o:${organisationId}:mobile:dnd`] = dnd;
      store.data[`pres:o:${organisationId}:mobile:call`] = call;
    },
    drop() { for (const socket of store.sockets) socket.destroy(); },
    async close() {
      this.drop();
      await new Promise((resolve) => { server.close(resolve); });
    },
  };
}
