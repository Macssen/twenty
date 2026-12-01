// SPDX-License-Identifier: AGPL-3.0
import { randomUUID } from 'crypto';

import { createManyOperationFactory } from 'test/integration/graphql/utils/create-many-operation-factory.util';
import { destroyManyOperationFactory } from 'test/integration/graphql/utils/destroy-many-operation-factory.util';
import { makeGraphqlAPIRequest } from 'test/integration/graphql/utils/make-graphql-api-request.util';
import { createOneFieldMetadata } from 'test/integration/metadata/suites/field-metadata/utils/create-one-field-metadata.util';
import { deleteOneFieldMetadata } from 'test/integration/metadata/suites/field-metadata/utils/delete-one-field-metadata.util';
import { updateOneFieldMetadata } from 'test/integration/metadata/suites/field-metadata/utils/update-one-field-metadata.util';
import { createOneObjectMetadata } from 'test/integration/metadata/suites/object-metadata/utils/create-one-object-metadata.util';
import { deleteOneObjectMetadata } from 'test/integration/metadata/suites/object-metadata/utils/delete-one-object-metadata.util';
import { findManyObjectMetadata } from 'test/integration/metadata/suites/object-metadata/utils/find-many-object-metadata.util';
import { updateOneObjectMetadata } from 'test/integration/metadata/suites/object-metadata/utils/update-one-object-metadata.util';
import { createOneRole } from 'test/integration/metadata/suites/role/utils/create-one-role.util';
import { deleteOneRole } from 'test/integration/metadata/suites/role/utils/delete-one-role.util';
import { findOneRoleByLabel } from 'test/integration/metadata/suites/role/utils/find-one-role-by-label.util';
import { updateWorkspaceMemberRole } from 'test/integration/metadata/suites/role/utils/update-workspace-member-role.util';
import { FieldMetadataType } from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';

import { RelationType } from 'src/engine/metadata-modules/field-metadata/interfaces/relation-type.interface';
import { WORKSPACE_MEMBER_DATA_SEED_IDS } from 'src/engine/workspace-manager/dev-seeder/data/constants/workspace-member-data-seeds.constant';

// Must match ZONE_SCOPE_ROLE in the environment the test server boots with.
export const ZONE_SCOPE_TEST_ROLE_LABEL = 'Zone Scope Seller';

export const ZONE_NEUQUEN = 'NEUQUEN';
export const ZONE_BAHIA = 'BAHIA_BLANCA_Y_ALREDEDORES';

// Seller A logs in as Jony, seller B as Phil.
export const SELLER_A_MEMBER_ID = WORKSPACE_MEMBER_DATA_SEED_IDS.JONY;
export const SELLER_B_MEMBER_ID = WORKSPACE_MEMBER_DATA_SEED_IDS.PHIL;

const ZONE_OPTIONS = [
  { label: 'Neuquén', value: ZONE_NEUQUEN, color: 'blue', position: 0 },
  { label: 'Bahía Blanca', value: ZONE_BAHIA, color: 'red', position: 1 },
];

export type ZoneScopeRecords = {
  marker: string;
  // E has a sede in each zone, F only in Neuquén, G only in Bahía.
  companyEId: string;
  companyFId: string;
  companyGId: string;
  sedeENeuquenId: string;
  sedeEBahiaId: string;
  sedeFNeuquenId: string;
  opportunityENeuquenId: string;
  opportunityEBahiaId: string;
  personOfCompanyEId: string;
  personOfSedeENeuquenId: string;
  personOfCompanyGId: string;
  periodoId: string;
  unlistedRecordId: string;
};

export type ZoneScopeSetup = {
  roleId: string;
  originalRoleIdByMemberId: Record<string, string>;
  zoneFieldIds: string[];
  customObjectIds: string[];
  records: ZoneScopeRecords;
};

export type ZoneScopeAssignmentInput = {
  vendedorId: string;
  empresaId?: string;
  zonas?: string[];
  exclusiva?: boolean;
  vigenteDesde?: string;
  vigenteHasta?: string;
};

export const createRecords = async (
  nameSingular: string,
  namePlural: string,
  data: Record<string, unknown>[],
) => {
  const response = await makeGraphqlAPIRequest(
    createManyOperationFactory({
      objectMetadataSingularName: nameSingular,
      objectMetadataPluralName: namePlural,
      gqlFields: 'id',
      data,
    }),
  );

  if (isDefined(response.body.errors)) {
    throw new Error(
      `zone-scope setup: create ${namePlural} failed: ${JSON.stringify(response.body.errors)}`,
    );
  }
};

const destroyRecords = async (
  nameSingular: string,
  namePlural: string,
  filter: Record<string, unknown>,
) => {
  await makeGraphqlAPIRequest(
    destroyManyOperationFactory({
      objectMetadataSingularName: nameSingular,
      objectMetadataPluralName: namePlural,
      gqlFields: 'id',
      filter,
    }),
  );
};

// Replaces every commercial assignment of the workspace, as the admin.
export const setAssignments = async (
  assignments: ZoneScopeAssignmentInput[],
): Promise<void> => {
  await destroyRecords('asignacionComercial', 'asignacionesComerciales', {
    id: { is: 'NOT_NULL' },
  });

  if (assignments.length === 0) {
    return;
  }

  await createRecords(
    'asignacionComercial',
    'asignacionesComerciales',
    assignments.map((assignment, index) => ({
      name: `assignment ${index}`,
      exclusiva: false,
      ...assignment,
    })),
  );
};

const createZoneField = async (objectMetadataId: string) => {
  const { data } = await createOneFieldMetadata({
    expectToFail: false,
    input: {
      objectMetadataId,
      name: 'zona',
      label: 'Zona',
      type: FieldMetadataType.SELECT,
      options: ZONE_OPTIONS,
      isLabelSyncedWithName: false,
    },
    gqlFields: 'id',
  });

  return data.createOneField.id as string;
};

const createField = async (input: Record<string, unknown>) => {
  await createOneFieldMetadata({
    expectToFail: false,
    input: { isLabelSyncedWithName: false, ...input } as never,
    gqlFields: 'id',
  });
};

const createObject = async (
  nameSingular: string,
  namePlural: string,
  labelSingular: string,
  labelPlural: string,
) => {
  const { data } = await createOneObjectMetadata({
    expectToFail: false,
    input: {
      nameSingular,
      namePlural,
      labelSingular,
      labelPlural,
      icon: 'IconMap',
      isLabelSyncedWithName: false,
    },
    gqlFields: 'id',
  });

  return data.createOneObject.id as string;
};

// Mirrors the EDEL data model: zona on company and opportunity, a sede object
// with its own zona and contacts, and the asignacionComercial object.
export const setupZoneScope = async (): Promise<ZoneScopeSetup> => {
  const { objects } = await findManyObjectMetadata({
    expectToFail: false,
    input: { filter: {}, paging: { first: 1000 } },
    gqlFields: 'id nameSingular',
  });

  const objectIdByName: Record<string, string> = Object.fromEntries(
    objects.map((object) => [object.nameSingular, object.id]),
  );

  const zoneFieldIds = [
    await createZoneField(objectIdByName.company),
    await createZoneField(objectIdByName.opportunity),
  ];

  const sedeObjectId = await createObject('sede', 'sedes', 'Sede', 'Sedes');

  await createZoneField(sedeObjectId);
  await createField({
    objectMetadataId: sedeObjectId,
    name: 'empresa',
    label: 'Empresa',
    type: FieldMetadataType.RELATION,
    relationCreationPayload: {
      targetObjectMetadataId: objectIdByName.company,
      targetFieldLabel: 'Sedes',
      targetFieldIcon: 'IconBuilding',
      type: RelationType.MANY_TO_ONE,
    },
  });
  await createField({
    objectMetadataId: sedeObjectId,
    name: 'contactos',
    label: 'Contactos',
    type: FieldMetadataType.RELATION,
    relationCreationPayload: {
      targetObjectMetadataId: objectIdByName.person,
      targetFieldLabel: 'Sede',
      targetFieldIcon: 'IconBuilding',
      type: RelationType.ONE_TO_MANY,
    },
  });

  const assignmentObjectId = await createObject(
    'asignacionComercial',
    'asignacionesComerciales',
    'Asignación comercial',
    'Asignaciones comerciales',
  );

  await createField({
    objectMetadataId: assignmentObjectId,
    name: 'vendedor',
    label: 'Vendedor',
    type: FieldMetadataType.RELATION,
    relationCreationPayload: {
      targetObjectMetadataId: objectIdByName.workspaceMember,
      targetFieldLabel: 'Asignaciones comerciales',
      targetFieldIcon: 'IconMap',
      type: RelationType.MANY_TO_ONE,
    },
  });
  await createField({
    objectMetadataId: assignmentObjectId,
    name: 'empresa',
    label: 'Empresa',
    type: FieldMetadataType.RELATION,
    relationCreationPayload: {
      targetObjectMetadataId: objectIdByName.company,
      targetFieldLabel: 'Asignaciones comerciales',
      targetFieldIcon: 'IconMap',
      type: RelationType.MANY_TO_ONE,
    },
  });
  await createField({
    objectMetadataId: assignmentObjectId,
    name: 'zonas',
    label: 'Zonas',
    type: FieldMetadataType.MULTI_SELECT,
    options: ZONE_OPTIONS,
  });
  await createField({
    objectMetadataId: assignmentObjectId,
    name: 'exclusiva',
    label: 'Exclusiva',
    type: FieldMetadataType.BOOLEAN,
    defaultValue: false,
  });
  await createField({
    objectMetadataId: assignmentObjectId,
    name: 'vigenteDesde',
    label: 'Vigente desde',
    type: FieldMetadataType.DATE,
  });
  await createField({
    objectMetadataId: assignmentObjectId,
    name: 'vigenteHasta',
    label: 'Vigente hasta',
    type: FieldMetadataType.DATE,
  });

  const relation = async (
    objectMetadataId: string,
    name: string,
    label: string,
    targetObjectMetadataId: string,
    targetFieldLabel: string,
  ) =>
    createField({
      objectMetadataId,
      name,
      label,
      type: FieldMetadataType.RELATION,
      relationCreationPayload: {
        targetObjectMetadataId,
        targetFieldLabel,
        targetFieldIcon: 'IconList',
        type: RelationType.MANY_TO_ONE,
      },
    });

  const minutaObjectId = await createObject(
    'minuta',
    'minutas',
    'Minuta',
    'Minutas',
  );

  await relation(
    minutaObjectId,
    'vendedor',
    'Vendedor',
    objectIdByName.workspaceMember,
    'Minutas',
  );

  const periodoObjectId = await createObject(
    'periodo',
    'periodos',
    'Periodo',
    'Periodos',
  );
  const objetivoObjectId = await createObject(
    'objetivo',
    'objetivos',
    'Objetivo',
    'Objetivos',
  );

  await relation(
    objetivoObjectId,
    'vendedor',
    'Vendedor',
    objectIdByName.workspaceMember,
    'Objetivos',
  );
  await relation(
    objetivoObjectId,
    'periodo',
    'Periodo',
    periodoObjectId,
    'Objetivos',
  );

  const ventaObjectId = await createObject(
    'ventaMercurio',
    'ventasMercurio',
    'Venta Mercurio',
    'Ventas Mercurio',
  );

  await relation(
    ventaObjectId,
    'empresa',
    'Empresa',
    objectIdByName.company,
    'Ventas Mercurio',
  );
  await relation(
    ventaObjectId,
    'oportunidad',
    'Oportunidad',
    objectIdByName.opportunity,
    'Ventas Mercurio',
  );

  // Stands for any object nobody added to the zone scope config.
  const unlistedObjectId = await createObject(
    'objetoSinConfigurar',
    'objetosSinConfigurar',
    'Objeto sin configurar',
    'Objetos sin configurar',
  );

  const memberRole = await findOneRoleByLabel({ label: 'Member' });
  const guestRole = await findOneRoleByLabel({ label: 'Guest' });

  const { data: roleData } = await createOneRole({
    expectToFail: false,
    input: {
      label: ZONE_SCOPE_TEST_ROLE_LABEL,
      description: 'Seller restricted to its commercial assignments',
      icon: 'IconMap',
      canUpdateAllSettings: false,
      canAccessAllTools: true,
      canReadAllObjectRecords: true,
      canUpdateAllObjectRecords: true,
      canSoftDeleteAllObjectRecords: true,
      canDestroyAllObjectRecords: true,
      canBeAssignedToUsers: true,
      canBeAssignedToAgents: false,
      canBeAssignedToApiKeys: true,
    },
  });

  const roleId = roleData.createOneRole.id;

  for (const workspaceMemberId of [SELLER_A_MEMBER_ID, SELLER_B_MEMBER_ID]) {
    await updateWorkspaceMemberRole({
      input: { roleId, workspaceMemberId },
      expectToFail: false,
    });
  }

  const marker = `ZoneScope${randomUUID().slice(0, 8)}`;
  const records: ZoneScopeRecords = {
    marker,
    companyEId: randomUUID(),
    companyFId: randomUUID(),
    companyGId: randomUUID(),
    sedeENeuquenId: randomUUID(),
    sedeEBahiaId: randomUUID(),
    sedeFNeuquenId: randomUUID(),
    opportunityENeuquenId: randomUUID(),
    opportunityEBahiaId: randomUUID(),
    personOfCompanyEId: randomUUID(),
    personOfSedeENeuquenId: randomUUID(),
    personOfCompanyGId: randomUUID(),
    periodoId: randomUUID(),
    unlistedRecordId: randomUUID(),
  };

  await createRecords('company', 'companies', [
    { id: records.companyEId, name: `${marker} E`, zona: ZONE_BAHIA },
    { id: records.companyFId, name: `${marker} F`, zona: ZONE_NEUQUEN },
    { id: records.companyGId, name: `${marker} G`, zona: ZONE_BAHIA },
  ]);

  await createRecords('sede', 'sedes', [
    {
      id: records.sedeENeuquenId,
      name: `${marker} E Neuquén`,
      zona: ZONE_NEUQUEN,
      empresaId: records.companyEId,
    },
    {
      id: records.sedeEBahiaId,
      name: `${marker} E Bahía`,
      zona: ZONE_BAHIA,
      empresaId: records.companyEId,
    },
    {
      id: records.sedeFNeuquenId,
      name: `${marker} F Neuquén`,
      zona: ZONE_NEUQUEN,
      empresaId: records.companyFId,
    },
  ]);

  await createRecords('opportunity', 'opportunities', [
    {
      id: records.opportunityENeuquenId,
      name: `${marker} E Neuquén deal`,
      zona: ZONE_NEUQUEN,
      companyId: records.companyEId,
      amount: { amountMicros: 1_000_000_000, currencyCode: 'USD' },
    },
    {
      id: records.opportunityEBahiaId,
      name: `${marker} E Bahía deal`,
      zona: ZONE_BAHIA,
      companyId: records.companyEId,
      amount: { amountMicros: 7_000_000_000, currencyCode: 'USD' },
    },
  ]);

  await createRecords('person', 'people', [
    {
      id: records.personOfCompanyEId,
      name: { firstName: marker, lastName: 'OfE' },
      companyId: records.companyEId,
    },
    {
      id: records.personOfSedeENeuquenId,
      name: { firstName: marker, lastName: 'OfSedeENeuquen' },
      sedeId: records.sedeENeuquenId,
    },
    {
      id: records.personOfCompanyGId,
      name: { firstName: marker, lastName: 'OfG' },
      companyId: records.companyGId,
    },
  ]);

  await createRecords('periodo', 'periodos', [
    { id: records.periodoId, name: `${marker} 2026-12` },
  ]);

  await createRecords('objetoSinConfigurar', 'objetosSinConfigurar', [
    { id: records.unlistedRecordId, name: `${marker} unlisted` },
  ]);

  return {
    roleId,
    originalRoleIdByMemberId: {
      [SELLER_A_MEMBER_ID]: memberRole.id,
      [SELLER_B_MEMBER_ID]: guestRole.id,
    },
    zoneFieldIds,
    // Dropped in this order: dependents first.
    customObjectIds: [
      unlistedObjectId,
      ventaObjectId,
      objetivoObjectId,
      periodoObjectId,
      minutaObjectId,
      assignmentObjectId,
      sedeObjectId,
    ],
    records,
  };
};

export const cleanupZoneScope = async (
  setup: Partial<ZoneScopeSetup> = {},
): Promise<void> => {
  const { records } = setup;

  if (isDefined(records)) {
    const markerFilter = { name: { like: `${records.marker}%` } };

    await destroyRecords('opportunity', 'opportunities', markerFilter);
    await destroyRecords('person', 'people', {
      name: { firstName: { like: `${records.marker}%` } },
    });
    await destroyRecords('sede', 'sedes', markerFilter);
    await destroyRecords('company', 'companies', markerFilter);
  }

  for (const [workspaceMemberId, roleId] of Object.entries(
    setup.originalRoleIdByMemberId ?? {},
  )) {
    await updateWorkspaceMemberRole({
      input: { roleId, workspaceMemberId },
      expectToFail: false,
    });
  }

  if (isDefined(setup.roleId)) {
    await deleteOneRole({ input: { idToDelete: setup.roleId } });
  }

  for (const objectId of setup.customObjectIds ?? []) {
    await updateOneObjectMetadata({
      input: { idToUpdate: objectId, updatePayload: { isActive: false } },
    });
    await deleteOneObjectMetadata({ input: { idToDelete: objectId } });
  }

  for (const fieldId of setup.zoneFieldIds ?? []) {
    await updateOneFieldMetadata({
      input: { idToUpdate: fieldId, updatePayload: { isActive: false } },
    });
    await deleteOneFieldMetadata({ input: { idToDelete: fieldId } });
  }
};
