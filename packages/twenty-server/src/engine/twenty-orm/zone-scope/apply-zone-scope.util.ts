// SPDX-License-Identifier: AGPL-3.0
// Macssen zone scope: restricts a role to the accounts and zones assigned to it.
// Design and env reference: ./README.md
import { Logger } from '@nestjs/common';

import { isDefined } from 'twenty-shared/utils';

import { isUserAuthContext } from 'src/engine/core-modules/auth/guards/is-user-auth-context.guard';
import { type WorkspaceAuthContext } from 'src/engine/core-modules/auth/types/workspace-auth-context.type';
import { type FlatObjectMetadata } from 'src/engine/metadata-modules/flat-object-metadata/types/flat-object-metadata.type';
import { findFlatEntityByIdInFlatEntityMaps } from 'src/engine/metadata-modules/flat-entity/utils/find-flat-entity-by-id-in-flat-entity-maps.util';
import { belongsToTwentyStandardApp } from 'src/engine/metadata-modules/utils/belongs-to-twenty-standard-app.util';
import { RelationType } from 'src/engine/metadata-modules/field-metadata/interfaces/relation-type.interface';
import { type WorkspaceInternalContext } from 'src/engine/twenty-orm/interfaces/workspace-internal-context.interface';
import { type WorkspaceSelectQueryBuilder } from 'src/engine/twenty-orm/query-builder/workspace-select-query-builder';
import {
  type WorkspaceRelationShape,
  type WorkspaceTableShape,
} from 'src/engine/twenty-orm/table-shape/types/workspace-table-shape.type';
import { resolveRoleIdsFromAuthContext } from 'src/engine/twenty-orm/utils/resolve-role-ids-from-auth-context.util';
import {
  type ZoneScopeConfig,
  getZoneScopeConfig,
} from 'src/engine/twenty-orm/zone-scope/zone-scope-config.util';
import { escapeIdentifier } from 'src/engine/workspace-manager/workspace-migration/utils/remove-sql-injection.util';

export type ZoneScopeContext = {
  authContext: WorkspaceAuthContext;
  internalContext: WorkspaceInternalContext;
  tableShapeByObjectMetadataId: (
    objectMetadataId: string,
  ) => WorkspaceTableShape;
  shouldBypassPermissionChecks: boolean;
};

export type ZoneScopeSqlFragment = {
  sql: string;
  parameters: Record<string, unknown>;
};

export type ZoneScopeObjectKind =
  | 'company'
  | 'person'
  | 'pair'
  | 'assignment'
  | 'owner'
  | 'inherit'
  | 'readOnly'
  | 'dependent'
  | 'linked'
  | 'denied';

const SQL_FALSE = 'FALSE';
const ZONE_SCOPE_LOGGER = new Logger('ZoneScope');
const SEDE_CONTACTS_FIELD_NAME = 'contactos';
const CREATED_BY_MEMBER_COLUMN = 'createdByWorkspaceMemberId';

type AssignmentColumns = {
  table: string;
  hasDeletedAtColumn: boolean;
  member: string;
  company: string;
  zones: string;
  exclusive: string;
  validFrom: string;
  validUntil: string;
};

export type ZoneScopeBuildState = {
  context: ZoneScopeContext;
  config: ZoneScopeConfig;
  // Placeholder of the member id, null when the caller has no member.
  memberIdSql: string | null;
  assignment: AssignmentColumns | null;
  nextAliasIndex: number;
};

const quote = escapeIdentifier;

const ref = (alias: string, columnName: string) =>
  `${quote(alias)}.${quote(columnName)}`;

const tableSql = (tableShape: WorkspaceTableShape) =>
  `${quote(tableShape.schemaName)}.${quote(tableShape.tableName)}`;

const hasColumn = (tableShape: WorkspaceTableShape, columnName: string) =>
  isDefined(tableShape.columnShapeByColumnName[columnName]);

const nextAlias = (state: ZoneScopeBuildState, prefix: string) =>
  `zoneScope${prefix}${state.nextAliasIndex++}`;

export const findZoneScopeTableShape = (
  context: ZoneScopeContext,
  nameSingular: string,
): WorkspaceTableShape | undefined => {
  const objectMetadataId =
    context.internalContext.objectIdByNameSingular[nameSingular];

  if (!isDefined(objectMetadataId)) {
    return undefined;
  }

  try {
    return context.tableShapeByObjectMetadataId(objectMetadataId);
  } catch {
    return undefined;
  }
};

const manyToOneRelations = (
  tableShape: WorkspaceTableShape,
  targetObjectMetadataId: string,
): (WorkspaceRelationShape & { joinColumnName: string })[] =>
  Object.values(tableShape.relationShapeByFieldName).filter(
    (
      relationShape,
    ): relationShape is WorkspaceRelationShape & {
      joinColumnName: string;
    } =>
      relationShape.relationType === RelationType.MANY_TO_ONE &&
      relationShape.targetObjectMetadataId === targetObjectMetadataId &&
      isDefined(relationShape.joinColumnName),
  );

const manyToOneColumn = (
  tableShape: WorkspaceTableShape,
  fieldName: string,
  targetObjectMetadataId?: string,
): string | undefined => {
  const relationShape = tableShape.relationShapeByFieldName[fieldName];

  if (
    relationShape?.relationType !== RelationType.MANY_TO_ONE ||
    (isDefined(targetObjectMetadataId) &&
      relationShape.targetObjectMetadataId !== targetObjectMetadataId)
  ) {
    return undefined;
  }

  return relationShape.joinColumnName;
};

const resolveConfiguredObjectKind = (
  config: ZoneScopeConfig,
  nameSingular: string,
): ZoneScopeObjectKind | null => {
  if (nameSingular === config.companyObjectNameSingular) {
    return 'company';
  }

  if (nameSingular === config.personObjectNameSingular) {
    return 'person';
  }

  if (
    config.pairObjects.some((object) => object.nameSingular === nameSingular)
  ) {
    return 'pair';
  }

  if (nameSingular === config.assignment.objectNameSingular) {
    return 'assignment';
  }

  if (
    config.ownerObjects.some((object) => object.nameSingular === nameSingular)
  ) {
    return 'owner';
  }

  if (
    config.inheritObjects.some((object) => object.nameSingular === nameSingular)
  ) {
    return 'inherit';
  }

  if (config.readOnlyObjectNamesSingular.includes(nameSingular)) {
    return 'readOnly';
  }

  if (config.dependentObjectNamesSingular.includes(nameSingular)) {
    return 'dependent';
  }

  if (
    isDefined(config.junctionObjectNameByLinkedObjectNameSingular[nameSingular])
  ) {
    return 'linked';
  }

  return null;
};

// Standard Twenty objects missing from the config keep upstream behaviour.
// Any other object (custom, from an app, or a misspelled config entry) is
// denied to the scoped role until it is configured.
export const resolveZoneScopeObjectKind = (
  context: ZoneScopeContext,
  config: ZoneScopeConfig,
  objectMetadataId: string,
): ZoneScopeObjectKind | null => {
  const flatObjectMetadata = findFlatEntityByIdInFlatEntityMaps({
    flatEntityId: objectMetadataId,
    flatEntityMaps: context.internalContext.flatObjectMetadataMaps,
  });

  if (!isDefined(flatObjectMetadata)) {
    return 'denied';
  }

  const configuredKind = resolveConfiguredObjectKind(
    config,
    flatObjectMetadata.nameSingular,
  );

  if (isDefined(configuredKind)) {
    return configuredKind;
  }

  return belongsToTwentyStandardApp(flatObjectMetadata) ? null : 'denied';
};

const listConfiguredObjectNames = (config: ZoneScopeConfig): string[] => [
  config.sedeObjectNameSingular,
  config.assignment.objectNameSingular,
  ...config.pairObjects.map((object) => object.nameSingular),
  ...config.ownerObjects.map((object) => object.nameSingular),
  ...config.inheritObjects.map((object) => object.nameSingular),
  ...config.readOnlyObjectNamesSingular,
  ...config.dependentObjectNamesSingular,
  ...Object.entries(config.junctionObjectNameByLinkedObjectNameSingular).flat(),
];

const warnedWorkspaceIds = new Set<string>();

// A configured name missing from the workspace usually is a typo. The object
// it meant is already denied as unconfigured; this only makes it visible.
const warnAboutMissingConfiguredObjects = (
  context: ZoneScopeContext,
  config: ZoneScopeConfig,
) => {
  const { workspaceId, objectIdByNameSingular } = context.internalContext;

  if (warnedWorkspaceIds.has(workspaceId)) {
    return;
  }

  warnedWorkspaceIds.add(workspaceId);

  const missingNames = [...new Set(listConfiguredObjectNames(config))].filter(
    (nameSingular) => !isDefined(objectIdByNameSingular[nameSingular]),
  );

  if (missingNames.length > 0) {
    ZONE_SCOPE_LOGGER.error(
      `Zone scope objects missing in workspace ${workspaceId}: ${missingNames.join(', ')}`,
    );
  }
};

// Every column of the assignment object is required: a partial object means
// the workspace is misconfigured, and the caller then sees nothing.
const resolveAssignmentColumns = (
  context: ZoneScopeContext,
  config: ZoneScopeConfig,
): AssignmentColumns | null => {
  const tableShape = findZoneScopeTableShape(
    context,
    config.assignment.objectNameSingular,
  );
  const companyObjectMetadataId =
    context.internalContext.objectIdByNameSingular[
      config.companyObjectNameSingular
    ];

  if (!isDefined(tableShape) || !isDefined(companyObjectMetadataId)) {
    return null;
  }

  const member = manyToOneColumn(tableShape, config.assignment.memberFieldName);
  const company = manyToOneColumn(
    tableShape,
    config.assignment.companyFieldName,
    companyObjectMetadataId,
  );
  const { zonesFieldName, exclusiveFieldName, validFromFieldName } =
    config.assignment;
  const validUntil = config.assignment.validUntilFieldName;

  if (
    !isDefined(member) ||
    !isDefined(company) ||
    ![zonesFieldName, exclusiveFieldName, validFromFieldName, validUntil].every(
      (columnName) => hasColumn(tableShape, columnName),
    )
  ) {
    return null;
  }

  return {
    table: tableSql(tableShape),
    hasDeletedAtColumn: tableShape.hasDeletedAtColumn,
    member,
    company,
    zones: zonesFieldName,
    exclusive: exclusiveFieldName,
    validFrom: validFromFieldName,
    validUntil,
  };
};

export const createZoneScopeBuildState = ({
  context,
  config,
  memberIdParameter,
  parameters,
}: {
  context: ZoneScopeContext;
  config: ZoneScopeConfig;
  memberIdParameter: string;
  parameters: Record<string, unknown>;
}): ZoneScopeBuildState => {
  const { authContext } = context;
  const hasMember = isUserAuthContext(authContext);

  if (hasMember) {
    parameters[memberIdParameter] = authContext.workspaceMemberId;
  }

  return {
    context,
    config,
    memberIdSql: hasMember ? `:${memberIdParameter}` : null,
    assignment: resolveAssignmentColumns(context, config),
    nextAliasIndex: 0,
  };
};

// An assignment row counts while it is not deleted and today is inside its
// optional validity window.
const activeAssignmentSql = (
  assignment: AssignmentColumns,
  alias: string,
): string =>
  [
    assignment.hasDeletedAtColumn ? `${ref(alias, 'deletedAt')} IS NULL` : '',
    `(${ref(alias, assignment.validFrom)} IS NULL OR ${ref(alias, assignment.validFrom)} <= CURRENT_DATE)`,
    `(${ref(alias, assignment.validUntil)} IS NULL OR ${ref(alias, assignment.validUntil)} >= CURRENT_DATE)`,
  ]
    .filter((condition) => condition.length > 0)
    .join(' AND ');

const zonesEmptySql = (assignment: AssignmentColumns, alias: string) =>
  `COALESCE(cardinality(${ref(alias, assignment.zones)}), 0) = 0`;

const zoneInRowSql = (
  assignment: AssignmentColumns,
  alias: string,
  zoneSql: string,
) => `${zoneSql}::text = ANY(${ref(alias, assignment.zones)}::text[])`;

// Uses the assignment rows of the current member only. Null when the caller
// has no member or the assignment object is unusable (fail closed).
const memberRowsSql = (
  state: ZoneScopeBuildState,
  alias: string,
): string | null => {
  const { assignment, memberIdSql } = state;

  if (!isDefined(assignment) || !isDefined(memberIdSql)) {
    return null;
  }

  return `${assignment.table} ${quote(alias)} WHERE ${ref(alias, assignment.member)} = ${memberIdSql} AND ${activeAssignmentSql(assignment, alias)}`;
};

// Distinct zones named by the member's active rows, as a text[] expression.
export const buildMemberZonesArraySql = (
  state: ZoneScopeBuildState,
): string => {
  const alias = nextAlias(state, 'Zones');
  const rows = memberRowsSql(state, alias);

  if (!isDefined(rows)) {
    return 'ARRAY[]::text[]';
  }

  return `ARRAY(SELECT DISTINCT unnest(${ref(alias, (state.assignment as AssignmentColumns).zones)})::text FROM ${rows})`;
};

// An exclusive row naming the company takes it out of every generic zonal
// portfolio, in its zones or everywhere when it has none. Any member's row counts.
const blockedByExclusiveSql = (
  state: ZoneScopeBuildState,
  companyIdSql: string,
  zoneSql: string,
): string => {
  const assignment = state.assignment as AssignmentColumns;
  const alias = nextAlias(state, 'Exclusive');

  return `EXISTS (SELECT 1 FROM ${assignment.table} ${quote(alias)} WHERE ${ref(alias, assignment.company)} = ${companyIdSql} AND ${ref(alias, assignment.exclusive)} = TRUE AND ${activeAssignmentSql(assignment, alias)} AND (${zonesEmptySql(assignment, alias)} OR ${zoneInRowSql(assignment, alias, zoneSql)}))`;
};

// Visibility of a (company, zone) pair for the current member:
// - a row naming the company, with no zones or with this zone;
// - a zonal row (no company) with this zone, unless an exclusive row blocks it.
const pairVisibleSql = (
  state: ZoneScopeBuildState,
  companyIdSql: string,
  zoneSql: string,
): string => {
  const alias = nextAlias(state, 'Row');
  const rows = memberRowsSql(state, alias);

  if (!isDefined(rows)) {
    return SQL_FALSE;
  }

  const assignment = state.assignment as AssignmentColumns;

  return `EXISTS (SELECT 1 FROM ${rows} AND ((${ref(alias, assignment.company)} = ${companyIdSql} AND (${zonesEmptySql(assignment, alias)} OR ${zoneInRowSql(assignment, alias, zoneSql)})) OR (${ref(alias, assignment.company)} IS NULL AND ${zoneInRowSql(assignment, alias, zoneSql)} AND NOT ${blockedByExclusiveSql(state, companyIdSql, zoneSql)})))`;
};

const namedByMemberSql = (
  state: ZoneScopeBuildState,
  companyIdSql: string,
): string => {
  const alias = nextAlias(state, 'Row');
  const rows = memberRowsSql(state, alias);

  if (!isDefined(rows)) {
    return SQL_FALSE;
  }

  return `EXISTS (SELECT 1 FROM ${rows} AND ${ref(alias, (state.assignment as AssignmentColumns).company)} = ${companyIdSql})`;
};

const zoneColumnSql = (
  state: ZoneScopeBuildState,
  alias: string,
  tableShape: WorkspaceTableShape,
) =>
  hasColumn(tableShape, state.config.zoneFieldName)
    ? ref(alias, state.config.zoneFieldName)
    : 'NULL::text';

// The company of a pair record: the configured relation, or the only
// MANY_TO_ONE relation to company. Ambiguity fails closed.
const resolvePairCompanyColumn = (
  state: ZoneScopeBuildState,
  tableShape: WorkspaceTableShape,
): { columnName: string | null } | null => {
  const companyObjectMetadataId =
    state.context.internalContext.objectIdByNameSingular[
      state.config.companyObjectNameSingular
    ];
  const configuredFieldName = state.config.pairObjects.find(
    (object) => object.nameSingular === tableShape.nameSingular,
  )?.companyFieldName;

  if (isDefined(configuredFieldName)) {
    const columnName = manyToOneColumn(
      tableShape,
      configuredFieldName,
      companyObjectMetadataId,
    );

    return isDefined(columnName) ? { columnName } : null;
  }

  const candidates = isDefined(companyObjectMetadataId)
    ? manyToOneRelations(tableShape, companyObjectMetadataId)
    : [];

  if (candidates.length > 1) {
    return null;
  }

  return { columnName: candidates[0]?.joinColumnName ?? null };
};

const pairObjectVisibleSql = (
  state: ZoneScopeBuildState,
  alias: string,
  tableShape: WorkspaceTableShape,
): string => {
  const companyColumn = resolvePairCompanyColumn(state, tableShape);

  if (
    !isDefined(companyColumn) ||
    !hasColumn(tableShape, state.config.zoneFieldName)
  ) {
    return SQL_FALSE;
  }

  return pairVisibleSql(
    state,
    isDefined(companyColumn.columnName)
      ? ref(alias, companyColumn.columnName)
      : 'NULL::uuid',
    zoneColumnSql(state, alias, tableShape),
  );
};

const visibleIdsSql = (
  state: ZoneScopeBuildState,
  tableShape: WorkspaceTableShape,
): string => {
  const alias = nextAlias(state, 'Target');

  return `SELECT ${ref(alias, 'id')} FROM ${tableSql(tableShape)} ${quote(alias)} WHERE ${buildZoneScopeAllowedSql(state, alias, tableShape)}`;
};

const companyVisibleSql = (
  state: ZoneScopeBuildState,
  alias: string,
  tableShape: WorkspaceTableShape,
): string => {
  const conditions = [
    namedByMemberSql(state, ref(alias, 'id')),
    pairVisibleSql(
      state,
      ref(alias, 'id'),
      zoneColumnSql(state, alias, tableShape),
    ),
  ];

  const sedeTableShape = findZoneScopeTableShape(
    state.context,
    state.config.sedeObjectNameSingular,
  );
  const sedeCompanyColumn = isDefined(sedeTableShape)
    ? resolvePairCompanyColumn(state, sedeTableShape)?.columnName
    : undefined;

  if (isDefined(sedeTableShape) && isDefined(sedeCompanyColumn)) {
    const sedeAlias = nextAlias(state, 'Sede');

    conditions.push(
      `EXISTS (SELECT 1 FROM ${tableSql(sedeTableShape)} ${quote(sedeAlias)} WHERE ${ref(sedeAlias, sedeCompanyColumn)} = ${ref(alias, 'id')} AND ${pairObjectVisibleSql(state, sedeAlias, sedeTableShape)})`,
    );
  }

  return `(${conditions.join(' OR ')})`;
};

type SedeContactLink =
  | { kind: 'personColumn'; columnName: string }
  | { kind: 'sedeColumn'; columnName: string }
  | {
      kind: 'junction';
      tableShape: WorkspaceTableShape;
      sedeColumnName: string;
      personColumnName: string;
    };

// The contacts relation of a sede can be stored on person, on sede or in a
// junction object; it is read from the metadata of the contacts field.
const resolveSedeContactLink = (
  state: ZoneScopeBuildState,
  personTableShape: WorkspaceTableShape,
  sedeTableShape: WorkspaceTableShape,
): SedeContactLink | null => {
  const contactsRelation =
    sedeTableShape.relationShapeByFieldName[SEDE_CONTACTS_FIELD_NAME];

  if (!isDefined(contactsRelation)) {
    return null;
  }

  if (contactsRelation.relationType === RelationType.MANY_TO_ONE) {
    return contactsRelation.targetObjectMetadataId ===
      personTableShape.objectMetadataId &&
      isDefined(contactsRelation.joinColumnName)
      ? { kind: 'sedeColumn', columnName: contactsRelation.joinColumnName }
      : null;
  }

  const targetTableShape =
    contactsRelation.targetObjectMetadataId ===
    personTableShape.objectMetadataId
      ? personTableShape
      : (() => {
          try {
            return state.context.tableShapeByObjectMetadataId(
              contactsRelation.targetObjectMetadataId,
            );
          } catch {
            return undefined;
          }
        })();

  const inverseColumnName = isDefined(targetTableShape)
    ? Object.values(targetTableShape.relationShapeByFieldName).find(
        (relationShape) =>
          relationShape.fieldMetadataId ===
          contactsRelation.targetFieldMetadataId,
      )?.joinColumnName
    : undefined;

  if (!isDefined(targetTableShape) || !isDefined(inverseColumnName)) {
    return null;
  }

  if (targetTableShape === personTableShape) {
    return { kind: 'personColumn', columnName: inverseColumnName };
  }

  const personRelations = manyToOneRelations(
    targetTableShape,
    personTableShape.objectMetadataId,
  );

  return personRelations.length === 1
    ? {
        kind: 'junction',
        tableShape: targetTableShape,
        sedeColumnName: inverseColumnName,
        personColumnName: personRelations[0].joinColumnName,
      }
    : null;
};

// A person is visible through its company, through a visible sede it is a
// contact of, or, while linked to neither, to the member who created it.
const personVisibleSql = (
  state: ZoneScopeBuildState,
  alias: string,
  tableShape: WorkspaceTableShape,
): string => {
  const conditions: string[] = [];
  const unlinkedConditions: string[] = [];

  const companyTableShape = findZoneScopeTableShape(
    state.context,
    state.config.companyObjectNameSingular,
  );

  if (isDefined(companyTableShape)) {
    for (const relation of manyToOneRelations(
      tableShape,
      companyTableShape.objectMetadataId,
    )) {
      conditions.push(
        `${ref(alias, relation.joinColumnName)} IN (${visibleIdsSql(state, companyTableShape)})`,
      );
      unlinkedConditions.push(`${ref(alias, relation.joinColumnName)} IS NULL`);
    }
  }

  const sedeTableShape = findZoneScopeTableShape(
    state.context,
    state.config.sedeObjectNameSingular,
  );
  const sedeContactLink = isDefined(sedeTableShape)
    ? resolveSedeContactLink(state, tableShape, sedeTableShape)
    : null;

  if (isDefined(sedeTableShape) && isDefined(sedeContactLink)) {
    switch (sedeContactLink.kind) {
      case 'personColumn':
        conditions.push(
          `${ref(alias, sedeContactLink.columnName)} IN (${visibleIdsSql(state, sedeTableShape)})`,
        );
        unlinkedConditions.push(
          `${ref(alias, sedeContactLink.columnName)} IS NULL`,
        );
        break;
      case 'sedeColumn': {
        const sedeAlias = nextAlias(state, 'Sede');

        conditions.push(
          `EXISTS (SELECT 1 FROM ${tableSql(sedeTableShape)} ${quote(sedeAlias)} WHERE ${ref(sedeAlias, sedeContactLink.columnName)} = ${ref(alias, 'id')} AND ${buildZoneScopeAllowedSql(state, sedeAlias, sedeTableShape)})`,
        );
        break;
      }
      case 'junction': {
        const junctionAlias = nextAlias(state, 'Contact');
        const softDeletePredicate = sedeContactLink.tableShape
          .hasDeletedAtColumn
          ? ` AND ${ref(junctionAlias, 'deletedAt')} IS NULL`
          : '';

        conditions.push(
          `EXISTS (SELECT 1 FROM ${tableSql(sedeContactLink.tableShape)} ${quote(junctionAlias)} WHERE ${ref(junctionAlias, sedeContactLink.personColumnName)} = ${ref(alias, 'id')}${softDeletePredicate} AND ${ref(junctionAlias, sedeContactLink.sedeColumnName)} IN (${visibleIdsSql(state, sedeTableShape)}))`,
        );
        break;
      }
    }
  }

  if (
    isDefined(state.memberIdSql) &&
    hasColumn(tableShape, CREATED_BY_MEMBER_COLUMN)
  ) {
    conditions.push(
      `(${[...unlinkedConditions, `${ref(alias, CREATED_BY_MEMBER_COLUMN)} = ${state.memberIdSql}`].join(' AND ')})`,
    );
  }

  return conditions.length > 0 ? `(${conditions.join(' OR ')})` : SQL_FALSE;
};

const assignmentVisibleSql = (state: ZoneScopeBuildState, alias: string) =>
  isDefined(state.assignment) && isDefined(state.memberIdSql)
    ? `${ref(alias, state.assignment.member)} = ${state.memberIdSql}`
    : SQL_FALSE;

// Records owned by one member (minutas, objetivos).
const ownerVisibleSql = (
  state: ZoneScopeBuildState,
  alias: string,
  tableShape: WorkspaceTableShape,
): string => {
  const memberFieldName = state.config.ownerObjects.find(
    (object) => object.nameSingular === tableShape.nameSingular,
  )?.memberFieldName;
  const memberColumn = isDefined(memberFieldName)
    ? manyToOneColumn(tableShape, memberFieldName)
    : undefined;

  return isDefined(memberColumn) && isDefined(state.memberIdSql)
    ? `${ref(alias, memberColumn)} = ${state.memberIdSql}`
    : SQL_FALSE;
};

// A record without zone of its own takes the visibility of its first linked
// parent (a sale follows its deal, else its company). No parent: hidden.
const inheritVisibleSql = (
  state: ZoneScopeBuildState,
  alias: string,
  tableShape: WorkspaceTableShape,
): string => {
  const parentFieldNames =
    state.config.inheritObjects.find(
      (object) => object.nameSingular === tableShape.nameSingular,
    )?.parentFieldNames ?? [];

  const branches: string[] = [];

  for (const fieldName of parentFieldNames) {
    const relationShape = tableShape.relationShapeByFieldName[fieldName];
    let parentTableShape: WorkspaceTableShape | undefined;

    try {
      parentTableShape = isDefined(relationShape)
        ? state.context.tableShapeByObjectMetadataId(
            relationShape.targetObjectMetadataId,
          )
        : undefined;
    } catch {
      parentTableShape = undefined;
    }

    if (
      relationShape?.relationType !== RelationType.MANY_TO_ONE ||
      !isDefined(relationShape.joinColumnName) ||
      !isDefined(parentTableShape) ||
      !isTargetKind(
        resolveZoneScopeObjectKind(
          state.context,
          state.config,
          parentTableShape.objectMetadataId,
        ),
      )
    ) {
      return SQL_FALSE;
    }

    const foreignKeySql = ref(alias, relationShape.joinColumnName);

    branches.push(
      `WHEN ${foreignKeySql} IS NOT NULL THEN ${foreignKeySql} IN (${visibleIdsSql(state, parentTableShape)})`,
    );
  }

  return branches.length > 0
    ? `(CASE ${branches.join(' ')} ELSE FALSE END)`
    : SQL_FALSE;
};

const isTargetKind = (kind: ZoneScopeObjectKind | null) =>
  kind === 'company' ||
  kind === 'person' ||
  kind === 'pair' ||
  kind === 'assignment' ||
  kind === 'owner' ||
  kind === 'inherit' ||
  kind === 'denied';

// A dependent row (timeline entry, note target, attachment...) stays visible
// only while every scoped record it points to is visible.
const dependentVisibleSql = (
  state: ZoneScopeBuildState,
  alias: string,
  tableShape: WorkspaceTableShape,
): string => {
  const conditions = Object.values(tableShape.relationShapeByFieldName)
    .filter(
      (relationShape) =>
        relationShape.relationType === RelationType.MANY_TO_ONE &&
        isDefined(relationShape.joinColumnName),
    )
    .flatMap((relationShape) => {
      let targetTableShape: WorkspaceTableShape;

      try {
        targetTableShape = state.context.tableShapeByObjectMetadataId(
          relationShape.targetObjectMetadataId,
        );
      } catch {
        return [];
      }

      if (
        !isTargetKind(
          resolveZoneScopeObjectKind(
            state.context,
            state.config,
            targetTableShape.objectMetadataId,
          ),
        )
      ) {
        return [];
      }

      const foreignKeySql = ref(alias, relationShape.joinColumnName as string);

      return [
        `(${foreignKeySql} IS NULL OR ${foreignKeySql} IN (${visibleIdsSql(state, targetTableShape)}))`,
      ];
    });

  return conditions.length > 0 ? `(${conditions.join(' AND ')})` : 'TRUE';
};

// A linked row (note, task) is hidden as soon as one of its live junction rows
// points to a scoped record the member cannot see.
const linkedVisibleSql = (
  state: ZoneScopeBuildState,
  alias: string,
  tableShape: WorkspaceTableShape,
): string => {
  const junctionTableShape = findZoneScopeTableShape(
    state.context,
    state.config.junctionObjectNameByLinkedObjectNameSingular[
      tableShape.nameSingular
    ],
  );
  const parentColumnName = isDefined(junctionTableShape)
    ? manyToOneRelations(junctionTableShape, tableShape.objectMetadataId)[0]
        ?.joinColumnName
    : undefined;

  if (!isDefined(junctionTableShape) || !isDefined(parentColumnName)) {
    return SQL_FALSE;
  }

  const junctionAlias = nextAlias(state, 'Junction');
  const softDeletePredicate = junctionTableShape.hasDeletedAtColumn
    ? ` AND ${ref(junctionAlias, 'deletedAt')} IS NULL`
    : '';

  return `NOT EXISTS (SELECT 1 FROM ${tableSql(junctionTableShape)} ${quote(junctionAlias)} WHERE ${ref(junctionAlias, parentColumnName)} = ${ref(alias, 'id')}${softDeletePredicate} AND NOT ${dependentVisibleSql(state, junctionAlias, junctionTableShape)})`;
};

// What the scoped role may see of one aliased row, ignoring the role check.
export const buildZoneScopeAllowedSql = (
  state: ZoneScopeBuildState,
  alias: string,
  tableShape: WorkspaceTableShape,
): string => {
  switch (
    resolveZoneScopeObjectKind(
      state.context,
      state.config,
      tableShape.objectMetadataId,
    )
  ) {
    case 'company':
      return companyVisibleSql(state, alias, tableShape);
    case 'person':
      return personVisibleSql(state, alias, tableShape);
    case 'pair':
      return pairObjectVisibleSql(state, alias, tableShape);
    case 'assignment':
      return assignmentVisibleSql(state, alias);
    case 'owner':
      return ownerVisibleSql(state, alias, tableShape);
    case 'inherit':
      return inheritVisibleSql(state, alias, tableShape);
    case 'readOnly':
      return 'TRUE';
    case 'denied':
      return SQL_FALSE;
    case 'dependent':
      return dependentVisibleSql(state, alias, tableShape);
    case 'linked':
      return linkedVisibleSql(state, alias, tableShape);
    default:
      return 'TRUE';
  }
};

export const resolveZoneScopeRoleIds = (context: ZoneScopeContext): string[] =>
  resolveRoleIdsFromAuthContext({
    authContext: context.authContext,
    userWorkspaceRoleMap: context.internalContext.userWorkspaceRoleMap,
    apiKeyRoleMap: context.internalContext.apiKeyRoleMap,
  });

// The role label is not in the request context, so the role check is part of
// the SQL. Postgres runs this uncorrelated EXISTS once per statement.
export const buildIsScopedRoleSql = (
  roleIdsParameter: string,
  roleLabelParameter: string,
): string =>
  `EXISTS (SELECT 1 FROM "core"."role" "zoneScopeRole" WHERE "zoneScopeRole"."id" = ANY(:${roleIdsParameter}::uuid[]) AND "zoneScopeRole"."label" = :${roleLabelParameter})`;

const toParameterPrefix = (alias: string): string =>
  `zoneScope_${alias.replace(/[^A-Za-z0-9_]/g, '_')}`;

// Builds the read predicate for one aliased table, or null when the object is
// out of scope or the caller is internal. Every role but the scoped one passes.
export const buildZoneScopePredicate = ({
  context,
  alias,
  flatObjectMetadata,
}: {
  context: ZoneScopeContext;
  alias: string;
  flatObjectMetadata: FlatObjectMetadata;
}): ZoneScopeSqlFragment | null => {
  const config = getZoneScopeConfig();

  if (!isDefined(config) || context.shouldBypassPermissionChecks) {
    return null;
  }

  warnAboutMissingConfiguredObjects(context, config);

  if (
    !isDefined(
      resolveZoneScopeObjectKind(context, config, flatObjectMetadata.id),
    )
  ) {
    return null;
  }

  const roleIds = resolveZoneScopeRoleIds(context);

  if (roleIds.length === 0) {
    return null;
  }

  const prefix = toParameterPrefix(alias);
  const parameters: Record<string, unknown> = {
    [`${prefix}_roleIds`]: roleIds,
    [`${prefix}_roleLabel`]: config.roleLabel,
  };

  const state = createZoneScopeBuildState({
    context,
    config,
    memberIdParameter: `${prefix}_memberId`,
    parameters,
  });

  const allowedSql = buildZoneScopeAllowedSql(
    state,
    alias,
    context.tableShapeByObjectMetadataId(flatObjectMetadata.id),
  );

  return {
    sql: `(NOT ${buildIsScopedRoleSql(`${prefix}_roleIds`, `${prefix}_roleLabel`)} OR ${allowedSql})`,
    parameters,
  };
};

export const applyZoneScope = ({
  context,
  queryBuilder,
  alias,
  flatObjectMetadata,
}: {
  context: ZoneScopeContext;
  queryBuilder: WorkspaceSelectQueryBuilder;
  alias: string;
  flatObjectMetadata: FlatObjectMetadata;
}): void => {
  const predicate = buildZoneScopePredicate({
    context,
    alias,
    flatObjectMetadata,
  });

  if (!isDefined(predicate)) {
    return;
  }

  if (alias === queryBuilder.alias) {
    queryBuilder.andWhere(predicate.sql, predicate.parameters);

    return;
  }

  queryBuilder.addJoinCondition(alias, predicate.sql);
  queryBuilder.setParameters(predicate.parameters);
};
