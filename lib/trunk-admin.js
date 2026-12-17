/**
 * The operator commands of tools/agent-admin.js that make a trunk or say whose
 * it is (lib/trunk-owner.js). They take the Trunk model, so they import no
 * database code.
 *
 * @module lib/trunk-admin
 */
import { TRUNK_OWNERS, chargeableFor, ownerNotStorable, trunkOwner } from './trunk-owner.js';

const TRUNK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function checkOwner(owner) {
  if (!TRUNK_OWNERS.includes(owner)) {
    throw new Error(`Say whose trunk it is: --owner ${TRUNK_OWNERS.join(' or --owner ')}`);
  }
  const notStorable = ownerNotStorable(owner);
  if (notStorable) throw new Error(notStorable);
}

/** Make a trunk. The owner is required. */
export async function addTrunk(Trunk, { id, owner, name, outbound = true }) {
  const trunkId = String(id ?? '').trim();
  if (!TRUNK_ID_RE.test(trunkId)) throw new Error('Give the trunk id with --trunk: 1 to 128 letters, digits, ".", "_" or "-"');
  checkOwner(owner);
  if (await Trunk.findByPk(trunkId)) throw new Error(`Trunk ${trunkId} already exists: use set-trunk-owner to change its owner`);
  const trunk = await Trunk.create({
    id: trunkId, name: name ? String(name).trim() : null, outbound: !!outbound, chargeable: chargeableFor(owner),
  });
  return { id: trunk.id, owner: trunkOwner(trunk) };
}

/** Say whose an existing trunk is. */
export async function setTrunkOwner(Trunk, { id, owner }) {
  checkOwner(owner);
  const trunk = await Trunk.findByPk(String(id ?? '').trim());
  if (!trunk) throw new Error(`No trunk ${id}`);
  const before = trunkOwner(trunk);
  trunk.chargeable = chargeableFor(owner);
  await trunk.save({ fields: ['chargeable'] });
  return { id: trunk.id, before, owner: trunkOwner(trunk) };
}
