// The address check on requests to a URL that an agent sets, and that each
// place which makes such a request uses it. The address table is shared with
// agents/pipecat/tests/test_outbound_url.py.
import { EventEmitter } from 'events';
import http from 'http';
import os from 'os';
import { readFileSync } from 'fs';
import { jest } from '@jest/globals';
import WebSocket, { WebSocketServer } from 'ws';
import axios from 'axios';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  createCheckedLookup, isBlockedAddress, isOwnAddress, outboundFetch, outboundRequestOptions, outboundSocketAgent,
} from '../lib/outbound-url.js';
import { functionHandler } from '../lib/function-handler.js';
import { McpToolBridge } from '../lib/models/mcp-tools.js';

// handler.js imports the database, which connects at import.
jest.unstable_mockModule('../lib/database.js', () => ({
  Instance: {}, Agent: {}, TransactionLog: {}, User: {}, Organisation: {},
}));
jest.unstable_mockModule('../lib/listener-transfer-overrides.js', () => ({ resolveListenerTransferOverrides: {} }));
const { default: Handler } = await import('../lib/handlers/handler.js');

const table = JSON.parse(readFileSync(new URL('./fixtures/outbound-addresses.json', import.meta.url), 'utf8'));
const REFUSED = 'The address of this request is not allowed or was not found';
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

let server;
let sockets;
let port;
let handle;

beforeAll(async () => {
  server = http.createServer((req, res) => handle(req, res));
  server.on('connection', () => { sockets += 1; });
  new WebSocketServer({ server });
  // Every address of this machine, so that a request which gets out is counted.
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
});

afterAll(() => {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  sockets = 0;
  handle = (req, res) => res.setHeader('content-type', 'application/json').end('{"ok":true}');
});

afterEach(() => {
  delete process.env.TOOLS_ALLOW_PRIVATE_ADDRESSES;
});

describe('the address rules', () => {
  test.each(table.refused)('refuses %j', (address) => expect(isBlockedAddress(address)).toBe(true));
  test.each(table.allowed)('allows %j', (address) => expect(isBlockedAddress(address)).toBe(false));

  test("finds this machine's own addresses", () => {
    const interfaces = {
      eth0: [{ address: '8.8.4.4', family: 'IPv4' }, { address: '2606:4700::5', family: 'IPv6' }],
    };
    expect(isOwnAddress('8.8.4.4', interfaces)).toBe(true);
    expect(isOwnAddress('::ffff:8.8.4.4', interfaces)).toBe(true);
    expect(isOwnAddress('2606:4700:0:0::5', interfaces)).toBe(true);
    expect(isOwnAddress('8.8.8.8', interfaces)).toBe(false);
    Object.values(os.networkInterfaces()).flat().forEach(({ address }) => expect(isOwnAddress(address)).toBe(true));
  });
});

describe('the checked lookup', () => {
  const lookup = (addresses, options = {}) => new Promise((resolve) => {
    const answer = addresses?.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    createCheckedLookup((host, opts, done) => (answer ? done(null, answer) : done(new Error('getaddrinfo ENOTFOUND x'))))(
      'tool.example.com', options, (err, address, family) => resolve({ err: err?.message, address, family }),
    );
  });

  test('gives the addresses it checked', async () => {
    expect(await lookup(['8.8.8.8'])).toEqual({ address: '8.8.8.8', family: 4 });
    expect(await lookup(['8.8.8.8', '2606:4700::5'], { all: true }))
      .toEqual({ address: [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700::5', family: 6 }] });
  });

  test('refuses a name with any address that is not public', async () => {
    expect((await lookup(['10.0.0.5'])).err).toBe(REFUSED);
    expect((await lookup(['8.8.8.8', '10.0.0.5'], { all: true })).err).toBe(REFUSED);
  });

  test('gives the same error for a name that does not resolve', async () => {
    expect((await lookup(null)).err).toBe(REFUSED);
    expect((await lookup([])).err).toBe(REFUSED);
  });
});

const restTool = (url, method = 'get') => functionHandler(
  [{ name: 'lookup', input: {} }],
  [{ name: 'lookup', implementation: 'rest', method, url, input_schema: { properties: {} } }],
  [], jest.fn(), {}, {}, {},
).then(({ function_results }) => function_results[0]);

const socketTo = (url) => new Promise((resolve) => {
  const ws = new WebSocket(url, { agent: outboundSocketAgent(url) });
  ws.on('open', () => { resolve('open'); ws.terminate(); });
  ws.on('error', (e) => resolve(e.message));
});

describe('no connection is made to this machine', () => {
  test.each(table.loopbackHosts)('for the host %s', async (host) => {
    const url = `http://${host}:${port}/`;
    const result = await restTool(url);
    expect(result.result).toBe(JSON.stringify(REFUSED));
    expect(result.error.message).toBe(REFUSED);
    expect((await restTool(url, 'post')).error.message).toBe(REFUSED);
    await expect(outboundFetch(url)).rejects.toThrow(REFUSED);
    expect(await socketTo(url.replace('http', 'ws'))).toBe(REFUSED);
    expect(sockets).toBe(0);
  });

  test('from the MCP client', async () => {
    const bridge = new McpToolBridge({
      mcpServers: [{ name: 'local', url: `http://localhost:${port}/mcp` }], keys: [], logger: quiet,
    });
    expect(await bridge.ensure()).toEqual([]);
    expect(sockets).toBe(0);
  });

  test('from the audio stream', async () => {
    const socket = Object.assign(new EventEmitter(), { close: jest.fn(), send: jest.fn() });
    const logger = { ...quiet, error: jest.fn() };
    // Its 5 second set-up timer would outlive the test.
    jest.spyOn(globalThis, 'setTimeout').mockReturnValueOnce(0);
    await Handler.prototype.handleAudio.call({ instance: { id: 'i1' }, logger }, socket);
    globalThis.setTimeout.mockRestore();
    const closed = new Promise((resolve) => { socket.close.mockImplementation(resolve); });
    socket.emit('message', JSON.stringify({ callId: 'c1', streamUrl: `ws://localhost:${port}/` }), false);
    await closed;
    socket.emit('close', 1000, '');
    expect(logger.error.mock.calls[0][0].err.message).toBe(REFUSED);
    expect(sockets).toBe(0);
  });

  test('with a proxy in the environment', async () => {
    process.env.HTTP_PROXY = `http://127.0.0.1:${port}`;
    try {
      expect((await restTool(`http://localhost:${port}/`)).error.message).toBe(REFUSED);
      expect(sockets).toBe(0);
    } finally {
      delete process.env.HTTP_PROXY;
    }
  });
});

// Lets a connection through to the stub, as one to a public host would be.
function unchecked(options, done) {
  return http.Agent.prototype.createConnection.call(this, options, done);
}

test('a redirect is checked as well', async () => {
  const { httpAgent, ...rest } = outboundRequestOptions();
  const createConnection = jest.spyOn(httpAgent, 'createConnection').mockImplementationOnce(unchecked);
  handle = (req, res) => res.writeHead(302, { location: `http://127.0.0.1:${port}/second` }).end();
  try {
    await expect(axios({ url: `http://localhost:${port}/first`, httpAgent, ...rest })).rejects.toThrow(REFUSED);
    expect(createConnection).toHaveBeenCalledTimes(2);
    expect(sockets).toBe(1);
  } finally {
    createConnection.mockRestore();
  }
});

describe('a request that is allowed', () => {
  let spy;
  beforeEach(() => { spy = jest.spyOn(outboundRequestOptions().httpAgent, 'createConnection').mockImplementation(unchecked); });
  afterEach(() => spy.mockRestore());

  test('gives what fetch gives', async () => {
    const seen = [];
    handle = (req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        seen.push({ method: req.method, type: req.headers['content-type'], auth: req.headers.authorization, body });
        if (req.url === '/empty') return res.writeHead(204).end();
        res.writeHead(404, { 'content-type': 'text/plain', 'set-cookie': ['a=1', 'b=2'] });
        return res.end('not here');
      });
    };
    const url = `http://localhost:${port}`;
    const response = await outboundFetch(new URL(`${url}/x`), {
      method: 'POST', headers: new Headers({ authorization: 'Bearer k', 'content-type': 'application/json' }), body: '{"a": 1}',
    });
    expect(response.ok).toBe(false);
    expect(response.status).toBe(404);
    expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(await response.text()).toBe('not here');
    expect(seen).toEqual([{ method: 'POST', type: 'application/json', auth: 'Bearer k', body: '{"a": 1}' }]);
    const empty = await outboundFetch(`${url}/empty`);
    expect([empty.status, empty.body]).toEqual([204, null]);
  });

  test('ends when its signal is aborted', async () => {
    handle = (req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); };
    const controller = new AbortController();
    const reader = (await outboundFetch(`http://localhost:${port}/`, { signal: controller.signal })).body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: 1\n\n');
    controller.abort();
    await expect(reader.read()).rejects.toThrow();
  });

  test('carries an MCP session', async () => {
    const mcp = new McpServer({ name: 'stub', version: '1.0.0' });
    mcp.registerTool('greet', { description: 'Greets' }, async () => ({ content: [{ type: 'text', text: 'hello' }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => 'session-1' });
    await mcp.connect(transport);
    handle = (req, res) => transport.handleRequest(req, res);
    const bridge = new McpToolBridge({
      mcpServers: [{ name: 'local', url: `http://localhost:${port}/mcp` }], keys: [], logger: quiet,
    });
    expect((await bridge.ensure()).map(({ name }) => name)).toEqual(['local_greet']);
    expect(await bridge.call('local_greet', {})).toBe('hello');
    await bridge.close();
    await mcp.close();
  });
});

describe('with TOOLS_ALLOW_PRIVATE_ADDRESSES set', () => {
  beforeEach(() => { process.env.TOOLS_ALLOW_PRIVATE_ADDRESSES = '1'; });

  test('a REST tool, fetch and a WebSocket reach this machine', async () => {
    expect(JSON.parse((await restTool(`http://127.0.0.1:${port}/`)).result)).toEqual({ ok: true });
    expect(await (await outboundFetch(`http://127.0.0.1:${port}/`)).json()).toEqual({ ok: true });
    expect(await socketTo(`ws://127.0.0.1:${port}/`)).toBe('open');
  });
});
