import pino from 'pino';
import { createGcpLoggingPinoConfig } from '@google-cloud/pino-logging-gcp-config';
import { errorForLog, errorOrValueForLog } from './error-answers.js';

// pino-http builds its own `err` serializer, so index.mjs passes these to it as well.
export const serializers = { err: errorForLog, error: errorOrValueForLog, e: errorOrValueForLog };

// The headers the request log in index.mjs writes as [redacted]. A new header that
// identifies a caller goes here too: tests/request-log.test.mjs checks middleware/auth.js.
const REQUEST_HEADERS = ['authorization', 'cookie', 'x-shared-token', 'x-callctl-token', 'x-sipedge-token', 'x-appedge-token', 'x-auth-proxy-secret'];
export const requestRedaction = {
  paths: [...REQUEST_HEADERS.map((name) => `req.headers["${name}"]`), 'res.headers["set-cookie"]'],
  censor: '[redacted]',
};

const logger =
  process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging'
    ? pino(
        createGcpLoggingPinoConfig(
          {},
          {
            // set Pino log level to 'info' by default
            level: process.env.LOGLEVEL || 'info',
            serializers,
          },
        ),
      )
    : pino({
        level: process.env.LOGLEVEL || 'debug',
        depthLimit: 4,
        serializers,
        transport: {
          target: 'pino-pretty',
          options: {
            colorize: true,
          },
        },
      });

export default logger;
