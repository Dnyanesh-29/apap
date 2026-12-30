import { Router } from 'express';
import { z } from 'zod';
import type { AuthAdapter } from '../auth/types';
import { asyncHandler } from '../middleware/errorHandler';
import { InvalidPayloadError, ServiceError } from '../services/errors';
import { MAX_INTEGER_ID } from '../services/identifiers';
import { assertReplacementOperator, getAgreementReplacement, replaceAgreement } from '../services/agreementReplacementService';
import { createPolicyContext } from '../services/policy';

const replacementBody = z.object({
    successorAgreementId: z.union([z.number().int().min(1).max(MAX_INTEGER_ID), z.string().min(1)]),
}).strict();

export function createAgreementReplacementRouter(adapter: AuthAdapter): Router {
    const router = Router();
    const authenticate = asyncHandler(async (req, res, next) => {
        try {
            const principal = await adapter.authenticate(req.headers);
            assertReplacementOperator(principal);
            res.locals.policyContext = createPolicyContext(res.locals.db, principal);
        } catch {
            res.setHeader('WWW-Authenticate', 'Bearer realm="apap"');
            throw new ServiceError('AUTHENTICATION_REQUIRED', 401, 'Agreement replacement requires an authenticated operator.');
        }
        next();
    });

    router.get('/:predecessorId/replacement', authenticate, asyncHandler(async (req, res) => {
        const replacement = await getAgreementReplacement(res.locals.policyContext, req.params.predecessorId);
        res.json(replacement);
    }));

    router.put('/:predecessorId/replacement', authenticate, asyncHandler(async (req, res) => {
        const body = replacementBody.safeParse(req.body);
        if (!body.success) throw new InvalidPayloadError('Expected a successorAgreementId in the replacement request.');

        const result = await replaceAgreement(res.locals.policyContext, req.params.predecessorId, body.data.successorAgreementId);
        res.status(result.created ? 201 : 200).json(result.replacement);
    }));

    return router;
}
