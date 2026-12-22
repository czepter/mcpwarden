ALTER TABLE "oauth_connection_access" ALTER COLUMN "upstream_ids" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_connection_access" ADD COLUMN "tool_kinds" text[];--> statement-breakpoint
ALTER TABLE "upstream_tool" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "oauth_connection_access" ADD CONSTRAINT "oauth_connection_access_tool_kinds_check" CHECK ("oauth_connection_access"."tool_kinds" <@ ARRAY['read', 'write', 'delete', 'unknown']::text[]);