import { Model, DataTypes } from 'sequelize';

class AppDevice extends Model {}
class AppPairingCode extends Model {}

/**
 * A handset paired to a phone of kind `app` (docs/phone-system.md, "App
 * phones"). A phone has any number of them, and all ring. The device and
 * hint tokens are kept only as SHA-256 hashes. The push key is given to
 * appedge in the clear, so it is kept encrypted when CREDENTIALS_KEY is set.
 */
export function initAppDevice(sequelize, types = DataTypes) {
  AppDevice.init({
    id: { type: types.UUID, primaryKey: true, defaultValue: types.UUIDV4 },
    organisationId: {
      type: types.STRING,
      allowNull: false,
      references: { model: 'organisations', key: 'id' },
      onDelete: 'CASCADE'
    },
    phoneId: {
      type: types.UUID,
      allowNull: false,
      references: { model: 'phones', key: 'id' },
      onDelete: 'CASCADE'
    },
    // The person the device was paired for. It works only while the phone still rings for that person first.
    entryId: { type: types.UUID, allowNull: false },
    name: { type: types.STRING(60), allowNull: false },
    platform: { type: types.STRING(16), allowNull: false },
    deviceTokenHash: { type: types.STRING(64), allowNull: false },
    hintTokenHash: { type: types.STRING(64), allowNull: false },
    pushKey: { type: types.TEXT, allowNull: false },
    pushType: { type: types.STRING(8), allowNull: true },
    pushToken: { type: types.TEXT, allowNull: true },
    pushSandbox: { type: types.BOOLEAN, allowNull: true },
    pushSetAt: { type: types.DATE, allowNull: true },
    pairedBy: { type: types.STRING, allowNull: true },
    pairedFrom: { type: types.STRING(64), allowNull: true },
    lastCheckedAt: { type: types.DATE, allowNull: true },
    removedAt: { type: types.DATE, allowNull: true },
    removedBy: { type: types.STRING, allowNull: true },
    removedWhy: { type: types.STRING(32), allowNull: true }
  }, {
    sequelize,
    timestamps: true,
    underscored: true,
    modelName: 'AppDevice',
    tableName: 'app_devices',
    indexes: [
      { name: 'app_devices_device_token', unique: true, fields: ['device_token_hash'] },
      { name: 'app_devices_hint_token', unique: true, fields: ['hint_token_hash'] },
      { name: 'app_devices_phone', fields: ['phone_id'], where: { removed_at: null } },
      { name: 'app_devices_org', fields: ['organisation_id'], where: { removed_at: null } }
    ]
  });
  return AppDevice;
}

/**
 * A six-digit code that pairs one handset, made by "Add my mobile". It works
 * once, for two minutes. No two live codes have the same digits.
 */
export function initAppPairingCode(sequelize, types = DataTypes) {
  AppPairingCode.init({
    codeHash: { type: types.STRING(64), primaryKey: true },
    organisationId: {
      type: types.STRING,
      allowNull: false,
      references: { model: 'organisations', key: 'id' },
      onDelete: 'CASCADE'
    },
    phoneId: {
      type: types.UUID,
      allowNull: false,
      references: { model: 'phones', key: 'id' },
      onDelete: 'CASCADE'
    },
    entryId: { type: types.UUID, allowNull: false },
    userId: { type: types.STRING, allowNull: false },
    expiresAt: { type: types.DATE, allowNull: false },
    usedAt: { type: types.DATE, allowNull: true },
    deviceId: { type: types.UUID, allowNull: true }
  }, {
    sequelize,
    timestamps: true,
    updatedAt: false,
    underscored: true,
    modelName: 'AppPairingCode',
    tableName: 'app_pairing_codes',
    indexes: [
      { name: 'app_pairing_codes_phone', fields: ['phone_id'], where: { used_at: null } },
      { name: 'app_pairing_codes_expires', fields: ['expires_at'] }
    ]
  });
  return AppPairingCode;
}

export { AppDevice, AppPairingCode };
