import { Model, DataTypes } from 'sequelize';

class AppPairingTry extends Model {}

/**
 * A wrong pairing code, or a pairing still being checked, by the address it
 * came from (lib/pbx/pairing-tries.js). Counted to limit guesses in every
 * copy of the API server alike. Holds an address, which is personal data, so
 * rows are deleted an hour after they were written.
 */
export function initAppPairingTry(sequelize, types = DataTypes) {
  AppPairingTry.init({
    id: { type: types.BIGINT, primaryKey: true, autoIncrement: true },
    // An IPv4 address, the /64 of an IPv6 address, or `unknown`.
    address: { type: types.STRING(64), allowNull: false },
  }, {
    sequelize,
    timestamps: true,
    updatedAt: false,
    underscored: true,
    modelName: 'AppPairingTry',
    tableName: 'app_pairing_tries',
    indexes: [
      { name: 'app_pairing_tries_address', fields: ['address', 'created_at'] },
      { name: 'app_pairing_tries_created', fields: ['created_at'] },
    ],
  });
  return AppPairingTry;
}

export { AppPairingTry };
