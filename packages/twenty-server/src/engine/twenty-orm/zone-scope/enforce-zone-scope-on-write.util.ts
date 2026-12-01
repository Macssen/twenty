// SPDX-License-Identifier: AGPL-3.0
// Macssen zone scope: restricts a role to the accounts and zones assigned to it.
// Design and env reference: ./README.md
import { msg } from '@lingui/core/macro';
import { type ObjectRecord } from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';

import { type FlatObjectMetadata } from 'src/engine/metadata-modules/flat-object-metadata/types/flat-object-metadata.type';
import {
  TwentyOrmException,
  TwentyOrmExceptionCode,
} from 'src/engine/twenty-orm/exceptions/twenty-orm.exception';
import { type QueryExecutor } from 'src/engine/twenty-orm/executor/types/query-executor.type';
import { compileNamedParameters } from 'src/engine/twenty-orm/sql/utils/compile-named-parameters.util';
import { type WorkspaceTableShape } from 'src/engine/twenty-orm/table-shape/types/workspace-table-shape.type';
import {
  type ZoneScopeBuildState,
  type ZoneScopeContext,
  buildIsScopedRoleSql,
  buildMemberZonesArraySql,
  buildZoneScopeAllowedSql,
  createZoneScopeBuildState,
  resolveZoneScopeObjectKind,
  resolveZoneScopeRoleIds,
} from 'src/engine/twenty-orm/zone-scope/apply-zone-scope.util';
import { getZoneScopeConfig } from 'src/engine/twenty-orm/zone-scope/zone-scope-config.util';
import { escapeIdentifier } from 'src/engine/workspace-manager/workspace-migration/utils/remove-sql-injection.util';

type ZoneScopeWriteArgs = {
  context: ZoneScopeContext;
  executor: QueryExecutor;
  flatObjectMetadata: FlatObjectMetadata;
};

type ScopedWriter = {
  state: ZoneScopeBuildState;
  parameters: Record<string, unknown>;
  tableShape: WorkspaceTableShape;
  zones: string[];
};

const ROW_ALIAS = 'zoneScopeRow';

const throwZoneScopeViolation = (message: string): never => {
  throw new TwentyOrmException(
    message,
    TwentyOrmExceptionCode.RLS_VALIDATION_FAILED,
    {
      userFriendlyMessage: msg`You can only save records of the accounts and zones assigned to you.`,
    },
  );
};

// Null when writes to this object are not restricted for the caller.
const loadScopedWriter = async ({
  context,
  executor,
  flatObjectMetadata,
}: ZoneScopeWriteArgs): Promise<ScopedWriter | null> => {
  const config = getZoneScopeConfig();

  if (
    !isDefined(config) ||
    context.shouldBypassPermissionChecks ||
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

  const parameters: Record<string, unknown> = {
    zoneScopeWrite_roleIds: roleIds,
    zoneScopeWrite_roleLabel: config.roleLabel,
  };
  const state = createZoneScopeBuildState({
    context,
    config,
    memberIdParameter: 'zoneScopeWrite_memberId',
    parameters,
  });

  const zonesSql = buildMemberZonesArraySql(state);

  const rows = await executor.execute(
    compileNamedParameters(
      `SELECT ${buildIsScopedRoleSql('zoneScopeWrite_roleIds', 'zoneScopeWrite_roleLabel')} AS "isScoped", ${zonesSql} AS "zones"`,
      parameters,
    ),
  );

  if (rows[0]?.isScoped !== true) {
    return null;
  }

  return {
    state,
    parameters,
    tableShape: context.tableShapeByObjectMetadataId(flatObjectMetadata.id),
    zones: ((rows[0]?.zones as string[] | null) ?? []).filter(isDefined),
  };
};

const columnCast = (
  writer: ScopedWriter,
  columnName: string,
): string | null => {
  if (columnName === writer.state.config.zoneFieldName) {
    return 'text';
  }

  if (
    columnName === 'id' ||
    columnName === 'createdByWorkspaceMemberId' ||
    Object.values(writer.tableShape.relationShapeByFieldName).some(
      (relationShape) => relationShape.joinColumnName === columnName,
    )
  ) {
    return 'uuid';
  }

  return null;
};

// Evaluates the read predicate on the values a write would leave in place:
// after the write, every row must still be visible to the member.
const assertRowsStayVisible = async (
  writer: ScopedWriter,
  executor: QueryExecutor,
  nameSingular: string,
  rows: Record<string, unknown>[],
): Promise<void> => {
  if (rows.length === 0) {
    return;
  }

  const columns = writer.tableShape.columnNames
    .map((columnName) => ({
      columnName,
      cast: columnCast(writer, columnName),
    }))
    .filter((column): column is { columnName: string; cast: string } =>
      isDefined(column.cast),
    );

  const parameters = { ...writer.parameters };
  const valuesSql = rows
    .map(
      (row, rowIndex) =>
        `(${columns
          .map(({ columnName, cast }, columnIndex) => {
            const parameterName = `zoneScopeWrite_${rowIndex}_${columnIndex}`;

            parameters[parameterName] = row[columnName] ?? null;

            return `CAST(:${parameterName} AS ${cast})`;
          })
          .join(', ')})`,
    )
    .join(', ');

  const allowedSql = buildZoneScopeAllowedSql(
    writer.state,
    ROW_ALIAS,
    writer.tableShape,
  );

  const result = await executor.execute(
    compileNamedParameters(
      `SELECT COALESCE(bool_and(${allowedSql}), TRUE) AS "allowed" FROM (VALUES ${valuesSql}) AS "${ROW_ALIAS}"(${columns
        .map(({ columnName }) => escapeIdentifier(columnName))
        .join(', ')})`,
      parameters,
    ),
  );

  if (result[0]?.allowed !== true) {
    throwZoneScopeViolation(
      `Written ${nameSingular} is outside the accounts and zones of the current member`,
    );
  }
};

// Assignments and catalogs (periodos) are read-only for the scoped role, and
// unconfigured objects are closed.
const assertWritable = (writer: ScopedWriter) => {
  const kind = resolveZoneScopeObjectKind(
    writer.state.context,
    writer.state.config,
    writer.tableShape.objectMetadataId,
  );

  if (kind === 'assignment' || kind === 'readOnly' || kind === 'denied') {
    throwZoneScopeViolation(
      `The current member cannot change ${writer.tableShape.nameSingular} records`,
    );
  }
};

// Owned records (minutas, objetivos) default to the current member.
const fillOwner = (
  writer: ScopedWriter,
  record: Partial<ObjectRecord>,
): Partial<ObjectRecord> => {
  const memberFieldName = writer.state.config.ownerObjects.find(
    (object) => object.nameSingular === writer.tableShape.nameSingular,
  )?.memberFieldName;
  const memberColumn = isDefined(memberFieldName)
    ? writer.tableShape.relationShapeByFieldName[memberFieldName]
        ?.joinColumnName
    : undefined;
  const memberId = writer.parameters.zoneScopeWrite_memberId;

  return isDefined(memberColumn) &&
    isDefined(memberId) &&
    !isDefined(record[memberColumn])
    ? { ...record, [memberColumn]: memberId }
    : record;
};

// A missing zone is filled in when the member's rows name a single zone,
// because the UI creates a nearly empty record first and edits it afterwards.
export const enforceZoneScopeOnInsert = async ({
  records,
  formatRecord,
  ...args
}: ZoneScopeWriteArgs & {
  records: Partial<ObjectRecord>[];
  formatRecord: (record: Partial<ObjectRecord>) => Record<string, unknown>;
}): Promise<Partial<ObjectRecord>[]> => {
  const writer = await loadScopedWriter(args);

  if (!isDefined(writer)) {
    return records;
  }

  assertWritable(writer);

  const zoneFieldName = writer.state.config.zoneFieldName;
  const hasZoneField = isDefined(
    writer.tableShape.columnShapeByColumnName[zoneFieldName],
  );

  const filledRecords = records.map((record) =>
    fillOwner(
      writer,
      hasZoneField &&
        !isDefined(record[zoneFieldName]) &&
        writer.zones.length === 1
        ? { ...record, [zoneFieldName]: writer.zones[0] }
        : record,
    ),
  );

  await assertRowsStayVisible(
    writer,
    args.executor,
    args.flatObjectMetadata.nameSingular,
    filledRecords.map(formatRecord),
  );

  return filledRecords;
};

// rowsAfter: the raw rows targeted by the mutation with the new column values
// merged in. Deletes only need the assignment guard: their targets already
// went through the read predicate.
export const enforceZoneScopeOnMutation = async ({
  kind,
  rowsAfter,
  ...args
}: ZoneScopeWriteArgs & {
  kind: string;
  rowsAfter: Record<string, unknown>[];
}): Promise<void> => {
  const writer = await loadScopedWriter(args);

  if (!isDefined(writer)) {
    return;
  }

  assertWritable(writer);

  if (kind !== 'update') {
    return;
  }

  await assertRowsStayVisible(
    writer,
    args.executor,
    args.flatObjectMetadata.nameSingular,
    rowsAfter,
  );
};
