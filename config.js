/* ============================================================================
 * config.js — deployment configuration for the BESS ticketing frontend.
 *
 * Replace SUPABASE_ANON_KEY with your Supabase project's PUBLISHABLE
 * (anon) key. It is safe to ship in a static frontend: row-level security
 * policies on the database are the real access control.
 *
 * NEVER put a service_role key here.
 * ========================================================================== */
window.APP_CONFIG = {
  TICKET_MAILBOX_ADDRESSES: ["longibessservice@gmail.com", "longi_service@163.com"],
  SUPABASE_URL: "https://qewxlbfmoumodkncrvny.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_F_ftZdJ-TCVfE40wC0tmkA_FoCd46iL"
};
