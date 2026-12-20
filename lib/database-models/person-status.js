import { Model, DataTypes } from 'sequelize';

class PersonStatus extends Model {}

/**
 * What a person chose to show: available, away or do not disturb, with an
 * optional end. A table of its own, so that a change touches nothing the line
 * list's marker reads (lib/pbx/line-list.js). No row means available.
 */
export function initPersonStatus(sequelize, types = DataTypes) {
  PersonStatus.init({
    entryId: {
      type: types.UUID,
      primaryKey: true,
      references: { model: 'directory_entries', key: 'id' },
      onDelete: 'CASCADE'
    },
    organisationId: {
      type: types.STRING,
      allowNull: false,
      references: { model: 'organisations', key: 'id' },
      onDelete: 'CASCADE'
    },
    status: { type: types.STRING(16), allowNull: false },
    until: { type: types.DATE, allowNull: true },
    // The device or login that set it.
    setBy: { type: types.STRING, allowNull: true }
  }, {
    sequelize,
    timestamps: true,
    underscored: true,
    modelName: 'PersonStatus',
    tableName: 'person_statuses',
    indexes: [{ name: 'person_statuses_org', fields: ['organisation_id'] }]
  });
  return PersonStatus;
}

export { PersonStatus };
