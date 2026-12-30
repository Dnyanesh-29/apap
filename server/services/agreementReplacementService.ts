import { asc, eq, inArray, or } from 'drizzle-orm';
import type { Principal } from '../auth/types';
import { isUniqueViolation } from '../db/errors';
import { AgreementReplacement } from '../db/agreementReplacementSchema';
import { Agreement } from '../db/schema';
import { assertAgreementRecordMutable, getAgreementById, getAgreementByUri } from './agreementService';
import { AgreementNotFoundError, InvalidIdentifierError, InvalidPayloadError, ServiceError } from './errors';
import { isUriIdentifier, parseIntegerId } from './identifiers';
import { authorize, type PolicyContext } from './policy';

type AgreementIdentifier = number | string;
type AgreementRow = typeof Agreement.$inferSelect;

interface Replacement {
    predecessorUri: string;
    successorUri: string;
    recordedAt: Date;
}

export function assertReplacementOperator(principal: Principal): void {
    if (principal.isAuthenticated !== true || typeof principal.sub !== 'string' || !principal.sub.trim() || principal.sub.includes('\0')
        || principal.orgId?.includes('\0')) {
        throw new ServiceError('AUTHENTICATION_REQUIRED', 401, 'Agreement replacement requires an authenticated operator.');
    }
}

async function loadAgreement(context: PolicyContext, identifier: AgreementIdentifier): Promise<AgreementRow> {
    const id = parseIntegerId(String(identifier));
    if (id !== undefined) return getAgreementById(context, id);
    if (typeof identifier === 'string' && isUriIdentifier(identifier) && !identifier.includes('\0')) {
        const agreement = await getAgreementByUri(context, identifier);
        // Resource policies can authorize a URI and its canonical ID separately.
        await authorize(context, 'agreements:read', { type: 'agreement', id: agreement.id });
        return agreement;
    }
    throw new InvalidIdentifierError('Agreement', String(identifier));
}

function requireLockedAgreement(row: AgreementRow | undefined, identifier: AgreementIdentifier): AgreementRow {
    if (!row || (typeof identifier === 'string' && isUriIdentifier(identifier) && row.uri !== identifier)) {
        throw new AgreementNotFoundError(String(identifier));
    }
    return row;
}

function replacementResponse(predecessor: AgreementRow, successor: AgreementRow, recordedAt: Date): Replacement {
    return { predecessorUri: predecessor.uri, successorUri: successor.uri, recordedAt };
}

export async function getAgreementReplacement(context: PolicyContext, predecessorIdentifier: AgreementIdentifier): Promise<Replacement> {
    assertReplacementOperator(context.principal);
    const predecessor = await loadAgreement(context, predecessorIdentifier);

    const [record] = await context.db.select({
        predecessorUri: Agreement.uri,
        successorId: AgreementReplacement.successorId,
        recordedAt: AgreementReplacement.recordedAt,
    }).from(AgreementReplacement)
        .innerJoin(Agreement, eq(Agreement.id, AgreementReplacement.predecessorId))
        .where(eq(AgreementReplacement.predecessorId, predecessor.id));
    if (!record) {
        throw new ServiceError('AGREEMENT_REPLACEMENT_NOT_FOUND', 404, 'This agreement has no recorded replacement.');
    }
    if (typeof predecessorIdentifier === 'string' && isUriIdentifier(predecessorIdentifier)
        && record.predecessorUri !== predecessorIdentifier) {
        throw new AgreementNotFoundError(predecessorIdentifier);
    }

    const successor = await getAgreementById(context, record.successorId);
    return { predecessorUri: record.predecessorUri, successorUri: successor.uri, recordedAt: record.recordedAt };
}

export async function replaceAgreement(
    context: PolicyContext,
    predecessorIdentifier: AgreementIdentifier,
    successorIdentifier: AgreementIdentifier,
): Promise<{ created: boolean; replacement: Replacement }> {
    assertReplacementOperator(context.principal);
    const predecessor = await loadAgreement(context, predecessorIdentifier);
    const successor = await loadAgreement(context, successorIdentifier);

    if (predecessor.id === successor.id) {
        throw new InvalidPayloadError('An agreement cannot replace itself.');
    }
    for (const id of [predecessor.id, successor.id]) {
        await authorize(context, 'agreements:update', { type: 'agreement', id });
    }

    try {
        return await context.db.transaction(async (tx) => {
            // These are the same row locks acquired by guarded CRUD writes and by triggers.
            const locked = await tx.select().from(Agreement)
                .where(inArray(Agreement.id, [predecessor.id, successor.id]))
                .orderBy(asc(Agreement.id))
                .for('update');
            const previous = requireLockedAgreement(locked.find(row => row.id === predecessor.id), predecessorIdentifier);
            const next = requireLockedAgreement(locked.find(row => row.id === successor.id), successorIdentifier);

            const links = await tx.select().from(AgreementReplacement).where(or(
                eq(AgreementReplacement.predecessorId, previous.id),
                eq(AgreementReplacement.successorId, next.id),
            ));
            const existing = links.find(link => link.predecessorId === previous.id && link.successorId === next.id);
            if (existing) {
                return { created: false, replacement: replacementResponse(previous, next, existing.recordedAt) };
            }
            if (links.length > 0) {
                throw new ServiceError('AGREEMENT_REPLACEMENT_CONFLICT', 409,
                    'The predecessor already has a replacement or the successor already replaces an agreement.');
            }

            if (previous.agreementStatus !== 'COMPLETED' || next.agreementStatus !== 'COMPLETED') {
                throw new ServiceError('AGREEMENT_REPLACEMENT_INELIGIBLE', 409,
                    'Both agreements must be completed to record a replacement.', {
                        predecessorStatus: previous.agreementStatus,
                        successorStatus: next.agreementStatus,
                    });
            }

            const updates = { agreementStatus: 'SUPERSEDED' } as const;
            assertAgreementRecordMutable(previous, updates);
            const [retired] = await tx.update(Agreement).set(updates).where(eq(Agreement.id, previous.id))
                .returning({ status: Agreement.agreementStatus });
            if (retired?.status !== 'SUPERSEDED') {
                throw new ServiceError('AGREEMENT_REPLACEMENT_CONFLICT', 409, 'The predecessor could not be superseded.');
            }
            const [record] = await tx.insert(AgreementReplacement).values({
                predecessorId: previous.id,
                successorId: next.id,
                actorSubject: context.principal.sub,
                actorOrganization: context.principal.orgId,
            }).returning({ recordedAt: AgreementReplacement.recordedAt });
            return { created: true, replacement: replacementResponse(previous, next, record.recordedAt) };
        }, { isolationLevel: 'read committed' });
    } catch (error) {
        if (isUniqueViolation(error)) {
            throw new ServiceError('AGREEMENT_REPLACEMENT_CONFLICT', 409,
                'The predecessor already has a replacement or the successor already replaces an agreement.');
        }
        if (error instanceof ServiceError) throw error;

        // Drizzle errors can include the SQL parameters, including the actor claims.
        const failure = new ServiceError('AGREEMENT_REPLACEMENT_FAILED', 500, 'Could not record the agreement replacement.');
        Object.defineProperty(failure, 'cause', { value: error });
        throw failure;
    }
}
