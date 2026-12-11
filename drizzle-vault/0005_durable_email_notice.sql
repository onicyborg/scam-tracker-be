CREATE TABLE "identity_vault"."email_change_notices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ciphertext" text NOT NULL,
	"next_attempt" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL
);
