// SPDX-License-Identifier: AGPL-3.0
// Leak matrix for the Macssen zone scope (see src/engine/twenty-orm/zone-scope/README.md).
// Requires the test server to boot with ZONE_SCOPE_ROLE="Zone Scope Seller".
import gql from 'graphql-tag';
import { createOneOperationFactory } from 'test/integration/graphql/utils/create-one-operation-factory.util';
import { deleteOneOperationFactory } from 'test/integration/graphql/utils/delete-one-operation-factory.util';
import { destroyOneOperationFactory } from 'test/integration/graphql/utils/destroy-one-operation-factory.util';
import { findManyOperationFactory } from 'test/integration/graphql/utils/find-many-operation-factory.util';
import { findOneOperationFactory } from 'test/integration/graphql/utils/find-one-operation-factory.util';
import { generateApiKeyToken } from 'test/integration/graphql/utils/generate-api-key-token.util';
import { groupByOperationFactory } from 'test/integration/graphql/utils/group-by-operation-factory.util';
import { makeGraphqlAPIRequest } from 'test/integration/graphql/utils/make-graphql-api-request.util';
import { search } from 'test/integration/graphql/utils/search.util';
import { updateManyOperationFactory } from 'test/integration/graphql/utils/update-many-operation-factory.util';
import { updateOneOperationFactory } from 'test/integration/graphql/utils/update-one-operation-factory.util';
import { makeMetadataAPIRequest } from 'test/integration/metadata/suites/utils/make-metadata-api-request.util';
import { makeRestAPIRequest } from 'test/integration/rest/utils/make-rest-api-request.util';
import {
  SELLER_A_MEMBER_ID,
  SELLER_B_MEMBER_ID,
  ZONE_BAHIA,
  ZONE_NEUQUEN,
  type ZoneScopeSetup,
  cleanupZoneScope,
  setAssignments,
  setupZoneScope,
} from 'test/integration/zone-scope/utils/setup-zone-scope.util';
import { randomUUID } from 'crypto';
import { isDefined } from 'twenty-shared/utils';

// Creating and dropping the EDEL data model runs many workspace migrations.
const METADATA_HOOK_TIMEOUT_MS = 180_000;

const SELLER_A_TOKEN = () => APPLE_JONY_MEMBER_ACCESS_TOKEN;
const SELLER_B_TOKEN = () => APPLE_PHIL_GUEST_ACCESS_TOKEN;
const ADMIN_TOKEN = () => APPLE_JANE_ADMIN_ACCESS_TOKEN;

type Edge = { node: { id: string } };

type Visible = {
  companies: string[];
  sedes: string[];
  opportunities: string[];
  people: string[];
};

const sorted = (ids: string[]) => [...ids].sort();

const edgeIds = (edges: Edge[] | undefined): string[] =>
  sorted((edges ?? []).map((edge) => edge.node.id));

const isoDate = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

describe('zone scope (Macssen fork)', () => {
  let setup: ZoneScopeSetup;

  const findIds = async (
    nameSingular: string,
    namePlural: string,
    ids: string[],
    token: string,
  ) => {
    const response = await makeGraphqlAPIRequest(
      findManyOperationFactory({
        objectMetadataSingularName: nameSingular,
        objectMetadataPluralName: namePlural,
        gqlFields: 'id',
        filter: { id: { in: ids } },
      }),
      token,
    );

    expect(response.body.errors).toBeUndefined();

    return edgeIds(response.body.data[namePlural].edges);
  };

  const visibleTo = async (token: string): Promise<Visible> => {
    const records = setup.records;

    return {
      companies: await findIds(
        'company',
        'companies',
        [records.companyEId, records.companyFId, records.companyGId],
        token,
      ),
      sedes: await findIds(
        'sede',
        'sedes',
        [records.sedeENeuquenId, records.sedeEBahiaId, records.sedeFNeuquenId],
        token,
      ),
      opportunities: await findIds(
        'opportunity',
        'opportunities',
        [records.opportunityENeuquenId, records.opportunityEBahiaId],
        token,
      ),
      people: await findIds(
        'person',
        'people',
        [
          records.personOfCompanyEId,
          records.personOfSedeENeuquenId,
          records.personOfCompanyGId,
        ],
        token,
      ),
    };
  };

  const expectVisible = async (token: string, expected: Partial<Visible>) => {
    const empty: Visible = {
      companies: [],
      sedes: [],
      opportunities: [],
      people: [],
    };
    const normalized = Object.fromEntries(
      Object.entries({ ...empty, ...expected }).map(([key, ids]) => [
        key,
        sorted(ids),
      ]),
    );

    expect(await visibleTo(token)).toEqual(normalized);
  };

  const findAsAdmin = async (
    nameSingular: string,
    id: string,
    gqlFields: string,
  ) => {
    const response = await makeGraphqlAPIRequest(
      findOneOperationFactory({
        objectMetadataSingularName: nameSingular,
        gqlFields,
        filter: { id: { eq: id } },
      }),
      ADMIN_TOKEN(),
    );

    return response.body.data?.[nameSingular];
  };

  const createAs = async (
    token: string,
    nameSingular: string,
    data: Record<string, unknown>,
    gqlFields = 'id',
  ) =>
    makeGraphqlAPIRequest(
      createOneOperationFactory({
        objectMetadataSingularName: nameSingular,
        gqlFields,
        data,
      }),
      token,
    );

  const createdIds: { nameSingular: string; id: string }[] = [];

  const rememberCreated = (nameSingular: string, id: string | undefined) => {
    if (isDefined(id)) {
      createdIds.push({ nameSingular, id });
    }
  };

  beforeAll(async () => {
    setup = await setupZoneScope();
  }, METADATA_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    for (const { nameSingular, id } of createdIds) {
      await makeGraphqlAPIRequest(
        destroyOneOperationFactory({
          objectMetadataSingularName: nameSingular,
          gqlFields: 'id',
          recordId: id,
        }),
        ADMIN_TOKEN(),
      );
    }
    await setAssignments([]).catch(() => undefined);
    await cleanupZoneScope(setup);
  }, METADATA_HOOK_TIMEOUT_MS);

  describe('account seller (company only)', () => {
    beforeAll(async () => {
      await setAssignments([
        { vendedorId: SELLER_A_MEMBER_ID, empresaId: setup.records.companyEId },
      ]);
    });

    it('sees every sede, deal and contact of the account in every zone', async () => {
      const records = setup.records;

      await expectVisible(SELLER_A_TOKEN(), {
        companies: [records.companyEId],
        sedes: [records.sedeENeuquenId, records.sedeEBahiaId],
        opportunities: [
          records.opportunityENeuquenId,
          records.opportunityEBahiaId,
        ],
        people: [records.personOfCompanyEId, records.personOfSedeENeuquenId],
      });
    });

    it('lets the admin see everything', async () => {
      const records = setup.records;

      await expectVisible(ADMIN_TOKEN(), {
        companies: [records.companyEId, records.companyFId, records.companyGId],
        sedes: [
          records.sedeENeuquenId,
          records.sedeEBahiaId,
          records.sedeFNeuquenId,
        ],
        opportunities: [
          records.opportunityENeuquenId,
          records.opportunityEBahiaId,
        ],
        people: [
          records.personOfCompanyEId,
          records.personOfSedeENeuquenId,
          records.personOfCompanyGId,
        ],
      });
    });
  });

  describe('zonal seller, account not exclusive', () => {
    beforeAll(async () => {
      await setAssignments([
        { vendedorId: SELLER_A_MEMBER_ID, zonas: [ZONE_NEUQUEN] },
      ]);
    });

    it('sees the Neuquén sede of E and E itself, not the Bahía sede', async () => {
      const records = setup.records;

      await expectVisible(SELLER_A_TOKEN(), {
        companies: [records.companyEId, records.companyFId],
        sedes: [records.sedeENeuquenId, records.sedeFNeuquenId],
        opportunities: [records.opportunityENeuquenId],
        people: [records.personOfCompanyEId, records.personOfSedeENeuquenId],
      });
    });
  });

  describe('zonal seller, account exclusive for another seller', () => {
    it('sees nothing of E when the exclusive row has no zones', async () => {
      const records = setup.records;

      await setAssignments([
        { vendedorId: SELLER_A_MEMBER_ID, zonas: [ZONE_NEUQUEN] },
        {
          vendedorId: SELLER_B_MEMBER_ID,
          empresaId: records.companyEId,
          exclusiva: true,
        },
      ]);

      await expectVisible(SELLER_A_TOKEN(), {
        companies: [records.companyFId],
        sedes: [records.sedeFNeuquenId],
      });
    });

    it('loses only the zones of an exclusive row that has zones', async () => {
      const records = setup.records;

      await setAssignments([
        {
          vendedorId: SELLER_A_MEMBER_ID,
          zonas: [ZONE_NEUQUEN, ZONE_BAHIA],
        },
        {
          vendedorId: SELLER_B_MEMBER_ID,
          empresaId: records.companyEId,
          zonas: [ZONE_NEUQUEN],
          exclusiva: true,
        },
      ]);

      await expectVisible(SELLER_A_TOKEN(), {
        companies: [records.companyEId, records.companyFId, records.companyGId],
        sedes: [records.sedeEBahiaId, records.sedeFNeuquenId],
        opportunities: [records.opportunityEBahiaId],
        people: [records.personOfCompanyEId, records.personOfCompanyGId],
      });
    });

    it('keeps access for a row that names the exclusive account', async () => {
      const records = setup.records;

      await setAssignments([
        {
          vendedorId: SELLER_A_MEMBER_ID,
          empresaId: records.companyEId,
          zonas: [ZONE_NEUQUEN],
        },
        {
          vendedorId: SELLER_B_MEMBER_ID,
          empresaId: records.companyEId,
          exclusiva: true,
        },
      ]);

      await expectVisible(SELLER_A_TOKEN(), {
        companies: [records.companyEId],
        sedes: [records.sedeENeuquenId],
        opportunities: [records.opportunityENeuquenId],
        people: [records.personOfCompanyEId, records.personOfSedeENeuquenId],
      });
    });
  });

  describe('account split by zone between two sellers', () => {
    beforeAll(async () => {
      await setAssignments([
        {
          vendedorId: SELLER_A_MEMBER_ID,
          empresaId: setup.records.companyEId,
          zonas: [ZONE_NEUQUEN],
        },
        {
          vendedorId: SELLER_B_MEMBER_ID,
          empresaId: setup.records.companyEId,
          zonas: [ZONE_BAHIA],
        },
      ]);
    });

    it('shows seller A only the Neuquén half', async () => {
      const records = setup.records;

      await expectVisible(SELLER_A_TOKEN(), {
        companies: [records.companyEId],
        sedes: [records.sedeENeuquenId],
        opportunities: [records.opportunityENeuquenId],
        people: [records.personOfCompanyEId, records.personOfSedeENeuquenId],
      });
    });

    it('shows seller B only the Bahía half, and a contact only through its company', async () => {
      const records = setup.records;

      await expectVisible(SELLER_B_TOKEN(), {
        companies: [records.companyEId],
        sedes: [records.sedeEBahiaId],
        opportunities: [records.opportunityEBahiaId],
        people: [records.personOfCompanyEId],
      });
    });

    describe('every read path of seller A', () => {
      it('returns nothing for findOne on the hidden sede', async () => {
        const response = await makeGraphqlAPIRequest(
          findOneOperationFactory({
            objectMetadataSingularName: 'sede',
            gqlFields: 'id',
            filter: { id: { eq: setup.records.sedeEBahiaId } },
          }),
          SELLER_A_TOKEN(),
        );

        expect(response.body.data?.sede ?? null).toBeNull();
      });

      it('counts and sums only visible deals', async () => {
        const response = await makeGraphqlAPIRequest(
          {
            query: gql`
              query ZoneScopeSum($filter: OpportunityFilterInput) {
                opportunities(filter: $filter) {
                  totalCount
                  sumAmountAmountMicros
                }
              }
            `,
            variables: {
              filter: { name: { like: `${setup.records.marker}%` } },
            },
          },
          SELLER_A_TOKEN(),
        );

        expect(response.body.errors).toBeUndefined();
        expect(response.body.data.opportunities.totalCount).toBe(1);
        expect(response.body.data.opportunities.sumAmountAmountMicros).toBe(
          1_000_000_000,
        );
      });

      it('groups only visible sedes', async () => {
        const response = await makeGraphqlAPIRequest(
          groupByOperationFactory({
            objectMetadataSingularName: 'sede',
            objectMetadataPluralName: 'sedes',
            groupBy: [{ zona: true }],
            filter: { name: { like: `${setup.records.marker}%` } },
          }),
          SELLER_A_TOKEN(),
        );

        expect(response.body.errors).toBeUndefined();
        expect(response.body.data.sedesGroupBy).toEqual([
          expect.objectContaining({
            groupByDimensionValues: [ZONE_NEUQUEN],
            totalCount: 1,
          }),
        ]);
      });

      it('searches only visible records', async () => {
        const { data } = await search({
          searchInput: setup.records.marker,
          limit: 50,
          includedObjectNameSingulars: ['company', 'opportunity', 'sede'],
          accessToken: SELLER_A_TOKEN(),
        });

        const foundIds = sorted(
          data.search.edges.map(
            (edge: { node: { recordId: string } }) => edge.node.recordId,
          ),
        );

        expect(foundIds).toEqual(
          sorted([
            setup.records.companyEId,
            setup.records.sedeENeuquenId,
            setup.records.opportunityENeuquenId,
          ]),
        );
      });

      it('lists only visible records in a to-many relation', async () => {
        const response = await makeGraphqlAPIRequest(
          findOneOperationFactory({
            objectMetadataSingularName: 'company',
            gqlFields:
              'id sedes { edges { node { id } } } opportunities { edges { node { id } } }',
            filter: { id: { eq: setup.records.companyEId } },
          }),
          SELLER_A_TOKEN(),
        );

        expect(response.body.errors).toBeUndefined();
        expect(edgeIds(response.body.data.company.sedes.edges)).toEqual([
          setup.records.sedeENeuquenId,
        ]);
        expect(edgeIds(response.body.data.company.opportunities.edges)).toEqual(
          [setup.records.opportunityENeuquenId],
        );
      });

      it('does not match a relation filter on a hidden sede', async () => {
        const response = await makeGraphqlAPIRequest(
          findManyOperationFactory({
            objectMetadataSingularName: 'person',
            objectMetadataPluralName: 'people',
            gqlFields: 'id',
            filter: {
              sede: { name: { like: `${setup.records.marker} E Bahía` } },
            },
          }),
          SELLER_A_TOKEN(),
        );

        expect(response.body.errors).toBeUndefined();
        expect(response.body.data.people.edges).toHaveLength(0);
      });

      it('lists only visible records through REST', async () => {
        const response = await makeRestAPIRequest({
          method: 'get',
          path: `/sedes?filter=id[in]:[${[setup.records.sedeENeuquenId, setup.records.sedeEBahiaId].join(',')}]`,
          bearer: SELLER_A_TOKEN(),
        });

        expect(response.status).toBe(200);
        expect(
          (response.body.data.sedes as { id: string }[]).map((sede) => sede.id),
        ).toEqual([setup.records.sedeENeuquenId]);
      });
    });

    describe('notes', () => {
      const noteBahiaId = randomUUID();
      const noteNeuquenId = randomUUID();

      beforeAll(async () => {
        for (const [id, title] of [
          [noteBahiaId, 'Bahía note'],
          [noteNeuquenId, 'Neuquén note'],
        ]) {
          await createAs(ADMIN_TOKEN(), 'note', { id, title });
          rememberCreated('note', id);
        }
        await createAs(ADMIN_TOKEN(), 'noteTarget', {
          noteId: noteBahiaId,
          targetOpportunityId: setup.records.opportunityEBahiaId,
        });
        await createAs(ADMIN_TOKEN(), 'noteTarget', {
          noteId: noteNeuquenId,
          targetOpportunityId: setup.records.opportunityENeuquenId,
        });
      });

      it('hides notes of the other half', async () => {
        expect(
          await findIds(
            'note',
            'notes',
            [noteBahiaId, noteNeuquenId],
            SELLER_A_TOKEN(),
          ),
        ).toEqual([noteNeuquenId]);
      });
    });
  });

  describe('assignments that do not grant access', () => {
    it('ignores an expired row', async () => {
      await setAssignments([
        {
          vendedorId: SELLER_A_MEMBER_ID,
          zonas: [ZONE_NEUQUEN, ZONE_BAHIA],
          vigenteHasta: isoDate(-1),
        },
      ]);

      await expectVisible(SELLER_A_TOKEN(), {});
    });

    it('ignores a row that has not started', async () => {
      await setAssignments([
        {
          vendedorId: SELLER_A_MEMBER_ID,
          zonas: [ZONE_NEUQUEN, ZONE_BAHIA],
          vigenteDesde: isoDate(2),
        },
      ]);

      await expectVisible(SELLER_A_TOKEN(), {});
    });

    it('shows nothing to a seller without rows', async () => {
      await setAssignments([
        { vendedorId: SELLER_B_MEMBER_ID, zonas: [ZONE_NEUQUEN, ZONE_BAHIA] },
      ]);

      await expectVisible(SELLER_A_TOKEN(), {});
    });
  });

  describe('assignments are not editable by a seller', () => {
    let ownAssignmentId: string;

    beforeAll(async () => {
      await setAssignments([
        { vendedorId: SELLER_A_MEMBER_ID, zonas: [ZONE_NEUQUEN] },
        { vendedorId: SELLER_B_MEMBER_ID, zonas: [ZONE_BAHIA] },
      ]);

      const response = await makeGraphqlAPIRequest(
        findManyOperationFactory({
          objectMetadataSingularName: 'asignacionComercial',
          objectMetadataPluralName: 'asignacionesComerciales',
          gqlFields: 'id vendedorId',
          filter: { vendedorId: { eq: SELLER_A_MEMBER_ID } },
        }),
        ADMIN_TOKEN(),
      );

      ownAssignmentId =
        response.body.data.asignacionesComerciales.edges[0].node.id;
    });

    it('reads only its own rows', async () => {
      const response = await makeGraphqlAPIRequest(
        findManyOperationFactory({
          objectMetadataSingularName: 'asignacionComercial',
          objectMetadataPluralName: 'asignacionesComerciales',
          gqlFields: 'id',
        }),
        SELLER_A_TOKEN(),
      );

      expect(response.body.errors).toBeUndefined();
      expect(edgeIds(response.body.data.asignacionesComerciales.edges)).toEqual(
        [ownAssignmentId],
      );
    });

    it('cannot widen its own row through GraphQL', async () => {
      const response = await makeGraphqlAPIRequest(
        updateOneOperationFactory({
          objectMetadataSingularName: 'asignacionComercial',
          gqlFields: 'id',
          recordId: ownAssignmentId,
          data: { zonas: [ZONE_NEUQUEN, ZONE_BAHIA] },
        }),
        SELLER_A_TOKEN(),
      );

      expect(response.body.errors).toBeDefined();
      expect(
        (await findAsAdmin('asignacionComercial', ownAssignmentId, 'zonas'))
          .zonas,
      ).toEqual([ZONE_NEUQUEN]);
    });

    it('cannot widen its own row through REST', async () => {
      await makeRestAPIRequest({
        method: 'patch',
        path: `/asignacionesComerciales/${ownAssignmentId}`,
        bearer: SELLER_A_TOKEN(),
        body: { zonas: [ZONE_NEUQUEN, ZONE_BAHIA] },
      });

      expect(
        (await findAsAdmin('asignacionComercial', ownAssignmentId, 'zonas'))
          .zonas,
      ).toEqual([ZONE_NEUQUEN]);
    });

    it('cannot create a row', async () => {
      const response = await createAs(SELLER_A_TOKEN(), 'asignacionComercial', {
        name: 'self-granted',
        vendedorId: SELLER_A_MEMBER_ID,
        zonas: [ZONE_BAHIA],
      });

      rememberCreated(
        'asignacionComercial',
        response.body.data?.createAsignacionComercial?.id,
      );
      expect(response.body.errors).toBeDefined();
    });

    it('cannot delete a row', async () => {
      const response = await makeGraphqlAPIRequest(
        deleteOneOperationFactory({
          objectMetadataSingularName: 'asignacionComercial',
          gqlFields: 'id',
          recordId: ownAssignmentId,
        }),
        SELLER_A_TOKEN(),
      );

      expect(response.body.errors).toBeDefined();
    });
  });

  describe('writes', () => {
    beforeAll(async () => {
      await setAssignments([
        {
          vendedorId: SELLER_A_MEMBER_ID,
          empresaId: setup.records.companyEId,
          zonas: [ZONE_NEUQUEN],
        },
      ]);
    });

    it('creates a deal in an assigned pair', async () => {
      const response = await createAs(SELLER_A_TOKEN(), 'opportunity', {
        name: `${setup.records.marker} new deal`,
        companyId: setup.records.companyEId,
        zona: ZONE_NEUQUEN,
      });

      rememberCreated('opportunity', response.body.data?.createOpportunity?.id);
      expect(response.body.errors).toBeUndefined();
    });

    it('rejects a deal in an unassigned zone of the account', async () => {
      const response = await createAs(SELLER_A_TOKEN(), 'opportunity', {
        name: `${setup.records.marker} intruder deal`,
        companyId: setup.records.companyEId,
        zona: ZONE_BAHIA,
      });

      rememberCreated('opportunity', response.body.data?.createOpportunity?.id);
      expect(response.body.errors).toBeDefined();
    });

    it('rejects a sede of an unassigned account', async () => {
      const response = await createAs(SELLER_A_TOKEN(), 'sede', {
        name: `${setup.records.marker} intruder sede`,
        empresaId: setup.records.companyFId,
        zona: ZONE_NEUQUEN,
      });

      rememberCreated('sede', response.body.data?.createSede?.id);
      expect(response.body.errors).toBeDefined();
    });

    it('rejects moving a deal to another zone', async () => {
      const response = await makeGraphqlAPIRequest(
        updateOneOperationFactory({
          objectMetadataSingularName: 'opportunity',
          gqlFields: 'id',
          recordId: setup.records.opportunityENeuquenId,
          data: { zona: ZONE_BAHIA },
        }),
        SELLER_A_TOKEN(),
      );

      expect(response.body.errors).toBeDefined();
      expect(
        (
          await findAsAdmin(
            'opportunity',
            setup.records.opportunityENeuquenId,
            'zona',
          )
        ).zona,
      ).toBe(ZONE_NEUQUEN);
    });

    it('rejects moving a deal to another account', async () => {
      const response = await makeGraphqlAPIRequest(
        updateOneOperationFactory({
          objectMetadataSingularName: 'opportunity',
          gqlFields: 'id',
          recordId: setup.records.opportunityENeuquenId,
          data: { companyId: setup.records.companyFId },
        }),
        SELLER_A_TOKEN(),
      );

      expect(response.body.errors).toBeDefined();
    });

    it('does not update a hidden record', async () => {
      await makeGraphqlAPIRequest(
        updateOneOperationFactory({
          objectMetadataSingularName: 'sede',
          gqlFields: 'id',
          recordId: setup.records.sedeEBahiaId,
          data: { name: 'hijacked' },
        }),
        SELLER_A_TOKEN(),
      );

      expect(
        (await findAsAdmin('sede', setup.records.sedeEBahiaId, 'name')).name,
      ).toBe(`${setup.records.marker} E Bahía`);
    });

    it('updates only visible records in a bulk update', async () => {
      await makeGraphqlAPIRequest(
        updateManyOperationFactory({
          objectMetadataSingularName: 'sede',
          objectMetadataPluralName: 'sedes',
          gqlFields: 'id',
          filter: { name: { like: `${setup.records.marker}%` } },
          data: { name: `${setup.records.marker} renamed` },
        }),
        SELLER_A_TOKEN(),
      );

      expect(
        (await findAsAdmin('sede', setup.records.sedeEBahiaId, 'name')).name,
      ).toBe(`${setup.records.marker} E Bahía`);
    });

    it('does not delete or destroy a hidden record', async () => {
      for (const factory of [
        deleteOneOperationFactory,
        destroyOneOperationFactory,
      ]) {
        await makeGraphqlAPIRequest(
          factory({
            objectMetadataSingularName: 'sede',
            gqlFields: 'id',
            recordId: setup.records.sedeEBahiaId,
          }),
          SELLER_A_TOKEN(),
        );
      }

      const sede = await findAsAdmin(
        'sede',
        setup.records.sedeEBahiaId,
        'id deletedAt',
      );

      expect(sede?.id).toBe(setup.records.sedeEBahiaId);
      expect(sede?.deletedAt ?? null).toBeNull();
    });

    it('rejects linking a contact to a hidden sede', async () => {
      const response = await createAs(SELLER_A_TOKEN(), 'person', {
        name: { firstName: setup.records.marker, lastName: 'Intruder' },
        sedeId: setup.records.sedeEBahiaId,
      });

      rememberCreated('person', response.body.data?.createPerson?.id);
      expect(response.body.errors).toBeDefined();
    });

    it('keeps a new unlinked contact visible to its creator only', async () => {
      const response = await createAs(SELLER_A_TOKEN(), 'person', {
        name: { firstName: setup.records.marker, lastName: 'Fresh' },
      });

      expect(response.body.errors).toBeUndefined();

      const personId = response.body.data.createPerson.id;

      rememberCreated('person', personId);
      expect(
        await findIds('person', 'people', [personId], SELLER_A_TOKEN()),
      ).toEqual([personId]);
      expect(
        await findIds('person', 'people', [personId], SELLER_B_TOKEN()),
      ).toEqual([]);
    });
  });

  describe('zonal seller writes', () => {
    beforeAll(async () => {
      await setAssignments([
        { vendedorId: SELLER_A_MEMBER_ID, zonas: [ZONE_NEUQUEN] },
      ]);
    });

    it('creates a company in its zone and rejects one in another', async () => {
      const allowed = await createAs(SELLER_A_TOKEN(), 'company', {
        name: `${setup.records.marker} new Neuquén`,
        zona: ZONE_NEUQUEN,
      });
      const rejected = await createAs(SELLER_A_TOKEN(), 'company', {
        name: `${setup.records.marker} new Bahía`,
        zona: ZONE_BAHIA,
      });

      rememberCreated('company', allowed.body.data?.createCompany?.id);
      rememberCreated('company', rejected.body.data?.createCompany?.id);
      expect(allowed.body.errors).toBeUndefined();
      expect(rejected.body.errors).toBeDefined();
    });

    it('fills in its only zone when creating a deal without one', async () => {
      const response = await createAs(
        SELLER_A_TOKEN(),
        'opportunity',
        { name: `${setup.records.marker} empty deal` },
        'id zona',
      );

      rememberCreated('opportunity', response.body.data?.createOpportunity?.id);
      expect(response.body.errors).toBeUndefined();
      expect(response.body.data.createOpportunity.zona).toBe(ZONE_NEUQUEN);
    });
  });

  describe('management objects', () => {
    const ids = {
      minutaOfA: randomUUID(),
      minutaOfB: randomUUID(),
      objetivoOfA: randomUUID(),
      objetivoOfB: randomUUID(),
      ventaOfVisibleDeal: randomUUID(),
      ventaOfHiddenDealOfVisibleCompany: randomUUID(),
      ventaOfVisibleCompany: randomUUID(),
      ventaOfHiddenCompany: randomUUID(),
      ventaUnlinked: randomUUID(),
    };

    const adminCreateAll = async (
      nameSingular: string,
      rows: Record<string, unknown>[],
    ) => {
      for (const row of rows) {
        const response = await createAs(ADMIN_TOKEN(), nameSingular, row);

        expect(response.body.errors).toBeUndefined();
      }
    };

    beforeAll(async () => {
      const records = setup.records;

      await setAssignments([
        {
          vendedorId: SELLER_A_MEMBER_ID,
          empresaId: records.companyEId,
          zonas: [ZONE_NEUQUEN],
        },
      ]);

      await adminCreateAll('minuta', [
        { id: ids.minutaOfA, name: 'A', vendedorId: SELLER_A_MEMBER_ID },
        { id: ids.minutaOfB, name: 'B', vendedorId: SELLER_B_MEMBER_ID },
      ]);
      await adminCreateAll('objetivo', [
        {
          id: ids.objetivoOfA,
          name: 'A',
          vendedorId: SELLER_A_MEMBER_ID,
          periodoId: records.periodoId,
        },
        {
          id: ids.objetivoOfB,
          name: 'B',
          vendedorId: SELLER_B_MEMBER_ID,
          periodoId: records.periodoId,
        },
      ]);
      await adminCreateAll('ventaMercurio', [
        {
          id: ids.ventaOfVisibleDeal,
          name: 'visible deal',
          oportunidadId: records.opportunityENeuquenId,
          empresaId: records.companyEId,
        },
        {
          id: ids.ventaOfHiddenDealOfVisibleCompany,
          name: 'hidden deal',
          oportunidadId: records.opportunityEBahiaId,
          empresaId: records.companyEId,
        },
        {
          id: ids.ventaOfVisibleCompany,
          name: 'visible company',
          empresaId: records.companyEId,
        },
        {
          id: ids.ventaOfHiddenCompany,
          name: 'hidden company',
          empresaId: records.companyFId,
        },
        { id: ids.ventaUnlinked, name: 'unlinked' },
      ]);
    });

    it('shows a seller only its own minutas and objetivos', async () => {
      expect(
        await findIds(
          'minuta',
          'minutas',
          [ids.minutaOfA, ids.minutaOfB],
          SELLER_A_TOKEN(),
        ),
      ).toEqual([ids.minutaOfA]);
      expect(
        await findIds(
          'objetivo',
          'objetivos',
          [ids.objetivoOfA, ids.objetivoOfB],
          SELLER_A_TOKEN(),
        ),
      ).toEqual([ids.objetivoOfA]);
    });

    it('assigns a new minuta to its creator and rejects one for someone else', async () => {
      const own = await createAs(
        SELLER_A_TOKEN(),
        'minuta',
        { name: 'mine' },
        'id vendedorId',
      );
      const foreign = await createAs(SELLER_A_TOKEN(), 'minuta', {
        name: 'not mine',
        vendedorId: SELLER_B_MEMBER_ID,
      });

      rememberCreated('minuta', own.body.data?.createMinuta?.id);
      rememberCreated('minuta', foreign.body.data?.createMinuta?.id);
      expect(own.body.errors).toBeUndefined();
      expect(own.body.data.createMinuta.vendedorId).toBe(SELLER_A_MEMBER_ID);
      expect(foreign.body.errors).toBeDefined();
    });

    it('rejects handing an objetivo to another seller', async () => {
      const response = await makeGraphqlAPIRequest(
        updateOneOperationFactory({
          objectMetadataSingularName: 'objetivo',
          gqlFields: 'id',
          recordId: ids.objetivoOfA,
          data: { vendedorId: SELLER_B_MEMBER_ID },
        }),
        SELLER_A_TOKEN(),
      );

      expect(response.body.errors).toBeDefined();
    });

    it('reads periodos but cannot write them', async () => {
      expect(
        await findIds(
          'periodo',
          'periodos',
          [setup.records.periodoId],
          SELLER_A_TOKEN(),
        ),
      ).toEqual([setup.records.periodoId]);

      const created = await createAs(SELLER_A_TOKEN(), 'periodo', {
        name: `${setup.records.marker} intruder`,
      });
      const updated = await makeGraphqlAPIRequest(
        updateOneOperationFactory({
          objectMetadataSingularName: 'periodo',
          gqlFields: 'id',
          recordId: setup.records.periodoId,
          data: { name: 'hijacked' },
        }),
        SELLER_A_TOKEN(),
      );

      rememberCreated('periodo', created.body.data?.createPeriodo?.id);
      expect(created.body.errors).toBeDefined();
      expect(updated.body.errors).toBeDefined();
    });

    it('shows a sale through its deal, else through its company', async () => {
      expect(
        await findIds(
          'ventaMercurio',
          'ventasMercurio',
          [
            ids.ventaOfVisibleDeal,
            ids.ventaOfHiddenDealOfVisibleCompany,
            ids.ventaOfVisibleCompany,
            ids.ventaOfHiddenCompany,
            ids.ventaUnlinked,
          ],
          SELLER_A_TOKEN(),
        ),
      ).toEqual(sorted([ids.ventaOfVisibleDeal, ids.ventaOfVisibleCompany]));
    });
  });

  describe('objects missing from the config', () => {
    beforeAll(async () => {
      await setAssignments([
        { vendedorId: SELLER_A_MEMBER_ID, zonas: [ZONE_NEUQUEN, ZONE_BAHIA] },
      ]);
    });

    it('are closed to the seller and open to the admin', async () => {
      const ids = [setup.records.unlistedRecordId];

      expect(
        await findIds(
          'objetoSinConfigurar',
          'objetosSinConfigurar',
          ids,
          SELLER_A_TOKEN(),
        ),
      ).toEqual([]);
      expect(
        await findIds(
          'objetoSinConfigurar',
          'objetosSinConfigurar',
          ids,
          ADMIN_TOKEN(),
        ),
      ).toEqual(ids);
    });

    it('cannot be written by the seller', async () => {
      const response = await createAs(SELLER_A_TOKEN(), 'objetoSinConfigurar', {
        name: `${setup.records.marker} sneaked in`,
      });

      rememberCreated(
        'objetoSinConfigurar',
        response.body.data?.createObjetoSinConfigurar?.id,
      );
      expect(response.body.errors).toBeDefined();
    });
  });

  describe('api key with the seller role', () => {
    let apiKeyId: string | undefined;
    let apiKeyToken: string;

    beforeAll(async () => {
      await setAssignments([
        { vendedorId: SELLER_A_MEMBER_ID, zonas: [ZONE_NEUQUEN, ZONE_BAHIA] },
      ]);

      const response = await makeMetadataAPIRequest({
        query: gql`
          mutation CreateApiKey($input: CreateApiKeyInput!) {
            createApiKey(input: $input) {
              id
            }
          }
        `,
        variables: {
          input: {
            name: 'Zone scope seller key',
            expiresAt: '2099-01-01T00:00:00Z',
            roleId: setup.roleId,
          },
        },
      });

      expect(response.body.errors).toBeUndefined();
      apiKeyId = response.body.data.createApiKey.id;

      const tokenResponse = await generateApiKeyToken({
        apiKeyId: apiKeyId as string,
        accessToken: ADMIN_TOKEN(),
      });

      apiKeyToken = tokenResponse.body.data.generateApiKeyToken.token;
    });

    afterAll(async () => {
      if (isDefined(apiKeyId)) {
        await globalThis.testDataSource.query(
          'DELETE FROM core."apiKey" WHERE id = $1',
          [apiKeyId],
        );
      }
    });

    it('sees nothing, since an api key has no member', async () => {
      await expectVisible(apiKeyToken, {});
    });
  });
});
