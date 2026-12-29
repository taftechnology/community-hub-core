-- Commerce (spec docs/specs/2026-12-28-commerce.md, plan task 1). Expand only.
--
-- Eight new tables, app.shop_categories, app.shop_products, app.shop_product_pictures, app.shop_settings, app.shop_orders, app.shop_order_items, app.shop_order_changes and app.shop_order_alerts, each with org_id, community_id, RLS and FORCE RLS. The custom-role permission check gains commerce.manage, the files purpose checks gain product_picture (JPEG only), the payments_purpose check gains order, a contact may have the source shop, the person_activity kind check gains order_placed, a check links a contact to an order only once it is paid, a trigger keeps a child from being an order's contact, and one SECURITY DEFINER function lists the communities the shop timer has to look at.
--> statement-breakpoint
CREATE TABLE "app"."shop_categories" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"version" integer NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"colour" text DEFAULT 'blue' NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "shop_categories_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "shop_categories_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "shop_categories_version" CHECK ("app"."shop_categories"."version" >= 1),
	CONSTRAINT "shop_categories_name_len" CHECK (char_length("app"."shop_categories"."name") between 1 and 60),
	CONSTRAINT "shop_categories_description_len" CHECK (char_length("app"."shop_categories"."description") between 1 and 200),
	CONSTRAINT "shop_categories_colour" CHECK ("app"."shop_categories"."colour" in ('blue', 'green', 'orange', 'violet', 'pink', 'fuchsia', 'teal', 'amber', 'rose', 'cyan'))
);
--> statement-breakpoint
ALTER TABLE "app"."shop_categories" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."shop_categories" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."shop_order_alerts" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "shop_order_alerts_org_id_community_id_user_id_pk" PRIMARY KEY("org_id","community_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "app"."shop_order_alerts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."shop_order_alerts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."shop_order_changes" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"status" text NOT NULL,
	"changed_by" uuid,
	"changed_at" timestamp with time zone NOT NULL,
	"email_requested" boolean NOT NULL,
	CONSTRAINT "shop_order_changes_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "shop_order_changes_status" CHECK ("app"."shop_order_changes"."status" in ('new', 'ready', 'completed', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "app"."shop_order_changes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."shop_order_changes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."shop_order_items" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"product_id" uuid,
	"name" text NOT NULL,
	"sku" text,
	"price_cents" integer NOT NULL,
	"quantity" integer NOT NULL,
	"gst_free" boolean NOT NULL,
	CONSTRAINT "shop_order_items_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "shop_order_items_position_unique" UNIQUE("org_id","community_id","order_id","position"),
	CONSTRAINT "shop_order_items_position" CHECK ("app"."shop_order_items"."position" between 0 and 19),
	CONSTRAINT "shop_order_items_name_len" CHECK (char_length("app"."shop_order_items"."name") between 1 and 100),
	CONSTRAINT "shop_order_items_sku_len" CHECK (char_length("app"."shop_order_items"."sku") between 1 and 40),
	CONSTRAINT "shop_order_items_price" CHECK ("app"."shop_order_items"."price_cents" between 100 and 1000000),
	CONSTRAINT "shop_order_items_quantity" CHECK ("app"."shop_order_items"."quantity" between 1 and 99)
);
--> statement-breakpoint
ALTER TABLE "app"."shop_order_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."shop_order_items" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."shop_orders" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"version" integer NOT NULL,
	"state" text NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"number" integer,
	"total_cents" integer NOT NULL,
	"gst_cents" integer NOT NULL,
	"gst_included" boolean NOT NULL,
	"item_count" integer NOT NULL,
	"payment_id" uuid,
	"person_id" uuid,
	"name" "bytea",
	"email" "bytea",
	"email_bidx" "bytea",
	"phone" "bytea",
	"note" "bytea",
	"receipt_status" text,
	"receipt_attempts" integer DEFAULT 0 NOT NULL,
	"receipt_next_at" timestamp with time zone,
	"receipt_sent_at" timestamp with time zone,
	"email_kind" text,
	"email_status" text,
	"email_attempts" integer DEFAULT 0 NOT NULL,
	"email_next_at" timestamp with time zone,
	"alert_status" text,
	"alert_attempts" integer DEFAULT 0 NOT NULL,
	"alert_next_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "shop_orders_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "shop_orders_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "shop_orders_version" CHECK ("app"."shop_orders"."version" >= 1),
	CONSTRAINT "shop_orders_state" CHECK ("app"."shop_orders"."state" in ('waiting', 'attention', 'placed')),
	CONSTRAINT "shop_orders_status" CHECK ("app"."shop_orders"."status" in ('new', 'ready', 'completed', 'cancelled')),
	CONSTRAINT "shop_orders_status_placed" CHECK ("app"."shop_orders"."state" = 'placed' or "app"."shop_orders"."status" = 'new'),
	CONSTRAINT "shop_orders_person_paid" CHECK ("app"."shop_orders"."person_id" is null or "app"."shop_orders"."state" <> 'waiting'),
	CONSTRAINT "shop_orders_number" CHECK ("app"."shop_orders"."number" >= 1),
	CONSTRAINT "shop_orders_number_paid" CHECK (("app"."shop_orders"."number" is null) = ("app"."shop_orders"."state" = 'waiting')),
	CONSTRAINT "shop_orders_paid_at" CHECK (("app"."shop_orders"."paid_at" is null) = ("app"."shop_orders"."state" = 'waiting')),
	CONSTRAINT "shop_orders_total" CHECK ("app"."shop_orders"."total_cents" between 100 and 10000000),
	CONSTRAINT "shop_orders_gst" CHECK ("app"."shop_orders"."gst_cents" between 0 and "app"."shop_orders"."total_cents" and ("app"."shop_orders"."gst_included" or "app"."shop_orders"."gst_cents" = 0)),
	CONSTRAINT "shop_orders_item_count" CHECK ("app"."shop_orders"."item_count" between 1 and 1980),
	CONSTRAINT "shop_orders_buyer" CHECK (("app"."shop_orders"."name" is null) = ("app"."shop_orders"."email" is null) and ("app"."shop_orders"."email" is null) = ("app"."shop_orders"."email_bidx" is null) and ("app"."shop_orders"."name" is not null or ("app"."shop_orders"."phone" is null and "app"."shop_orders"."note" is null))),
	CONSTRAINT "shop_orders_deleted_erased" CHECK ("app"."shop_orders"."deleted_at" is null or ("app"."shop_orders"."phone" is null and "app"."shop_orders"."note" is null)),
	CONSTRAINT "shop_orders_receipt_status" CHECK ("app"."shop_orders"."receipt_status" in ('pending', 'sent', 'failed')),
	CONSTRAINT "shop_orders_receipt_sent_at" CHECK (("app"."shop_orders"."receipt_status" is not distinct from 'sent') = ("app"."shop_orders"."receipt_sent_at" is not null)),
	CONSTRAINT "shop_orders_receipt_attempts" CHECK ("app"."shop_orders"."receipt_attempts" >= 0),
	CONSTRAINT "shop_orders_email_kind" CHECK ("app"."shop_orders"."email_kind" in ('ready', 'completed', 'cancelled')),
	CONSTRAINT "shop_orders_email_status" CHECK ("app"."shop_orders"."email_status" in ('pending', 'sent', 'failed')),
	CONSTRAINT "shop_orders_email_pair" CHECK (("app"."shop_orders"."email_kind" is null) = ("app"."shop_orders"."email_status" is null)),
	CONSTRAINT "shop_orders_email_attempts" CHECK ("app"."shop_orders"."email_attempts" >= 0),
	CONSTRAINT "shop_orders_alert_status" CHECK ("app"."shop_orders"."alert_status" in ('pending', 'sent', 'failed')),
	CONSTRAINT "shop_orders_alert_attempts" CHECK ("app"."shop_orders"."alert_attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."shop_orders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."shop_orders" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."shop_product_pictures" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"role" text NOT NULL,
	"position" integer NOT NULL,
	"file_id" uuid NOT NULL,
	"alt" text,
	"public_object_key" text,
	"no_children_confirmed_at" timestamp with time zone,
	"no_children_confirmed_by_user_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "shop_product_pictures_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "shop_product_pictures_file_id_unique" UNIQUE("file_id"),
	CONSTRAINT "shop_product_pictures_role" CHECK ("app"."shop_product_pictures"."role" in ('main', 'gallery')),
	CONSTRAINT "shop_product_pictures_position" CHECK ("app"."shop_product_pictures"."position" between 0 and 11),
	CONSTRAINT "shop_product_pictures_alt_len" CHECK (char_length("app"."shop_product_pictures"."alt") between 1 and 200),
	CONSTRAINT "shop_product_pictures_confirmation_pair" CHECK (("app"."shop_product_pictures"."no_children_confirmed_at" is null) = ("app"."shop_product_pictures"."no_children_confirmed_by_user_id" is null)),
	CONSTRAINT "shop_product_pictures_public_needs_confirmation" CHECK ("app"."shop_product_pictures"."public_object_key" is null or "app"."shop_product_pictures"."no_children_confirmed_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."shop_product_pictures" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."shop_product_pictures" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."shop_products" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"name" text NOT NULL,
	"sku" text,
	"category_id" uuid,
	"description" text,
	"price_cents" integer NOT NULL,
	"cost_cents" integer,
	"featured" boolean DEFAULT false NOT NULL,
	"gst_free" boolean DEFAULT false NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "shop_products_org_id_id_pk" PRIMARY KEY("org_id","id"),
	CONSTRAINT "shop_products_org_community_id_unique" UNIQUE("org_id","community_id","id"),
	CONSTRAINT "shop_products_version" CHECK ("app"."shop_products"."version" >= 1),
	CONSTRAINT "shop_products_status" CHECK ("app"."shop_products"."status" in ('draft', 'active', 'sold_out', 'inactive')),
	CONSTRAINT "shop_products_name_len" CHECK (char_length("app"."shop_products"."name") between 1 and 100),
	CONSTRAINT "shop_products_sku_len" CHECK (char_length("app"."shop_products"."sku") between 1 and 40),
	CONSTRAINT "shop_products_description_len" CHECK (char_length("app"."shop_products"."description") between 1 and 2000),
	CONSTRAINT "shop_products_price" CHECK ("app"."shop_products"."price_cents" between 100 and 1000000),
	CONSTRAINT "shop_products_cost" CHECK ("app"."shop_products"."cost_cents" between 0 and 1000000)
);
--> statement-breakpoint
ALTER TABLE "app"."shop_products" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."shop_products" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."shop_settings" (
	"org_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"next_number" integer DEFAULT 1 NOT NULL,
	"pickup_text" text,
	"prices_include_gst" boolean DEFAULT false NOT NULL,
	CONSTRAINT "shop_settings_org_id_community_id_pk" PRIMARY KEY("org_id","community_id"),
	CONSTRAINT "shop_settings_next_number" CHECK ("app"."shop_settings"."next_number" >= 1),
	CONSTRAINT "shop_settings_pickup_text_len" CHECK (char_length("app"."shop_settings"."pickup_text") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "app"."shop_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."shop_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" DROP CONSTRAINT "custom_role_permissions_permission";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose";--> statement-breakpoint
ALTER TABLE "app"."files" DROP CONSTRAINT "files_purpose_content_type";--> statement-breakpoint
ALTER TABLE "app"."payments" DROP CONSTRAINT "payments_purpose";--> statement-breakpoint
ALTER TABLE "app"."person_activity" DROP CONSTRAINT "person_activity_kind";--> statement-breakpoint
ALTER TABLE "app"."persons" DROP CONSTRAINT "persons_source_check";--> statement-breakpoint
-- Validating these keys reads the referenced tables, whose policies cast the tenant settings to uuid. The new tables are empty, so a nil scope for these statements lets the checks run (precedent: 0071).
SELECT set_config('app.org_id', '00000000-0000-0000-0000-000000000000', true), set_config('app.community_id', '00000000-0000-0000-0000-000000000000', true);--> statement-breakpoint
-- A key to a product or a contact clears that one column when its row goes, never the scope.
ALTER TABLE "app"."shop_order_changes" ADD CONSTRAINT "shop_order_changes_order_fk" FOREIGN KEY ("org_id","community_id","order_id") REFERENCES "app"."shop_orders"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."shop_order_items" ADD CONSTRAINT "shop_order_items_order_fk" FOREIGN KEY ("org_id","community_id","order_id") REFERENCES "app"."shop_orders"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."shop_order_items" ADD CONSTRAINT "shop_order_items_product_fk" FOREIGN KEY ("org_id","community_id","product_id") REFERENCES "app"."shop_products"("org_id","community_id","id") ON DELETE set null ("product_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."shop_orders" ADD CONSTRAINT "shop_orders_payment_fk" FOREIGN KEY ("org_id","community_id","payment_id") REFERENCES "app"."payments"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."shop_orders" ADD CONSTRAINT "shop_orders_person_fk" FOREIGN KEY ("org_id","person_id") REFERENCES "app"."persons"("org_id","id") ON DELETE set null ("person_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."shop_product_pictures" ADD CONSTRAINT "shop_product_pictures_product_fk" FOREIGN KEY ("org_id","community_id","product_id") REFERENCES "app"."shop_products"("org_id","community_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."shop_product_pictures" ADD CONSTRAINT "shop_product_pictures_file_fk" FOREIGN KEY ("org_id","community_id","file_id") REFERENCES "app"."files"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."shop_products" ADD CONSTRAINT "shop_products_category_fk" FOREIGN KEY ("org_id","community_id","category_id") REFERENCES "app"."shop_categories"("org_id","community_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
SELECT set_config('app.org_id', '', true), set_config('app.community_id', '', true);--> statement-breakpoint
CREATE UNIQUE INDEX "shop_categories_name_unique" ON "app"."shop_categories" USING btree ("org_id","community_id",lower("name")) WHERE "app"."shop_categories"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "shop_order_changes_order_idx" ON "app"."shop_order_changes" USING btree ("org_id","community_id","order_id","changed_at");--> statement-breakpoint
CREATE INDEX "shop_order_items_product_idx" ON "app"."shop_order_items" USING btree ("org_id","community_id","product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shop_orders_number_unique" ON "app"."shop_orders" USING btree ("org_id","community_id","number") WHERE "app"."shop_orders"."number" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "shop_orders_payment_unique" ON "app"."shop_orders" USING btree ("org_id","community_id","payment_id") WHERE "app"."shop_orders"."payment_id" is not null;--> statement-breakpoint
CREATE INDEX "shop_orders_person_idx" ON "app"."shop_orders" USING btree ("org_id","community_id","person_id") WHERE "app"."shop_orders"."person_id" is not null;--> statement-breakpoint
CREATE INDEX "shop_orders_email_idx" ON "app"."shop_orders" USING btree ("org_id","community_id","email_bidx");--> statement-breakpoint
CREATE INDEX "shop_orders_newest_idx" ON "app"."shop_orders" USING btree ("org_id","community_id","paid_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "shop_product_pictures_one_main" ON "app"."shop_product_pictures" USING btree ("org_id","product_id") WHERE "app"."shop_product_pictures"."role" = 'main';--> statement-breakpoint
CREATE INDEX "shop_product_pictures_product_idx" ON "app"."shop_product_pictures" USING btree ("org_id","community_id","product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shop_products_sku_unique" ON "app"."shop_products" USING btree ("org_id","community_id",lower("sku")) WHERE "app"."shop_products"."sku" is not null and "app"."shop_products"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "shop_products_category_idx" ON "app"."shop_products" USING btree ("org_id","community_id","category_id");--> statement-breakpoint
CREATE INDEX "shop_products_newest_idx" ON "app"."shop_products" USING btree ("org_id","community_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "app"."custom_role_permissions" ADD CONSTRAINT "custom_role_permissions_permission" CHECK ("app"."custom_role_permissions"."permission" in ('access.users.view', 'access.users.manage', 'access.roles.view', 'access.roles.manage', 'people.view', 'people.manage', 'people.restricted.read', 'entitlements.view', 'entitlements.manage', 'service_times.manage', 'people.delete', 'bulletins.manage', 'groups.manage', 'groups.export', 'notices.manage', 'notices.approve', 'events.manage', 'giving.view', 'giving.manage', 'giving.refund', 'giving.export', 'giving.settings', 'forms.manage', 'enquiries.view', 'enquiries.export', 'settings.manage', 'certifications.manage', 'broadcasts.send', 'records.manage', 'volunteers.manage', 'membership.manage', 'commerce.manage'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose" CHECK ("app"."files"."purpose" in ('bulletin_pdf', 'community_logo', 'mobile_home_picture', 'event_picture', 'certificate_pdf', 'form_attachment', 'life_event_photo', 'record_document', 'volunteer_document', 'product_picture'));--> statement-breakpoint
ALTER TABLE "app"."files" ADD CONSTRAINT "files_purpose_content_type" CHECK (("app"."files"."purpose" in ('bulletin_pdf', 'certificate_pdf') and "app"."files"."content_type" = 'application/pdf') or ("app"."files"."purpose" in ('community_logo', 'mobile_home_picture') and "app"."files"."content_type" in ('image/png', 'image/jpeg', 'image/webp')) or ("app"."files"."purpose" in ('event_picture', 'life_event_photo', 'product_picture') and "app"."files"."content_type" = 'image/jpeg') or ("app"."files"."purpose" = 'form_attachment' and "app"."files"."content_type" in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'text/csv')) or ("app"."files"."purpose" = 'record_document' and "app"."files"."content_type" in ('application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'image/jpeg', 'image/png')) or ("app"."files"."purpose" = 'volunteer_document' and "app"."files"."content_type" in ('application/pdf', 'image/jpeg', 'image/png')));--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_purpose" CHECK ("app"."payments"."purpose" in ('donation', 'membership', 'order')) NOT VALID;--> statement-breakpoint
ALTER TABLE "app"."payments" VALIDATE CONSTRAINT "payments_purpose";--> statement-breakpoint
ALTER TABLE "app"."person_activity" ADD CONSTRAINT "person_activity_kind" CHECK ("app"."person_activity"."kind" in ('created', 'tagged', 'untagged', 'guardian_linked', 'guardian_unlinked', 'updated', 'group_added', 'group_removed', 'group_role_changed', 'household_joined', 'household_left', 'life_event_added', 'life_event_updated', 'status_changed', 'event_rsvp', 'life_event_deleted', 'life_event_restored', 'form_submission', 'newsletter_signed_up', 'volunteer_added', 'volunteer_approved', 'volunteer_rejected', 'volunteer_archived', 'membership_added', 'membership_renewed', 'membership_expired', 'membership_status_changed', 'order_placed')) NOT VALID;--> statement-breakpoint
ALTER TABLE "app"."person_activity" VALIDATE CONSTRAINT "person_activity_kind";--> statement-breakpoint
ALTER TABLE "app"."persons" ADD CONSTRAINT "persons_source_check" CHECK ("app"."persons"."source" in ('manual', 'family_records', 'website', 'form', 'donation', 'event_rsvp', 'event_booking', 'volunteer_application', 'mobile_app', 'mobile_app_family', 'newsletter', 'membership', 'shop', 'auto')) NOT VALID;--> statement-breakpoint
ALTER TABLE "app"."persons" VALIDATE CONSTRAINT "persons_source_check";--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."shop_categories" AS PERMISSIVE FOR ALL TO public USING ("app"."shop_categories"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_categories"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."shop_categories"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_categories"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."shop_order_alerts" AS PERMISSIVE FOR ALL TO public USING ("app"."shop_order_alerts"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_order_alerts"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."shop_order_alerts"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_order_alerts"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."shop_order_changes" AS PERMISSIVE FOR ALL TO public USING ("app"."shop_order_changes"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_order_changes"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."shop_order_changes"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_order_changes"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."shop_order_items" AS PERMISSIVE FOR ALL TO public USING ("app"."shop_order_items"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_order_items"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."shop_order_items"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_order_items"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."shop_orders" AS PERMISSIVE FOR ALL TO public USING ("app"."shop_orders"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_orders"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."shop_orders"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_orders"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."shop_product_pictures" AS PERMISSIVE FOR ALL TO public USING ("app"."shop_product_pictures"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_product_pictures"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."shop_product_pictures"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_product_pictures"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."shop_products" AS PERMISSIVE FOR ALL TO public USING ("app"."shop_products"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_products"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."shop_products"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_products"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
CREATE POLICY "community_isolation" ON "app"."shop_settings" AS PERMISSIVE FOR ALL TO public USING ("app"."shop_settings"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_settings"."community_id" = current_setting('app.community_id')::uuid) WITH CHECK ("app"."shop_settings"."org_id" = current_setting('app.org_id')::uuid and "app"."shop_settings"."community_id" = current_setting('app.community_id')::uuid);--> statement-breakpoint
-- The default privileges give app a full UPDATE and DELETE. It updates only what an edit, a payment, a status change or an email writes. A product and a category are marked deleted, never removed, and the settings row stays. A line and a change are never rewritten. An order's buyer name, email and index are never updated: an order that was never paid is deleted, with its lines, and written again as a stub that names nobody, so that a payment confirmed later is still listed.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.shop_categories, app.shop_products, app.shop_product_pictures, app.shop_settings, app.shop_orders, app.shop_order_items, app.shop_order_changes, app.shop_order_alerts FROM app;
--> statement-breakpoint
GRANT UPDATE (version, name, description, colour, updated_at, deleted_at) ON app.shop_categories TO app;
--> statement-breakpoint
GRANT UPDATE (version, status, name, sku, category_id, description, price_cents, cost_cents, featured, gst_free, updated_at, deleted_at) ON app.shop_products TO app;
--> statement-breakpoint
GRANT UPDATE (role, position, alt, public_object_key, no_children_confirmed_at, no_children_confirmed_by_user_id) ON app.shop_product_pictures TO app;
--> statement-breakpoint
GRANT UPDATE (next_number, pickup_text, prices_include_gst) ON app.shop_settings TO app;
--> statement-breakpoint
GRANT UPDATE (version, state, status, number, total_cents, gst_cents, person_id, phone, note, receipt_status, receipt_attempts, receipt_next_at, receipt_sent_at, email_kind, email_status, email_attempts, email_next_at, alert_status, alert_attempts, alert_next_at, paid_at, finished_at, updated_at, deleted_at) ON app.shop_orders TO app;
--> statement-breakpoint
GRANT DELETE ON TABLE app.shop_product_pictures, app.shop_orders, app.shop_order_items, app.shop_order_alerts TO app;
--> statement-breakpoint
-- An order is linked to an adult contact of the same community that is not hidden, whatever the code does. A person cannot become a minor later: app has no UPDATE on persons.is_minor.
CREATE FUNCTION app.shop_orders_visible_adult()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM app.persons p
    WHERE p.org_id = NEW.org_id
      AND p.community_id = NEW.community_id
      AND p.id = NEW.person_id
      AND p.is_minor = false
      AND p.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'an order needs a visible adult contact'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'shop_orders_visible_adult';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.shop_orders_visible_adult() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.shop_orders_visible_adult() TO app;
--> statement-breakpoint
CREATE TRIGGER shop_orders_visible_adult
  BEFORE INSERT OR UPDATE OF person_id ON app.shop_orders
  FOR EACH ROW
  WHEN (NEW.person_id IS NOT NULL)
  EXECUTE FUNCTION app.shop_orders_visible_adult();
--> statement-breakpoint
CREATE POLICY "shop_orders_definer_read" ON "app"."shop_orders" AS PERMISSIVE FOR SELECT TO migrator USING (true);
--> statement-breakpoint
-- The communities the shop timer looks at, by id after p_after. It answers ids only: a receipt, a status email or a staff alert that waits, an order still unpaid after 168 hours that still names its buyer, and a phone or note due for erasing (90 days after the order finished, or a year after it was paid).
CREATE FUNCTION app.due_shop_communities(p_limit integer, p_after uuid)
RETURNS TABLE(org_id uuid, community_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
    OR coalesce(current_setting('app.community_id', true), '') <> '' THEN
    RAISE EXCEPTION 'tenant scope must not be set';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'limit must be between 1 and 500';
  END IF;

  RETURN QUERY
  SELECT d.org_id, d.community_id
  FROM (
    SELECT DISTINCT o.org_id, o.community_id
    FROM app.shop_orders o
    WHERE o.receipt_status = 'pending'
      OR o.email_status = 'pending'
      OR o.alert_status = 'pending'
      OR (o.state = 'waiting' AND o.name IS NOT NULL AND o.created_at < now() - interval '168 hours')
      OR ((o.phone IS NOT NULL OR o.note IS NOT NULL)
        AND (o.finished_at < now() - interval '2160 hours' OR o.paid_at < now() - interval '8760 hours'))
  ) d
  WHERE p_after IS NULL OR d.community_id > p_after
  ORDER BY d.community_id
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION app.due_shop_communities(integer, uuid) OWNER TO migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.due_shop_communities(integer, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.due_shop_communities(integer, uuid) TO app;
-- Recovery note: expand only. The eight tables are new and unused by the code deployed before this change. Deploy the previous build: it ignores the tables and the functions, and reads an order activity line as a line without detail. The older service cannot edit a custom role that holds commerce.manage (it still reads it): take the permission off such roles first. It ignores what Stripe sends for a payment with the purpose order, so apply shop_payments_enabled = false first and wait a day for payments already started. Re-create custom_role_permissions_permission, files_purpose, files_purpose_content_type, payments_purpose, persons_source_check and person_activity_kind without the new values only after no row holds them: a payment's record is kept for 7 years, and a contact with the source shop must first be given another source. A later migration drops the trigger and functions, then app.shop_order_alerts, app.shop_order_changes, app.shop_order_items, app.shop_orders, app.shop_settings, app.shop_product_pictures, app.shop_products and app.shop_categories, only after their rows are deleted and their files released.
