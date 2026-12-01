// SPDX-License-Identifier: AGPL-3.0
// Macssen zone scope: restricts a role to the accounts and zones assigned to it.
// Design and env reference: ./README.md

export type ZoneScopePairObject = {
  nameSingular: string;
  // Unset: the single MANY_TO_ONE relation to company is detected.
  companyFieldName?: string;
};

export type ZoneScopeOwnerObject = {
  nameSingular: string;
  memberFieldName: string;
};

export type ZoneScopeInheritObject = {
  nameSingular: string;
  // The first non-empty relation decides; all empty means hidden.
  parentFieldNames: string[];
};

export type ZoneScopeConfig = {
  roleLabel: string;
  companyObjectNameSingular: string;
  personObjectNameSingular: string;
  sedeObjectNameSingular: string;
  pairObjects: ZoneScopePairObject[];
  ownerObjects: ZoneScopeOwnerObject[];
  inheritObjects: ZoneScopeInheritObject[];
  readOnlyObjectNamesSingular: string[];
  zoneFieldName: string;
  assignment: {
    objectNameSingular: string;
    memberFieldName: string;
    companyFieldName: string;
    zonesFieldName: string;
    exclusiveFieldName: string;
    validFromFieldName: string;
    validUntilFieldName: string;
  };
  dependentObjectNamesSingular: string[];
  junctionObjectNameByLinkedObjectNameSingular: Record<string, string>;
};

const DEFAULT_PAIR_OBJECTS =
  'opportunity:company,sede:empresa,actividad:empresa';
const DEFAULT_OWNER_OBJECTS = 'minuta:vendedor,objetivo:vendedor';
const DEFAULT_INHERIT_OBJECTS = 'ventaMercurio:oportunidad>empresa';
const DEFAULT_READ_ONLY_OBJECTS = 'periodo';
const DEFAULT_DEPENDENT_OBJECTS =
  'timelineActivity,noteTarget,taskTarget,attachment';
const DEFAULT_LINKED_OBJECTS = 'note:noteTarget,task:taskTarget';

const parseList = (value: string): string[] =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

const parsePairs = (value: string): string[][] =>
  parseList(value).map((item) => item.split(':').map((part) => part.trim()));

const readName = (variableName: string, defaultValue: string): string =>
  process.env[variableName]?.trim() || defaultValue;

let cachedConfig: ZoneScopeConfig | null | undefined;

// Read once per process: a missing ZONE_SCOPE_ROLE disables the feature, so
// the image behaves exactly like upstream for any other tenant.
export const getZoneScopeConfig = (): ZoneScopeConfig | null => {
  if (cachedConfig !== undefined) {
    return cachedConfig;
  }

  const roleLabel = process.env.ZONE_SCOPE_ROLE?.trim();

  if (roleLabel === undefined || roleLabel.length === 0) {
    cachedConfig = null;

    return cachedConfig;
  }

  cachedConfig = {
    roleLabel,
    companyObjectNameSingular: 'company',
    personObjectNameSingular: 'person',
    sedeObjectNameSingular: readName('ZONE_SCOPE_SEDE_OBJECT', 'sede'),
    pairObjects: parsePairs(
      process.env.ZONE_SCOPE_PAIR_OBJECTS ?? DEFAULT_PAIR_OBJECTS,
    )
      .filter((parts) => parts.length <= 2 && parts.every(Boolean))
      .map(([nameSingular, companyFieldName]) => ({
        nameSingular,
        companyFieldName,
      })),
    ownerObjects: parsePairs(
      process.env.ZONE_SCOPE_OWNER_OBJECTS ?? DEFAULT_OWNER_OBJECTS,
    )
      .filter((parts) => parts.length === 2 && parts.every(Boolean))
      .map(([nameSingular, memberFieldName]) => ({
        nameSingular,
        memberFieldName,
      })),
    inheritObjects: parsePairs(
      process.env.ZONE_SCOPE_INHERIT_OBJECTS ?? DEFAULT_INHERIT_OBJECTS,
    )
      .filter((parts) => parts.length === 2 && parts.every(Boolean))
      .map(([nameSingular, parentFieldNames]) => ({
        nameSingular,
        parentFieldNames: parentFieldNames
          .split('>')
          .map((fieldName) => fieldName.trim())
          .filter((fieldName) => fieldName.length > 0),
      })),
    readOnlyObjectNamesSingular: parseList(
      process.env.ZONE_SCOPE_READ_ONLY_OBJECTS ?? DEFAULT_READ_ONLY_OBJECTS,
    ),
    zoneFieldName: readName('ZONE_SCOPE_FIELD', 'zona'),
    assignment: {
      objectNameSingular: readName(
        'ZONE_SCOPE_ASSIGNMENT_OBJECT',
        'asignacionComercial',
      ),
      memberFieldName: 'vendedor',
      companyFieldName: 'empresa',
      zonesFieldName: 'zonas',
      exclusiveFieldName: 'exclusiva',
      validFromFieldName: 'vigenteDesde',
      validUntilFieldName: 'vigenteHasta',
    },
    dependentObjectNamesSingular: parseList(
      process.env.ZONE_SCOPE_DEPENDENT_OBJECTS ?? DEFAULT_DEPENDENT_OBJECTS,
    ),
    junctionObjectNameByLinkedObjectNameSingular: Object.fromEntries(
      parsePairs(
        process.env.ZONE_SCOPE_LINKED_OBJECTS ?? DEFAULT_LINKED_OBJECTS,
      ).filter((pair) => pair.length === 2 && pair.every(Boolean)),
    ),
  };

  return cachedConfig;
};

export const resetZoneScopeConfigForTests = (): void => {
  cachedConfig = undefined;
};
