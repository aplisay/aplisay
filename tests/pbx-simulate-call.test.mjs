/**
 * The simulation of a call (POST /directory/simulate). First over the ring
 * plan's own office (tests/fixtures/pbx-office.mjs), where no row is read.
 * Then through the real route and the test database, beside the route that
 * answers call control. No test places a call.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import openapi from 'express-openapi';
import request from 'supertest';
import yaml from 'js-yaml';
import {
  setupRealDatabase,
  teardownRealDatabase,
  Organisation,
  User,
  Agent,
  Instance,
  PhoneNumber,
  PhoneRegistration,
} from './setup/database-test-wrapper.js';
import { buildRingPlan, MAX_HOPS } from '../lib/pbx/ring-plan.js';
import { indexSnapshot, withWorkedOutLines } from '../lib/pbx/snapshot.js';
import { EVENINGS_LONDON, baseSnapshot, build } from './fixtures/pbx-office.mjs';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const REALM = 'sip.simulate.test.example';
const TRUNK = `simulate-test-trunk-${randomUUID().slice(0, 8)}`;
const CALLER = '+447700900123';

// November, so London is on UTC. 2026-11-11 is a Wednesday.
const WED_NOON = new Date('2026-11-11T12:00:00Z');
const WED_1930 = new Date('2026-11-11T19:30:00Z');
const OFFICE_HOURS = { timezone: 'Europe/London', windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '17:30' }] };

const listen = async (app) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return server;
};

// Who a step rings, as the simulation and as a plan say it: the people of each step, then the phones.
const stepPeople = (step) => step.ring.steps.map((s) => s.people.map((person) => person.entryId));
const stepPhones = (step) => step.ring.steps.map((s) => s.phones.map((phone) => [phone.entryId, phone.phoneId]));
const planPeople = (plan) => plan.ring.steps.map((s) => s.memberEntryIds);
const planPhones = (plan) => plan.ring.steps.map((s) => s.legs.map((leg) => [leg.entryId, leg.phoneId]));
const notRung = (step) => (step.notRung || []).map(({ entryId, phoneId, reason }) => ({ entryId, phoneId, reason }));

describe('the simulation of a call', () => {
  let db;
  let simulateOver;
  let cleanSimulation;
  let savedEnv;

  beforeAll(async () => {
    savedEnv = { ...process.env };
    process.env.PBX_REGISTRAR_DOMAIN = REALM;
    process.env.PBX_RELEASE = '3';
    for (const name of ['PRESENCE_STORE_URL', 'PBX_HELD_NUMBERS_STAY_INSIDE', 'PBX_EMERGENCY_STAND_IN', 'PBX_SHORT_CODES']) delete process.env[name];
    await setupRealDatabase();
    db = await import('../lib/database.js');
    ({ simulateOver, cleanSimulation } = await import('../lib/pbx/simulate.js'));
  }, 60000);

  afterAll(async () => {
    process.env = savedEnv;
    await teardownRealDatabase();
  }, 60000);

  describe("over the ring plan's office", () => {
    const ext = (snapshot, id) => snapshot.extensions.find((e) => e.id === id);
    const simulate = (snapshot, body) => simulateOver(build(snapshot), cleanSimulation({ live: false, from: { number: CALLER }, ...body }));
    const planFor = (snapshot, extensionId, now) => buildRingPlan(build(snapshot), { kind: 'extension', extensionId, callerId: CALLER, hop: 0 }, { now });

    // Each office is the ring plan's own, changed as its own tests change it.
    const offices = {
      'Sales rings everyone': (s) => s,
      'Sales hunts in its members\' order': (s) => Object.assign(ext(s, 'x-200'), { type: 'hunt', params: { stepSeconds: 15 } }),
      'Sales has opening hours and rings as usual outside them': (s) => { ext(s, 'x-200').params = { openingHours: OFFICE_HOURS }; },
      'Sales sends calls to Support out of hours': (s) => {
        ext(s, 'x-200').params = { openingHours: OFFICE_HOURS, outOfHours: { kind: 'extension', extensionId: 'x-210' } };
      },
      'Sales sends calls to an outside number out of hours': (s) => {
        ext(s, 'x-200').params = { openingHours: OFFICE_HOURS, outOfHours: { kind: 'external', number: '+442079460555' } };
      },
      'Sales sends calls to an agent out of hours': (s) => {
        ext(s, 'x-200').params = { openingHours: OFFICE_HOURS, outOfHours: { kind: 'agent', instanceId: 'i-pipe' } };
      },
      'Priya is on do not disturb': (s) => { s.statuses = [{ entryId: 'e-priya', status: 'dnd', until: null }]; },
    };
    const cases = Object.keys(offices).flatMap((name) => [
      [name, '200', 'x-200', 'in hours', WED_NOON],
      [name, '200', 'x-200', 'out of hours', WED_1930],
      [name, '100', 'x-100', 'in hours', WED_NOON],
      [name, '100', 'x-100', 'out of hours', WED_1930],
    ]);

    test.each(cases)('%s: a call to %s (%s) %s names the same people and phones, in the same order, as the plan', async (name, to, extensionId, _when, at) => {
      const office = () => {
        const s = baseSnapshot();
        offices[name](s);
        return s;
      };
      const plan = planFor(office(), extensionId, at);
      const { steps } = await simulate(office(), { to, at: at.toISOString() });
      const [step] = steps;
      expect(step).toMatchObject({ step: 1, hop: 0, action: plan.action, asked: { kind: 'extension', extensionId, number: to } });
      expect(step.target).toMatchObject({ extensionId: plan.target.extensionId, number: plan.target.number, name: plan.target.name });
      expect(step.hours.open).toBe(plan.hours.open);
      expect(notRung(step)).toEqual(plan.skipped);
      if (plan.action !== 'ring') {
        expect(step.ring).toBeUndefined();
        return;
      }
      expect(stepPeople(step)).toEqual(planPeople(plan));
      expect(stepPhones(step)).toEqual(planPhones(plan));
      expect(step.ring.steps.map((s) => s.seconds)).toEqual(plan.ring.steps.map((s) => s.seconds));
      expect(step.ring).toMatchObject({ strategy: plan.ring.strategy, order: plan.ring.order, ringSeconds: plan.ring.ringSeconds });
    });

    test('the cases above ring people, send calls elsewhere, and leave phones out', async () => {
      // So that a comparison of two empty lists cannot pass for a test.
      const sales = (name, at) => {
        const s = baseSnapshot();
        offices[name](s);
        return simulate(s, { to: '200', at: at.toISOString() });
      };
      const everyone = (await sales('Sales rings everyone', WED_NOON)).steps[0];
      expect(everyone.ring.steps).toHaveLength(1);
      expect(everyone.ring.steps[0].people.map((person) => person.name)).toEqual(['Rob Parkinson', 'Priya', 'Ellie']);
      expect(everyone.ring.steps[0].phones.map((phone) => phone.label)).toEqual(['Rob desk', 'Rob home', 'Priya desk', 'Ellie desk']);

      const hunt = (await sales("Sales hunts in its members' order", WED_NOON)).steps[0];
      expect(hunt.ring.steps.map((s) => [s.step, s.afterSeconds, s.seconds, s.people[0].name])).toEqual([
        [1, 0, 15, 'Rob Parkinson'], [2, 15, 15, 'Priya'], [3, 30, 15, 'Ellie'],
      ]);

      const quiet = (await sales('Priya is on do not disturb', WED_NOON)).steps[0];
      expect(quiet.notRung).toContainEqual({
        entryId: 'e-priya', name: 'Priya', phoneId: 'p-priya-desk', label: 'Priya desk', kind: 'deskphone', reason: 'do_not_disturb',
      });
    });

    test('a phone rule stops a phone in the evening and not at noon, and the step says why', async () => {
      const evening = (await simulate(baseSnapshot(), { to: '200', at: WED_1930.toISOString() })).steps[0];
      expect(evening.notRung).toContainEqual({
        entryId: 'e-rob', name: 'Rob Parkinson', phoneId: 'p-rob-home', label: 'Rob home', kind: 'deskphone', reason: 'do_not_ring',
      });
      expect(evening.ring.steps[0].phones.map((phone) => phone.phoneId)).not.toContain('p-rob-home');
      const noon = (await simulate(baseSnapshot(), { to: '200', at: WED_NOON.toISOString() })).steps[0];
      expect(noon.ring.steps[0].phones.map((phone) => phone.phoneId)).toContain('p-rob-home');
      expect(notRung(noon).filter((row) => row.phoneId === 'p-rob-home')).toEqual([]);
    });

    test("a person's mobile rings after its delay, and shows its number", async () => {
      const [step] = (await simulate(baseSnapshot(), { to: '100', at: WED_NOON.toISOString() })).steps;
      expect(step.ring.steps[0].phones.find((phone) => phone.phoneId === 'p-rob-mobile')).toEqual({
        entryId: 'e-rob', name: 'Rob Parkinson', phoneId: 'p-rob-mobile', label: 'Rob mobile', kind: 'external', number: '+447700900310', afterSeconds: 15,
      });
      // With live facts off, nothing says whether a phone is connected.
      expect(step.ring.steps[0].phones.every((phone) => phone.connected === undefined)).toBe(true);
    });

    test('open and closed: the step says which, where the call was sent, and why', async () => {
      const office = (outOfHours) => {
        const s = baseSnapshot();
        ext(s, 'x-200').params = { openingHours: OFFICE_HOURS, outOfHours };
        return s;
      };
      const toSupport = { kind: 'extension', extensionId: 'x-210' };
      const open = (await simulate(office(toSupport), { to: '200', at: WED_NOON.toISOString() })).steps[0];
      expect(open).toMatchObject({ action: 'ring', target: { number: '200' }, hours: { open: true, set: true, timezone: 'Europe/London' } });
      expect(open.redirects).toBeUndefined();
      expect(open.because).toBeUndefined();

      const closed = (await simulate(office(toSupport), { to: '200', at: WED_1930.toISOString() })).steps[0];
      expect(closed).toMatchObject({
        asked: { kind: 'extension', number: '200', name: 'Sales' },
        action: 'ring',
        target: { number: '210', name: 'Support' },
        redirects: [{ extensionId: 'x-200', number: '200', name: 'Sales', reason: 'out_of_hours' }],
      });
      expect(stepPeople(closed)).toEqual([['e-ellie']]);

      const outside = (await simulate(office({ kind: 'external', number: '+442079460555' }), { to: '200', at: WED_1930.toISOString() })).steps[0];
      expect(outside).toMatchObject({
        action: 'forward', forward: { number: '+442079460555' }, because: 'out_of_hours', hours: { open: false, set: true }, noAnswer: { kind: 'release' },
      });

      const agent = (await simulate(office({ kind: 'agent', instanceId: 'i-pipe' }), { to: '200', at: WED_1930.toISOString() })).steps[0];
      expect(agent).toMatchObject({ action: 'agent', agent: { instanceId: 'i-pipe', agentId: 'a-1', runtime: 'pipecat' }, because: 'out_of_hours' });
      expect(agent.noAnswer).toBeUndefined();
    });

    test('every extension on the way is named when one sends the call on to another that sends it on again', async () => {
      const s = baseSnapshot();
      ext(s, 'x-200').params = { openingHours: OFFICE_HOURS, outOfHours: { kind: 'extension', extensionId: 'x-210' } };
      ext(s, 'x-210').params = { before: { kind: 'extension', extensionId: 'x-102' } };
      const [step] = (await simulate(s, { to: '200', at: WED_1930.toISOString() })).steps;
      expect(step.target).toMatchObject({ number: '102', name: 'Ellie' });
      expect(step.redirects).toEqual([
        { extensionId: 'x-200', number: '200', name: 'Sales', reason: 'out_of_hours' },
        { extensionId: 'x-210', number: '210', name: 'Support', reason: 'before' },
      ]);
    });

    test('an extension that rings nobody says what it does: a forward, a connection, an agent, and an agent that cannot take the call', async () => {
      const at = WED_NOON.toISOString();
      const first = async (to) => (await simulate(baseSnapshot(), { to, at })).steps[0];
      expect(await first('260')).toMatchObject({ action: 'forward', forward: { number: '+442079460999' }, noAnswer: { kind: 'release' } });
      expect(await first('310')).toMatchObject({ action: 'connection', connection: { connectionId: 'reg-office-pbx', digits: '310' } });
      expect(await first('400')).toMatchObject({ action: 'agent', agent: { instanceId: 'i-pipe', agentId: 'a-1', runtime: 'pipecat' } });
      expect(await first('401')).toMatchObject({ action: 'refuse', reason: 'runtime_not_supported' });
      const none = await simulate(baseSnapshot(), { to: '299', at });
      expect(none).toMatchObject({ steps: [{ asked: { kind: 'extension', extensionId: null, number: '299' }, action: 'refuse', reason: 'extension_not_found' }], end: 'ended' });
    });

    test('when nobody answers it goes on to the next extension, and ends when the last releases the call', async () => {
      const s = baseSnapshot();
      ext(s, 'x-200').params = { noAnswer: { kind: 'extension', extensionId: 'x-210' } };
      const out = await simulate(s, { to: '200', at: WED_NOON.toISOString() });
      expect(out).toMatchObject({ hops: 1, maxHops: MAX_HOPS, end: 'ended' });
      expect(out.steps).toHaveLength(2);
      expect(out.steps[0]).toMatchObject({
        step: 1, hop: 0, action: 'ring', target: { number: '200' }, noAnswer: { kind: 'extension', extensionId: 'x-210', number: '210', name: 'Support' },
      });
      expect(out.steps[1]).toMatchObject({
        step: 2, hop: 1, asked: { kind: 'extension', extensionId: 'x-210', number: '210', name: 'Support', after: 'no_answer' },
        action: 'ring', target: { number: '210' }, noAnswer: { kind: 'release' },
      });
      // The second step is the plan call control gets when it asks again, with one more hop.
      const again = buildRingPlan(build(s), { kind: 'extension', extensionId: 'x-210', callerId: CALLER, hop: 1 }, { now: WED_NOON });
      expect(stepPhones(out.steps[1])).toEqual(planPhones(again));
    });

    test('a forward that is not answered goes on too, and an outside number or an agent on no answer ends it', async () => {
      const s = baseSnapshot();
      ext(s, 'x-260').params = { noAnswer: { kind: 'extension', extensionId: 'x-200' } };
      ext(s, 'x-200').params = { noAnswer: { kind: 'external', number: '+442079460555' } };
      const out = await simulate(s, { to: '260', at: WED_NOON.toISOString() });
      expect(out.steps.map((step) => [step.action, step.noAnswer.kind])).toEqual([['forward', 'extension'], ['ring', 'external']]);
      expect(out.steps[1].noAnswer).toEqual({ kind: 'external', number: '+442079460555' });
      expect(out.end).toBe('ended');

      ext(s, 'x-200').params = { noAnswer: { kind: 'agent', instanceId: 'i-pipe' } };
      const toAgent = await simulate(s, { to: '200', at: WED_NOON.toISOString() });
      expect(toAgent.steps).toHaveLength(1);
      expect(toAgent.steps[0].noAnswer).toEqual({ kind: 'agent', instanceId: 'i-pipe', agentId: 'a-1', runtime: 'pipecat' });
    });

    // Sales, then `more` extensions one after another, each sending an unanswered call to the next.
    const chain = (more) => {
      const s = baseSnapshot();
      const ids = ['x-200', ...Array.from({ length: more }, (_, i) => `x-c${i + 1}`)];
      for (const [i, id] of ids.entries()) {
        if (i > 0) {
          s.entries.push({ id: `e-c${i}`, kind: 'team', name: `Chain ${i}` });
          s.extensions.push({ id, number: `27${i}`, type: 'ring_all', entryId: `e-c${i}`, params: {} });
          s.members.push({ extensionId: id, entryId: 'e-ellie', huntPosition: 1, keyPosition: 10 + i });
        }
        if (ids[i + 1]) ext(s, id).params = { noAnswer: { kind: 'extension', extensionId: ids[i + 1] } };
      }
      return s;
    };

    test('the hop limit: a call sent on as often as allowed ends, and once more is refused', async () => {
      const allowed = await simulate(chain(MAX_HOPS), { to: '200', at: WED_NOON.toISOString() });
      expect(allowed.steps.map((step) => [step.hop, step.action])).toEqual(Array.from({ length: MAX_HOPS + 1 }, (_, hop) => [hop, 'ring']));
      expect(allowed).toMatchObject({ hops: MAX_HOPS, end: 'ended' });

      const tooFar = await simulate(chain(MAX_HOPS + 1), { to: '200', at: WED_NOON.toISOString() });
      expect(tooFar.steps).toHaveLength(MAX_HOPS + 2);
      expect(tooFar.steps.slice(0, -1).every((step) => step.action === 'ring')).toBe(true);
      expect(tooFar.steps.at(-1)).toMatchObject({ hop: MAX_HOPS + 1, asked: { number: `27${MAX_HOPS + 1}`, after: 'no_answer' }, action: 'refuse', reason: 'too_many_hops' });
      expect(tooFar).toMatchObject({ hops: MAX_HOPS + 1, maxHops: MAX_HOPS, end: 'hop_limit' });
      // Longer still changes nothing: it stops at the refusal.
      expect((await simulate(chain(MAX_HOPS + 4), { to: '200', at: WED_NOON.toISOString() })).steps).toHaveLength(MAX_HOPS + 2);
    });

    test('the hop limit inside one plan: each extension that sends the call on before it rings counts', async () => {
      // Sales, then `more` extensions, each sending every call to the next before it rings.
      const before = (more) => {
        const s = chain(more);
        for (const extension of s.extensions) {
          if (extension.params.noAnswer) extension.params = { before: extension.params.noAnswer };
        }
        return s;
      };
      const reached = await simulate(before(MAX_HOPS), { to: '200', at: WED_NOON.toISOString() });
      expect(reached.steps).toHaveLength(1);
      expect(reached.steps[0]).toMatchObject({ hop: 0, action: 'ring', target: { number: `27${MAX_HOPS}` } });
      expect(reached.steps[0].redirects.map((row) => [row.number, row.reason])).toEqual([
        ['200', 'before'], ...Array.from({ length: MAX_HOPS - 1 }, (_, i) => [`27${i + 1}`, 'before']),
      ]);
      expect(reached).toMatchObject({ hops: 0, end: 'ended' });

      // One more, and the plan refuses the call at the last: the others are the ones that sent it on.
      const refused = await simulate(before(MAX_HOPS + 1), { to: '200', at: WED_NOON.toISOString() });
      expect(refused.steps).toHaveLength(1);
      expect(refused.steps[0]).toMatchObject({ hop: 0, action: 'refuse', reason: 'too_many_hops' });
      expect(refused.steps[0].target).toBeUndefined();
      expect(refused.steps[0].redirects.map((row) => row.number)).toEqual(['200', ...Array.from({ length: MAX_HOPS }, (_, i) => `27${i + 1}`)]);
      expect(refused).toMatchObject({ hops: 0, end: 'hop_limit' });
      // Longer still, and no extension the plan never looked at is named.
      const longer = await simulate(before(MAX_HOPS + 4), { to: '200', at: WED_NOON.toISOString() });
      expect(longer.steps[0].redirects).toEqual(refused.steps[0].redirects);

      // Sent on once after no answer, the same plan has one hop fewer to use.
      const s = before(MAX_HOPS);
      s.extensions.find((e) => e.id === 'x-210').params = { noAnswer: { kind: 'extension', extensionId: 'x-200' } };
      const later = await simulate(s, { to: '210', at: WED_NOON.toISOString() });
      expect(later.steps.map((step) => [step.hop, step.action])).toEqual([[0, 'ring'], [1, 'refuse']]);
      expect(later.steps[1].redirects.map((row) => row.number)).toEqual(['200', ...Array.from({ length: MAX_HOPS - 1 }, (_, i) => `27${i + 1}`)]);
      expect(later).toMatchObject({ hops: 1, end: 'hop_limit' });
    });

    test("a call from a person's own phone is the plan for digits dialled on its line: that phone does not ring", async () => {
      const index = build(baseSnapshot());
      const plan = buildRingPlan(index, { kind: 'dialled', lineId: 'ln-p-rob-desk-1', digits: '200' }, { now: WED_NOON });
      const out = await simulate(baseSnapshot(), { to: '200', at: WED_NOON.toISOString(), from: { kind: 'extension', number: '100', phoneId: 'p-rob-desk' } });
      expect(out.from).toEqual({ kind: 'extension', extensionId: 'x-100', number: '100', name: 'Rob Parkinson', phoneId: 'p-rob-desk', phoneLabel: 'Rob desk', lineId: 'ln-p-rob-desk-1' });
      const [step] = out.steps;
      expect(step.asked).toEqual({ kind: 'dialled', digits: '200' });
      expect(stepPhones(step)).toEqual(planPhones(plan));
      expect(notRung(step)).toEqual(plan.skipped);
      expect(notRung(step)).toContainEqual({ entryId: 'e-rob', phoneId: 'p-rob-desk', reason: 'caller_phone' });
      // With no phone named, the line with the lowest number: his desk phone's.
      const unnamed = await simulate(baseSnapshot(), { to: '200', at: WED_NOON.toISOString(), from: { kind: 'extension', number: '100' } });
      expect(unnamed.from.phoneId).toBe('p-rob-desk');

      const outside = (await simulate(baseSnapshot(), { to: '02079460123', at: WED_NOON.toISOString(), from: { kind: 'extension', number: '100' } })).steps;
      expect(outside).toEqual([{
        step: 1, hop: 0, asked: { kind: 'dialled', digits: '02079460123' }, action: 'outside',
        outside: { number: '+442079460123', presentNumber: '+442079460820', authorised: 'not_asked' },
      }]);
    });

    test('a caller that is no extension, or has no phone to call from, is refused', async () => {
      const refused = async (from) => simulate(baseSnapshot(), { to: '200', from }).then(() => null, (err) => [err.status, err.code, err.field]);
      expect(await refused({ kind: 'extension', number: '555' })).toEqual([400, 'caller_not_found', 'from']);
      // An agent's extension is on no phone, and Rob's is not on Ellie's.
      expect(await refused({ kind: 'extension', number: '400' })).toEqual([400, 'caller_has_no_line', 'from']);
      expect(await refused({ kind: 'extension', number: '100', phoneId: 'p-ellie-desk' })).toEqual([400, 'caller_has_no_line', 'from']);
      // Priya has a key for Rob's extension, so a call can be made as 100 from her desk phone. It does not ring for it.
      const fromPriyasDesk = await simulate(baseSnapshot(), { to: '100', from: { kind: 'extension', number: '100', phoneId: 'p-priya-desk' } });
      expect(fromPriyasDesk.from).toMatchObject({ number: '100', phoneId: 'p-priya-desk', phoneLabel: 'Priya desk' });
      expect(notRung(fromPriyasDesk.steps[0])).toContainEqual({ entryId: 'e-priya', phoneId: 'p-priya-desk', reason: 'caller_phone' });
    });

    test('an emergency number says what the plan would do, whatever the switches', async () => {
      const at = WED_NOON.toISOString();
      const fromRob = await simulate(baseSnapshot(), { to: '999', at, from: { kind: 'extension', number: '100' } });
      expect(fromRob.steps).toEqual([{
        step: 1, hop: 0, asked: { kind: 'dialled', digits: '999' }, action: 'emergency',
        emergency: { number: '999', presentNumber: '+442079460820', addressState: 'not_entered' },
      }]);
      expect(fromRob.end).toBe('ended');
      // With no line named: the plan for a line that is not known.
      expect((await simulate(baseSnapshot(), { to: '112', at })).steps[0]).toMatchObject({
        asked: { kind: 'dialled', digits: '112' }, action: 'emergency', emergency: { number: '112', presentNumber: null },
      });
      const off = baseSnapshot();
      off.organisation.capabilities = [];
      expect((await simulate(off, { to: '999', at, from: { kind: 'extension', number: '100' } })).steps[0].action).toBe('emergency');
      expect((await simulate(off, { to: '200', at })).steps[0]).toMatchObject({ action: 'refuse', reason: 'phone_system_disabled' });
    });

    test('the same input gives the same answer, and the answer holds no id of a plan and no SIP account', async () => {
      const s = chain(2);
      Object.assign(ext(s, 'x-200'), { type: 'hunt', params: { ...ext(s, 'x-200').params, order: 'round_robin' } });
      const body = { to: '200', at: WED_1930.toISOString() };
      const first = await simulate(s, body);
      expect(await simulate(s, body)).toEqual(first);
      expect(first.live).toEqual({ on: false, used: [] });
      // The order of a hunt comes from call records, which were not read: the members' own order, and the step says so.
      expect(first.steps[0].ring).toMatchObject({ strategy: 'hunt', order: 'round_robin', orderedBy: 'members' });
      expect(stepPeople(first.steps[0])).toEqual([['e-rob'], ['e-priya'], ['e-ellie']]);
      expect(JSON.stringify(first)).not.toMatch(/planId|username|registrar|endpoint/);
    });

    test('a draft rings the phones its changes would give a line to', () => {
      const index = build(baseSnapshot());
      const stored = [...index.lineById.values()];
      // Priya joins Support. No line is written in a dry run, so her desk phone has none for it.
      const draft = { ...baseSnapshot(), lines: stored };
      draft.members.push({ extensionId: 'x-210', entryId: 'e-priya', huntPosition: 2, keyPosition: 3 });
      const toSupport = { kind: 'extension', extensionId: 'x-210', callerId: CALLER, hop: 0 };
      const asStored = buildRingPlan(indexSnapshot(draft), toSupport, { now: WED_NOON });
      expect(asStored.skipped).toContainEqual({ entryId: 'e-priya', phoneId: 'p-priya-desk', reason: 'no_line' });

      const worked = withWorkedOutLines(draft);
      const plan = buildRingPlan(indexSnapshot(worked), toSupport, { now: WED_NOON });
      expect(plan.skipped).toEqual([]);
      expect(plan.ring.steps[0].legs.map((leg) => leg.phoneId)).toEqual(['p-ellie-desk', 'p-priya-desk']);
      // Every stored line is kept as it was, and the one new line has no number and no SIP account.
      const added = worked.lines.filter((line) => !stored.some((old) => old.id === line.id));
      expect(added).toEqual([expect.objectContaining({ phoneId: 'p-priya-desk', kind: 'extension', extensionId: 'x-210', endpoint: null })]);
      expect(worked.lines.filter((line) => line.id !== added[0].id)).toEqual(stored);
      // With nothing changed, the lines are the stored ones.
      expect(withWorkedOutLines({ ...baseSnapshot(), lines: stored }).lines).toEqual(stored);
    });

    test('what a client sends is checked, and live facts are off for another time unless asked for', () => {
      const now = new Date('2026-12-01T10:00:00Z');
      const refused = (body) => {
        try {
          cleanSimulation(body, { now });
          return null;
        } catch (err) {
          return [err.status, err.code, err.field];
        }
      };
      expect(cleanSimulation({ to: ' +44 20 7946-0810 ' }, { now })).toEqual({ to: '+442079460810', at: now, from: { kind: 'outside', number: null }, live: true, changes: null });
      expect(cleanSimulation({ to: '200', at: '2026-11-11T12:00:00Z' }, { now })).toMatchObject({ at: WED_NOON, live: false });
      expect(cleanSimulation({ to: '200', at: '2026-11-11T12:00:00Z', live: true }, { now }).live).toBe(true);
      expect(cleanSimulation({ to: '200', live: false, changes: [] }, { now })).toMatchObject({ live: false, changes: null });
      expect(cleanSimulation({ to: 'ext:200', from: { kind: 'agent', agentId: randomUUID() } }, { now }).to).toBe('ext:200');
      expect(refused({})).toEqual([400, 'invalid_request', 'to']);
      expect(refused({ to: 'Sales' })).toEqual([400, 'invalid_request', 'to']);
      expect(refused({ to: 'ext:200' })).toEqual([400, 'invalid_request', 'to']);
      // A star or a hash is dialled on a phone. It is in no number that a caller from outside calls.
      expect(refused({ to: '*100' })).toEqual([400, 'invalid_request', 'to']);
      expect(cleanSimulation({ to: '*21#', from: { kind: 'extension', number: '100' } }, { now }).to).toBe('*21#');
      expect(refused({ to: '200', at: 'teatime' })).toEqual([400, 'invalid_request', 'at']);
      expect(refused({ to: '200', at: 1 })).toEqual([400, 'invalid_request', 'at']);
      expect(refused({ to: '200', live: 'yes' })).toEqual([400, 'invalid_request', 'live']);
      expect(refused({ to: '200', changes: {} })).toEqual([400, 'invalid_request', 'changes']);
      expect(refused({ to: '200', from: 'Rob' })).toEqual([400, 'invalid_request', 'from']);
      expect(refused({ to: '200', from: { kind: 'robot' } })).toEqual([400, 'invalid_request', 'from.kind']);
      expect(refused({ to: '200', from: { number: 'withheld' } })).toEqual([400, 'invalid_request', 'from.number']);
      expect(refused({ to: '200', from: { kind: 'extension' } })).toEqual([400, 'invalid_request', 'from.number']);
      expect(refused({ to: '200', from: { kind: 'agent', agentId: 'front-desk' } })).toEqual([400, 'invalid_request', 'from.agentId']);
      expect(refused({ to: '200', from: { kind: 'agent', agentId: randomUUID(), instanceId: randomUUID() } })).toEqual([400, 'invalid_request', 'from.agentId']);
    });

    test('EVENINGS_LONDON is the rule the office has: the evening case above depends on it', () => {
      expect(baseSnapshot().rules).toEqual([expect.objectContaining({ phoneId: 'p-rob-home', schedule: EVENINGS_LONDON, action: 'do_not_ring' })]);
    });
  });

  describe('through the route, on the test database', () => {
    let app;
    let server;
    const users = {};
    const orgs = {};
    const made = {};
    const stamp = String(Date.now()).slice(-6);
    const ddi = (n) => `4420793${stamp.slice(0, 2)}${String(n).padStart(3, '0')}`;
    const mac = (n) => `000413${stamp.slice(-4)}${String(n).padStart(2, '0')}`;

    const call = (method) => (user, path, body) => {
      const req = request(server)[method](`/api${path}`).set('x-test-user', user);
      return body === undefined ? req : req.send(body);
    };
    const get = call('get');
    const post = call('post');
    const put = call('put');
    const patch = call('patch');
    const ok = async (pending, status = 200) => {
      const res = await pending;
      if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
      return res.body;
    };
    const simulate = (user, body, query = '') => post(user, `/directory/simulate${query}`, body);
    // What call control is told for the same call.
    const resolve = (body) => ok(post('ownerA', '/agent-db/pbx/resolve', { callId: randomUUID(), request: body }));

    const newOrg = async (name, capabilities = []) => {
      const id = randomUUID();
      await Organisation.create({ id, name, capabilities });
      return id;
    };
    const person = async (name, number) => {
      const { entry } = await ok(post('ownerA', '/directory/entries', { kind: 'person', name }), 201);
      const { extension } = await ok(post('ownerA', '/directory/extensions', { number, type: 'ring_all', entryId: entry.id }), 201);
      return { entry, extension };
    };
    const team = async (name, number, members) => {
      const { entry } = await ok(post('ownerA', '/directory/entries', { kind: 'team', name }), 201);
      const { extension } = await ok(post('ownerA', '/directory/extensions', { number, type: 'ring_all', entryId: entry.id, members }), 201);
      return { entry, extension };
    };
    const deskphone = async (n, label, people) => (await ok(post('ownerA', '/phones', { kind: 'deskphone', mac: mac(n), model: '710', label, people }), 201)).phone;

    // A call to Sales that this member answered, as call control records it.
    const answeredBy = async (entryId) => {
      const callId = randomUUID();
      const sales = made.sales.extension.id;
      await ok(post('ownerA', '/agent-db/pbx/calls', { id: callId, organisationId: orgs.a, metadata: { direction: 'in', extensionId: sales } }), 201);
      await ok(post('ownerA', '/agent-db/pbx/calls', { id: randomUUID(), organisationId: orgs.a, parentId: callId, metadata: { kind: 'line', entryId, extensionId: sales } }), 201);
      await ok(post('ownerA', `/agent-db/pbx/calls/${callId}/end`, { reason: 'caller_hangup', answered: true }));
    };

    // Everything a simulation could have written to, read back.
    const COUNTED = [
      'DirectoryEntry', 'Extension', 'ExtensionMember', 'Phone', 'PhonePerson', 'Line', 'PhoneChange', 'Device',
      'Call', 'CallEvent', 'UsageRecord', 'TransactionLog', 'OutboundEvent', 'PersonStatus', 'AppChange', 'ChatSession',
    ];
    const everything = async () => {
      const where = { organisationId: orgs.a };
      const counts = {};
      for (const model of COUNTED) counts[model] = await db[model].count();
      const rows = async (Model, attributes, order) => (await Model.findAll({ where, attributes, order: [[order, 'ASC']] })).map((row) => row.get({ plain: true }));
      return {
        counts,
        accounts: await PhoneRegistration.count(),
        instances: await Instance.count(),
        numbers: await rows(PhoneNumber, ['number', 'extensionId', 'instanceId', 'handler', 'updatedAt'], 'number'),
        extensions: await rows(db.Extension, ['id', 'number', 'type', 'params', 'deletedAt', 'updatedAt'], 'number'),
        entries: await rows(db.DirectoryEntry, ['id', 'name', 'deletedAt', 'updatedAt'], 'name'),
        members: await rows(db.ExtensionMember, ['extensionId', 'entryId', 'huntPosition', 'keyPosition'], 'id'),
        lines: await rows(db.Line, ['id', 'phoneId', 'position', 'extensionId', 'lineNumber', 'updatedAt'], 'lineNumber'),
        devices: (await db.Device.findAll({ attributes: ['id', 'configVersion', 'provisioningState'], order: [['id', 'ASC']] })).map((row) => row.get({ plain: true })),
        directory: (await ok(get('ownerA', '/directory/entries'))).entries,
      };
    };

    beforeAll(async () => {
      orgs.a = await newOrg('Simulation test A', ['phoneSystem']);
      orgs.b = await newOrg('Simulation test B', ['phoneSystem']);
      orgs.off = await newOrg('Simulation test, switched off');
      Object.assign(users, {
        ownerA: { id: `sim-owner-a-${stamp}`, organisationId: orgs.a, role: 'owner' },
        memberA: { id: `sim-member-a-${stamp}`, organisationId: orgs.a, role: 'member' },
        ownerB: { id: `sim-owner-b-${stamp}`, organisationId: orgs.b, role: 'owner' },
        ownerOff: { id: `sim-owner-off-${stamp}`, organisationId: orgs.off, role: 'owner' },
        knowledge: { id: `sim-knowledge-${stamp}`, organisationId: null, role: 'knowledgeService' },
      });
      await db.Trunk.create({ id: TRUNK, name: 'Simulation test trunk', handler: 'livekit' });
      for (const n of [1, 2, 3, 4, 5]) await PhoneNumber.create({ number: ddi(n), handler: 'livekit', organisationId: orgs.a, aplisayId: TRUNK });
      await PhoneNumber.create({ number: ddi(9), handler: 'livekit', organisationId: orgs.b, aplisayId: TRUNK });

      app = express();
      app.use(express.json());
      app.use((req, res, next) => {
        req.log = log;
        res.locals.user = users[req.headers['x-test-user']];
        next();
      });
      // express-openapi imports every route file at once, which jest's module
      // loader cannot do for files that share imports. Load them one by one first.
      const routeFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
        const path = `${dir}/${item.name}`;
        if (item.isDirectory()) return routeFiles(path);
        return item.name.endsWith('.js') ? [path] : [];
      });
      for (const top of ['directory', 'phones', 'phone-endpoints', 'agent-db/pbx']) {
        const files = [...(fs.existsSync(`./api/paths/${top}.js`) ? [`./api/paths/${top}.js`] : []), ...routeFiles(`./api/paths/${top}`)];
        for (const file of files) await import(`.${file}`);
      }
      await openapi.initialize({
        app,
        apiDoc: yaml.load(fs.readFileSync('./api/api-doc.yaml', 'utf8')),
        dependencies: { logger: log, voices: {}, wsServer: {} },
        paths: './api/paths',
        routesGlob: '{directory,phones,phone-endpoints,agent-db/pbx}{.js,/**/*.js}',
        promiseMode: true,
        errorMiddleware: (err, req, res, next) => res.status(err.status || 500).json(err),
      });
      server = await listen(app);

      // Rob, Priya and Ellie, each with a desk phone. Sales hunts Rob then Priya, starting after
      // whoever answered last, and sends an unanswered call to Support, where Ellie is.
      made.rob = await person('Rob Parkinson', '130');
      made.priya = await person('Priya Nair', '131');
      made.ellie = await person('Ellie Stone', '132');
      made.sales = await team('Sales', '200', [made.rob.entry.id, made.priya.entry.id]);
      made.support = await team('Support', '210', [made.ellie.entry.id]);
      made.robDesk = await deskphone(1, 'Rob desk', [made.rob.entry.id]);
      made.priyaDesk = await deskphone(2, 'Priya desk', [made.priya.entry.id]);
      made.ellieDesk = await deskphone(3, 'Ellie desk', [made.ellie.entry.id]);
      await ok(patch('ownerA', `/directory/extensions/${made.sales.extension.id}`, {
        type: 'hunt',
        params: { order: 'round_robin', stepSeconds: 15, noAnswer: { kind: 'extension', extensionId: made.support.extension.id } },
      }));
      await ok(put('ownerA', `/phone-endpoints/${ddi(1)}`, { extensionId: made.sales.extension.id }));

      // An agent listens on the third number.
      const userId = `sim-agent-owner-${stamp}`;
      await User.create({
        id: userId, organisationId: orgs.a, name: 'Agent owner', email: `sim-agent-owner-${stamp}@test.example.com`, emailVerified: true,
        phone: '+10000000000', phoneVerified: true, picture: 'https://example.com/p.png', role: 'owner',
      });
      made.agent = await Agent.create({
        name: 'Front desk agent', description: 't', modelName: 'pipecat:openai/gpt-realtime', prompt: 'You are a test agent.',
        options: {}, functions: {}, keys: [], userId, organisationId: orgs.a,
      });
      made.instance = await Instance.create({ agentId: made.agent.id, type: 'pipecat', key: 'k', userId, organisationId: orgs.a });
      await PhoneNumber.update({ instanceId: made.instance.id }, { where: { number: ddi(3), organisationId: orgs.a } });
      // And one on another runtime on the fifth.
      made.livekitAgent = await Agent.create({
        name: 'Out of hours agent', description: 't', modelName: 'livekit:openai/gpt-realtime', prompt: 'You are a test agent.',
        options: {}, functions: {}, keys: [], userId, organisationId: orgs.a,
      });
      made.livekit = await Instance.create({ agentId: made.livekitAgent.id, type: 'livekit', key: 'k', userId, organisationId: orgs.a });
      await PhoneNumber.update({ instanceId: made.livekit.id }, { where: { number: ddi(5), organisationId: orgs.a } });
    }, 120000);

    afterAll(async () => {
      if (server) await new Promise((done) => server.close(done));
      const ids = Object.values(orgs);
      const where = { organisationId: ids };
      // Foreign keys between these tables do not cascade, so clear them in order.
      for (const model of ['CallEvent', 'PersonStatus', 'Line', 'PhoneChange', 'PhonePerson', 'PhoneRule', 'Phone', 'Device', 'ExtensionMember']) {
        await db[model].destroy({ where });
      }
      await PhoneNumber.destroy({ where });
      await PhoneRegistration.destroy({ where });
      await db.Extension.destroy({ where });
      await db.DirectoryEntry.destroy({ where });
      await db.Call.destroy({ where });
      await Instance.destroy({ where });
      await Agent.destroy({ where });
      await User.destroy({ where });
      await db.Trunk.destroy({ where: { id: TRUNK } });
      await Organisation.destroy({ where: { id: ids } });
    }, 60000);

    test('a call in to a number names the same people and phones, in the same order, as call control is told', async () => {
      const asked = { kind: 'number', calledNumber: ddi(1), trunkId: TRUNK, callerId: CALLER };
      const body = { to: `+${ddi(1)}`, from: { number: CALLER } };
      const compare = async () => {
        const plan = await resolve(asked);
        const out = await ok(simulate('ownerA', body));
        expect(out.steps[0]).toMatchObject({
          step: 1, hop: 0, asked: { kind: 'number', number: `+${ddi(1)}` }, action: 'ring',
          target: { kind: 'extension', extensionId: made.sales.extension.id, number: '200', name: 'Sales', type: 'hunt', personal: false },
        });
        expect(stepPeople(out.steps[0])).toEqual(planPeople(plan));
        expect(stepPhones(out.steps[0])).toEqual(planPhones(plan));
        expect(notRung(out.steps[0])).toEqual(plan.skipped);
        return out;
      };
      const before = await compare();
      expect(stepPeople(before.steps[0])).toEqual([[made.rob.entry.id], [made.priya.entry.id]]);
      expect(before.steps[0].ring.steps.map((s) => s.phones.map((phone) => phone.label))).toEqual([['Rob desk'], ['Priya desk']]);

      // Rob answers a call to Sales, so the next one starts with Priya: for call control and for the simulation.
      await answeredBy(made.rob.entry.id);
      const after = await compare();
      expect(stepPeople(after.steps[0])).toEqual([[made.priya.entry.id], [made.rob.entry.id]]);
      expect(after.steps[0].ring).toMatchObject({ strategy: 'hunt', order: 'round_robin', orderedBy: 'calls' });
      expect(after.steps[0].ring.steps.map((s) => [s.step, s.afterSeconds, s.seconds])).toEqual([[1, 0, 15], [2, 15, 15]]);
      // A call now uses what is true now, and says which of it. No presence store here, so nothing is known of a mobile.
      expect(after.live).toEqual({ on: true, used: ['status', 'huntOrder', 'connected'] });
      const { mobilesNow } = await import('../lib/pbx/mobile-hints.js');
      expect(await mobilesNow(orgs.a)).toEqual({ dnd: new Set(), onCall: new Set(), known: false });
      expect(after.steps[0].ring.steps[0].phones[0]).toMatchObject({ kind: 'deskphone', key: 2, connected: false });

      // Nobody answers: on to Support, where the call ends.
      expect(after).toMatchObject({ hops: 1, maxHops: MAX_HOPS, end: 'ended' });
      expect(after.steps).toHaveLength(2);
      expect(after.steps[0].noAnswer).toEqual({ kind: 'extension', extensionId: made.support.extension.id, number: '210', name: 'Support' });
      const followUp = await resolve({ kind: 'extension', organisationId: orgs.a, extensionId: made.support.extension.id, callerId: CALLER, hop: 1, calledNumber: ddi(1) });
      expect(after.steps[1]).toMatchObject({
        step: 2, hop: 1, asked: { kind: 'extension', number: '210', name: 'Support', after: 'no_answer' }, action: 'ring', noAnswer: { kind: 'release' },
      });
      expect(stepPhones(after.steps[1])).toEqual(planPhones(followUp));
      expect(stepPhones(after.steps[1])).toEqual([[[made.ellie.entry.id, made.ellieDesk.id]]]);
    });

    test('with live facts off the same input always gives the same answer, whatever happens meanwhile', async () => {
      const body = { to: `+${ddi(1)}`, at: WED_NOON.toISOString(), from: { number: CALLER }, live: false };
      const first = await ok(simulate('ownerA', body));
      expect(first.live).toEqual({ on: false, used: [] });
      expect(first.steps[0].ring.orderedBy).toBe('members');
      expect(stepPeople(first.steps[0])).toEqual([[made.rob.entry.id], [made.priya.entry.id]]);
      expect(first.steps[0].ring.steps[0].phones[0].connected).toBeUndefined();
      try {
        // What is true only now changes: Priya answers a call, and Rob goes on do not disturb.
        await answeredBy(made.priya.entry.id);
        await db.PersonStatus.upsert({ entryId: made.rob.entry.id, organisationId: orgs.a, status: 'dnd', until: null });
        expect(await ok(simulate('ownerA', body))).toEqual(first);
        // Left out, `live` is off for a call at another time.
        const { live: _live, ...sameTime } = body;
        expect(await ok(simulate('ownerA', sameTime))).toEqual(first);

        // The same call with live facts sees both, as call control does.
        const now = await ok(simulate('ownerA', { to: `+${ddi(1)}`, from: { number: CALLER } }));
        const plan = await resolve({ kind: 'number', calledNumber: ddi(1), trunkId: TRUNK, callerId: CALLER });
        expect(stepPeople(now.steps[0])).toEqual(planPeople(plan));
        expect(stepPhones(now.steps[0])).toEqual(planPhones(plan));
        expect(now.steps[0].notRung).toEqual([{
          entryId: made.rob.entry.id, name: 'Rob Parkinson', phoneId: made.robDesk.id, label: 'Rob desk', kind: 'deskphone', reason: 'do_not_disturb',
        }]);
        expect(now.live.used).toEqual(expect.arrayContaining(['status', 'huntOrder']));
      } finally {
        await db.PersonStatus.destroy({ where: { organisationId: orgs.a } });
      }
    });

    test('a number an agent listens on, one that rings nothing, and one the organisation does not hold', async () => {
      const first = async (to) => (await ok(simulate('ownerA', { to }))).steps;
      expect(await first(`+${ddi(3)}`)).toEqual([{
        step: 1, hop: 0, asked: { kind: 'number', number: `+${ddi(3)}` }, action: 'agent',
        agent: { instanceId: made.instance.id, agentId: made.agent.id, runtime: 'pipecat' },
      }]);
      expect(await first(`+${ddi(4)}`)).toEqual([{ step: 1, hop: 0, asked: { kind: 'number', number: `+${ddi(4)}` }, action: 'refuse', reason: 'number_not_routed' }]);
      // Without the plus, as it is stored.
      expect((await first(ddi(4)))[0]).toMatchObject({ asked: { kind: 'number', number: `+${ddi(4)}` }, reason: 'number_not_routed' });
      // An agent on another runtime answers its number itself. Call control is never asked, and could only refuse.
      expect(await first(`+${ddi(5)}`)).toEqual([{
        step: 1, hop: 0, asked: { kind: 'number', number: `+${ddi(5)}` }, action: 'agent',
        agent: { instanceId: made.livekit.id, agentId: made.livekitAgent.id, runtime: 'livekit', ownRuntime: true },
      }]);
      expect(await resolve({ kind: 'number', calledNumber: ddi(5), trunkId: TRUNK, callerId: CALLER })).toMatchObject({ action: 'refuse', reason: 'runtime_not_supported' });
      // Another organisation's number is not known here, as if nobody held it.
      const theirs = await first(`+${ddi(9)}`);
      expect(theirs).toEqual(await first('+442079460000').then((steps) => [{ ...steps[0], asked: { kind: 'number', number: `+${ddi(9)}` } }]));
      expect(theirs[0]).toMatchObject({ action: 'refuse', reason: 'number_not_found' });
    });

    test("an agent's transfer gets the plan its target gets, and its outside calls are never judged here", async () => {
      const from = { kind: 'agent', agentId: made.agent.id, number: CALLER };
      const before = await everything();
      const toSupport = await ok(simulate('ownerA', { to: '210', from }));
      const plan = await resolve({ kind: 'agentTarget', organisationId: orgs.a, instanceId: made.instance.id, target: '210', callerId: CALLER });
      expect(toSupport.from).toEqual({ kind: 'agent', agentId: made.agent.id, instanceId: made.instance.id, number: CALLER });
      expect(toSupport.steps[0]).toMatchObject({ asked: { kind: 'agentTarget', target: '210' }, action: 'ring', target: { number: '210' } });
      expect(stepPhones(toSupport.steps[0])).toEqual(planPhones(plan));
      expect((await ok(simulate('ownerA', { to: 'ext:210', from: { kind: 'agent', instanceId: made.instance.id } }))).steps[0].target.number).toBe('210');

      expect((await ok(simulate('ownerA', { to: '999', from }))).steps).toEqual([
        { step: 1, hop: 0, asked: { kind: 'agentTarget', target: '999' }, action: 'refuse', reason: 'target_not_allowed' },
      ]);
      const unknown = randomUUID();
      const noAgent = await ok(simulate('ownerA', { to: '210', from: { kind: 'agent', agentId: unknown } }));
      expect(noAgent.steps[0]).toMatchObject({ action: 'refuse', reason: 'agent_not_available' });
      expect(noAgent.from).toEqual({ kind: 'agent', agentId: unknown, instanceId: null, number: null });
      expect((await ok(simulate('ownerA', { to: '02079460123', from }))).steps).toEqual([{
        step: 1, hop: 0, asked: { kind: 'agentTarget', target: '02079460123' }, action: 'outside',
        outside: { number: '+442079460123', presentNumber: CALLER, authorised: 'not_asked' },
      }]);
      // The outbound rules write each decision they make. None was made.
      expect(await everything()).toEqual(before);
    });

    describe("an agent's transfer that nobody answers", () => {
      const at = WED_NOON.toISOString();
      const agent = () => ({ kind: 'agent', agentId: made.agent.id, number: CALLER });
      const GOES_ON = { kind: 'agent_continues' };

      test("ends with the plan of the transfer: the agent goes on, and the target's own no answer setting is not followed", async () => {
        // Sales sends its own unanswered calls to Support. A call from outside goes on there.
        const outside = await ok(simulate('ownerA', { to: '200', at, from: { number: CALLER } }));
        expect(outside.steps.map((step) => [step.target.number, step.asked.after])).toEqual([['200', undefined], ['210', 'no_answer']]);
        expect(outside.steps[0].noAnswer).toEqual({ kind: 'extension', extensionId: made.support.extension.id, number: '210', name: 'Support' });
        expect(outside.steps[1].noAnswer).toEqual({ kind: 'release' });
        expect(outside).toMatchObject({ hops: 1, end: 'ended' });

        // The agent's transfer to it does not.
        const transfer = await ok(simulate('ownerA', { to: '200', at, from: agent() }));
        expect(transfer.steps).toHaveLength(1);
        expect(transfer.steps[0]).toMatchObject({
          step: 1, hop: 0, asked: { kind: 'agentTarget', target: '200' }, action: 'ring', target: { number: '200', name: 'Sales', type: 'hunt' },
        });
        expect(transfer.steps[0].asked.after).toBeUndefined();
        expect(transfer.steps[0].noAnswer).toEqual(GOES_ON);
        expect(transfer).toMatchObject({ hops: 0, maxHops: MAX_HOPS, end: 'ended' });
        expect(JSON.stringify(transfer)).not.toContain('no_answer');
        // The same by the other form of the target, and by the agent's deployment.
        const byExt = await ok(simulate('ownerA', { to: 'ext:200', at, from: { kind: 'agent', instanceId: made.instance.id, number: CALLER } }));
        expect(byExt.steps.map((step) => [step.target.number, step.noAnswer])).toEqual([['200', GOES_ON]]);

        // The plan call control gets for the transfer still names Support. It is call control that does not go there.
        const plan = await resolve({ kind: 'agentTarget', organisationId: orgs.a, instanceId: made.instance.id, target: '200', callerId: CALLER });
        expect(plan.noAnswer).toMatchObject({ kind: 'extension', extensionId: made.support.extension.id });
        const now = await ok(simulate('ownerA', { to: '200', from: agent() }));
        expect(stepPhones(now.steps[0])).toEqual(planPhones(plan));
        expect(now.steps.map((step) => step.noAnswer)).toEqual([GOES_ON]);
      });

      test('a hunt group as the target still lists its members in turn, as for a call from outside', async () => {
        const transfer = await ok(simulate('ownerA', { to: '200', at, from: agent() }));
        const outside = await ok(simulate('ownerA', { to: '200', at, from: { number: CALLER } }));
        expect(transfer.steps[0].ring).toEqual(outside.steps[0].ring);
        expect(transfer.steps[0].ring).toMatchObject({ strategy: 'hunt', order: 'round_robin', orderedBy: 'members' });
        expect(transfer.steps[0].ring.steps.map((s) => [s.step, s.afterSeconds, s.seconds, s.people.map((person) => person.name)])).toEqual([
          [1, 0, 15, ['Rob Parkinson']], [2, 15, 15, ['Priya Nair']],
        ]);
        expect(transfer.steps[0].ring.steps.map((s) => s.phones.map((phone) => phone.label))).toEqual([['Rob desk'], ['Priya desk']]);
      });

      test('a ring group with no setting of its own says the agent goes on too, where a call from outside ends', async () => {
        const transfer = await ok(simulate('ownerA', { to: '210', at, from: agent() }));
        expect(transfer.steps.map((step) => [step.action, step.ring.strategy, step.noAnswer])).toEqual([['ring', 'ring_all', GOES_ON]]);
        expect((await ok(simulate('ownerA', { to: '210', at }))).steps.map((step) => step.noAnswer)).toEqual([{ kind: 'release' }]);
      });

      test('what the target decides before it rings is decided as for any call, and what it rings instead is not followed either', async () => {
        const before = await everything();
        const support = made.support.extension.id;
        const sales = made.sales.extension.id;
        // Sales sends every call to Support before it rings, and Support sends its unanswered calls to Rob.
        const changes = [
          { op: 'extension.update', id: sales, fields: { params: { before: { kind: 'extension', extensionId: support } } } },
          { op: 'extension.update', id: support, fields: { params: { noAnswer: { kind: 'extension', extensionId: made.rob.extension.id } } } },
        ];
        const transfer = await ok(simulate('ownerA', { to: '200', at, from: agent(), changes }));
        expect(transfer.steps).toHaveLength(1);
        expect(transfer.steps[0]).toMatchObject({
          action: 'ring', target: { number: '210', name: 'Support' }, redirects: [{ number: '200', name: 'Sales', reason: 'before' }], noAnswer: GOES_ON,
        });
        const outside = await ok(simulate('ownerA', { to: '200', at, from: { number: CALLER }, changes }));
        expect(outside.steps.map((step) => [step.target.number, step.asked.after])).toEqual([['210', undefined], ['130', 'no_answer']]);
        expect(outside.steps[0].noAnswer).toMatchObject({ kind: 'extension', number: '130' });
        expect(await everything()).toEqual(before);
      });

      test('a forward extension as the target is one outside leg, and its own no answer setting is not followed', async () => {
        const before = await everything();
        const changes = [
          { op: 'entry.create', ref: 'accounts', entry: { kind: 'service', name: 'Accounts' } },
          {
            op: 'extension.create',
            extension: {
              number: '260', type: 'forward', entryId: '$accounts', forwardTo: '+447700900999',
              params: { noAnswer: { kind: 'extension', extensionId: made.support.extension.id } },
            },
          },
        ];
        const transfer = await ok(simulate('ownerA', { to: '260', at, from: agent(), changes }));
        expect(transfer.steps.map((step) => [step.action, step.forward, step.noAnswer])).toEqual([['forward', { number: '+447700900999' }, GOES_ON]]);
        const outside = await ok(simulate('ownerA', { to: '260', at, from: { number: CALLER }, changes }));
        expect(outside.steps.map((step) => [step.action, step.noAnswer.kind])).toEqual([['forward', 'extension'], ['ring', 'release']]);
        expect(await everything()).toEqual(before);
      });

      test('a transfer to an agent extension, an outside number and a refusal say nothing of no answer, as before', async () => {
        const before = await everything();
        const changes = [{ op: 'extension.create', extension: { number: '400', type: 'agent', instanceId: made.instance.id } }];
        const toAgent = await ok(simulate('ownerA', { to: '400', at, from: agent(), changes }));
        expect(toAgent.steps).toEqual([{
          step: 1, hop: 0, asked: { kind: 'agentTarget', target: '400' }, action: 'agent',
          target: expect.objectContaining({ kind: 'extension', number: '400', type: 'agent' }),
          hours: expect.any(Object),
          agent: { instanceId: made.instance.id, agentId: made.agent.id, runtime: 'pipecat' },
        }]);
        for (const to of ['02079460123', '999', '112', '299']) {
          const [step, ...more] = (await ok(simulate('ownerA', { to, at, from: agent() }))).steps;
          expect(more).toEqual([]);
          expect(step.noAnswer).toBeUndefined();
        }
        expect(await everything()).toEqual(before);
      });
    });

    test('an emergency number is answered with what the plan would do, and nothing is dialled', async () => {
      const before = await everything();
      const out = await ok(simulate('ownerA', { to: '999', from: { kind: 'extension', number: '130' } }));
      expect(out.steps).toEqual([{
        step: 1, hop: 0, asked: { kind: 'dialled', digits: '999' }, action: 'emergency',
        emergency: { number: '999', presentNumber: null, addressState: 'not_entered' },
      }]);
      expect(out.from).toMatchObject({ kind: 'extension', number: '130', name: 'Rob Parkinson', phoneId: made.robDesk.id, phoneLabel: 'Rob desk' });
      expect((await ok(simulate('ownerA', { to: '112' }))).steps[0].action).toBe('emergency');
      expect(await everything()).toEqual(before);
    });

    test('it writes nothing: no call, no usage, no status, no change of any phone', async () => {
      const before = await everything();
      for (const body of [
        { to: `+${ddi(1)}`, from: { number: CALLER } },
        { to: '200', at: WED_1930.toISOString() },
        { to: '210', from: { kind: 'extension', number: '130' } },
        { to: '02079460123', from: { kind: 'extension', number: '131' } },
        { to: `+${ddi(3)}` },
      ]) await ok(simulate('ownerA', body));
      expect(await everything()).toEqual(before);
    });

    describe('changes that are not saved', () => {
      // A night desk that Rob and Ellie answer, on the second number, and Sales sends its unanswered calls there.
      const nightDesk = () => [
        { op: 'entry.create', ref: 'night', entry: { kind: 'team', name: 'Night desk' } },
        { op: 'extension.create', ref: 'nightExt', extension: { number: '250', type: 'ring_all', entryId: '$night', members: [made.rob.entry.id] } },
        { op: 'member.add', extensionId: '$nightExt', entryId: made.ellie.entry.id },
        { op: 'number.route', number: `+${ddi(2)}`, extensionId: '$nightExt' },
        { op: 'extension.update', id: made.sales.extension.id, fields: { params: { noAnswer: { kind: 'extension', extensionId: '$nightExt' } } } },
      ];

      test('are tried first, and the directory is as it was afterwards', async () => {
        const before = await everything();
        const out = await ok(simulate('ownerA', { to: `+${ddi(2)}`, at: WED_NOON.toISOString(), changes: nightDesk() }));
        expect(out.draft.changes).toBe(5);
        expect(out.draft.results.map((result) => result.ok)).toEqual([true, true, true, true, true]);
        const nightExt = out.draft.results[1].id;
        // The number rings the extension that only the draft has, on the phones the draft would give a line.
        expect(out.steps).toHaveLength(1);
        expect(out.steps[0]).toMatchObject({
          asked: { kind: 'number', number: `+${ddi(2)}` }, action: 'ring',
          target: { extensionId: nightExt, number: '250', name: 'Night desk', type: 'ring_all' }, noAnswer: { kind: 'release' },
        });
        expect(out.steps[0].ring.steps[0].phones).toEqual([
          { entryId: made.rob.entry.id, name: 'Rob Parkinson', phoneId: made.robDesk.id, label: 'Rob desk', kind: 'deskphone', key: 3, lineNumber: null, afterSeconds: 0 },
          { entryId: made.ellie.entry.id, name: 'Ellie Stone', phoneId: made.ellieDesk.id, label: 'Ellie desk', kind: 'deskphone', key: 3, lineNumber: null, afterSeconds: 0 },
        ]);
        expect(out.steps[0].notRung).toBeUndefined();

        // The same draft changes where a call to Sales goes when nobody answers.
        const sales = await ok(simulate('ownerA', { to: '200', at: WED_NOON.toISOString(), changes: nightDesk() }));
        expect(sales.steps.map((step) => step.target.number)).toEqual(['200', '250']);
        expect(sales.steps[0].noAnswer).toMatchObject({ kind: 'extension', number: '250', name: 'Night desk' });

        expect(await everything()).toEqual(before);
        // As stored, the number rings nothing and Sales still goes to Support.
        expect((await ok(simulate('ownerA', { to: `+${ddi(2)}`, at: WED_NOON.toISOString() }))).steps[0]).toMatchObject({ action: 'refuse', reason: 'number_not_routed' });
        expect((await ok(simulate('ownerA', { to: '200', at: WED_NOON.toISOString() }))).steps.map((step) => step.target.number)).toEqual(['200', '210']);
        expect((await ok(simulate('ownerA', { to: '250', at: WED_NOON.toISOString() }))).steps[0]).toMatchObject({ action: 'refuse', reason: 'extension_not_found' });
      });

      test('are rolled back when one of them is refused, and the answer says which', async () => {
        const before = await everything();
        const res = await simulate('ownerA', {
          to: '250',
          changes: [
            { op: 'entry.create', ref: 'a', entry: { kind: 'team', name: 'Never made' } },
            { op: 'extension.create', extension: { number: '130', type: 'ring_all', entryId: '$a' } },
            { op: 'entry.create', entry: { kind: 'person', name: 'Not reached' } },
          ],
        });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('batch_failed');
        expect(res.body.results).toEqual([expect.objectContaining({ ok: true }), expect.objectContaining({ ok: false, code: 'extension_number_taken', field: 'number' })]);
        expect(res.body.steps).toBeUndefined();
        expect((await simulate('ownerA', { to: '250', changes: [{ op: 'entry.explode' }] })).status).toBe(400);
        expect(await everything()).toEqual(before);
      });

      test('are rolled back when the simulation itself is refused', async () => {
        const before = await everything();
        const res = await simulate('ownerA', { to: '250', from: { kind: 'extension', number: '777' }, changes: nightDesk() });
        expect({ status: res.status, code: res.body.code, field: res.body.field }).toEqual({ status: 400, code: 'caller_not_found', field: 'from' });
        expect(await everything()).toEqual(before);
      });

      test('a chain made in a draft reaches the hop limit, and leaves nothing behind', async () => {
        const before = await everything();
        // Seven extensions, the last made first so that each can name the next.
        const changes = [];
        for (let i = MAX_HOPS + 2; i >= 1; i--) {
          changes.push({ op: 'entry.create', ref: `e${i}`, entry: { kind: 'team', name: `Chain ${i}` } });
          changes.push({
            op: 'extension.create',
            ref: `x${i}`,
            extension: {
              number: `26${i}`, type: 'ring_all', entryId: `$e${i}`, members: [made.priya.entry.id],
              ...(i <= MAX_HOPS + 1 ? { params: { noAnswer: { kind: 'extension', extensionId: `$x${i + 1}` } } } : {}),
            },
          });
        }
        const out = await ok(simulate('ownerA', { to: '261', at: WED_NOON.toISOString(), changes }));
        expect(out.steps.map((step) => [step.hop, step.asked.number, step.action])).toEqual([
          [0, '261', 'ring'], [1, '262', 'ring'], [2, '263', 'ring'], [3, '264', 'ring'], [4, '265', 'ring'], [5, '266', 'ring'], [6, '267', 'refuse'],
        ]);
        expect(out).toMatchObject({ end: 'hop_limit', hops: MAX_HOPS + 1 });
        expect(out.steps.at(-1).reason).toBe('too_many_hops');
        // Priya's desk phone has four keys, so most of these ring on its overflow line.
        expect(out.steps.slice(0, -1).every((step) => step.ring.steps[0].phones.map((phone) => phone.phoneId).join() === made.priyaDesk.id)).toBe(true);
        expect(await everything()).toEqual(before);
      });
    });

    describe('who may ask', () => {
      const oneChange = () => [{ op: 'entry.update', id: made.rob.entry.id, fields: { role: 'Sales lead' } }];

      test('a user of another organisation is refused, and learns nothing of this one', async () => {
        const named = await simulate('ownerB', { to: '200' }, `?organisationId=${orgs.a}`);
        expect({ status: named.status, code: named.body.code }).toEqual({ status: 404, code: 'not_found' });
        const withChanges = await simulate('ownerB', { to: '200', changes: oneChange() }, `?organisationId=${orgs.a}`);
        expect(withChanges.status).toBe(404);
        // Their own organisation has no Sales, and does not hold this one's number.
        const own = await ok(simulate('ownerB', { to: '200' }));
        expect(own.steps).toEqual([{ step: 1, hop: 0, asked: { kind: 'extension', extensionId: null, number: '200', name: null }, action: 'refuse', reason: 'extension_not_found' }]);
        expect((await ok(simulate('ownerB', { to: `+${ddi(1)}` }))).steps[0]).toMatchObject({ action: 'refuse', reason: 'number_not_found' });
        // A change to a row of this organisation is not found from theirs.
        const reach = await simulate('ownerB', { to: '200', changes: oneChange() });
        expect({ status: reach.status, code: reach.body.code }).toEqual({ status: 400, code: 'batch_failed' });
        expect(reach.body.results).toEqual([expect.objectContaining({ ok: false, code: 'not_found' })]);
        expect((await db.DirectoryEntry.findByPk(made.rob.entry.id)).role).not.toBe('Sales lead');
      });

      test('a user who may read but not edit may simulate, and may not send changes', async () => {
        const read = await ok(simulate('memberA', { to: '200', at: WED_NOON.toISOString() }));
        expect(read.steps[0]).toMatchObject({ action: 'ring', target: { number: '200' } });
        const before = await everything();
        const refused = await simulate('memberA', { to: '200', changes: oneChange() });
        expect(refused.status).toBe(403);
        expect(refused.body.steps).toBeUndefined();
        expect(await everything()).toEqual(before);
        // An empty list is no draft.
        expect((await simulate('memberA', { to: '200', changes: [] })).status).toBe(200);
      });

      test('the knowledge service, which writes as the crawl only, may not send changes', async () => {
        expect((await simulate('knowledge', { to: '200', at: WED_NOON.toISOString() }, `?organisationId=${orgs.a}`)).status).toBe(200);
        const refused = await simulate('knowledge', { to: '200', changes: oneChange() }, `?organisationId=${orgs.a}`);
        expect({ status: refused.status, code: refused.body.code }).toEqual({ status: 403, code: 'crawl_only' });
      });

      test('an organisation without the phone system is refused as the other phone system routes refuse it', async () => {
        const off = await simulate('ownerOff', { to: '200' });
        expect({ status: off.status, body: off.body }).toEqual({ status: 403, body: (await get('ownerOff', '/phones')).body });
        expect(off.body.code).toBe('phone_system_disabled');
        const emergency = await simulate('ownerOff', { to: '999' });
        expect({ status: emergency.status, code: emergency.body.code }).toEqual({ status: 403, code: 'phone_system_disabled' });
        expect((await simulate('nobody', { to: '200' })).status).toBe(403);
      });

      test('a request that is not valid is refused before anything is read', async () => {
        for (const body of [{}, { to: 'Sales' }, { to: '200', at: 'teatime' }, { to: '200', from: { kind: 'robot' } }, { to: '200', live: 'yes' }]) {
          expect((await simulate('ownerA', body)).status).toBe(400);
        }
      });
    });
  });
});
