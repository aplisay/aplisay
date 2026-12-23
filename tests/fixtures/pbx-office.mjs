/**
 * A small office, for the tests of the ring plan and of what is built on it.
 * Rob (100), Priya (101) and Ellie (102), and a Sales team (200) with all
 * three as members. Line keys are worked out with workOutLines, the same way
 * the reconciler does it.
 */
import { indexSnapshot, linesInput } from '../../lib/pbx/snapshot.js';
import { workOutLines } from '../../lib/pbx/lines.js';

export const REGISTRAR = 'sip.phones.example.net';

export const EVENINGS_LONDON = { timezone: 'Europe/London', windows: [{ days: [1, 2, 3, 4, 5, 6, 7], from: '18:00', to: '08:00' }] };

export function baseSnapshot() {
  return {
    organisation: { id: 'org-1', capabilities: ['phoneSystem'], mainNumber: '+442079460801' },
    entries: [
      { id: 'e-rob', kind: 'person', name: 'Rob Parkinson' },
      { id: 'e-priya', kind: 'person', name: 'Priya' },
      { id: 'e-ellie', kind: 'person', name: 'Ellie' },
      { id: 'e-sales', kind: 'team', name: 'Sales' },
      { id: 'e-support', kind: 'team', name: 'Support' },
      { id: 'e-accounts', kind: 'service', name: 'Accounts' },
      { id: 'e-office', kind: 'service', name: 'Office PBX' },
    ],
    extensions: [
      { id: 'x-100', number: '100', type: 'ring_all', entryId: 'e-rob', params: {} },
      { id: 'x-101', number: '101', type: 'ring_all', entryId: 'e-priya', params: {} },
      { id: 'x-102', number: '102', type: 'ring_all', entryId: 'e-ellie', params: {} },
      { id: 'x-200', number: '200', type: 'ring_all', entryId: 'e-sales', params: {} },
      { id: 'x-210', number: '210', type: 'ring_all', entryId: 'e-support', params: {} },
      { id: 'x-260', number: '260', type: 'forward', entryId: 'e-accounts', forwardTo: '+442079460999', params: {} },
      { id: 'x-310', number: '310', type: 'connection', entryId: 'e-office', connectionId: 'reg-office-pbx', params: {} },
      { id: 'x-400', number: '400', type: 'agent', entryId: null, instanceId: 'i-pipe', params: {} },
      { id: 'x-401', number: '401', type: 'agent', entryId: null, instanceId: 'i-lk', params: {} },
    ],
    members: [
      { extensionId: 'x-100', entryId: 'e-rob', huntPosition: 1, keyPosition: null },
      { extensionId: 'x-100', entryId: 'e-priya', huntPosition: 2, keyPosition: 1 },
      { extensionId: 'x-101', entryId: 'e-priya', huntPosition: 1, keyPosition: null },
      { extensionId: 'x-102', entryId: 'e-ellie', huntPosition: 1, keyPosition: null },
      { extensionId: 'x-200', entryId: 'e-rob', huntPosition: 1, keyPosition: 1 },
      { extensionId: 'x-200', entryId: 'e-priya', huntPosition: 2, keyPosition: 2 },
      { extensionId: 'x-200', entryId: 'e-ellie', huntPosition: 3, keyPosition: 1 },
      { extensionId: 'x-210', entryId: 'e-ellie', huntPosition: 1, keyPosition: 2 },
    ],
    phones: [
      { id: 'p-rob-desk', kind: 'deskphone', label: 'Rob desk', capacity: 6, labelChars: 10 },
      { id: 'p-rob-home', kind: 'deskphone', label: 'Rob home', capacity: 6, labelChars: 12 },
      { id: 'p-rob-mobile', kind: 'external', label: 'Rob mobile', capacity: 0, number: '+447700900310', ringDelay: 15, shows: 'caller', keyToAnswer: null },
      { id: 'p-priya-desk', kind: 'deskphone', label: 'Priya desk', capacity: 6, labelChars: 12 },
      { id: 'p-ellie-desk', kind: 'deskphone', label: 'Ellie desk', capacity: 6, labelChars: 12 },
    ],
    phonePeople: [
      { phoneId: 'p-rob-desk', entryId: 'e-rob', position: 1 },
      { phoneId: 'p-rob-home', entryId: 'e-rob', position: 1 },
      { phoneId: 'p-rob-mobile', entryId: 'e-rob', position: 1 },
      { phoneId: 'p-priya-desk', entryId: 'e-priya', position: 1 },
      { phoneId: 'p-ellie-desk', entryId: 'e-ellie', position: 1 },
    ],
    rules: [
      { phoneId: 'p-rob-home', appliesTo: 'shared', extensionIds: null, schedule: EVENINGS_LONDON, action: 'do_not_ring', enabled: true },
    ],
    numbers: [
      { number: '+442079460801', extensionId: null, trunkId: 't-1' },
      { number: '+442079460810', extensionId: 'x-200', trunkId: 't-1' },
      { number: '+442079460820', extensionId: 'x-100', trunkId: 't-1' },
      { number: '+442079460860', extensionId: 'x-260', trunkId: 't-1' },
    ],
    connections: [{ id: 'reg-office-pbx' }],
    instances: [
      { id: 'i-pipe', agentId: 'a-1', runtime: 'pipecat' },
      { id: 'i-lk', agentId: 'a-2', runtime: 'livekit' },
    ],
    unregistered: ['p-ellie-desk'],
  };
}

/** Works out each phone's lines, gives them ids, numbers and endpoints, and indexes the result. */
export function build(snapshot) {
  const before = indexSnapshot({ ...snapshot, lines: [] });
  const lines = [];
  let lineNumber = 100200;
  for (const phone of snapshot.phones) {
    for (const slot of workOutLines(linesInput(before, phone))) {
      const id = `ln-${phone.id}-${slot.position}`;
      lines.push({
        id,
        phoneId: phone.id,
        position: slot.position,
        kind: slot.kind,
        extensionId: slot.extensionId ?? null,
        covers: slot.covers ?? null,
        lineNumber: ++lineNumber,
        endpoint: phone.kind === 'deskphone'
          ? { id: `ep-${id}`, username: `u-${id}`, registrar: REGISTRAR, registered: !(snapshot.unregistered || []).includes(phone.id), lastSeenAt: null }
          : null,
      });
    }
  }
  return indexSnapshot({ ...snapshot, lines });
}
