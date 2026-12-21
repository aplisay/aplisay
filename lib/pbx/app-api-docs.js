/**
 * Shapes shared by the internal routes appedge asks, under
 * /api/agent-db/pbx/app. Internal routes are not served in /api-docs.
 */
export const refusal = (description) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/DirectoryError' } } } });

export const errorDefault = { description: 'An error occurred', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };

export const deviceInfoSchema = {
  type: 'object',
  required: ['device', 'phone', 'person', 'organisation', 'kind', 'platform'],
  properties: {
    device: { type: 'string', description: 'The device id. For a browser phone, the phone id.' },
    phone: { type: 'string' },
    person: { type: 'string', description: "The directory entry id of the device's person." },
    organisation: { type: 'string' },
    brand: { type: 'string', description: "The organisation's brand. Left out when it has none." },
    kind: { type: 'string', enum: ['browser', 'app'] },
    platform: { type: 'string', enum: ['browser', 'ios', 'android'] },
  },
};

export const deviceIdParam = { in: 'path', name: 'id', required: true, schema: { type: 'string' }, description: 'The device id. For a browser phone, the phone id.' };

export const removedOrUnknown = {
  403: refusal('`removed`, as for `POST /agent-db/pbx/app/check-device`.'),
  404: refusal('`no_device`: no device has that id.'),
};

export const jsonBody = (schema) => ({ required: true, content: { 'application/json': { schema } } });
