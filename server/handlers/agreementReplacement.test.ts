import { randomBytes } from 'crypto';
import { eq, inArray, or } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import express from 'express';
import { SignJWT } from 'jose';
import postgres from 'postgres';
import request from 'supertest';
import { JwtAdapter } from '../auth/jwtAdapter';
import { DevelopmentPrincipal } from '../auth/types';
import { AgreementReplacement } from '../db/agreementReplacementSchema';
import type { Database } from '../db/client';
import * as schema from '../db/schema';
import { globalErrorHandler } from '../middleware/errorHandler';
import { replaceAgreement } from '../services/agreementReplacementService';
import { ServiceError } from '../services/errors';
import { createLegacyPolicyContext, registerAuthorizationPolicy, ScopeAuthorizationPolicy } from '../services/policy';
import { createAgreementReplacementRouter } from './agreementReplacement';

const secret = 'local-test-secret-for-agreement-replacement';
const actor = 'procurement-operator';
const orgId = 'procurement-test-org';
const readScope = 'apap:agreements:read';
const writeScope = 'apap:agreements:write';
const adapter = new JwtAdapter({ secret, issuer: undefined, audience: undefined });
const route = (id: number | string) => `/agreements/${encodeURIComponent(String(id))}/replacement`;
const token = (scope: string, sub = actor) => new SignJWT({ scope, orgId })
    .setSubject(sub)
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(secret));

function appFor(db?: Database) {
    const app = express();
    app.use(express.json());
    app.use((_req, res, next) => {
        res.locals.db = db;
        if (db) res.locals.policyContext = createLegacyPolicyContext(db);
        next();
    });
    app.use('/agreements', createAgreementReplacementRouter(adapter));
    app.get('/agreements/:id', (_req, res) => { res.sendStatus(204); });
    app.use(globalErrorHandler);
    return app;
}

describe('agreement replacement route validation', () => {
    const app = appFor();
    let operator: string;

    beforeAll(async () => { operator = await token(`${readScope} ${writeScope}`); });

    it('requires an authenticated actor and leaves ordinary routes alone', async () => {
        await request(app).get(route(1)).expect('WWW-Authenticate', /Bearer/).expect(401);
        await request(app).put(route(1)).set('Authorization', 'Bearer invalid')
            .send({ successorAgreementId: 2 }).expect(401);
        await request(app).get('/agreements/1').expect(204);
        await expect(replaceAgreement({ db: undefined, principal: new DevelopmentPrincipal() }, 1, 2))
            .rejects.toMatchObject({ statusCode: 401 });
    });

    it.each([null, {}, { successorAgreementId: 0 }, { successorAgreementId: 2147483648 },
        { successorAgreementId: 1.5 }, { successorAgreementId: {} },
        { successorAgreementId: 2, actorSubject: 'forged' }])('rejects invalid body %j before storage', async (body) => {
        const response = await request(app).put(route(1)).auth(operator, { type: 'bearer' })
            .send(body === null ? 'null' : body).type('json').expect(400);
        if (body !== null) expect(response.body.error.code).toBe('INVALID_PAYLOAD');
    });

    it('uses typed identifier errors and rejects a blank authenticated subject', async () => {
        const response = await request(app).get(route('1not-an-id')).auth(operator, { type: 'bearer' }).expect(400);
        expect(response.body.error.code).toBe('INVALID_IDENTIFIER');
        await request(app).get(route(1)).auth(await token(readScope, ' '), { type: 'bearer' }).expect(401);
    });
});

const databaseUrl = process.env.APAP_REPLACEMENT_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres('agreement replacement on native PostgreSQL', () => {
    let client: ReturnType<typeof postgres>;
    let db: Database;
    let app: ReturnType<typeof appFor>;
    let operator: string;
    let reader: string;
    const ids: number[] = [];

    beforeAll(async () => {
        const url = new URL(databaseUrl!);
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname !== '/apap_replacement_test') {
            throw new Error('Use a dedicated local apap_replacement_test database with migrations applied.');
        }
        client = postgres(databaseUrl!, { max: 6 });
        db = drizzle({ client, schema, casing: 'snake_case' });
        app = appFor(db);
        operator = await token(`${readScope} ${writeScope}`);
        reader = await token(readScope);
    });

    afterEach(async () => {
        if (!ids.length) return;
        await db.delete(AgreementReplacement).where(or(
            inArray(AgreementReplacement.predecessorId, ids),
            inArray(AgreementReplacement.successorId, ids),
        ));
        await db.delete(schema.Agreement).where(inArray(schema.Agreement.id, ids));
        ids.length = 0;
    });
    afterAll(async () => { await client?.end(); });

    async function agreement(agreementStatus: typeof schema.Agreement.$inferInsert.agreementStatus = 'COMPLETED') {
        const [row] = await db.insert(schema.Agreement).values({
            uri: `urn:agreement:${randomBytes(12).toString('hex')}`,
            data: { penaltyPercentage: 4 },
            state: { totalPenalties: 70 },
            template: 'urn:template:supplier',
            agreementStatus,
            agreementParties: [{ name: 'Supplier', signatory: true }],
            signatures: [{ signedAt: '2026-12-01T10:00:00Z' }],
            attachments: [{ mimeType: 'application/pdf', base64: 'dGVybXM=' }],
            historyEntries: [{ agreementStatus: 'SIGNING', data: { penaltyPercentage: 4 } }],
            references: ['urn:order:original'],
            metadata: { audit: 'original' },
        }).returning();
        ids.push(row.id);
        return row;
    }

    const put = (predecessor: number | string, successor: number | string, bearer = operator) =>
        request(app).put(route(predecessor)).auth(bearer, { type: 'bearer' }).send({ successorAgreementId: successor });
    const get = (id: number | string, bearer = reader) =>
        request(app).get(route(id)).auth(bearer, { type: 'bearer' });
    const load = async (id: number) => (await db.select().from(schema.Agreement).where(eq(schema.Agreement.id, id)))[0];
    const links = (id: number) => db.select().from(AgreementReplacement).where(eq(AgreementReplacement.predecessorId, id));

    it('retires the predecessor atomically, records the trusted actor and preserves both records', async () => {
        const previous = await agreement();
        const next = await agreement();
        const first = await put(previous.uri, next.id).expect(201);
        expect(first.body).toEqual({
            predecessorUri: previous.uri,
            successorUri: next.uri,
            recordedAt: expect.any(String),
        });
        expect((await get(previous.id).expect(200)).body).toEqual(first.body);
        expect((await put(previous.id, next.uri).expect(200)).body).toEqual(first.body);
        expect(await load(previous.id)).toEqual({ ...previous, agreementStatus: 'SUPERSEDED' });
        expect(await load(next.id)).toEqual(next);
        expect(await links(previous.id)).toEqual([{
            predecessorId: previous.id,
            successorId: next.id,
            actorSubject: actor,
            actorOrganization: orgId,
            recordedAt: new Date(first.body.recordedAt),
        }]);
    });

    it('keeps original relationships when another renewal extends the chain', async () => {
        const first = await agreement();
        const second = await agreement();
        const third = await agreement();
        const original = await put(first.id, second.id).expect(201);
        await put(second.id, third.id).expect(201);
        expect((await put(first.id, second.id).expect(200)).body).toEqual(original.body);
        expect((await get(first.id).expect(200)).body.successorUri).toBe(second.uri);
        expect((await get(second.uri).expect(200)).body.successorUri).toBe(third.uri);
        await put(first.id, third.id).expect(409);
        await put(third.id, first.id).expect(409);
    });

    it.each(['DRAFT', 'SIGNING', 'SUPERSEDED'] as const)('rejects an ineligible %s agreement in either role', async (status) => {
        const completed = await agreement();
        const ineligible = await agreement(status);
        const outgoing = await put(ineligible.id, completed.id).expect(409);
        expect(outgoing.body.error.code).toBe('AGREEMENT_REPLACEMENT_INELIGIBLE');
        await put(completed.id, ineligible.id).expect(409);
        expect(await load(completed.id)).toEqual(completed);
        expect(await links(ineligible.id)).toEqual([]);
    });

    it('distinguishes a legacy superseded record from an absent predecessor', async () => {
        const legacy = await agreement('SUPERSEDED');
        const completed = await agreement();
        expect((await get(legacy.id).expect(404)).body.error.code).toBe('AGREEMENT_REPLACEMENT_NOT_FOUND');
        expect((await get('urn:missing:agreement').expect(404)).body.error.code).toBe('AGREEMENT_NOT_FOUND');
        expect((await put(completed.id, 'urn:missing:agreement').expect(404)).body.error.code).toBe('AGREEMENT_NOT_FOUND');
        expect((await put(completed.uri, completed.id).expect(400)).body.error.code).toBe('INVALID_PAYLOAD');
        expect(await load(legacy.id)).toEqual(legacy);
    });

    it('requires current read and write scope and checks access to both records', async () => {
        const previous = await agreement();
        const next = await agreement();
        await put(previous.id, next.id, reader).expect(403);
        await put(previous.id, next.id, await token(writeScope)).expect(403);
        const scopePolicy = new ScopeAuthorizationPolicy();
        const restore = registerAuthorizationPolicy({
            authorize(context, action, resource) {
                scopePolicy.authorize(context, action, resource);
                if (resource.id === next.id && action === 'agreements:update') {
                    throw new ServiceError('INSUFFICIENT_SCOPE', 403, 'Denied by agreement policy.');
                }
            },
        });
        try {
            await put(previous.uri, next.uri).expect(403);
            expect(await links(previous.id)).toEqual([]);
        } finally {
            restore();
        }
        await put(previous.id, next.id).expect(201);
        const restoreRead = registerAuthorizationPolicy({
            authorize(context, action, resource) {
                scopePolicy.authorize(context, action, resource);
                if (context.principal.sub === 'restricted' && resource.id === next.id) {
                    throw new ServiceError('INSUFFICIENT_SCOPE', 403, 'Denied by agreement policy.');
                }
            },
        });
        try {
            const restricted = await token(`${readScope} ${writeScope}`, 'restricted');
            const response = await get(previous.id, restricted).expect(403);
            expect(response.text).not.toContain(next.uri);
            await put(previous.id, next.id, restricted).expect(403);
        } finally {
            restoreRead();
        }
    });

    it('rolls back the predecessor update when PostgreSQL rejects the link insert', async () => {
        const previous = await agreement();
        const next = await agreement();
        const blockedActor = `rollback-${randomBytes(12).toString('hex')}`;
        const constraint = 'replacement_test_reject_actor';
        const blockedToken = await token(`${readScope} ${writeScope}`, blockedActor);
        // The actor is generated locally with only hex digits and hyphens.
        await client.unsafe(`ALTER TABLE "AgreementReplacement" ADD CONSTRAINT ${constraint}
            CHECK (actor_subject <> '${blockedActor}') NOT VALID`);
        try {
            const rejected = await put(previous.id, next.id, blockedToken).expect(500);
            expect(rejected.body.error.code).toBe('AGREEMENT_REPLACEMENT_FAILED');
            expect(rejected.text).not.toContain(blockedActor);
            expect(await load(previous.id)).toEqual(previous);
            expect(await load(next.id)).toEqual(next);
            expect(await links(previous.id)).toEqual([]);
        } finally {
            await client`ALTER TABLE "AgreementReplacement" DROP CONSTRAINT ${client(constraint)}`;
        }
        await put(previous.id, next.id).expect(201);
    });

    it('rechecks eligibility after a competing transaction releases the predecessor row', async () => {
        const previous = await agreement();
        const next = await agreement();
        let waitingRequest: Promise<request.Response> | undefined;
        try {
            await client.begin(async (sql) => {
                await sql`SELECT id FROM "Agreement" WHERE id = ${previous.id} FOR UPDATE`;
                waitingRequest = put(previous.id, next.id).then(response => response);
                let blocked = false;
                for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
                    const [activity] = await client`SELECT EXISTS (
                        SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                          AND wait_event_type = 'Lock' AND query LIKE '%for update%'
                    ) AS blocked`;
                    blocked = activity.blocked;
                    if (!blocked) await new Promise(resolve => setTimeout(resolve, 20));
                }
                expect(blocked).toBe(true);
                await sql`UPDATE "Agreement" SET agreement_status = 'SUPERSEDED' WHERE id = ${previous.id}`;
            });
        } finally {
            if (waitingRequest) await waitingRequest;
        }
        const response = await waitingRequest;
        expect(response?.status).toBe(409);
        expect(response?.body.error.code).toBe('AGREEMENT_REPLACEMENT_INELIGIBLE');
        expect(await links(previous.id)).toEqual([]);
        expect(await load(next.id)).toEqual(next);
    });

    it('enforces the link constraints even for direct database writes', async () => {
        const previous = await agreement();
        const next = await agreement();
        const other = await agreement();
        await put(previous.id, next.id).expect(201);
        const insertLink = (predecessorId: number, successorId: number) => client`
            INSERT INTO "AgreementReplacement" (predecessor_id, successor_id, actor_subject)
            VALUES (${predecessorId}, ${successorId}, ${actor})
        `;
        await expect(insertLink(previous.id, other.id)).rejects.toMatchObject({ code: '23505' });
        await expect(insertLink(other.id, next.id)).rejects.toMatchObject({ code: '23505' });
        await expect(insertLink(other.id, other.id)).rejects.toMatchObject({ code: '23514' });
        await expect(insertLink(other.id, 2147483647)).rejects.toMatchObject({ code: '23503' });
        await expect(client`DELETE FROM "Agreement" WHERE id = ${next.id}`).rejects.toMatchObject({
            constraint_name: 'AgreementReplacement_successor_id_Agreement_id_fk',
        });
    });

    it.each(['predecessor', 'successor', 'pair'] as const)('serializes concurrent PUTs sharing a %s', async (shared) => {
        const one = await agreement();
        const two = await agreement();
        const other = await agreement();
        const secondPredecessor = shared === 'successor' ? other.id : one.id;
        const secondSuccessor = shared === 'predecessor' ? other.id : two.id;
        const responses = await Promise.all([put(one.id, two.id), put(secondPredecessor, secondSuccessor)]);
        expect(responses.map(response => response.status).sort()).toEqual(
            shared === 'pair' ? [200, 201] : [201, 409]);
        if (shared === 'pair') expect(responses[0].body).toEqual(responses[1].body);
        if (shared === 'successor') {
            const staysCompleted = (await load(one.id)).agreementStatus === 'COMPLETED' ? one : other;
            expect(await load(staysCompleted.id)).toEqual(staysCompleted);
        }
        const records = await db.select().from(AgreementReplacement)
            .where(inArray(AgreementReplacement.predecessorId, [one.id, other.id]));
        expect(records).toHaveLength(1);
    });
});
