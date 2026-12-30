CREATE TABLE "AgreementReplacement" (
	"predecessor_id" integer PRIMARY KEY NOT NULL,
	"successor_id" integer NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"actor_subject" text NOT NULL,
	"actor_organization" text,
	CONSTRAINT "AgreementReplacement_successorId_unique" UNIQUE("successor_id"),
	CONSTRAINT "agreement_replacement_distinct_agreements" CHECK ("AgreementReplacement"."predecessor_id" <> "AgreementReplacement"."successor_id")
);
--> statement-breakpoint
ALTER TABLE "AgreementReplacement" ADD CONSTRAINT "AgreementReplacement_predecessor_id_Agreement_id_fk" FOREIGN KEY ("predecessor_id") REFERENCES "public"."Agreement"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "AgreementReplacement" ADD CONSTRAINT "AgreementReplacement_successor_id_Agreement_id_fk" FOREIGN KEY ("successor_id") REFERENCES "public"."Agreement"("id") ON DELETE restrict ON UPDATE no action;