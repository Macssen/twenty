# Zone scope (Macssen fork)

Restricts one role (for example "Vendedor") to the accounts and zones assigned
to each seller in the `asignacionComercial` object. Written from scratch by
Macssen and licensed AGPL-3.0, like the rest of this repository's core. It does
not use, copy or modify any file marked `/* @license Enterprise */`, and it does
not touch the license check.

## How it works

The whole feature hangs off the row-level permission hook of
`WorkspaceRepository` (`twenty-orm/repository/workspace-repository.ts`):

| Where                                      | What we add                                                                                           |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `applyRowLevelPermissionPredicateForAlias` | `applyZoneScope(...)`: one SQL predicate on the main table and on every join / relation-filter alias  |
| `runInsert`                                | `enforceZoneScopeOnInsert(...)`: a new record must be visible to the seller                           |
| `runBatchUpdate`, `runMutation`            | `enforceZoneScopeOnMutation(...)`: an updated record must stay visible; assignments cannot be written |

Every select, count, aggregate, group-by, search, relation and update/delete
target goes through that hook, so they all inherit the filter. Internal jobs run
with `shouldBypassPermissionChecks` and are not restricted.

The predicate is pure SQL (the hook is synchronous):

```
NOT <caller holds the role ZONE_SCOPE_ROLE>      -- checked against core.role
OR <row is visible to the caller>                -- subqueries on asignacionComercial
```

## Assignment model

`asignacionComercial` is maintained by a supervisor. Fields (API names are fixed):

| Field                          | Type                                |                                                                 |
| ------------------------------ | ----------------------------------- | --------------------------------------------------------------- |
| `vendedor`                     | relation to Workspace Member        | required                                                        |
| `empresa`                      | relation to Company                 | optional                                                        |
| `zonas`                        | MULTI_SELECT, same values as `zona` | optional                                                        |
| `exclusiva`                    | BOOLEAN                             | only meaningful with `empresa`                                  |
| `vigenteDesde`, `vigenteHasta` | DATE                                | optional, inclusive, compared to `CURRENT_DATE` of the database |

| empresa | zonas | grants                            |
| ------- | ----- | --------------------------------- |
| set     | empty | the whole account, every zone     |
| empty   | set   | everything in those zones         |
| set     | set   | that account, only in those zones |

A seller sees the union of its active rows; with no active row it sees nothing.
An active row with `empresa = E` and `exclusiva = true` (any seller's) takes E
out of every zonal row, in its zones or everywhere when it has none. Rows that
name E keep granting access.

## Visibility per object

Each record is evaluated on its (company, zona) pair.

| Object                                                       | Visible when                                                                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| pair objects (`opportunity`, `sede`, `actividad`)            | their own (company, zona) pair is granted; without company, only zonal rows apply                                  |
| `company`                                                    | a row names it, or one of its sedes is visible, or its own zona is in a non-blocked zonal row                      |
| `person`                                                     | its company is visible, or it is a contact of a visible sede, or it is linked to neither and the seller created it |
| `asignacionComercial`                                        | it belongs to the seller (read only)                                                                               |
| owned objects (`minuta`, `objetivo`)                         | their `vendedor` is the seller; a new one defaults to the seller                                                   |
| inherited objects (`ventaMercurio`)                          | the first linked parent decides: its `oportunidad`, else its `empresa`; with neither, hidden                       |
| read-only objects (`periodo`)                                | always readable, never writable by the seller                                                                      |
| `timelineActivity`, `noteTarget`, `taskTarget`, `attachment` | every scoped record they point to is visible                                                                       |
| `note`, `task`                                               | no live target points to a hidden record                                                                           |

The company of a pair object is the relation named in `ZONE_SCOPE_PAIR_OBJECTS`
(`object:field`) or, when no field is given, its only MANY_TO_ONE relation to
company (two or more: the object is hidden). The sede contacts come from the
`contactos` relation of sede, whether the foreign key lives on person, on sede
or in a junction object.

Fails closed: no active row, an API key with the seller role (no member), or a
missing/partial `asignacionComercial` object means no scoped record is visible.

Closed by default: for the seller role, every object outside the standard Twenty
application (custom objects, objects from installed apps) that is not in the
config is denied, for reads and writes. A new custom object, or a misspelled
API name in the env, therefore hides data instead of exposing it. Configured
names missing from the workspace are logged once per workspace as an error
(`ZoneScope` logger). Standard Twenty objects outside the config keep the
upstream behaviour.

## Writes

A seller can only leave rows it can see: the read predicate is evaluated on the
values the insert or update would write. That covers creating or moving a record
to an unassigned (company, zona) pair, and linking a contact to a hidden sede.
Updates and deletes of hidden rows find nothing or fail. A seller cannot create,
update or delete `asignacionComercial` or read-only rows, whatever its role permissions say.

A record created without `zona` gets the seller's zone when its active rows name
exactly one zone; otherwise the record must come with its company and zona
(create it from a view filtered by account and zone).

## Configuration (env, server **and** worker)

| Variable                       | Default                                              |                             |
| ------------------------------ | ---------------------------------------------------- | --------------------------- |
| `ZONE_SCOPE_ROLE`              | unset = feature off                                  | Role label, e.g. `Vendedor` |
| `ZONE_SCOPE_PAIR_OBJECTS`      | `opportunity:company,sede:empresa,actividad:empresa` | `object:companyField`       |
| `ZONE_SCOPE_OWNER_OBJECTS`     | `minuta:vendedor,objetivo:vendedor`                  | `object:memberField`        |
| `ZONE_SCOPE_INHERIT_OBJECTS`   | `ventaMercurio:oportunidad>empresa`                  | `object:field>field`        |
| `ZONE_SCOPE_READ_ONLY_OBJECTS` | `periodo`                                            |                             |
| `ZONE_SCOPE_SEDE_OBJECT`       | `sede`                                               |                             |
| `ZONE_SCOPE_FIELD`             | `zona`                                               |                             |
| `ZONE_SCOPE_ASSIGNMENT_OBJECT` | `asignacionComercial`                                |                             |
| `ZONE_SCOPE_DEPENDENT_OBJECTS` | `timelineActivity,noteTarget,taskTarget,attachment`  |                             |
| `ZONE_SCOPE_LINKED_OBJECTS`    | `note:noteTarget,task:taskTarget`                    |                             |

Values are read once per process: restart after changing them.

## Known gaps (not covered by this patch)

- Emails and calendar events (`message`, `calendarEvent`) are not scoped. Do not
  enable mailbox sync with shared visibility for sellers.
- Workflows, the AI agent and MCP run with broader access; keep them off the
  seller role.
- Upsert matches existing rows without the filter, so a seller can learn that a
  record with a given unique value exists outside its scope (it cannot read it).
- Database events (webhooks, timeline) for a blocked update by id may still be
  emitted with the before-snapshot of the hidden record (upstream behaviour).

## Tests

`test/integration/zone-scope/` covers the assignment matrix (account, zonal,
exclusive, split account, expired rows, no rows), every read path (lists,
findOne, counts, aggregates, group-by, search, relations, relation filters,
REST, notes), assignment protection and writes. Run with:

```
ZONE_SCOPE_ROLE="Zone Scope Seller" NODE_ENV=test \
  npx jest --config ./jest-integration.config.ts test/integration/zone-scope
```

## Upgrading Twenty

Rebase `edel/*` on the new tag. If the hook moves, the integration tests fail.
If upstream relicenses the hook under the Enterprise license, stop and reevaluate.
