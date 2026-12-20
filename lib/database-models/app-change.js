import { Model, DataTypes } from 'sequelize';

class AppChange extends Model {}

/**
 * The change feed appedge reads by cursor: a handset or a person removed, a
 * person's lines or status changed (docs/phone-system.md, "The change feed").
 * Rows are written in id order (lib/pbx/app-changes.js) and kept two days.
 */
export function initAppChange(sequelize, types = DataTypes) {
  AppChange.init({
    id: { type: types.BIGINT, primaryKey: true, autoIncrement: true },
    // No foreign keys: a change outlives what it names.
    organisationId: { type: types.STRING, allowNull: false },
    kind: { type: types.STRING(16), allowNull: false },
    deviceId: { type: types.UUID, allowNull: true },
    entryId: { type: types.UUID, allowNull: true },
    status: { type: types.JSONB, allowNull: true }
  }, {
    sequelize,
    timestamps: true,
    updatedAt: false,
    underscored: true,
    modelName: 'AppChange',
    tableName: 'app_changes',
    indexes: [{ name: 'app_changes_created', fields: ['created_at'] }]
  });
  return AppChange;
}

export { AppChange };
