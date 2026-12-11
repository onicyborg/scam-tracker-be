CREATE TABLE "identity_vault"."phone_challenges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"lookup" text NOT NULL,
	"ciphertext" text NOT NULL,
	"code_hash" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 5 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"provider_message_id" text
);
--> statement-breakpoint
CREATE TABLE "identity_vault"."verified_phones" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"lookup" text NOT NULL,
	"ciphertext" text NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	CONSTRAINT "verified_phones_lookup_unique" UNIQUE("lookup")
);
--> statement-breakpoint
ALTER TABLE "identity_vault"."phone_challenges" ADD CONSTRAINT "phone_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity_vault"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_vault"."verified_phones" ADD CONSTRAINT "verified_phones_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity_vault"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "phone_challenges_user_id_idempotency_key_index" ON "identity_vault"."phone_challenges" USING btree ("user_id","idempotency_key");