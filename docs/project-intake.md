# Project zones and ticket intake

Apply [migration v15](../migrations/migration_v15.sql) to the Supabase database after v14, then apply [migration v16](../migrations/migration_v16.sql), [v17](../migrations/migration_v17.sql) and [v18](../migrations/migration_v18.sql) before deploying the static frontend. The migration creates EU BESS Support, Italia and the INBOX project. Existing projects retain their identifiers and current SLA behavior until configured. Use **Move to Zone** or edit the project to place an existing plant in the hierarchy. Set its support category, plant SLA and component service matrix in **Edit project**.

## Automatic intake

An authorized integration that already creates tickets can set `tickets.intake_channel` to `ai`, `call_center`, `email` or `automation` on insert. Keep supplying the normal ticket payload and creator. The database places the ticket in INBOX in the existing open state, displayed as **NEW**. Integrations can supply `first_notified_at` as a timestamp with time zone. The creation timestamp is the default.

Help Desk dispatchers and admins can open the INBOX queue and use **Route to project**. Routing preserves the ticket ID, files, and comments and records the destination in the ticket history. It calculates the project SLA from the original notification time. The channel integrations must be configured on their respective systems.

## Time calculations

The first response deadline uses the matching band in the plant time zone or the base response time. Bands can span midnight and cannot overlap. **Take charge** stops the first response counter. Moving an assigned ticket to **In progress** also records take-charge for tickets created under v15. For working-day deadlines, the calendar skips weekends and configured holidays for the plant country. Calendar days use the plant's local time. Ticket deadlines are stored when the ticket enters the destination project.

## Spare parts warehouses

Apply [migration v19](../migrations/migration_v19.sql) after v18. A zone can reference a shared warehouse or create its own LONGi warehouse. A plant can override the shared reference and create a dedicated LONGi or customer warehouse on site. Ticket spare-parts issues can use the warehouses physically attached to the plant and its configured shared warehouse.

In **Warehouses**, use the zone filter to see LONGi stock by part, including stock at plants and in nested zones. The inventory shows on-hand, reserved, and available counts and lists each physical location. Customer stock and stock with unspecified ownership appear in the physical warehouse list. Use **Edit** to assign an owner and physical zone to an existing standalone warehouse before including it in zone totals.

Apply [migration v20](../migrations/migration_v20.sql) after v19 to create both LONGi and customer dedicated warehouses for one plant. In **Warehouses**, select a plant under **Plant total warehouse** to see its on-site stock in one view, with available stock by owner and a breakdown by physical warehouse. The plant total is calculated from existing stock records.

Apply [migration v21](../migrations/migration_v21.sql) after v20. Warehouse records support a structured address, multiple contacts, and separate morning and afternoon opening hours, receiving hours, and forklift availability and capacity. **Copy details** formats them for email or ticket notes. Existing unstructured addresses and contacts remain visible and can be completed in **Edit warehouse**.

## Configurable ticket workflows

Apply [migration v22](../migrations/migration_v22.sql) after v21. In **Workflow**, create a workflow from scratch or copy an existing one. Add states and reorder them by dragging the handle or using the arrow buttons. The order controls display. The transition matrix controls which moves are allowed. Create a tracker in the same page, choose its workflow and select the states it uses. **Open** is required when a ticket is created. **Closed** keeps the standard closure rules. Tickets already created keep their assigned workflow.

Apply [migration v23](../migrations/migration_v23.sql) after v22. Open a tracker from **Workflow** to configure its transition matrix and custom fields by state. **Use workflow transitions** keeps the shared template. Turning it off gives the tracker its own matrix. **Default** keeps the rule set on the Fields page. Explicit field rules can make a field required, editable, read-only or hidden for a state. Required fields can be entered when opening a ticket or moving it to the destination state. Read-only and hidden field rules preserve saved values.
