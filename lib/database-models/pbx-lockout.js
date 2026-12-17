import { Model, DataTypes, Op } from 'sequelize';

class PbxLockout extends Model {}

/**
 * Something the SIP edge or the provisioning service saw about a phone line
 * that a person may need to know: a line locked after failed passwords, a
 * line whose registration goes back and forth between two addresses, a phone
 * whose certificate names another phone. Holds a source address, which is
 * personal data, so rows are deleted after PBX_LOCKOUT_KEEP_DAYS
 * (lib/pbx/lockouts.js).
 */
export function initPbxLockout(sequelize, types = DataTypes) {
  PbxLockout.init({
    id: { type: types.UUID, primaryKey: true, defaultValue: types.UUIDV4 },
    // Who wrote it, and its id there: a sipedge node and its lockout row id, or
    // `provisioning` and a fetch log id. The pair is unique, so a row sent twice is one.
    node: { type: types.STRING(255), allowNull: false },
    sourceId: { type: types.STRING(64), allowNull: false },
    kind: { type: types.STRING(32), allowNull: false },
    reason: { type: types.STRING(64), allowNull: true },
    // No foreign keys: the row outlives the line, phone and account it names.
    organisationId: { type: types.STRING, allowNull: true },
    registrationId: { type: types.UUID, allowNull: true },
    lineId: { type: types.UUID, allowNull: true },
    phoneId: { type: types.UUID, allowNull: true },
    deviceId: { type: types.UUID, allowNull: true },
    username: { type: types.STRING(64), allowNull: true },
    address: { type: types.STRING(64), allowNull: true },
    otherAddress: { type: types.STRING(64), allowNull: true },
    seconds: { type: types.INTEGER, allowNull: true },
    offences: { type: types.INTEGER, allowNull: true },
    occurredAt: { type: types.DATE, allowNull: false },
    // The alarm: the row that took its kind and subject for the day holds the day and the retries.
    subject: { type: types.STRING(64), allowNull: true },
    noticeDay: { type: types.STRING(10), allowNull: true },
    noticeAttempts: { type: types.INTEGER, allowNull: false, defaultValue: 0 },
    noticeRetryAt: { type: types.DATE, allowNull: true },
    // The last alarm of its kind that the organisation gets that day (ALARMS_PER_DAY).
    lastToday: { type: types.BOOLEAN, allowNull: false, defaultValue: false },
    // When this row's alarm was decided: sent, left to the day's alarm already taken, or over the day's limit.
    // A row that should raise one and has none was cut short, and the sweep raises it.
    alarmDecidedAt: { type: types.DATE, allowNull: true },
  }, {
    sequelize,
    timestamps: true,
    updatedAt: false,
    underscored: true,
    modelName: 'PbxLockout',
    tableName: 'pbx_lockouts',
    indexes: [
      { name: 'pbx_lockouts_source', unique: true, fields: ['node', 'source_id'] },
      { name: 'pbx_lockouts_org', fields: ['organisation_id', 'occurred_at'] },
      { name: 'pbx_lockouts_line', fields: ['registration_id', 'occurred_at'] },
      { name: 'pbx_lockouts_created', fields: ['created_at'] },
      { name: 'pbx_lockouts_notice_day', unique: true, fields: ['kind', 'subject', 'notice_day'], where: { notice_day: { [Op.ne]: null } } },
      { name: 'pbx_lockouts_notice_retry', fields: ['notice_retry_at'], where: { notice_retry_at: { [Op.ne]: null } } },
      { name: 'pbx_lockouts_org_day', fields: ['organisation_id', 'kind', 'notice_day'], where: { notice_day: { [Op.ne]: null } } },
      { name: 'pbx_lockouts_undecided', fields: ['occurred_at'], where: { alarm_decided_at: null, subject: { [Op.ne]: null } } },
    ],
  });
  return PbxLockout;
}

export { PbxLockout };
