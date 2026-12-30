import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { Agreement } from './schema';

// The replacement record belongs to the RI, separately from the generated Agreement.
export const AgreementReplacement = pgTable('AgreementReplacement', {
    predecessorId: integer().primaryKey().references(() => Agreement.id, { onDelete: 'restrict' }),
    successorId: integer().notNull().unique().references(() => Agreement.id, { onDelete: 'restrict' }),
    recordedAt: timestamp({ withTimezone: true }).notNull().default(sql`clock_timestamp()`),
    actorSubject: text().notNull(),
    actorOrganization: text(),
}, (table) => [
    check('agreement_replacement_distinct_agreements', sql`${table.predecessorId} <> ${table.successorId}`),
]);
