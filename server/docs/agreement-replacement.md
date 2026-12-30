# Agreement replacement

A procurement operator can record that a completed supplier agreement has
been replaced by a separately completed renewal. The server records the link
and marks the predecessor `SUPERSEDED` in one database transaction. The original
agreement and its terms, signatures, attachments, history and runtime state
remain available under its original identifier.

## REST

Both operations use the configured RI `AuthAdapter`. An authenticated
principal needs `apap:agreements:read` on both agreements and, for PUT,
`apap:agreements:write` on both. The shared authorization policy checks both
resources. The built-in policy checks scopes. Deployments with independent
agreement owners need a resource-aware policy. `AUTH_ADAPTER=none` cannot
supply an audit identity. Existing REST authentication behavior is unchanged.

Use a numeric agreement ID or percent-encoded agreement URI in the path.
The successor in the JSON body can be a local ID or an agreement URI.
The server records the subject and optional organization from the verified
principal.

```http
PUT /agreements/41/replacement
Authorization: Bearer <token>
Content-Type: application/json

{"successorAgreementId": "urn:agreement:supplier:2027"}
```

`GET /agreements/41/replacement` reads the same record. Both methods return
canonical agreement URIs and the UTC time recorded by PostgreSQL.

```json
{
  "predecessorUri": "urn:agreement:supplier:2026",
  "successorUri": "urn:agreement:supplier:2027",
  "recordedAt": "2026-12-31T16:00:00.000Z"
}
```

| Status | Meaning |
| --- | --- |
| 201 | PUT recorded a replacement. |
| 200 | GET found a link, or PUT repeated an existing pair. |
| 400 | The body or an identifier is invalid, or the pair names the same agreement. |
| 401 / 403 | Authentication or authorization failed. |
| 404 | An agreement is missing, or GET found no link (`AGREEMENT_REPLACEMENT_NOT_FOUND`). |
| 409 | Either record is ineligible (`AGREEMENT_REPLACEMENT_INELIGIBLE`), or the predecessor or successor is already linked in that role (`AGREEMENT_REPLACEMENT_CONFLICT`). |
| 500 | A storage failure prevented the operation from committing. |

New links require two distinct `COMPLETED` agreements. Each agreement can
have one predecessor and one successor, allowing a chain of renewals.
Repeating an existing pair returns its original record, including after the
successor is itself replaced. Legacy agreements can be `SUPERSEDED` without
a link. This operation records an immediate transition. The purchasing
system still chooses which agreement receives each event.

## Deployment and tests

Apply the additive migration with `npm run db:migrate` from `server/`.
Deploy the [superseded-trigger guard (#546)](https://github.com/accordproject/apap/pull/546)
to every serving instance before allowing production cutovers. The guard
prevents fresh events from executing on a retired predecessor. Existing
agreement records and prior history entries require no backfill.

For the native PostgreSQL tests, create a disposable local
`apap_replacement_test` database, run the server migrations against it, and
set `APAP_REPLACEMENT_TEST_DATABASE_URL` to its connection URL. From
`server/`, run `npm test -- --runInBand handlers/agreementReplacement.test.ts`.
The native cases skip when that variable is absent.
