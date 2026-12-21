CREATE TABLE "client_tool_mode" (
	"user_id" text NOT NULL,
	"client_key" text NOT NULL,
	"tool_mode" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_tool_mode_user_id_client_key_pk" PRIMARY KEY("user_id","client_key"),
	CONSTRAINT "client_tool_mode_ck" CHECK ("client_tool_mode"."tool_mode" in ('direct','meta'))
);
--> statement-breakpoint
ALTER TABLE "client_tool_mode" ADD CONSTRAINT "client_tool_mode_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;