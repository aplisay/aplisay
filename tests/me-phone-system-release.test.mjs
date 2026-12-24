/**
 * GET /me says what the deployment's phone system accepts, so a front end
 * offers only that. No database.
 */
import fs from 'node:fs';
import yaml from 'js-yaml';
import meRoute from '../api/paths/me.js';
import { releaseSummary, PBX_RELEASES } from '../lib/pbx/release.js';

const logger = { info() { }, error() { }, debug() { }, warn() { } };

async function getMe(user) {
  const res = { locals: { user }, statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.send = (b) => { res.body = b; return res; };
  res.json = (b) => { res.body = b; return res; };
  await meRoute(logger).GET({}, res);
  return res;
}

describe('phoneSystemRelease', () => {
  let saved;
  beforeEach(() => { saved = process.env.PBX_RELEASE; });
  afterEach(() => {
    if (saved === undefined) delete process.env.PBX_RELEASE;
    else process.env.PBX_RELEASE = saved;
  });

  test('unset is the first release: no hunt, no forward, no destinations', async () => {
    delete process.env.PBX_RELEASE;
    const res = await getMe({ id: 'u1', role: 'owner', status: 'active', organisationId: 'org-1', Organisation: { id: 'org-1' } });
    expect(res.body.phoneSystemRelease).toEqual({
      release: '1',
      callSimulation: true,
      extensionTypes: ['connection', 'ring_all'],
      destinationKinds: [],
      phoneKinds: ['deskphone', 'external'],
      openingHours: false,
      phoneRules: false,
      ringsFor: false,
      builderTools: true,
      builderTeams: true,
      builderSimulation: true,
    });
  });

  test('1c adds hunt, forward, extension and outside destinations, and opening hours, but no agent', async () => {
    process.env.PBX_RELEASE = '1c';
    const { body } = await getMe({ id: 'u1', role: 'owner', status: 'active' });
    expect(body.phoneSystemRelease.release).toBe('1c');
    expect(body.phoneSystemRelease.extensionTypes).toEqual(expect.arrayContaining(['hunt', 'forward']));
    expect(body.phoneSystemRelease.extensionTypes).not.toContain('agent');
    expect(body.phoneSystemRelease.destinationKinds).toEqual(['extension', 'external']);
    expect(body.phoneSystemRelease.openingHours).toBe(true);
  });

  test('an unknown value counts as the first release', () => {
    process.env.PBX_RELEASE = 'nonsense';
    expect(releaseSummary()).toMatchObject({ release: '1', extensionTypes: ['connection', 'ring_all'] });
  });

  test('the API document lists every release the server can report, and no other', async () => {
    const doc = yaml.load(fs.readFileSync('./api/api-doc.yaml', 'utf8'));
    const { release } = doc.components.schemas.Me.properties.phoneSystemRelease.properties;
    expect(release.enum).toEqual(PBX_RELEASES);
    for (const value of PBX_RELEASES) {
      process.env.PBX_RELEASE = value;
      const { body } = await getMe({ id: 'u1', role: 'owner', status: 'active' });
      expect(release.enum).toContain(body.phoneSystemRelease.release);
      expect(body.phoneSystemRelease.release).toBe(value);
    }
  });
});
