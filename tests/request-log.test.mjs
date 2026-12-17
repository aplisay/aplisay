import { readFileSync } from 'fs';
import { IncomingMessage, ServerResponse } from 'http';
import { Socket } from 'net';
import { Writable } from 'stream';
import { createGcpLoggingPinoConfig } from '@google-cloud/pino-logging-gcp-config';
import pino from 'pino';
import pinoHttp from 'pino-http';
import { requestRedaction, serializers } from '../lib/logger.js';

const MADE_UP = 'made-up-value';

// The request logger as index.mjs makes it.
function logOne(options, { requestHeaders = {}, responseHeaders = {} }) {
  const lines = [];
  const stream = new Writable({ write(chunk, _enc, done) { lines.push(JSON.parse(chunk)); done(); } });
  const middleware = pinoHttp({ logger: pino(options, stream), redact: requestRedaction, serializers });
  const req = new IncomingMessage(new Socket());
  req.method = 'GET';
  req.url = '/api/voices';
  Object.assign(req.headers, requestHeaders);
  const res = new ServerResponse(req);
  for (const [name, value] of Object.entries(responseHeaders)) res.setHeader(name, value);
  middleware(req, res, () => {});
  res.emit('finish');
  return lines.find((line) => line.req && line.res);
}

const formats = [
  ['plain', { serializers }],
  ['Google Cloud', createGcpLoggingPinoConfig({}, { level: 'info', serializers })],
];

describe.each(formats)('the request log, %s format', (_name, options) => {
  test.each(['authorization', 'cookie', 'x-shared-token', 'x-callctl-token', 'x-auth-proxy-secret'])(
    'writes the request header %s as [redacted]', (name) => {
      const line = logOne(options, { requestHeaders: { [name]: MADE_UP } });
      expect(line.req.headers[name]).toBe('[redacted]');
      expect(JSON.stringify(line)).not.toContain(MADE_UP);
    });

  test('writes the cookies of a response as [redacted]', () => {
    const line = logOne(options, { responseHeaders: { 'Set-Cookie': [`a=${MADE_UP}`, `b=${MADE_UP}`] } });
    expect(line.res.headers['set-cookie']).toBe('[redacted]');
    expect(JSON.stringify(line)).not.toContain(MADE_UP);
  });

  test('keeps the other headers', () => {
    const line = logOne(options, {
      requestHeaders: { 'user-agent': 'a-client/1.0' }, responseHeaders: { 'X-Example': 'kept' },
    });
    expect(line.req.headers['user-agent']).toBe('a-client/1.0');
    expect(line.res.headers['x-example']).toBe('kept');
  });
});

test('every header middleware/auth.js reads is on the list', () => {
  const source = readFileSync(new URL('../middleware/auth.js', import.meta.url), 'utf8');
  const bracketed = [...source.matchAll(/headers\??\.?\[['"]([\w-]+)['"]\]/g)].map((m) => m[1]);
  const dotted = [...source.matchAll(/headers\??\.(\w+)/g)].map((m) => m[1]);
  const read = new Set([...bracketed, ...dotted].map((name) => name.toLowerCase()));
  expect(read).toContain('x-shared-token');
  for (const name of read) expect(requestRedaction.paths).toContain(`req.headers["${name}"]`);
});
