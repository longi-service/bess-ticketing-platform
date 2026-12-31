/* ============================================================================
 * app.js — BESS Service Desk SPA (v1, vanilla JS, no build step).
 *
 * Supabase manages the authentication session. Account language is stored
 * on the profile, separate from local UI preferences.
 *
 * UI gating uses BessLogic.can / allowedTransitions / canViewTicket; the
 * database RLS policies are the real enforcement — every mutation catches
 * errors and shows them visibly instead of failing silently.
 * ========================================================================== */
(function () {
  'use strict';

  var L = window.BessLogic;
  if (!L) { document.getElementById('app').innerHTML = '<p>logic.js failed to load.</p>'; return; }

  /* ------------------------------ config ------------------------------ */
  var cfg = window.APP_CONFIG || {};
  var KEY_MISSING = !cfg.SUPABASE_ANON_KEY ||
                    cfg.SUPABASE_ANON_KEY === 'PASTE_PUBLISHABLE_KEY_HERE';
  var CDN_MISSING = !window.supabase;
  var sb = null;
  if (!KEY_MISSING && !CDN_MISSING) {
    sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
  }

  /* ------------------------------- i18n -------------------------------- */
  var lang = 'en';
  var LANGUAGE_NAMES = {
    en: 'English', it: 'Italiano', fr: 'Français', de: 'Deutsch', es: 'Español',
    pt: 'Português', zh: '简体中文'
  };

  function normalizeLanguage(value) {
    var code = String(value || '').toLowerCase().split(/[-_]/)[0];
    return L.LANGUAGES.includes(code) ? code : 'en';
  }

  function currentLocale() {
    return { en: 'en-GB', pt: 'pt-PT', zh: 'zh-CN' }[lang] || lang;
  }

  function applyLanguage(language) {
    lang = normalizeLanguage(language);
    document.documentElement.lang = currentLocale();
    var preview = document.getElementById('demo-preview');
    document.title = t('app.title') + (preview ? ' · Massimo VERSION' : '');
    if (preview) preview.textContent = 'Massimo VERSION · ' + t('demo.preview');
  }

  function languagePicker(id) {
    return '<select class="lang-toggle" id="' + id + '" aria-label="' + esc(t('common.languagePicker')) + '">' +
      selectOptions(LANGUAGE_NAMES, lang) + '</select>';
  }

  /** t('key', {var: val}) — missing key falls back to English, then the key. */
  function t(key, vars) {
    var d = (window.I18N && window.I18N[lang]) || {};
    var s = d[key];
    if (s == null && lang !== 'en') s = window.I18N.en[key];
    if (s == null) return key;
    if (vars) {
      Object.keys(vars).forEach(function (k) {
        s = s.split('{' + k + '}').join(String(vars[k]));
      });
    }
    return s;
  }

  async function setLang(locale, control) {
    var chosen = normalizeLanguage(locale);
    if (chosen === lang) return;
    if (state.profile && sb) {
      control.disabled = true;
      try {
        var result = await sb.from('profiles').update({ language: chosen }).eq('id', state.profile.id)
          .select('language').single();
        if (result.error || !result.data) throw new Error(t('common.languageSaveFailed'));
        state.profile.language = result.data.language;
      } catch (error) {
        control.value = lang;
        toast(t('common.languageSaveFailed'), 'error');
        return;
      } finally { control.disabled = false; }
    }
    applyLanguage(chosen);
    render();
  }

  /* ------------------------------- state ------------------------------- */
  var state = {
    user: null,          // auth user
    profile: null,       // profiles row {id,email,display_name,role,...,project_scope,is_active}
    ready: false,
    slaPolicies: L.normalizePolicies(L.DEFAULT_SLA_POLICIES),
    sites: [],
    contracts: {},     // v2: site_id -> ltsa_contracts row
    v3: false,         // v3: true once migration_v3 tables are detected
    customers: [],     // v3: customer companies
    v4: false,         // v4: true once migration_v4 tables are detected
    statusDefs: [],    // v4: engineer_status_definitions rows (sort_order)
    statusDefMap: {},  // v4: status key -> definition row
    dutyDefs: [],      // v4: duty_type_definitions rows (sort_order)
    dutyDefMap: {},    // v4: duty key -> definition row
    nameCache: {},       // profile id -> display name (best effort)
    listFilters: { status: '', tracker: '', priority: '', source: '', site: '', assignee: '', q: '', tag: '', customer: '',
                 unassignedOnly: false, contractOnly: false }, // v3 U6: quick filters
    listPage: 0,           // v3 D7: pagination cursor (page index), reset on filter change
    listSort: { key: 'updated_at', dir: 'desc' }, // v9.1 (#5): column sort
    _listSig: null,        // v9.1 (#5): filter+sort signature — page resets only when it changes
    siteSearch: '',        // v2: sites tree search text
    siteSegment: ''        // v9.1 (#15): sites tree business-line filter
  };

  /* ================= v4: table-driven status/duty definitions ============= */
  /* Fallback definitions — exact colors from migration_v4, used when the
     definition tables are unavailable (!state.v4). Labels come from i18n. */
  var STATUS_DEFS_FALLBACK = [
    { key: 'campo',      bg_color: '#fee2e2', text_color: '#b91c1c', sort_order: 1 },
    { key: 'ferie',      bg_color: '#dbeafe', text_color: '#1d4ed8', sort_order: 2 },
    { key: 'malattia',   bg_color: '#f1f5f9', text_color: '#475569', sort_order: 3 },
    { key: 'formazione',  bg_color: '#ede9fe', text_color: '#6d28d9', sort_order: 4 },
    { key: 'trasferta',   bg_color: '#ffedd5', text_color: '#9a3412', sort_order: 5 },
    { key: 'festivo',    bg_color: '#fef3c7', text_color: '#92400e', sort_order: 6 },
    { key: 'weekend',    bg_color: '#f8fafc', text_color: '#94a3b8', sort_order: 7 },
    { key: 'remoto',     bg_color: '#dcfce7', text_color: '#15803d', sort_order: 8 }
  ];
  var DUTY_DEFS_FALLBACK = [
    { key: 'remote_call',  bg_color: '#dcfce7', text_color: '#15803d', icon: 'message', sort_order: 1 },
    { key: 'phone_oncall', bg_color: '#dbeafe', text_color: '#1d4ed8', icon: 'phone',   sort_order: 2 },
    { key: 'field_oncall', bg_color: '#ffedd5', text_color: '#9a3412', icon: 'tool',    sort_order: 3 }
  ];
  var STATUS_FALLBACK_MAP = {}, DUTY_FALLBACK_MAP = {};
  STATUS_DEFS_FALLBACK.forEach(function (d) { STATUS_FALLBACK_MAP[d.key] = d; });
  DUTY_DEFS_FALLBACK.forEach(function (d) { DUTY_FALLBACK_MAP[d.key] = d; });

  /** statusDef(key) → definition row or gray fallback. dutyDef(key) likewise. */
  function statusDef(key) {
    return state.statusDefMap[key] || STATUS_FALLBACK_MAP[key] ||
      { key: key, bg_color: '#f1f5f9', text_color: '#64748b' };
  }
  function dutyDef(key) {
    return state.dutyDefMap[key] || DUTY_FALLBACK_MAP[key] ||
      { key: key, bg_color: '#f1f5f9', text_color: '#64748b', icon: 'phone' };
  }
  function statusDefs() {
    return state.statusDefs.length ? state.statusDefs : STATUS_DEFS_FALLBACK;
  }
  function dutyDefs() {
    return state.dutyDefs.length ? state.dutyDefs : DUTY_DEFS_FALLBACK;
  }
  function localizedDefinition(definition, key, fallback) {
    var labels = definition && definition.translations;
    if (labels && labels[lang]) return labels[lang];
    var predefined = t(key);
    if (predefined !== key) return predefined;
    if (!definition) return fallback;
    return (lang === 'zh' && (definition.label_zh || definition.name_zh)) ||
      definition.label_en || definition.name_en || fallback;
  }

  function statusLabel(key) {
    return localizedDefinition(state.statusDefMap[key], 'plan.status.' + key, key);
  }

  function dutyLabel(key) {
    return localizedDefinition(state.dutyDefMap[key], 'plan.duty.' + key, key);
  }
  /** statusBadge(key, extra) — tinted badge rendered from the definition colors. */
  function statusBadge(key, extra) {
    var d = statusDef(key);
    return '<span class="badge"' + (extra ? ' ' + extra : '') +
      ' style="background:' + d.bg_color + ';color:' + d.text_color + '">' +
      esc(statusLabel(key)) + '</span>';
  }
  /** dutyBadgeHtml(key) — duty badge with its SVG icon, def-driven colors. */
  function dutyBadgeHtml(key) {
    var d = dutyDef(key);
    return '<span class="duty-badge" style="background:' + d.bg_color + ';color:' + d.text_color + '">' +
      icon(d.icon || 'phone', 11) + '<span>' + esc(dutyLabel(key)) + '</span></span>';
  }
  /** dayPartLabel('am') → i18n label. */
  function dayPartLabel(dp) {
    return t('plan.dayPart.' + (dp === 'am' || dp === 'pm' ? dp : 'full'));
  }
  /** absenceDefKey('vacation') → 'ferie' (DB shift status → definition key). */
  function absenceDefKey(s) {
    return (L.ABSENCE_TO_DEF[s] || 'ferie');
  }
  /** regionName('South EU') → i18n label. */
  var REGION_I18N = { 'DACH': 'region.dach', 'South EU': 'region.south_eu',
    'West EU': 'region.west_eu', 'North EU': 'region.north_eu', 'East EU': 'region.east_eu' };
  function regionName(r) {
    return REGION_I18N[r] ? t(REGION_I18N[r]) : r;
  }
  /** dutyKeyValid(key) — app-side validation of duty_type (the DB no longer
      constrains it; the app validates against the loaded definitions). */
  function dutyKeyValid(key) {
    if (!key) return false;
    if (state.dutyDefMap[key]) return true;
    return DUTY_FALLBACK_MAP[key] != null;
  }

  /* ================= v4: inline SVG icon set (no new CDN) ================= */
  /* Replaces emoji in duty badges, holiday markers and note markers so the
     scheduling UI renders identically on every platform. */
  var ICON_PATHS = {
    message: '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>',
    phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>',
    tool: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
    star: '<path d="M12 2l2.9 6.26 6.6 1.04-4.75 4.87L17.8 21 12 17.77 6.2 21l1.05-6.83L2.5 9.3l6.6-1.04L12 2z"/>',
    pencil: '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
    check: '<path d="M20 6L9 17l-5-5"/>',
    alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
    laptop: '<rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
    printer: '<path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>'
  };
  /**
   * icon(name, size) → inline SVG string. Star is filled; the rest are
   * stroke-based (currentColor) so they inherit the badge/text color.
   */
  function icon(name, size) {
    var s = size || 12;
    var p = ICON_PATHS[name] || ICON_PATHS.phone;
    var fill = name === 'star' ? ' fill="currentColor" stroke="none"'
                               : ' fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24"' + fill +
      ' aria-hidden="true">' + p + '</svg>';
  }

  /* ------------------------------ helpers ------------------------------ */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(msg, kind) {
    var root = document.getElementById('toast-root');
    var el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(function () { el.remove(); }, (kind === 'error' || kind === 'warn') ? 6000 : 3500);
  }

  /** Human-readable Supabase/RLS error → toast + inline element message. */
  /* Translate known database messages while preserving diagnostics from external services. */
  function translateRpcError(msg) {
    var m = /Insufficient stock: have (\d+), need (\d+)/.exec(msg || '');
    if (m) return t('transfer.insufficientStock', { have: m[1], need: m[2] });
    var key = 'rpcError.' + msg;
    var description = t(key);
    return description === key ? msg : description;
  }
  function apiError(err, fallbackKey) {
    var msg = (err && err.message) ? err.message : t(fallbackKey || 'common.error');
    // RLS denials come back as plain errors — surface them plainly, never crash.
    toast(translateRpcError(msg), 'error');
    return msg;
  }

  function fmtDate(iso) {
    if (!iso) return t('common.notSet');
    var d = new Date(iso);
    if (isNaN(d)) return t('common.notSet');
    return d.toLocaleString(currentLocale(),
      { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function fmtInputDateTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d)) return '';
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
           'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /** fmtDur(ms) → "2d 3h" style using i18n units. */
  function fmtDur(ms) {
    ms = Math.abs(ms);
    var m = Math.floor(ms / 60000);
    var d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
    m = m % 60;
    if (d > 0) return t('time.days', { n: d }) + (h > 0 ? ' ' + t('time.hours', { n: h }) : '');
    if (h > 0) return t('time.hours', { n: h }) + (m > 0 ? ' ' + t('time.minutes', { n: m }) : '');
    if (m > 0) return t('time.minutes', { n: m });
    return t('time.justNow');
  }

  function slaCountdown(clock) {
    if (clock.remainingMs == null) return t('detail.sla.noDeadline');
    if (clock.state === 'breached') return t('time.overdueBy', { d: fmtDur(clock.remainingMs) });
    return t('time.remaining', { d: fmtDur(clock.remainingMs) });
  }

  function displayName(id) {
    if (!id) return t('common.unassigned');
    if (state.nameCache[id]) return state.nameCache[id];
    if (state.profile && id === state.profile.id) return state.profile.display_name || state.profile.email;
    return id.slice(0, 8) + '…';
  }

  /** Best-effort batch name resolution; falls back gracefully on RLS denial. */
  async function resolveNames(ids) {
    var missing = ids.filter(function (id) { return id && !state.nameCache[id]; });
    if (!missing.length || !sb) return;
    try {
      var res = await sb.from('profiles').select('id,display_name,email').in('id', missing);
      if (!res.error && res.data) {
        res.data.forEach(function (p) {
          state.nameCache[p.id] = p.display_name || p.email || p.id.slice(0, 8) + '…';
        });
      }
    } catch (e) { /* names stay as short ids — non-fatal */ }
    /* v7.15: customers cannot SELECT profiles (RLS), so the lookup above
       returns nothing for them and names render as raw id fragments.
       Fall back to the directory_names() RPC (display names only). */
    var still = ids.filter(function (id) { return id && !state.nameCache[id]; });
    if (!still.length) return;
    try {
      var rr = await sb.rpc('directory_names');
      if (!rr.error && rr.data) {
        rr.data.forEach(function (p) {
          if (!state.nameCache[p.id]) {
            state.nameCache[p.id] = p.display_name || p.id.slice(0, 8) + '…';
          }
        });
      }
    } catch (e) { /* non-fatal */ }
  }

  function siteLabel(siteId) {
    var s = state.sites.find(function (x) { return x.id === siteId; });
    return s ? (s.code + ' — ' + s.name) : (siteId ? t('common.notSet') : t('common.notSet'));
  }

  /* ------------------------------ data --------------------------------- */
  async function loadReferenceData() {
    // SLA policies (authenticated SELECT per contract; fallback to seeds).
    try {
      var pr = await sb.from('sla_policies').select('*');
      if (!pr.error && pr.data && pr.data.length) {
        state.slaPolicies = L.normalizePolicies(pr.data);
      }
    } catch (e) {}
    // Sites (authenticated SELECT per contract).
    try {
      var sr = await sb.from('sites').select('*').order('code');
      if (!sr.error) state.sites = sr.data || [];
      else apiError(sr.error);
    } catch (e) {}
    state.zones = [];
    state.v15 = false;
    try {
      var zones = await sb.from('project_zones').select('*').order('name');
      if (!zones.error) { state.zones = zones.data || []; state.v15 = true; }
    } catch (e) {}
    state.zoneSupportCategories = [];
    state.v17 = false;
    if (state.v15) {
      try {
        var zoneCategories = await sb.from('zone_support_categories').select('zone_id,segment,support_type');
        if (!zoneCategories.error) {
          state.zoneSupportCategories = zoneCategories.data || [];
          state.v17 = true;
        }
      } catch (e) {}
    }
    state.v19 = false;
    state.warehouseReferences = [];
    if (state.v15 && L.can('site.manage', state.profile.role)) {
      try {
        state.warehouseReferences = await inventoryRows('warehouses', ['name', 'id'], 'id,name,zone_id,inventory_owner,created_from_project');
        state.v19 = true;
      } catch (e) {}
    } else if (state.v15 && L.can('part.view', state.profile.role)) {
      try {
        var warehouseProbe = await sb.from('warehouses').select('inventory_owner').limit(1);
        state.v19 = !warehouseProbe.error;
      } catch (e) {}
    }
    state.v20 = false;
    if (state.v19 && L.can('site.manage', state.profile.role)) {
      try {
        var dedicatedProbe = await sb.from('sites').select('dedicated_warehouse_owners').limit(1);
        state.v20 = !dedicatedProbe.error;
      } catch (e) {}
    }
    state.v21 = false;
    if (L.can('part.view', state.profile.role)) {
      try {
        var logisticsProbe = await sb.from('warehouses').select('logistics').limit(1);
        state.v21 = !logisticsProbe.error;
      } catch (e) {}
    }
    // LTSA contracts (v2; table may not exist until migration_v2 is applied).
    try {
      var cr = await sb.from('ltsa_contracts').select('*');
      if (!cr.error) {
        state.contracts = {};
        (cr.data || []).forEach(function (c) { state.contracts[c.site_id] = c; });
      }
    } catch (e) {}
    // v3: feature probe — ticket_links exists only after migration_v3.
    // Gates all v3 UI (tags, links, onsite dates, duty types, holidays,
    // customers) so the app keeps working on a v2-only backend.
    state.v3 = false;
    try {
      var v3p = await sb.from('ticket_links').select('id', { count: 'exact', head: true });
      state.v3 = !v3p.error;
    } catch (e) { state.v3 = false; }
    // v3: customer companies (for site.customer_id picker + filters).
    state.customers = [];
    if (state.v3) {
      try {
        var cu = await sb.from('customers').select('*').order('company_name');
        if (!cu.error) state.customers = cu.data || [];
      } catch (e) {}
    }
    state.v34 = false;
    state.subcontractors = [];
    if (state.v3) {
      try {
        var subcontractors = await sb.from('subcontractors').select('*').order('company_name');
        if (!subcontractors.error) {
          state.v34 = true;
          state.subcontractors = subcontractors.data || [];
        }
      } catch (e) {}
    }
    state.v37 = false;
    try {
      var repositoryProbe = await sb.from('repository_documents').select('id', { head: true });
      state.v37 = !repositoryProbe.error;
    } catch (e) {}
    state.v43 = false;
    if (state.v15) {
      try {
        var dedicatedTeamProbe = await sb.from('tickets').select('reported_via', { head: true });
        state.v43 = !dedicatedTeamProbe.error;
      } catch (e) {}
    }
    state.zoneMembers = [];
    state.v44 = false;
    if (state.v43 && state.profile.role !== 'customer') {
      try {
        var zoneMembers = await sb.from('zone_members').select('zone_id,profile_id');
        state.v44 = !zoneMembers.error;
        state.zoneMembers = zoneMembers.data || [];
      } catch (e) {}
    }
    state.v52 = false;
    if (state.v44) {
      try {
        var staffProbe = await sb.rpc('ticket_project_staff', { p_site: null });
        state.v52 = !staffProbe.error;
      } catch (e) {}
    }
    state.v42 = false;
    if (state.v15) {
      try {
        var ticketEventProbe = await sb.from('tickets').select('event_started_at', { head: true });
        state.v42 = !ticketEventProbe.error;
      } catch (e) {}
    }
    state.v41 = false;
    if (state.v15) {
      try {
        var ticketZoneProbe = await sb.from('tickets').select('intake_zone_id,intake_segment', { head: true });
        state.v41 = !ticketZoneProbe.error;
      } catch (e) {}
    }
    state.v38 = false;
    if (state.v37 && state.v34) {
      try {
        var trainingProbe = await sb.from('contacts').select('training_completed_on,training_certificate_id', { head: true });
        state.v38 = !trainingProbe.error;
      } catch (e) {}
    }
    state.v36 = false;
    if (state.v34) {
      try {
        var technicianProbe = await sb.from('tickets').select('assigned_subcontractor_contact_id', { head: true });
        state.v36 = !technicianProbe.error;
      } catch (e) {}
    }
    // v4: feature probe — engineer_status_definitions exists only after
    // migration_v4. When present, load both definition tables; the app
    // renders ALL status/duty colors and labels from them (table-driven,
    // zero code change to add a new status). Otherwise the hardcoded
    // fallback defs below are used (same colors, i18n labels).
    state.v4 = false;
    state.statusDefs = []; state.statusDefMap = {};
    state.dutyDefs = []; state.dutyDefMap = {};
    try {
      var v4p = await sb.from('engineer_status_definitions').select('id', { count: 'exact', head: true });
      state.v4 = !v4p.error;
    } catch (e) { state.v4 = false; }
    if (state.v4) {
      try {
        var sdr = await sb.from('engineer_status_definitions').select('*').order('sort_order');
        var ddr = await sb.from('duty_type_definitions').select('*').order('sort_order');
        if (!sdr.error) {
          state.statusDefs = sdr.data || [];
          state.statusDefs.forEach(function (d) { state.statusDefMap[d.key] = d; });
        }
        if (!ddr.error) {
          state.dutyDefs = ddr.data || [];
          state.dutyDefs.forEach(function (d) { state.dutyDefMap[d.key] = d; });
        }
      } catch (e) { /* defs stay empty → helpers fall back to hardcoded */ }
    }
    // v6: feature probe — contacts exists only after migration_v6.
    state.v6 = false; state.contacts = []; state.contactProjects = [];
    try {
      var v6p = await sb.from('contacts').select('id', { count: 'exact', head: true });
      state.v6 = !v6p.error;
    } catch (e) { state.v6 = false; }
    if (state.v6) {
      try {
        var cor = await sb.from('contacts').select('*').order('first_name').order('last_name');
        if (!cor.error) state.contacts = cor.data || [];
        var cpr = await sb.from('contact_projects').select('*');
        if (!cpr.error) state.contactProjects = cpr.data || [];
        var lcc = await sb.from('ltsa_contract_contacts').select('*');
        state.contractContacts = {};
        (lcc.data || []).forEach(function (r) {
          if (!state.contractContacts[r.contract_id]) state.contractContacts[r.contract_id] = [];
          state.contractContacts[r.contract_id].push(r.contact_id);
        });
      } catch (e) { /* contacts stay empty */ }
    }
    // v7: feature probe — custom_fields exists only after migration_v7.
    state.v7 = false; state.customFields = []; state.wfStates = []; state.wfTrans = {};
    try {
      var v7p = await sb.from('custom_fields').select('id', { count: 'exact', head: true });
      state.v7 = !v7p.error;
    } catch (e) { state.v7 = false; }
    if (state.v7) {
      try {
        var cfr = await sb.from('custom_fields').select('*').order('sort');
        if (!cfr.error) state.customFields = (cfr.data || []).filter(function (f) { return f.is_active !== false; });
        var wsr = await sb.from('workflow_states').select('*').order('workflow_key').order('sort');
        if (!wsr.error) state.wfStates = wsr.data || [];
        var wtr = await sb.from('workflow_transitions').select('*');
        if (!wtr.error) {
          (wtr.data || []).forEach(function (r) {
            var k = r.workflow_key || 'ci';
            if (!state.wfTrans[k]) state.wfTrans[k] = {};
            if (!state.wfTrans[k][r.from_key]) state.wfTrans[k][r.from_key] = [];
            if (state.wfTrans[k][r.from_key].indexOf(r.to_key) === -1)
              state.wfTrans[k][r.from_key].push(r.to_key);
          });
        }
      } catch (e) { /* v7 features fall back to logic.js templates */ }
    }
    state.v22 = false;
    state.ticketWorkflows = [];
    if (state.v7) {
      try {
        var workflowRegistry = await sb.from('ticket_workflows').select('key,name').order('name');
        if (!workflowRegistry.error) {
          state.v22 = true;
          state.ticketWorkflows = workflowRegistry.data || [];
        }
      } catch (e) {}
    }
    state.v24 = false;
    try {
      var operationsProbe = await sb.from('ticket_mail_messages').select('id', { head: true });
      state.v24 = !operationsProbe.error;
    } catch (e) {}
    state.v25 = false;
    if (state.v24) {
      try {
        var threadProbe = await sb.from('ticket_mail_threads').select('id', { head: true });
        state.v25 = !threadProbe.error;
      } catch (e) {}
    }
    state.v26 = false;
    if (state.v25) {
      try {
        var chatProbe = await sb.from('ticket_chat_messages').select('id', { head: true });
        state.v26 = !chatProbe.error;
      } catch (e) {}
    }
    state.v27Labels = false;
    if (state.v7) {
      try {
        var localizedFieldsProbe = await sb.from('custom_fields').select('translations', { head: true });
        state.v27Labels = !localizedFieldsProbe.error;
      } catch (e) {}
    }
    state.v28 = false;
    if (state.v26) {
      try {
        var groupChatProbe = await sb.from('ticket_chat_messages').select('batch_id', { head: true });
        state.v28 = !groupChatProbe.error;
      } catch (e) {}
    }
    state.v29 = false;
    if (state.v28) {
      try {
        var taskProbe = await sb.from('ticket_tasks').select('id', { head: true });
        state.v29 = !taskProbe.error;
      } catch (e) {}
    }
    state.v30 = false;
    if (state.v29) {
      try {
        var taskDependencyProbe = await sb.from('ticket_tasks').select('depends_on_task_id', { head: true });
        state.v30 = !taskDependencyProbe.error;
      } catch (e) {}
    }
    state.v33 = false;
    if (state.v15) {
      try {
        var scheduleProbe = await sb.from('tickets').select('sla_resolution_type', { head: true });
        state.v33 = !scheduleProbe.error;
      } catch (e) {}
    }
    state.v23 = false;
    if (state.v22) {
      try {
        var trackerRuleProbe = await sb.rpc('workflow_tracker_config', { p_tracker: 'support', p_workflow: 'ci' });
        state.v23 = !trackerRuleProbe.error;
      } catch (e) {}
    }
    /* v6.1: feature probe — groups exists only after migration_v6_1.
       New-column writes (contacts.group_name, contact_projects.role,
       sites.default_group_id, tickets.assigned_group_id, spare_parts
       extra columns) are gated on this flag so old backends keep working. */
    state.v61 = false; state.groups = []; state.groupMembers = [];
    try {
      var v61p = await sb.from('groups').select('id', { count: 'exact', head: true });
      state.v61 = !v61p.error;
    } catch (e) { state.v61 = false; }
    if (state.v61) {
      try {
        var gr = await sb.from('groups').select('*').order('name');
        if (!gr.error) state.groups = gr.data || [];
        var gmr = await sb.from('group_members').select('*');
        if (!gmr.error) state.groupMembers = gmr.data || [];
      } catch (e) { /* groups stay empty */ }
    }
    /* v6.2: feature probe — email_templates exists only after
       migration_v6_2. Flag state.emailAvailable turns false for the
       session if the send-email Edge Function is not deployed yet,
       so notification attempts degrade silently instead of spamming
       the console. */
    state.v62 = false; state.appSettings = {}; state.emailAvailable = true;
    try {
      var v62p = await sb.from('email_templates').select('id', { count: 'exact', head: true });
      state.v62 = !v62p.error;
    } catch (e) { state.v62 = false; }
    /* v8.4: app_settings is core config now (email prefs + the v8
       dictionaries + tracker registry) — load it UNCONDITIONALLY.
       It used to sit behind the v6.2 email probe (state.v62); with
       that gate closed, dictionary/tracker saves wrote to the DB but
       were never read back, so every edit silently reverted to the
       built-in defaults (found in the 2026-10-23 linkage suite, A1 —
       it affected admins exactly like dispatchers). */
    try {
      var sr = await sb.from('app_settings').select('*');
      if (!sr.error) (sr.data || []).forEach(function (r) {
        var value = r.value;
        if (r.key === 'trackers' && typeof value === 'string') {
          try { value = JSON.parse(value); } catch (e) {}
        }
        state.appSettings[r.key] = value;
      });
    } catch (e) { /* defaults apply */ }
    /* v8: dictionaries + tracker registry live in app_settings and merge
       over the logic.js defaults, so behavior is unchanged until an admin
       edits them on the Settings page. */
    state.segments = L.segmentDict(state.appSettings.dict_segments);
    state.sources = L.sourceDict(state.appSettings.dict_sources);
    state.trackers = L.trackerRegistry(state.appSettings.trackers);
    /* v8: feature probes — notifications / ticket_watchers /
       ticket_contacts / group_sites exist only after migration_v8.
       Each surface degrades silently on an un-migrated backend. */
    state.v8 = false; state.v8tc = false; state.groupSites = [];
    try {
      var v8p = await sb.from('notifications').select('id', { count: 'exact', head: true });
      state.v8 = !v8p.error;
    } catch (e) { state.v8 = false; }
    if (state.v8) {
      try {
        var tcp = await sb.from('ticket_watchers').select('ticket_id', { count: 'exact', head: true });
        state.v8tc = !tcp.error;
        var gsr = await sb.from('group_sites').select('*');
        if (!gsr.error) state.groupSites = gsr.data || [];
      } catch (e) { /* v8 link tables stay off */ }
    }
    /* v8: custom_fields.depends_on / required_states exist only after
       migration_v8 — gate the writes so older backends keep saving. */
    state.v8owner = false; state.v8cf = false;
    try {
      var ow = await sb.from('sites').select('remote_owner_group_id').limit(1);
      state.v8owner = !ow.error;
      var cfp = await sb.from('custom_fields').select('depends_on').limit(1);
      state.v8cf = !cfp.error;
    } catch (e) { state.v8owner = false; state.v8cf = false; }
    /* v8.2: ticket_events audit table exists only after migration_v8_2. */
    state.v82 = false;
    try {
      var evp = await sb.from('ticket_events').select('id', { count: 'exact', head: true });
      state.v82 = !evp.error;
    } catch (e) { state.v82 = false; }
    /* v9 (#25): per-project tracker availability lives in
       project_trackers (migration_v9). state.projectTrackers maps
       site_id -> [tracker keys]; a missing/empty entry means the
       project offers every active tracker. */
    state.v9pt = false; state.projectTrackers = {};
    try {
      var ptp = await sb.from('project_trackers').select('site_id,tracker_key');
      state.v9pt = !ptp.error;
      if (state.v9pt) (ptp.data || []).forEach(function (r) {
        (state.projectTrackers[r.site_id] = state.projectTrackers[r.site_id] || []).push(r.tracker_key);
      });
    } catch (e) { state.v9pt = false; }
    /* v11 (M9-03): transfers table exists only after migration_v11.
       The transfer UI degrades silently on an un-migrated backend. */
    state.v11 = false;
    try {
      var v11p = await sb.from('transfers').select('id', { count: 'exact', head: true });
      state.v11 = !v11p.error;
    } catch (e) { state.v11 = false; }
    /* v12 (M9-06): approval sub-tickets + reserve model —
       tickets.source_transaction_id and stock_levels.reserved_qty exist
       only after migration_v12. New behavior degrades silently on an
       un-migrated backend (issues deduct immediately, as before). */
    state.v12 = false;
    try {
      var v12p = await sb.from('tickets').select('source_transaction_id').limit(1);
      state.v12 = !v12p.error;
    } catch (e) { state.v12 = false; }
    /* v13: transfer cancel — transfers.cancelled_by exists only after
       migration_v13. The cancel button stays hidden on an un-migrated
       backend (no cancel, as before). */
    state.v13 = false;
    try {
      var v13p = await sb.from('transfers').select('cancelled_by').limit(1);
      state.v13 = !v13p.error;
    } catch (e) { state.v13 = false; }
  }

  /**
   * wfTransitions(workflowKey) — DB-driven transition map if loaded,
   * otherwise the logic.js built-in template. Never throws.
   */
  function wfTransitions(workflowKey) {
    /* v8: any workflow key may be bound (tracker/segment settings); the
       legacy rule forced everything except 'utility' onto 'ci'. */
    var k = workflowKey || 'ci';
    if (state.v22 && state.ticketWorkflows.some(function (workflow) { return workflow.key === k; })) {
      return state.wfTrans[k] || {};
    }
    if (state.v7 && state.wfTrans[k] && Object.keys(state.wfTrans[k]).length)
      return state.wfTrans[k];
    var tpl = L.WORKFLOW_TEMPLATES[k] || L.WORKFLOW_TEMPLATES.ci;
    return tpl.transitions;
  }

  /**
   * ticketTransitions(ticket, role, ctx) — v7.8 configurable workflow:
   * DB-driven transition map (by ticket.workflow_key) with role rules from
   * logic.js; falls back to the legacy fixed flow when nothing is loaded.
   */
  function ticketTransitions(ticket, role, ctx) {
    if (ticket.workflow_key === 'master') return [];
    var config = trackerWorkflowConfig(ticket);
    var map = config && Array.isArray(config.transition_edges)
      ? L.buildTransitions(config.transition_edges) : wfTransitions(ticket && ticket.workflow_key);
    if (state.v22) {
      var states = wfStateList(ticket.workflow_key);
      return L.allowedTransitionsWf(map, ticket.status, role, ctx, true).filter(function (target) {
        return ticketTrackerAllows(ticket, target);
      }).sort(function (a, b) {
        return states.findIndex(function (item) { return item.key === a; }) -
          states.findIndex(function (item) { return item.key === b; });
      });
    }
    if (map && Object.keys(map).length)
      return L.allowedTransitionsWf(map, ticket.status, role, ctx);
    return L.allowedTransitions(ticket.status, role, ctx);
  }

  function trackerWorkflowConfig(ticket) {
    var tracker = trackerByKey(ticket.tracker);
    if (!tracker && Array.isArray(state.appSettings.trackers)) {
      tracker = state.appSettings.trackers.find(function (item) { return item.key === ticket.tracker; });
    }
    return tracker && tracker.workflow_key === ticket.workflow_key ? tracker : null;
  }

  function trackerTransitionAllows(ticket, target) {
    var config = trackerWorkflowConfig(ticket);
    return !config || !Array.isArray(config.transition_edges) || config.transition_edges.some(function (edge) {
      return edge.from_key === ticket.status && edge.to_key === target;
    });
  }

  function ticketTrackerAllows(ticket, target) {
    if (!state.v22) return true;
    var tracker = trackerWorkflowConfig(ticket);
    return !tracker || !Array.isArray(tracker.state_keys) || tracker.state_keys.includes(target);
  }

  function ticketStatusName(status, workflow) {
    if (workflow === 'master' && status === 'open') return 'New';
    var label = t('status.' + status);
    if (label !== 'status.' + status) return label;
    var definition = (state.wfStates || []).find(function (item) {
      return item.key === status && (!workflow || item.workflow_key === workflow);
    });
    return definition ? wfStateName(definition) : status;
  }

  function ticketStatusKeys() {
    return Array.from(new Set(L.STATUSES.concat((state.wfStates || []).map(function (item) { return item.key; }))));
  }

  /**
   * wfStateList(workflowKey) — DB-driven states if loaded, else template.
   */
  function wfStateList(workflowKey) {
    var k = workflowKey || 'ci';
    if (state.v7 && state.wfStates.length) {
      var list = state.wfStates.filter(function (s) { return s.workflow_key === k; });
      if (list.length) return list;
    }
    var tpl = L.WORKFLOW_TEMPLATES[k] || L.WORKFLOW_TEMPLATES.ci;
    return tpl.states.map(function (s, i) {
      return { workflow_key: k, key: s.key, kind: s.kind, sort: (i + 1) * 10,
               name_en: s.key, name_zh: s.key,
               color_bg: '#f1f5f9', color_fg: '#475569' };
    });
  }

  /** wfStateName(s) — localized workflow state name. */
  function wfStateName(s) {
    if (!s) return '';
    return localizedDefinition(s, 'status.' + s.key, s.key);
  }

  /** wfStateMap(workflowKey) — key → state row. */
  function wfStateMap(workflowKey) {
    var m = {};
    wfStateList(workflowKey).forEach(function (s) { m[s.key] = s; });
    return m;
  }

  function fieldsForTicketState(ticket, status) {
    if (!state.v7) return [];
    var tracker = state.v23 ? trackerWorkflowConfig(ticket) : null;
    var rules = (tracker && tracker.field_rules && tracker.field_rules[status]) || {};
    return state.customFields.flatMap(function (field) {
      var mode = Object.hasOwn(rules, field.key) ? rules[field.key] : null;
      if (mode === 'hidden') return [];
      if (mode) {
        return [Object.assign({}, field, {
          required: mode === 'required', required_states: [], depends_on: null, workflow_mode: mode
        })];
      }
      return (field.trackers || []).includes(ticket.tracker) && L.fieldVisibleIn(field, status) ? [field] : [];
    });
  }

  function missingTrackerFields(ticket, status, values) {
    return L.validateCustomValues(fieldsForTicketState(ticket, status).filter(function (field) {
      return field.workflow_mode === 'required';
    }), values, status).length > 0;
  }

  /** Role-aware base ticket query (RLS is the real filter; this trims noise).
   *  columns/selectOpts are passed straight to .select() (default '*'). */
  function baseTicketQuery(columns, selectOpts) {
    var q = sb.from('tickets').select(columns || '*', selectOpts);
    if (state.v25) q = q.is('mail_merged_into', null);
    var p = state.profile, role = p.role, me = p.id;
    /* v9.4.2/v9.4.3 (Manolo 2026-12-14 + user decision): every internal
       role sees all tickets; RLS ticket_visible() is the real filter
       and matches. Only customers are filtered to their own. */
    if (role !== 'customer') { /* internal: no extra filter */ }
    else { // customer
      q = q.eq('created_by', me);
    }
    return q;
  }

  async function fetchTickets(filters, opts) {
    opts = opts || {};
    /* v9.1 (#5, R4): column sorting — default stays updated_at desc. */
    var sort = opts.sort || { key: 'updated_at', dir: 'desc' };
    var q = applyTicketFilters(baseTicketQuery(), filters)
      .order(sort.key, { ascending: sort.dir === 'asc' });
    // v3 D7: pagination. Default keeps the old behavior (first 500 rows).
    var limit = opts.limit != null ? opts.limit : 500;
    if (opts.offset) q = q.range(opts.offset, opts.offset + limit - 1);
    else if (limit) q = q.limit(limit);
    var res = await q;
    if (res.error) { apiError(res.error); return []; }
    return res.data || [];
  }

  /** v3 D7/U6: shared filter application for fetchTickets/countTickets. */
  function applyTicketFilters(q, filters) {
    if (filters.status) q = q.eq('status', filters.status);
    if (filters.tracker) q = q.eq('tracker', filters.tracker);
    if (filters.priority) q = q.eq('priority', filters.priority);
    if (filters.source) {
      var channel = state.v43 && TICKET_REPORT_CHANNELS.includes(filters.source);
      if (channel && ['email', 'phone_call'].includes(filters.source) && state.v15) {
        q = q.or('reported_via.eq.' + filters.source + ',and(reported_via.is.null,intake_channel.eq.' +
          (filters.source === 'email' ? 'email' : 'call_center') + ')');
      } else q = q.eq(channel ? 'reported_via' : 'source', filters.source);
    }
    /* v9 (#25): project filter can include the whole subtree. */
    if (filters.site) {
      if (filters.subtree) q = q.in('site_id', L.subtreeSiteIds(state.sites, filters.site));
      else q = q.eq('site_id', filters.site);
    }
    if (filters.assignee) q = q.eq('assigned_to', filters.assignee);
    /* v9.1 (#15, R4): business-line filter resolves to that line's projects. */
    if (filters.segment) {
      var segIds = L.siteIdsForSegment(state.sites, filters.segment);
      q = segIds.length ? q.in('site_id', segIds) : q.eq('site_id', '00000000-0000-0000-0000-000000000000');
    }
    /* v6.1: support group filter (column only exists after migration_v6_1). */
    if (filters.group) q = q.eq('assigned_group_id', filters.group);
    if (filters.tag) q = q.contains('tags', [filters.tag]);
    // v3 F6: customer filter resolves to that customer's site ids.
    if (filters.customer) {
      var cSiteIds = state.sites.filter(function (s) { return s.customer_id === filters.customer; })
        .map(function (s) { return s.id; });
      q = cSiteIds.length ? q.in('site_id', cSiteIds) : q.eq('site_id', '00000000-0000-0000-0000-000000000000');
    }
    // v3 U6: quick filters.
    if (filters.unassignedOnly) q = q.is('assigned_to', null);
    if (filters.contractOnly) q = q.eq('is_ltsa', true);
    if (filters.q) {
      var term = filters.q.trim();
      var m = term.match(/^t-?0*(\d+)$/i);
      if (m) q = q.eq('ticket_no', parseInt(m[1], 10));
      else {
        var like = '%' + term.replace(/[%_]/g, '') + '%';
        q = q.or('title.ilike.' + like + ',description.ilike.' + like);
      }
    }
    return q;
  }

  /** v3 D7/U5: exact count of tickets matching filters (RLS-scoped, no rows). */
  async function countTickets(filters) {
    var q = applyTicketFilters(baseTicketQuery('id', { count: 'exact', head: true }), filters);
    var res = await q;
    if (res.error || res.count == null) return 0;
    return res.count;
  }

  /**
   * App-side escalation job (contract §6: no cron in v1).
   * Breach ⇒ escalated=true, escalated_at=now(). Runs on list/detail render.
   * Update failures (e.g. RLS) are swallowed here — the badge still shows
   * "breached"; this is a background hint, not a user action.
   */
  async function runEscalationJob(tickets) {
    if (!sb) return;
    var now = new Date().toISOString();
    for (var i = 0; i < tickets.length; i++) {
      var tk = tickets[i];
      if (!tk.escalated && L.isSlaBreached(tk, now)) {
        try {
          var r = await sb.from('tickets')
            .update({ escalated: true, escalated_at: now }).eq('id', tk.id);
          if (!r.error) { tk.escalated = true; tk.escalated_at = now; }
        } catch (e) {}
        /* v6.2 item 15: first time this ticket breaches → notify
           (session-deduped: a viewer without update rights would
           otherwise re-trigger on every render). */
        if (!state._slaBreachSent) state._slaBreachSent = {};
        if (!state._slaBreachSent[tk.id]) {
          state._slaBreachSent[tk.id] = true;
          notifyTicketEvent('sla_breach', tk, null);
        }
      } else {
        /* v6.2 item 15: SLA warning-state clocks → notify once per
           ticket+clock per session (client-side dedupe; there is no
           cron in this architecture). */
        var clocks = L.ticketSla(tk, now);
        ['response', 'onsite', 'resolution'].forEach(function (ck) {
          var st = clocks[ck].state;
          if (st === 'warning') {
            var key = tk.id + ':' + ck;
            if (state._slaWarnSent && state._slaWarnSent[key]) return;
            if (!state._slaWarnSent) state._slaWarnSent = {};
            state._slaWarnSent[key] = true;
            var dl = tk['sla_' + (ck === 'resolution' ? 'resolve' : ck) + '_at'];
            notifyTicketEvent('sla_warning', tk,
              { sla_deadline: fmtDate(dl), sla_clock: t('detail.sla.' + ck) });
          }
        });
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* v6.2 item 15 — email notifier (fire-and-forget).                   */
  /* The send-email Edge Function does SMTP + email_log; this side only */
  /* assembles recipients + template variables. Any failure is          */
  /* console-only and never blocks the UI.                              */
  /* ------------------------------------------------------------------ */
  function appBaseUrl() {
    return window.location.origin +
      window.location.pathname.replace(/index\.html?$/, '');
  }

  function emailEventVars(ticket, extraVars) {
    var site = ticket.site_id
      ? (state.sites || []).filter(function (s) { return s.id === ticket.site_id; })[0]
      : null;
    var vars = {
      ticket_no: L.formatTicketNo(ticket.ticket_no),
      ticket_title: ticket.title || '',
      site_name: site ? (site.name || site.code || '') : '',
      actor_name: state.profile
        ? (state.profile.display_name || state.profile.email || '') : '',
      status: ticket.status ? ticketStatusName(ticket.status, ticket.workflow_key) : '',
      priority: ticket.priority ? t('priority.' + ticket.priority) : '',
      app_url: appBaseUrl() + '#/ticket/' + ticket.id
    };
    if (extraVars) Object.keys(extraVars).forEach(function (k) { vars[k] = extraVars[k]; });
    return vars;
  }

  /** collectRecipients(ticket, eventKey, opts) → L.assembleRecipients input,
   *  resolved against live state (profiles fetched on demand). */
  /* Node-owner routing (DESIGN_EMAIL_NOTIFICATIONS.md): a real-time mail
     goes ONLY to the person who must act at the ticket's current stage.
     Role owners (dispatchers for open/SLA, admins for hq_approval) are
     resolved by a profiles-by-role query, only when the event needs one;
     staff RLS allows it. If that query comes back empty (e.g. a customer
     session cannot SELECT profiles), fall back to the site remote_owner
     so a new ticket never goes unnoticed. */
  async function collectRecipients(ticket, eventKey, opts) {
    opts = opts || {};
    var needRoles = (eventKey === 'ticket_created') ||
      (ticket.status === 'hq_approval') ||
      (eventKey === 'sla_warning' || eventKey === 'sla_breach');
    var dispatchers = [], admins = [];
    if (needRoles && sb) {
      try {
        var rr = await sb.from('profiles')
          .select('id,role').in('role', ['dispatcher', 'admin']).eq('is_active', true);
        if (!rr.error) (rr.data || []).forEach(function (p) {
          if (p.role === 'dispatcher') dispatchers.push(p.id);
          else if (p.role === 'admin') admins.push(p.id);
        });
      } catch (e) { /* fall back below */ }
    }
    var groupMemberIds = [];
    if (!ticket.assigned_to && ticket.assigned_group_id) {
      (state.groupMembers || []).forEach(function (m) {
        if (m.group_id === ticket.assigned_group_id && m.member_type === 'profile')
          groupMemberIds.push(m.member_id);
      });
    }
    var nodeIds = L.nodeOwnerIds(ticket, eventKey,
      { dispatchers: dispatchers, admins: admins, groupMemberIds: groupMemberIds });
    var site = ticket.site_id
      ? (state.sites || []).filter(function (s) { return s.id === ticket.site_id; })[0]
      : null;
    if (!nodeIds.length && needRoles && site && site.remote_owner_id) {
      nodeIds = [site.remote_owner_id];
    }
    var profilesById = {};
    if (nodeIds.length) {
      try {
        var pr = await sb.from('profiles')
          .select('id,email,role,language,is_active').in('id', nodeIds);
        if (!pr.error) (pr.data || []).forEach(function (p) { profilesById[p.id] = p; });
      } catch (e) { /* recipients degrade to none */ }
    }
    var prefsByUser = {};
    if (state.v62 && nodeIds.length) {
      try {
        var nr = await sb.from('notification_preferences').select('*').in('user_id', nodeIds);
        if (!nr.error) (nr.data || []).forEach(function (r) {
          (prefsByUser[r.user_id] = prefsByUser[r.user_id] || {})[r.event_key] = !!r.enabled;
        });
      } catch (e) { /* absent row = enabled */ }
    }
    return L.assembleRecipients({
      ticket: ticket,
      profilesById: profilesById,
      nodeOwnerIds: nodeIds,
      prefsByUser: prefsByUser,
      eventKey: eventKey,
      customerNotifyEnabled: state.appSettings.customer_email_notifications === 'true',
      staffOnly: !!opts.staffOnly,
      actorId: state.profile ? state.profile.id : null,
      actorEmail: state.profile ? state.profile.email : null
    });
  }

  /** Mark the send-email function unavailable for this session when the
   *  error shows it is not deployed (404 / relay / fetch errors).
   *  Transient SMTP 5xx keeps the flag — next invoke retries. */
  function emailMarkUnavailable(e) {
    if (!e) return;
    var st = e.context && e.context.status;
    if (st === 404 || e.name === 'FunctionsFetchError' || e.name === 'FunctionsRelayError') {
      state.emailAvailable = false;
    }
  }

  /* v8.2: audit events (status changes, assignments). The timeline is
     synthesized from milestone columns, so generic transitions used to
     leave no trace (found in the 2026-10-23 full sweep, item 3b).
     Fire-and-forget: auditing must never block the action itself.
     No-op until migration_v8_2 lands (state.v82). */
  async function logTicketEvent(ticketId, kind, detail) {
    if (!state.v82 || !state.profile) return;
    try {
      await sb.from('ticket_events').insert({
        ticket_id: ticketId, actor_id: state.profile.id,
        kind: kind, detail: detail || null
      });
    } catch (e) { /* audit is best-effort */ }
  }

  function notifyTicketEvent(eventKey, ticket, extraVars, opts) {
    if (!state.v62 || !state.emailAvailable || !sb || !ticket || !ticket.id) return;
    if (state.appSettings.email_enabled === 'false') return;  // master kill switch
    collectRecipients(ticket, eventKey, opts).then(function (recs) {
      if (!recs.length) return;
      var vars = emailEventVars(ticket, extraVars);
      recs.forEach(function (r) {
        try {
          Promise.resolve(sb.functions.invoke('send-email', {
            body: {
              to: r.email,
              template_key: eventKey,
              lang: r.lang,
              variables: vars,
              ticket_id: ticket.id,
              event_key: eventKey
            }
          })).then(function (res) {
            if (res && res.error) {
              console.warn('[email] send failed for ' + r.email + ':', res.error.message);
              emailMarkUnavailable(res.error);
            }
          }).catch(function (e) {
            console.warn('[email] invoke failed for ' + r.email + ':', e);
            emailMarkUnavailable(e);
          });
        } catch (e) {
          console.warn('[email] invoke threw for ' + r.email + ':', e);
          emailMarkUnavailable(e);
        }
      });
    }).catch(function (e) { console.warn('[email] notify failed:', e); });
  }

  /* ------------------------------ router -------------------------------- */
  var app = document.getElementById('app');

  function nav(hash) { window.location.hash = hash; }

  /* v8 (#1): navigate, or render in place when the hash is already the
     target — assigning the same hash fires no hashchange, which used to
     leave a white page on refresh (boot relied on the event). */
  function go(hash) {
    if (window.location.hash === hash) render();
    else nav(hash);
  }

  function currentRoute() {
    var h = window.location.hash || '#/dashboard';
    var m = h.match(/^#\/ticket\/([0-9a-f-]{36})(?:\?(task|email|chat)=([a-z0-9_-]{1,80}))?$/i);
    if (m) return { name: 'detail', id: m[1], target: m[2], item: m[3] };
    var ms = h.match(/^#\/site\/([0-9a-f-]{36})$/i);
    if (ms) return { name: 'site', id: ms[1] };
    var name = h.replace(/^#\//, '').split('?')[0];
    if (['login', 'dashboard', 'inbox', 'tickets', 'tasks', 'new', 'parts', 'warehouses', 'planning', 'calendar', 'users', 'sites', 'contracts', 'sla-alerts', 'contacts', 'workflow', 'fields', 'groups', 'email', 'settings', 'repository'].indexOf(name) === -1) name = 'dashboard';
    return { name: name };
  }

  function requireAuth(route) {
    if (!state.profile) {
      if (route.name === 'detail') state.ticketDetailAfterLogin = window.location.hash;
      nav('#/login'); return false;
    }
    return true;
  }

  /** Route guard: permission string from the logic.js matrix (or null). */
  function guard(permission) {
    if (!permission) return true;
    if (!L.can(permission, state.profile.role)) {
      app.innerHTML = '<div class="page"><div class="inline-err">' +
        esc(t('common.noPermissionView')) + '</div></div>';
      return false;
    }
    return true;
  }

  // Background checks are read-only. Apply changes once the current editor is safe to replace.
  var refreshBusy = false;
  var refreshView = null;
  var refreshStamp = null;
  var refreshScopes = [
    'dashboard', 'inbox', 'tickets', 'tasks', 'detail', 'planning', 'calendar',
    'sites', 'site', 'contracts', 'sla-alerts'
  ];
  var editedViews = new WeakSet();
  var chatDraftViews = new WeakSet();
  document.addEventListener('input', rememberDeskEdit);
  document.addEventListener('change', rememberDeskEdit);

  function rememberDeskEdit(event) {
    var control = event.target;
    if (!control.matches || !control.matches('input, textarea, select')) return;
    var view = control.closest('#view');
    if (view && ['detail', 'planning', 'calendar', 'site'].includes(currentRoute().name)) {
      (control.closest('#ticket-chat-form') ? chatDraftViews : editedViews).add(view);
    }
  }

  function deskEditInProgress(view) {
    var active = document.activeElement;
    var modal = document.querySelector('#modal-root .modal');
    return (modal && !modal.querySelector('#ticket-overview-timeline')) ||
      document.querySelector('.sidebar-open') || editedViews.has(view) || chatDraftViews.has(view) ||
      (active && view.contains(active) && active.matches('input, textarea, select, [contenteditable="true"], button:disabled'));
  }

  async function deskRefreshStamp(route, view) {
    var queries = [];
    if (view.dataset.inboxSite) {
      var offset = Number(view.dataset.inboxPage) * LIST_PAGE_SIZE;
      var inbox = await baseTicketQuery('id,status,updated_at,title,assigned_to', { count: 'exact' })
        .eq('site_id', view.dataset.inboxSite).eq('status', 'open')
        .order('updated_at', { ascending: false }).order('id')
        .range(offset, offset + LIST_PAGE_SIZE - 1);
      if (inbox.error && inbox.status !== 416) throw inbox.error;
      var updates = await communicationUpdates((inbox.data || []).map(function (row) { return row.id; }));
      return inboxRefreshStamp(inbox.count, inbox.data || [], updates);
    }
    if (route.name === 'detail') {
      queries.push(
        sb.from('tickets').select('*').eq('id', route.id).order('id'),
        sb.from('tickets').select('id,status,updated_at,closed_at,title').eq('parent_ticket_id', route.id).order('id'),
        sb.from('ticket_comments').select('id,body,is_internal,created_at').eq('ticket_id', route.id).order('id')
      );
      if (state.v24) queries.push(sb.from('ticket_mail_messages').select('id,ticket_id,status,subject,sent_at,body').eq('ticket_id', route.id).order('id'));
      if (state.v26) queries.push(
        sb.from('ticket_chat_messages').select('id,body,recipient_id,created_at').eq('ticket_id', route.id).order('id'),
        sb.rpc('ticket_communication_updates', { p_tickets: [route.id] })
      );
    } else {
      var tickets = baseTicketQuery('id,status,updated_at,title,assigned_to');
      if (route.name === 'site') tickets = tickets.in('site_id', L.subtreeSiteIds(state.sites, route.id));
      queries.push(tickets.order('updated_at', { ascending: false }).order('id').limit(500));
    }
    if (['planning', 'calendar'].includes(route.name) ||
        (route.name === 'site' && siteTabState.id === route.id && siteTabState.tab === 'calendar')) {
      queries.push(sb.from('shifts').select('*').order('day', { ascending: false }).order('id').limit(500));
    }
    if (state.v29 && (route.name === 'detail' || route.name === 'tasks')) {
      var ids = [route.id];
      if (route.name === 'detail' && state.v30) {
        var family = await sb.rpc('ticket_task_family', { p_ticket: route.id });
        if (family.error) throw family.error;
        ids = Array.from(new Set(ids.concat((family.data || []).map(function (row) { return row.ticket_id; }))));
        queries.push(family);
      }
      var taskQuery = sb.from('ticket_tasks').select('*').order('id');
      var tasks = await (route.name === 'tasks' ? taskQuery.eq('assignee_id', state.profile.id) : taskQuery.in('ticket_id', ids));
      if (tasks.error) throw tasks.error;
      queries.push(tasks, { data: Array.from(await blockedTaskIds(tasks.data || [])).sort() });
    }
    var results = await Promise.all(queries);
    var error = results.find(function (result) { return result.error; });
    if (error) throw error.error;
    return JSON.stringify(results.map(function (result) { return result.data; }));
  }

  async function refreshDesk() {
    var view = document.getElementById('view');
    if (refreshBusy || !view || !state.profile || document.hidden ||
        view.dataset.inboxPaging || deskEditInProgress(view)) return;
    var route = currentRoute();
    if (!refreshScopes.includes(route.name)) return;
    refreshBusy = true;
    try {
      var inboxPage = view.dataset.inboxPage;
      var stamp = await deskRefreshStamp(route, view);
      if (!view.isConnected || view !== document.getElementById('view') ||
          inboxPage !== view.dataset.inboxPage || view.dataset.inboxPaging || deskEditInProgress(view)) return;
      if (view !== refreshView) { refreshView = view; refreshStamp = stamp; return; }
      if (stamp === refreshStamp) return;

      if (view.dataset.inboxSite) {
        var site = state.sites.find(function (item) { return item.id === view.dataset.inboxSite; });
        await viewInbox(view, site, Number(inboxPage), true);
        return;
      }

      var timeline = document.getElementById('ticket-overview-timeline');
      if (timeline && timeline.refreshTimeline) {
        if (timeline.refreshStamp !== stamp && await timeline.refreshTimeline()) timeline.refreshStamp = stamp;
        return;
      }
      var y = window.scrollY;
      var focusedWork = view.querySelector('.task-focused, .chat-timeline-focus');
      var opened = Array.from(view.querySelectorAll('details[open]')).filter(function (item) {
        return item.id || item.dataset.ticketThread;
      }).map(function (item) { return { id: item.id, thread: item.dataset.ticketThread }; });
      await render({ background: true });
      opened.forEach(function (item) {
        var detail = item.id ? document.getElementById(item.id) :
          document.querySelector('[data-ticket-thread="' + CSS.escape(item.thread) + '"]');
        if (detail && detail.tagName === 'DETAILS') detail.open = true;
      });
      if (focusedWork) {
        var restored = document.getElementById(focusedWork.id);
        if (restored) restored.classList.add(focusedWork.classList.contains('task-focused') ? 'task-focused' : 'chat-timeline-focus');
      }
      window.scrollTo(0, y);
      refreshView = document.getElementById('view');
      refreshStamp = stamp;
    } catch (error) {
      // Keep the current view on temporary network errors and retry on the next poll.
    } finally { refreshBusy = false; }
  }

  setInterval(refreshDesk, 5000);
  setInterval(function () { if (!document.hidden) refreshNotifBadge(); }, 60000);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    refreshNotifBadge();
    refreshDesk();
  });

  window.addEventListener('hashchange', render);

  async function render(options) {
    if (options && options.background) {
      var currentView = document.getElementById('view');
      if (!currentView || deskEditInProgress(currentView)) return;
    }
    var route = currentRoute();
    if (KEY_MISSING || CDN_MISSING) { viewLogin(true); return; }
    if (route.name === 'login') {
      if (state.profile) { go('#/dashboard'); return; }
      viewLogin(false); return;
    }
    if (!requireAuth(route)) return;
    if (route.name !== 'detail') ticketWorkspace = null;
    renderShell(route.name === 'site' ? 'sites' : ['new', 'detail'].includes(route.name) ? 'tickets' : route.name);
    var view = document.getElementById('view');
    view.innerHTML = '<div class="empty">' + esc(t('common.loading')) + '</div>';
    try {
      if (route.name === 'dashboard') await viewDashboard(view);
      else if (route.name === 'inbox') { if (guard('site.view')) await viewInbox(view, state.sites.find(function (site) { return site.is_inbox; })); }
      else if (route.name === 'tickets') await viewTicketList(view);
      else if (route.name === 'detail') await viewTicketDetail(view, route.id, options && options.background ? null : route.target, options && options.background ? null : route.item);
      else if (route.name === 'tasks') await viewMyTasks(view);
      else if (route.name === 'new') await viewNewTicket(view);
      else if (route.name === 'warehouses') { if (guard('part.view')) await viewWarehouses(view); }
      else if (route.name === 'parts') {
        /* v3 I3: explicit empty state instead of the generic guard denial. */
        if (L.can('part.view', state.profile.role)) await viewParts(view);
        else viewPartsNoAccess(view);
      }
      else if (route.name === 'planning') { if (guard('plan.view')) await viewPlanning(view); }
      else if (route.name === 'calendar') { if (guard('plan.view')) await viewCalendar(view); }
      else if (route.name === 'site') { if (guard('site.view')) await viewSiteDetail(view, route.id); }
      else if (route.name === 'contracts') { if (guard('site.view')) await viewContracts(view); }
      else if (route.name === 'users') { if (guard('user.manage')) await viewUsers(view); }
      else if (route.name === 'repository') await viewRepository(view);
      else if (route.name === 'sites') { if (guard('site.view')) await viewSites(view); }
      else if (route.name === 'contacts') { if (guard('contact.manage')) await viewContacts(view); }
      /* v6.1: support groups management */
      else if (route.name === 'groups') { if (guard('group.manage')) await viewGroups(view); }
      /* v6.2: email notification settings (admin) */
      else if (route.name === 'email') { if (guard('email.manage')) await viewEmail(view); }
      else if (route.name === 'workflow') { if (guard('workflow.manage')) await viewWorkflow(view); }
      else if (route.name === 'settings') { if (guard('settings.manage')) await viewSettings(view); }
      else if (route.name === 'fields') { if (guard('field.manage')) await viewCustomFields(view); }
      else if (route.name === 'sla-alerts') {
        /* v3 F8: dashboard-linked only (no nav item); dispatcher/admin/pm only. */
        if (['admin', 'dispatcher', 'pm'].indexOf(state.profile.role) === -1) {
          app.innerHTML = '<div class="page"><div class="inline-err">' +
            esc(t('common.noPermissionView')) + '</div></div>';
        } else await viewSlaAlerts(view);
      }
    } catch (e) {
      view.innerHTML = '<div class="inline-err">' + esc(translateRpcError(e.message || t('common.error'))) + '</div>';
    }
    if (!(options && options.background)) refreshDesk();

  }

  /* ------------------------------- shell -------------------------------- */
  function renderShell(active) {
    var p = state.profile;
    var groups = [
      { title: t('nav.group.overview'), links: [
        { id: 'dashboard', href: '#/dashboard', label: t('nav.dashboard'), perm: null },
        ...(state.v15 && state.sites.some(function (site) { return site.is_inbox; })
          ? [{ id: 'inbox', href: '#/inbox', label: 'Inbox', perm: 'site.view' }] : [])
      ] },
      { title: t('nav.group.work'), links: [
        { id: 'tickets',   href: '#/tickets',   label: t('nav.tickets'),   perm: null },
        ...(state.v29 && p.role !== 'customer' ? [{ id: 'tasks', href: '#/tasks', label: t('task.mine') }] : []),
        { id: 'parts',     href: '#/parts',     label: t('nav.parts'),     perm: 'part.view' },
        ...(state.v19 ? [{ id: 'warehouses', href: '#/warehouses', label: t('ui.warehouses'), perm: 'part.view' }] : []),
        { id: 'planning',  href: '#/planning',  label: t('nav.planning'),  perm: 'plan.view' },
        { id: 'calendar',  href: '#/calendar',  label: t('nav.calendar'),  perm: 'plan.view' }
      ] },
      { title: t('nav.group.manage'), links: [
        { id: 'sites',     href: '#/sites',     label: t('nav.sites'),     perm: 'site.view' },
        { id: 'contracts', href: '#/contracts', label: t('ui.ltsa.contracts'), perm: 'site.view' },
        ...(p.role !== 'customer' ? [{ id: 'repository', href: '#/repository', label: t('repository.title'), perm: null }] : []),
        { id: 'contacts',  href: '#/contacts',  label: t('nav.contacts'),  perm: 'contact.manage' },
        /* v6.2: email notifications admin (item 15) */
        { id: 'email',     href: '#/email',     label: t('nav.email'),     perm: 'email.manage' },
        { id: 'workflow',  href: '#/workflow',  label: t('nav.workflow'),  perm: 'workflow.manage' },
        { id: 'fields',    href: '#/fields',    label: t('nav.fields'),    perm: 'field.manage' },
        /* v8: dictionaries + tracker registry (governed settings) */
        { id: 'settings',  href: '#/settings',  label: t('nav.settings'),  perm: 'settings.manage' }
      ] },
      { title: t('nav.group.members'), links: [
        { id: 'users',     href: '#/users',     label: t('nav.users'),     perm: 'user.manage' },
        { id: 'groups',    href: '#/groups',    label: t('ui.engineers.teams'), perm: 'group.manage' }
      ] }
    ];
    var navHtml = groups.map(function (g) {
      var items = g.links
        .filter(function (l) { return !l.perm || L.can(l.perm, p.role); })
        .map(function (l) {
          return '<a href="' + l.href + '"' + (active === l.id ? ' class="active"' : '') + '>' +
                 esc(l.label) + '</a>';
        }).join('');
      if (!items) return '';
      return '<div class="nav-group"><div class="nav-group-title">' + esc(g.title) + '</div>' +
             items + '</div>';
    }).join('');
    app.innerHTML =
      '<div class="app-shell">' +
        '<aside class="sidebar" id="sidebar">' +
          '<div class="side-brand"><img src="assets/longi-logo.svg" alt="LONGi">' +
          '<span class="tagline">' + esc(t('app.tagline')) + '</span></div>' +
          '<nav class="side-nav">' + navHtml + '</nav>' +
          '<div class="side-user">' +
            '<div class="who"><b>' + esc(p.display_name || p.email) + '</b>' +
            '<span class="role-tag">' + esc(t('role.' + p.role)) + '</span></div>' +
            '<div class="side-user-actions">' +
              languagePicker('lang-toggle') +
              /* v8 (#4): in-app notification bell */
              '<button class="btn btn-sm" id="notif-bell-btn" style="display:none">🔔' +
                '<span id="notif-badge" class="notif-badge" style="display:none"></span></button>' +
              /* v6.2: personal email-notification preferences */
              '<button class="btn btn-sm" id="notif-prefs-btn">' + esc(t('nav.myNotifications')) + '</button>' +
              '<button class="btn btn-sm" id="logout-btn">' + esc(t('nav.logout')) + '</button>' +
            '</div>' +
          '</div>' +
        '</aside>' +
        '<div class="sidebar-scrim" id="sidebar-scrim"></div>' +
        '<div class="main-col">' +
          '<div class="mobile-topbar">' +
            ('<button class="hamburger" id="hamburger" aria-label="' + esc(t('ui.menu')) + '">☰</button>') +
            '<img src="assets/longi-logo.svg" alt="LONGi" class="mobile-logo">' +
          '</div>' +
          '<main class="page" id="view"></main>' +
        '</div>' +
      '</div>';
    document.getElementById('lang-toggle').onchange = function () {
      setLang(this.value, this);
    };
    document.getElementById('logout-btn').onclick = logout;
    /* v6.2: personal notification preferences modal (all roles). */
    document.getElementById('notif-prefs-btn').onclick = openMyNotificationsModal;
    /* v8 (#4): notification bell — badge refresh + panel. */
    var bellBtn = document.getElementById('notif-bell-btn');
    if (bellBtn) {
      bellBtn.onclick = function () { openNotifPanel(); };
      refreshNotifBadge();
    }
    // Mobile off-canvas behavior.
    document.getElementById('hamburger').onclick = function () {
      document.body.classList.toggle('sidebar-open');
    };
    document.getElementById('sidebar-scrim').onclick = function () {
      document.body.classList.remove('sidebar-open');
    };
    // Close the off-canvas sidebar whenever navigation happens.
    document.querySelectorAll('.side-nav a').forEach(function (a) {
      a.addEventListener('click', function () {
        document.body.classList.remove('sidebar-open');
      });
    });
  }

  async function logout() {
    try { await sb.auth.signOut(); } catch (e) {}
    state.user = null; state.profile = null; state.nameCache = {};
    applyLanguage('en');
    nav('#/login');
  }

  /* ------------------------- v8 helpers ------------------------------- */
  function dictName(item, i18nKey) {
    return localizedDefinition(item, i18nKey || '', item ? item.key : '');
  }

  function customFieldLabel(field) {
    return localizedDefinition(field, 'customField.' + field.key, field.key);
  }
  var TICKET_REPORT_CHANNELS = ['email', 'phone_call', 'ticket', 'onsite_team', 'scada_control_room'];

  function ticketSourceLabel(ticket) {
    var channel = ticket.reported_via || ({ email: 'email', call_center: 'phone_call' })[ticket.intake_channel];
    return sourceLabel(channel || ticket.source);
  }

  function sourceLabel(key) {
    if (TICKET_REPORT_CHANNELS.includes(key)) return t('source.channel.' + key);
    var it = null;
    (state.sources || []).forEach(function (s) { if (s.key === key) it = s; });
    return dictName(it, 'source.' + key);
  }
  function segmentLabel(key) {
    if (state.v15 && key === 'ci') return 'C&I (AIO)';
    var it = null;
    (state.segments || []).forEach(function (s) { if (s.key === key) it = s; });
    return dictName(it, 'sites.segment.' + key);
  }
  function trackerByKey(key) {
    var it = null;
    (state.trackers || []).forEach(function (x) { if (x.key === key) it = x; });
    if (!it && L.TRACKERS[key]) {
      var d = L.TRACKERS[key];
      it = { key: key, prefix: d.prefix, color: d.color, workflow_key: '' };
    }
    return it;
  }
  function trackerName(key) {
    if (MASTER_TRACKERS[key]) return MASTER_TRACKERS[key];
    if (key === 'quotation_request') return 'Quotation request';
    var tr = trackerByKey(key);
    return tr ? dictName(tr, 'tracker.' + key) : key;
  }

  /* v8 (#4): notification bell badge + panel. Data comes from the
     notifications table (migration_v8, trigger-populated). */
  async function refreshNotifBadge() {
    var btn = document.getElementById('notif-bell-btn');
    var badge = document.getElementById('notif-badge');
    if (!btn || !badge) return;
    if (!state.v8 || !state.profile) { btn.style.display = 'none'; return; }
    btn.style.display = '';
    try {
      var r = await sb.from('notifications').select('id', { count: 'exact', head: true })
        .eq('user_id', state.profile.id).eq('is_read', false);
      if (r.error || !badge.isConnected) return;
      var n = r.count || 0;
      badge.textContent = n > 99 ? '99+' : String(n);
      badge.style.display = n ? '' : 'none';
    } catch (e) { /* badge stays hidden on error */ }
  }

  async function openNotifPanel() {
    if (!state.v8) { toast(t('notif.unavailable'), 'error'); return; }
    var r = await sb.from('notifications').select('*')
      .eq('user_id', state.profile.id)
      .order('created_at', { ascending: false }).limit(30);
    var rows = (r && r.data) || [];
    var body = rows.length ? rows.map(function (n) {
      return '<div class="notif-row' + (n.is_read ? '' : ' unread') + '" data-nid="' + n.id + '"' +
        (n.ticket_id ? ' data-ticket="' + n.ticket_id + '"' : '') + '>' +
        '<div class="notif-kind">' + esc(t('notif.kind.' + n.kind)) + '</div>' +
        '<div class="notif-main"><b>' + esc(n.ticket_no || '') + '</b> ' + esc(n.detail || '') + '</div>' +
        '<div class="notif-time muted">' + esc(fmtDate(n.created_at)) + '</div></div>';
    }).join('') : '<div class="empty">' + esc(t('notif.empty')) + '</div>';
    var close = openModal(t('notif.title'),
      '<div class="notif-list">' + body + '</div>',
      '<button class="btn" id="notif-readall">' + esc(t('notif.markAllRead')) + '</button>');
    var ra = document.getElementById('notif-readall');
    if (ra) ra.onclick = async function () {
      await sb.from('notifications').update({ is_read: true })
        .eq('user_id', state.profile.id).eq('is_read', false);
      close(); refreshNotifBadge();
    };
    document.querySelectorAll('.notif-row').forEach(function (el) {
      el.onclick = async function () {
        var nid = el.getAttribute('data-nid');
        var tid = el.getAttribute('data-ticket');
        try { await sb.from('notifications').update({ is_read: true }).eq('id', nid); } catch (e) {}
        close(); refreshNotifBadge();
        if (tid) nav('#/ticket/' + tid);
      };
    });
  }

  /* ------------------------------- login -------------------------------- */
  function viewLogin(configProblem) {
    document.documentElement.lang = currentLocale();
    var banner = (configProblem || KEY_MISSING)
      ? '<div class="setup-banner"><b>' + esc(t('auth.setupNeeded')) + '</b><br>' +
        esc(t('auth.setupMsg')) + '</div>'
      : '';
    app.innerHTML =
      '<div class="login-wrap"><div class="card login-card">' +
        '<div class="login-logo"><img src="assets/longi-logo.svg" alt="LONGi"></div>' +
        '<div class="login-tagline">' + esc(t('auth.tagline')) + '</div>' +
        '<h1>' + esc(t('auth.title')) + '</h1>' +
        banner +
        '<form id="login-form">' +
          '<div class="field"><label>' + esc(t('auth.email')) + '</label>' +
            '<input type="email" id="login-email" required autocomplete="username"></div>' +
          '<div class="field"><label>' + esc(t('auth.password')) + '</label>' +
            '<input type="password" id="login-password" required autocomplete="current-password"></div>' +
          '<div class="field-error" id="login-error" style="display:none"></div>' +
          '<div class="form-actions"><button class="btn btn-primary" style="width:100%;justify-content:center" ' +
            'type="submit" id="login-btn">' + esc(t('auth.signIn')) + '</button></div>' +
        '</form>' +
        '<div style="text-align:center;margin-top:10px">' +
          '<a href="#" id="login-forgot" style="font-size:13px;color:var(--brand-red,#E60012)">' +
            esc(t('auth.forgot')) + '</a>' +
        '</div>' +
        '<div style="text-align:center;margin-top:14px">' +
          languagePicker('login-lang') +
        '</div>' +
      '</div></div>';
    document.getElementById('login-lang').onchange = function () { setLang(this.value, this); };
    document.getElementById('login-forgot').onclick = async function (e) {
      e.preventDefault();
      var errEl = document.getElementById('login-error');
      var email = document.getElementById('login-email').value.trim();
      if (!email) {
        errEl.textContent = t('auth.enterEmailFirst');
        errEl.style.display = 'block';
        return;
      }
      errEl.style.display = 'none';
      try {
        var redirectTo = window.location.origin + window.location.pathname;
        var r = await sb.auth.resetPasswordForEmail(email, { redirectTo: redirectTo });
        if (r.error) throw r.error;
        toast(t('auth.resetSent'), 'ok');
      } catch (err2) {
        errEl.textContent = t('auth.resetFailed');
        errEl.style.display = 'block';
      }
    };
    if (KEY_MISSING || CDN_MISSING) return; // config banner only; no auth possible
    document.getElementById('login-form').onsubmit = async function (e) {
      e.preventDefault();
      var errEl = document.getElementById('login-error');
      var btn = document.getElementById('login-btn');
      errEl.style.display = 'none'; btn.disabled = true; btn.textContent = t('auth.signingIn');
      try {
        var email = document.getElementById('login-email').value.trim();
        var password = document.getElementById('login-password').value;
        var res = await sb.auth.signInWithPassword({ email: email, password: password });
        if (res.error) throw res.error;
        await afterSignIn(res.data.user);
      } catch (err) {
        errEl.textContent = (err && err.message) ? translateRpcError(err.message) : t('auth.failed');
        errEl.style.display = 'block';
        btn.disabled = false; btn.textContent = t('auth.signIn');
      }
    };
    // If a session already exists (e.g. page reload), skip the form.
    sb.auth.getSession().then(function (r) {
      if (r.data && r.data.session && r.data.session.user && !state.profile) {
        afterSignIn(r.data.session.user).catch(function () {});
      }
    });
  }

  /* --------------------- set new password (recovery link) --------------------- */
  function viewSetPassword() {
    document.documentElement.lang = currentLocale();
    app.innerHTML =
      '<div class="login-wrap"><div class="card login-card">' +
        '<div class="login-logo"><img src="assets/longi-logo.svg" alt="LONGi"></div>' +
        '<div class="login-tagline">' + esc(t('auth.tagline')) + '</div>' +
        '<h1>' + esc(t('auth.recoveryTitle')) + '</h1>' +
        '<form id="pw-form">' +
          '<div class="field"><label>' + esc(t('auth.newPassword')) + '</label>' +
            '<input type="password" id="pw-new" required autocomplete="new-password" minlength="6"></div>' +
          '<div class="field"><label>' + esc(t('auth.confirmPassword')) + '</label>' +
            '<input type="password" id="pw-confirm" required autocomplete="new-password" minlength="6"></div>' +
          '<div class="field-error" id="pw-error" style="display:none"></div>' +
          '<div class="form-actions"><button class="btn btn-primary" style="width:100%;justify-content:center" ' +
            'type="submit" id="pw-btn">' + esc(t('auth.setPassword')) + '</button></div>' +
        '</form>' +
      '</div></div>';
    document.getElementById('pw-form').onsubmit = async function (e) {
      e.preventDefault();
      var errEl = document.getElementById('pw-error');
      var btn = document.getElementById('pw-btn');
      var p1 = document.getElementById('pw-new').value;
      var p2 = document.getElementById('pw-confirm').value;
      errEl.style.display = 'none';
      if (p1.length < 6) { errEl.textContent = t('auth.passwordTooShort'); errEl.style.display = 'block'; return; }
      if (p1 !== p2) { errEl.textContent = t('auth.passwordMismatch'); errEl.style.display = 'block'; return; }
      btn.disabled = true;
      try {
        var r = await sb.auth.updateUser({ password: p1 });
        if (r.error) throw r.error;
        // Drop the recovery token from the URL, then return to sign-in.
        try { window.history.replaceState(null, '', window.location.pathname + window.location.search); } catch (e2) {}
        await sb.auth.signOut();
        state.user = null; state.profile = null; state.nameCache = {};
        applyLanguage('en');
        viewLogin();
        toast(t('auth.passwordUpdated'), 'ok');
      } catch (err) {
        errEl.textContent = (err && err.message) ? translateRpcError(err.message) : t('auth.failed');
        errEl.style.display = 'block';
        btn.disabled = false;
      }
    };
  }

  /** Shared post-sign-in: profile load + is_active gate. */
  async function afterSignIn(authUser, opts) {
    var pr = await sb.from('profiles').select('*').eq('id', authUser.id).single();
    if (pr.error || !pr.data) {
      await sb.auth.signOut();
      throw new Error(t('auth.noProfile'));
    }
    if (!pr.data.is_active) {
      await sb.auth.signOut();
      throw new Error(t('auth.inactive'));
    }
    state.user = authUser;
    state.profile = pr.data;
    state.nameCache[pr.data.id] = pr.data.display_name || pr.data.email;
    applyLanguage(pr.data.language);
    await loadReferenceData();
    state.ready = true;
    /* v8 (#1): on boot (page refresh) restore the route the user was on
       instead of always forcing the dashboard — and render explicitly,
       because navigating to the hash already in the URL fires no
       hashchange and used to leave a white page. */
    if (opts && opts.fromBoot) {
      var h = window.location.hash || '';
      if (!h || h === '#/login') { go('#/dashboard'); return; }
      render(); return;
    }
    var destination = state.ticketDetailAfterLogin || '#/dashboard';
    state.ticketDetailAfterLogin = null;
    go(destination);
  }

  /* ----------------------------- dashboard ------------------------------ */
  var STATUS_COLORS = { open: '#6b7280', assigned: '#2b4acb', in_progress: '#0369a1',
                        pending: '#b45309', pending_customer: '#7e22ce',
                        resolved: '#1a7f4b', closed: '#9ca3af' };
  var PRI_COLORS = { low: '#9ca3af', medium: '#2b4acb', high: '#b45309', urgent: '#E60012' };

  /** donutSvg(segments) — inline SVG pie; segments: [{label, value, color}]. */
  function donutSvg(segments) {
    var total = segments.reduce(function (a, s) { return a + s.value; }, 0);
    var shown = total || 1;
    var r = 58, c = 2 * Math.PI * r, off = 0;
    var circles = segments.map(function (s) {
      var len = s.value / shown * c;
      var el = '<circle cx="75" cy="75" r="' + r + '" fill="none" stroke="' + s.color +
        '" stroke-width="24" stroke-dasharray="' + len.toFixed(2) + ' ' + (c - len).toFixed(2) +
        '" stroke-dashoffset="' + (-off).toFixed(2) + '" transform="rotate(-90 75 75)"/>';
      off += len;
      return el;
    }).join('');
    return '<svg class="donut-svg" width="150" height="150" viewBox="0 0 150 150">' + circles +
      '<text x="75" y="82" text-anchor="middle" font-size="22" font-weight="800" fill="#1f2430">' +
      total + '</text></svg>';
  }

  function donutCard(title, segments) {
    var legend = segments.map(function (s) {
      return '<div class="li"><span class="sw" style="background:' + s.color + '"></span>' +
        esc(s.label) + '<span class="n">' + s.value + '</span></div>';
    }).join('');
    return '<div class="card"><h2>' + esc(title) + '</h2><div class="donut-wrap">' +
      donutSvg(segments) + '<div class="donut-legend">' + legend + '</div></div></div>';
  }

  /** siteAvailability(siteId, tickets, days) → % of tickets closed within
   *  sla_resolve_at over the last `days` days; null when none closed. */
  function siteAvailability(siteId, tickets, days) {
    var cutoff = Date.now() - days * 86400000;
    var closed = tickets.filter(function (x) {
      return x.site_id === siteId && x.closed_at &&
             new Date(x.closed_at).getTime() >= cutoff;
    });
    if (!closed.length) return null;
    var okN = closed.filter(function (x) {
      return x.sla_resolve_at &&
             new Date(x.closed_at).getTime() <= new Date(x.sla_resolve_at).getTime();
    }).length;
    return Math.round(100 * okN / closed.length);
  }

  /** ticketAtRisk(x) → any SLA clock warning or breached (open tickets). */
  function ticketAtRisk(x) {
    var c = L.ticketSla(x);
    return ['response', 'onsite', 'resolution'].some(function (k) {
      return c[k].state === 'warning' || c[k].state === 'breached';
    });
  }

  async function viewDashboard(view) {
    if (new URLSearchParams(window.location.hash.split('?')[1] || '').get('view') === 'standard') {
      await viewDashboardStandard(view);
      return;
    }
    var tickets = [];
    var pageSize = 500;
    for (var offset = 0; ; offset += pageSize) {
      var result = await baseTicketQuery().order('id').range(offset, offset + pageSize - 1);
      if (result.error) throw result.error;
      var rows = result.data || [];
      tickets.push(...rows);
      if (rows.length < pageSize) break;
    }
    await runEscalationJob(tickets);
    await resolveNames(collectIds(tickets));
    var now = Date.now();
    var cutoff = now - 30 * 86400000;
    var active = tickets.filter(function (ticket) { return !L.TERMINAL_STATUSES.includes(ticket.status); });
    var closed = tickets.filter(function (ticket) { return Date.parse(ticket.closed_at) >= cutoff; });
    var age = function (ticket) { return Math.max(0, now - Date.parse(ticket.created_at)); };
    var clocks = [
      { label: t('ui.prima.risposta'), due: 'sla_response_at', actual: L.responseStoppedAt },
      { label: t('ui.arrivo.in.sito'), due: 'sla_onsite_at', actual: function (ticket) { return ticket.visited_at; } },
      { label: t('detail.sla.resolution'), due: 'sla_resolve_at', actual: function (ticket) { return ticket.resolved_at || ticket.closed_at; } }
    ];
    var overdue = active.filter(function (ticket) { return L.isSlaBreached(ticket, now); });
    var unassigned = active.filter(function (ticket) { return !ticket.assigned_to; });
    var closeHours = closed.map(function (ticket) {
      return (Date.parse(ticket.closed_at) - Date.parse(ticket.created_at)) / 3600000;
    }).filter(function (hours) { return Number.isFinite(hours) && hours >= 0; }).sort(function (a, b) { return a - b; });
    var middle = Math.floor(closeHours.length / 2);
    var median = closeHours.length % 2 ? closeHours[middle] :
      closeHours.length ? (closeHours[middle - 1] + closeHours[middle]) / 2 : null;
    var format = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 });
    var dayName = new Intl.DateTimeFormat('it-IT', { weekday: 'short', day: 'numeric' });
    var trend = [];
    for (var offsetDays = 6; offsetDays >= 0; offsetDays--) {
      var day = new Date(now);
      day.setHours(0, 0, 0, 0);
      day.setDate(day.getDate() - offsetDays);
      var nextDay = new Date(day);
      nextDay.setDate(nextDay.getDate() + 1);
      var counts = { label: dayName.format(day), opened: 0, closed: 0 };
      tickets.forEach(function (ticket) {
        var created = Date.parse(ticket.created_at), completed = Date.parse(ticket.closed_at);
        if (created >= day.getTime() && created < nextDay.getTime()) counts.opened++;
        if (completed >= day.getTime() && completed < nextDay.getTime()) counts.closed++;
      });
      trend.push(counts);
    }
    var peak = Math.max(1, ...trend.map(function (day) { return Math.max(day.opened, day.closed); }));
    var trackerCounts = new Map();
    active.forEach(function (ticket) {
      var key = ticket.tracker || 'support';
      trackerCounts.set(key, (trackerCounts.get(key) || 0) + 1);
    });
    function soonestDeadline(ticket) {
      return Math.min(Infinity, ...clocks.filter(function (clock) {
        return !clock.actual(ticket);
      }).map(function (clock) {
        var time = Date.parse(ticket[clock.due]);
        return Number.isFinite(time) ? time : Infinity;
      }));
    }
    var team = new Map();
    active.forEach(function (ticket) {
      if (!ticket.assigned_to) return;
      var load = team.get(ticket.assigned_to) || { open: 0, ltsa: 0, late: 0 };
      load.open++;
      if (ticket.is_ltsa) load.ltsa++;
      if (L.isSlaBreached(ticket, now)) load.late++;
      team.set(ticket.assigned_to, load);
    });
    var queue = active.filter(function (ticket) {
      return !ticket.assigned_to || soonestDeadline(ticket) <= now + 2 * 3600000;
    }).sort(function (a, b) {
      return soonestDeadline(a) - soonestDeadline(b) || age(b) - age(a);
    });
    function metric(label, number, note, tone) {
      return '<div class="massimo-metric ' + (tone || '') + '"><span>' + esc(label) + '</span><strong>' +
        esc(String(number)) + '</strong><small>' + esc(note) + '</small></div>';
    }
    function ticketLink(ticket) {
      return '<a href="#/ticket/' + encodeURIComponent(ticket.id) + '">' +
        esc(L.formatTicketNo(ticket.ticket_no) + ' · ' + ticket.title) + '</a>';
    }

    view.innerHTML = '<div class="massimo-dashboard">' +
      ('<div class="page-head projects-header"><h1>' + esc(t('ui.dashboard.operativa')) + '</h1>') +
        ('<div class="projects-header__actions"><a class="btn" href="#/dashboard?view=standard">' + esc(t('ui.vista.standard')) + '</a>') +
        (L.can('ticket.create', state.profile.role) ? '<a class="btn btn-primary" href="#/new">' +
          esc(t('nav.newTicket')) + '</a>' : '') + '</div></div>' +
      '<div class="massimo-metrics">' +
        metric(t('ui.ticket.aperti'), active.length, active.filter(function (ticket) { return ticket.is_ltsa; }).length + ' LTSA') +
        metric(t('ui.non.assegnati'), unassigned.length, t('ui.ticket.aperti'), 'tone-amber') +
        metric(t('ui.oltre.sla'), overdue.length, t('ui.ticket.ancora.aperti'), 'tone-red') +
        metric(t('ui.chiusura.mediana'), median === null ? '—' : format.format(median) + ' h', closed.length + ' ' + t('ui.chiusi.in.30.giorni'), 'tone-blue') +
      '</div>' +
      ('<div class="massimo-panels"><section class="card"><h2>' + esc(t('ui.da.presidiare.adesso')) + '</h2>') +
        (queue.length ? '<ul class="massimo-queue">' + queue.slice(0, 8).map(function (ticket) {
          var due = soonestDeadline(ticket);
          return '<li><div>' + ticketLink(ticket) + '<small>' + esc(siteLabel(ticket.site_id) + ' · ' +
            (ticket.assigned_to ? displayName(ticket.assigned_to) : t('ui.non.assegnato'))) + '</small></div>' +
            (due <= now ? badge('sla-breached', t('ui.sla.scaduto')) : due <= now + 2 * 3600000
              ? badge('sla-warning', t('ui.sla.entro.2.h')) : '') + '</li>';
        }).join('') + '</ul>' : ('<p class="muted">' + esc(t('ui.nessun.ticket.da.presidiare')) + '</p>')) +
        (queue.length > 8 ? ('<p class="muted">' + esc(t('ui.primi.8.di')) + ' ') + queue.length + (' ' + esc(t('ui.ticket')) + '</p>') : '') + '</section>' +
      ('<section class="card"><h2>' + esc(t('ui.sla.separati.ultimi.30.giorni')) + '</h2><div class="massimo-sla">') +
        clocks.map(function (clock) {
          var measured = tickets.filter(function (ticket) {
            var completed = Date.parse(clock.actual(ticket));
            return completed >= cutoff && completed <= now && Number.isFinite(Date.parse(ticket[clock.due]));
          });
          var onTime = measured.filter(function (ticket) {
            return Date.parse(clock.actual(ticket)) <= Date.parse(ticket[clock.due]);
          }).length;
          var lateOpen = active.filter(function (ticket) {
            return !clock.actual(ticket) && Date.parse(ticket[clock.due]) < now;
          }).length;
          return '<div><span>' + esc(clock.label) + '</span><strong>' + (measured.length
            ? Math.round(onTime * 100 / measured.length) + '%' : '—') + '</strong><small>' +
            (measured.length ? onTime + ' / ' + measured.length + ' ' + t('ui.entro.sla') : t('ui.nessuna.misurazione')) +
            ' · ' + lateOpen + (' ' + esc(t('ui.scaduti.aperti')) + '</small></div>');
        }).join('') + '</div></section></div>' +
      ('<div class="massimo-panels"><section class="card"><h2>' + esc(t('ui.creati.e.chiusi.ultimi.7.giorni')) + '</h2>') +
        ('<div class="massimo-trend-legend"><span>' + esc(t('ui.creati')) + '</span><span>' + esc(t('ui.chiusi')) + '</span></div>') +
        '<div class="massimo-trend">' + trend.map(function (day) {
          return '<div><div class="massimo-bars">' +
            '<span class="massimo-opened" style="--pct:' + Math.round(day.opened * 100 / peak) + '%" title="' + day.opened + ' creati">' + day.opened + '</span>' +
            '<span class="massimo-closed" style="--pct:' + Math.round(day.closed * 100 / peak) + '%" title="' + day.closed + ' chiusi">' + day.closed + '</span>' +
            '</div><small>' + esc(day.label) + '</small></div>';
        }).join('') + '</div></section>' +
      ('<section class="card"><h2>' + esc(t('ui.backlog.per.tracker')) + '</h2>') +
        (trackerCounts.size ? '<ul class="massimo-tracker-list">' +
          [...trackerCounts].sort(function (a, b) { return b[1] - a[1]; }).map(function (row) {
            return '<li><span>' + esc(trackerName(row[0])) + '</span><strong>' + row[1] +
              '</strong><progress value="' + row[1] + '" max="' + active.length + '"></progress></li>';
          }).join('') + '</ul>' : ('<p class="muted">' + esc(t('ui.nessun.ticket.aperto')) + '</p>')) + '</section></div>' +
      ('<section class="card"><div class="page-head projects-header"><h2>' + esc(t('ui.carico.del.team')) + '</h2>') +
        (L.can('plan.view', state.profile.role) ? ('<a class="btn btn-sm" href="#/planning">' + esc(t('ui.apri.planning')) + '</a>') : '') + '</div>' +
        (team.size ? ('<div style="overflow-x:auto"><table class="tbl"><thead><tr><th>' + esc(t('ui.tecnico')) + '</th>') +
          ('<th>' + esc(t('ui.aperti.assegnati')) + '</th><th>LTSA</th><th>' + esc(t('ui.oltre.sla')) + '</th></tr></thead><tbody>') +
          [...team].sort(function (a, b) { return b[1].open - a[1].open; }).map(function (row) {
            var load = row[1];
            return '<tr><td>' + esc(displayName(row[0])) + '</td><td>' + load.open +
              '</td><td>' + load.ltsa + '</td><td>' + load.late + '</td></tr>';
          }).join('') + '</tbody></table></div>' : ('<p class="muted">' + esc(t('ui.nessun.ticket.assegnato')) + '</p>')) +
        '</section></div>';
  }

  async function viewDashboardStandard(view) {
    var tickets = await fetchTickets({});
    /* v7.13: active user count for the KPI row (head count only). */
    try {
      var uc = await sb.from('profiles').select('id', { count: 'exact', head: true }).eq('is_active', true);
      if (!uc.error && uc.count != null) state._activeUserCount = uc.count;
    } catch (e) {}
    await runEscalationJob(tickets);
    await resolveNames(collectIds(tickets));
    var me = state.profile.id;
    var nowMs = Date.now(), d30 = nowMs - 30 * 86400000;
    var open = tickets.filter(function (x) { return L.TERMINAL_STATUSES.indexOf(x.status) === -1; });
    var unassigned = open.filter(function (x) { return !x.assigned_to; });
    var breached = open.filter(function (x) { return L.isSlaBreached(x); });
    var mine = open.filter(function (x) { return x.assigned_to === me || x.created_by === me; });
    var contractOpen = open.filter(function (x) { return x.is_ltsa; });
    var closed30 = tickets.filter(function (x) {
      return x.closed_at && new Date(x.closed_at).getTime() >= d30;
    });
    var responded30 = tickets.filter(function (x) {
      var stopped = L.responseStoppedAt(x);
      return stopped && x.created_at && new Date(stopped).getTime() >= d30;
    });
    var avgRespHrs = null;
    if (responded30.length) {
      var sum = responded30.reduce(function (a, x) {
        return a + (new Date(L.responseStoppedAt(x)).getTime() - new Date(x.first_notified_at || x.created_at).getTime());
      }, 0);
      avgRespHrs = sum / responded30.length / 3600000;
    }
    var compliant = closed30.filter(function (x) {
      return x.sla_resolve_at &&
             new Date(x.closed_at).getTime() <= new Date(x.sla_resolve_at).getTime();
    });
    var slaPct = closed30.length ? Math.round(100 * compliant.length / closed30.length) : null;

    function counter(label, n, danger, hash, filter) {
      return '<div class="card counter kpi' + (danger ? ' danger' : '') + ' clickable" data-nav="' + hash + '"' +
        (filter ? ' data-list-filter="' + esc(JSON.stringify(filter)) + '"' : '') + '>' +
        '<div class="kpi-accent"></div>' +
        '<div class="num">' + esc(String(n)) + '</div><div class="lbl">' + esc(label) + '</div></div>';
    }

  /** gaugeCard(label, pct, danger, hash) — radial SLA gauge (presentational;
   *  same data-nav click behavior as counter). */
  function gaugeCard(label, pct, danger, hash) {
    var r = 48, c = 2 * Math.PI * r;
    var p = pct == null ? 0 : Math.max(0, Math.min(100, pct));
    var off = c * (1 - p / 100);
    var col = danger ? '#E60012' : '#1a7f4b';
    var ring = '<svg class="gauge-svg" width="120" height="120" viewBox="0 0 120 120">' +
      '<circle cx="60" cy="60" r="' + r + '" fill="none" stroke="#edf0f4" stroke-width="12"/>' +
      '<circle class="gauge-ring" cx="60" cy="60" r="' + r + '" fill="none" stroke="' + col +
      '" stroke-width="12" stroke-linecap="round" stroke-dasharray="' + c.toFixed(1) +
      '" stroke-dashoffset="' + off.toFixed(1) + '" transform="rotate(-90 60 60)"/>' +
      '<text x="60" y="68" text-anchor="middle" font-size="20" font-weight="800" fill="#1f2430">' +
      (pct == null ? '—' : pct + '%') + '</text></svg>';
    return '<div class="card counter kpi gauge-card' + (danger ? ' danger' : '') + ' clickable" data-nav="' + hash + '">' +
      '<div class="kpi-accent"></div>' + ring +
      '<div class="lbl">' + esc(label) + '</div></div>';
  }

    /* Donut data */
    var byStatus = L.STATUSES.map(function (s) {
      return { label: t('status.' + s), value: tickets.filter(function (x) { return x.status === s; }).length,
               color: STATUS_COLORS[s] || '#6b7280' };
    });
    var byPri = L.PRIORITIES.map(function (p) {
      return { label: t('priority.' + p), value: tickets.filter(function (x) { return x.priority === p; }).length,
               color: PRI_COLORS[p] || '#6b7280' };
    });

    /* Contract KPIs */
    var contracts = Object.keys(state.contracts || {}).map(function (k) { return state.contracts[k]; });
    var activeContracts = contracts.filter(function (c) { return L.isContractActive(c); });
    var contractBreached = contractOpen.filter(function (x) { return L.isSlaBreached(x); });
    var contractRows = activeContracts.map(function (c) {
      var site = state.sites.find(function (s) { return s.id === c.site_id; });
      var actual = siteAvailability(c.site_id, tickets, 90);
      var atRisk = open.filter(function (x) {
        return x.is_ltsa && x.site_id === c.site_id && ticketAtRisk(x);
      }).length;
      var hours = [c.response_hours, c.onsite_enabled ? c.onsite_hours : '—', c.resolve_hours]
        .map(function (h) { return h == null ? '—' : h + 'h'; }).join(' / ');
      return '<tr><td><b>' + esc(site ? site.code : '—') + '</b><br><span class="muted">' +
        esc(site ? site.name : '') + '</span></td>' +
        '<td>' + esc(c.availability_pct == null ? '—' : c.availability_pct + '%') + '</td>' +
        '<td>' + esc(actual == null ? '—' : actual + '%') + '</td>' +
        '<td class="muted">' + esc(c.coverage || '—') + '</td>' +
        '<td class="muted">' + esc(hours) + '</td>' +
        '<td>' + (atRisk > 0 ? badge('sla-breached', String(atRisk)) : esc(String(atRisk))) + '</td></tr>';
    }).join('');

    /* Team workload */
    var er = await sb.from('profiles').select('id,display_name,email')
      .in('role', ['engineer', 'tech_manager']).eq('is_active', true).order('display_name');
    var engineers = er.error ? [] : (er.data || []);
    var wl = engineers.map(function (e) {
      var assigned = open.filter(function (x) { return x.assigned_to === e.id; });
      return { eng: e,
               open: assigned.length,
               contract: assigned.filter(function (x) { return x.is_ltsa; }).length,
               breached: assigned.filter(function (x) { return L.isSlaBreached(x); }).length };
    });
    var maxOpen = Math.max.apply(null, wl.map(function (w) { return w.open; }).concat([1]));
    var wlRows = wl.map(function (w) {
      var pct = Math.round(100 * w.open / maxOpen);
      return '<tr><td><b>' + esc(w.eng.display_name || w.eng.email) + '</b></td>' +
        '<td><div style="display:flex;align-items:center;gap:8px"><div class="loadbar"><div style="width:' +
        pct + '%"></div></div><b>' + w.open + '</b></div></td>' +
        '<td>' + (w.contract ? badge('contract', String(w.contract)) : '<span class="muted">0</span>') + '</td>' +
        '<td>' + (w.breached ? badge('sla-breached', String(w.breached)) : '<span class="muted">0</span>') + '</td></tr>';
    }).join('');

    /* v3 U2: needs-attention queue — breached first, then unassigned, top 10 */
    var breachedIds = {};
    breached.forEach(function (x) { breachedIds[x.id] = true; });
    var attn = breached.concat(unassigned.filter(function (x) {
      return !breachedIds[x.id];
    })).slice(0, 10);
    /* v7.13: SLA risk list — warning-state clocks, worst first, top 10. */
    var slaRiskRows = open.filter(function (x) {
      var sla = L.ticketSla(x);
      return ['response', 'onsite', 'resolution'].some(function (k) { return sla[k].state === 'warning'; });
    }).slice(0, 10).map(function (x) {
      var ageD = Math.max(0, Math.floor((nowMs - new Date(x.created_at).getTime()) / 86400000));
      var sla = L.ticketSla(x);
      var worst = ['response', 'onsite', 'resolution'].filter(function (k) {
        return sla[k].state === 'warning';
      }).map(function (k) { return t('detail.sla.' + k); }).join(' · ');
      return '<div class="attn-row" data-nav="#/ticket/' + x.id + '">' +
        '<span class="tnum">' + esc(L.formatTicketNo(x.ticket_no)) + '</span>' +
        '<span class="ttl">' + esc(x.title) + '</span>' +
        '<span class="meta">' + esc(siteShort(x.site_id)) + ' · ' + esc(worst) + ' · ' + ageD + 'd</span>' +
        badge('sla-warning', t('detail.sla.warning')) +
      '</div>';
    }).join('');

    /* v7.12: this month's planned-maintenance tickets (tracker=maintenance). */
    function maintThisMonth(allTickets) {
      var y = new Date().getFullYear(), m = new Date().getMonth();
      var mth = allTickets.filter(function (x) {
        if (x.tracker !== 'maintenance' || !x.planned_date) return false;
        var d = new Date(x.planned_date);
        return d.getFullYear() === y && d.getMonth() === m;
      });
      var done = mth.filter(function (x) { return L.TERMINAL_STATUSES.indexOf(x.status) !== -1; }).length;
      return { done: done, total: mth.length };
    }

    var attnRows = attn.map(function (x) {
      var ageD = Math.max(0, Math.floor((nowMs - new Date(x.created_at).getTime()) / 86400000));
      var sla = L.ticketSla(x);
      var st = ['response', 'onsite', 'resolution'].map(function (k) { return sla[k].state; });
      var bCls = st.indexOf('breached') !== -1 ? 'sla-breached' :
                 st.indexOf('warning') !== -1 ? 'sla-warning' : 'sla-ok';
      var bLbl = bCls === 'sla-breached' ? t('detail.sla.breached') :
                 bCls === 'sla-warning' ? t('detail.sla.warning') : t('detail.sla.ok');
      return '<div class="attn-row" data-nav="#/ticket/' + x.id + '">' +
        '<span class="tnum">' + esc(L.formatTicketNo(x.ticket_no)) + '</span>' +
        '<span class="ttl">' + esc(x.title) + '</span>' +
        '<span class="meta">' + esc(siteShort(x.site_id)) + ' · ' + ageD + 'd</span>' +
        badge(bCls, bLbl) +
        (!x.assigned_to ? ' <span class="pill-unassigned">' + esc(t('list.unassigned')) + '</span>' : '') +
      '</div>';
    }).join('');

    var html =
      '<div class="page-head"><div><h1>' + esc(t('dash.title')) + '</h1>' +
      '<p class="page-sub">' + esc(t('dash.welcome')) + ', ' + esc(state.profile.display_name || '') +
      ' — ' + esc(t('dash.hint.' + state.profile.role)) + ('</p></div><a class="btn" href="#/dashboard">' + esc(t('ui.dashboard.operativa')) + '</a></div>') +
      '<div class="grid-4">' +
        counter(t('dash.openTickets'), open.length, false, '#/tickets') +
        counter(t('dash.contractOpen'), contractOpen.length, contractOpen.length > 0, '#/tickets', { contractOnly: true }) +
        counter(t('dash.unassigned'), unassigned.length, unassigned.length > 0, '#/tickets', { unassignedOnly: true }) +
        /* v3 F8: breached-SLA counter navigates to the SLA alerts view (staff only). */
        counter(t('dash.breachedSla'), breached.length, breached.length > 0,
                ['admin', 'dispatcher', 'pm'].indexOf(state.profile.role) !== -1 ? '#/sla-alerts' : '#/tickets') +
      '</div>' +
      '<div class="grid-4" style="margin-top:16px">' +
        counter(t('dash.myTickets'), mine.length, false, '#/tickets') +
        counter(t('dash.avgResponse'), avgRespHrs == null ? '—' : avgRespHrs.toFixed(1) + 'h', false, '#/tickets') +
        counter(t('dash.closed30'), closed30.length, false, '#/tickets') +
        gaugeCard(t('dash.slaCompliance'), slaPct, slaPct != null && slaPct < 90, '#/tickets') +
      '</div>' +
      /* v7.13: TechCRM-style master data KPIs + SLA risk list. */
      '<div class="grid-4" style="margin-top:16px">' +
        counter(t('dash.activeProjects'),
                state.sites.filter(function (s) { return !s.is_inbox && (s.status || 'active') === 'active'; }).length,
                false, '#/sites') +
        counter(t('dash.activeUsers'), state._activeUserCount || '—', false, '#/users') +
        counter(t('dash.plannedMaint'),
                state.v7 ? maintThisMonth(tickets).done + '/' + maintThisMonth(tickets).total : '—',
                false, '#/tickets') +
        counter(t('dash.slaRisk'),
                open.filter(function (x) { return L.ticketSla(x).response.state === 'warning' ||
                  L.ticketSla(x).onsite.state === 'warning' || L.ticketSla(x).resolution.state === 'warning'; }).length,
                false, '#/tickets') +
      '</div>' +
      '<div class="card" style="margin-top:16px"><h2 class="section-title">' +
        esc(t('dash.slaRiskList')) + '</h2>' +
        (slaRiskRows || '<div class="empty">' + esc(t('dash.risk.none')) + '</div>') +
      '</div>' +
      '<div class="card" style="margin-top:16px"><h2 class="section-title">' +
        esc(t('dash.needsAttention')) + '</h2>' +
        (attnRows || '<div class="empty">' + esc(t('dash.attention.none')) + '</div>') +
      '</div>' +
      '<div class="grid-2" style="margin-top:16px">' +
        donutCard(t('dash.byStatus'), byStatus) +
        donutCard(t('dash.byPriority'), byPri) +
      '</div>' +
      '<div class="card kpi-rail" style="margin-top:16px"><h2>' + esc(t('dash.contractKpi')) + '</h2>' +
        '<div class="grid-4">' +
          counter(t('dash.contractSites'), activeContracts.length, false, '#/sites') +
          counter(t('dash.contractOpenTickets'), contractOpen.length, contractOpen.length > 0, '#/tickets', { contractOnly: true }) +
          counter(t('dash.contractBreached'), contractBreached.length, contractBreached.length > 0, '#/tickets') +
          '<div></div>' +
        '</div>' +
        (activeContracts.length
          ? '<h2 style="margin-top:18px">' + esc(t('dash.contractTable')) + '</h2>' +
            '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
            '<th>' + esc(t('list.columns.site')) + '</th>' +
            '<th>' + esc(t('dash.col.contractAvail')) + '</th>' +
            '<th>' + esc(t('dash.col.actualAvail')) + '</th>' +
            '<th>' + esc(t('dash.col.coverage')) + '</th>' +
            '<th>' + esc(t('dash.col.hours')) + '</th>' +
            '<th>' + esc(t('dash.col.atRisk')) + '</th>' +
            '</tr></thead><tbody>' + contractRows + '</tbody></table></div>'
          : '<div class="empty">' + esc(t('dash.noContracts')) + '</div>') +
      '</div>' +
      '<div class="card" style="margin-top:16px"><h2>' + esc(t('dash.workload')) + '</h2>' +
        (wl.length
          ? '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
            '<th>' + esc(t('plan.engineer')) + '</th>' +
            '<th>' + esc(t('dash.col.open')) + '</th>' +
            '<th>' + esc(t('dash.col.contract')) + '</th>' +
            '<th>' + esc(t('dash.col.breached')) + '</th>' +
            '</tr></thead><tbody>' + wlRows + '</tbody></table></div>'
          : '<div class="empty">—</div>') +
      '</div>' +
      '<div class="card" style="margin-top:16px"><h2>' + esc(t('dash.recent')) + '</h2>' +
        ticketTable(tickets.slice(0, 8)) +
      '</div>';
    view.innerHTML = html;
    bindTableNav(view);
  }

  /* v3 F8: SLA alerts — breached clocks + clocks with <2h left, sorted by
     urgency. Dashboard-linked only (no nav item); dispatcher/admin/pm. */
  async function viewSlaAlerts(view) {
    var tickets = await fetchTickets({});
    await runEscalationJob(tickets);
    await resolveNames(collectIds(tickets));
    var breached = [], warning = [];
    tickets.forEach(function (x) {
      var lvl = L.slaAlertLevel(x);
      if (lvl === 'breached') breached.push(x);
      else if (lvl === 'warning') warning.push(x);
    });
    /* urgency: smallest remaining time first (most overdue → negative). */
    function worstRemaining(x) {
      var sla = L.ticketSla(x);
      var m = null;
      ['response', 'onsite', 'resolution'].forEach(function (k) {
        if (sla[k].remainingMs != null) m = m == null ? sla[k].remainingMs : Math.min(m, sla[k].remainingMs);
      });
      return m == null ? Infinity : m;
    }
    breached.sort(function (a, b) { return worstRemaining(a) - worstRemaining(b); });
    warning.sort(function (a, b) { return worstRemaining(a) - worstRemaining(b); });

    view.innerHTML =
      '<div class="page-head"><h1>' + esc(t('sla.title')) + '</h1></div>' +
      '<div class="card"><h2 class="section-title">' + esc(t('sla.breached')) + ' (' + breached.length + ')</h2>' +
        (breached.length ? ticketTable(breached)
                         : '<div class="empty">' + esc(t('sla.none')) + '</div>') + '</div>' +
      '<div class="card" style="margin-top:16px"><h2 class="section-title">' +
        esc(t('sla.warning2h')) + ' (' + warning.length + ')</h2>' +
        (warning.length ? ticketTable(warning)
                        : '<div class="empty">' + esc(t('sla.none')) + '</div>') + '</div>';
    bindTableNav(view);
  }

  function collectIds(tickets) {
    var ids = [];
    tickets.forEach(function (x) {
      [x.created_by, x.assigned_to].forEach(function (id) {
        if (id && ids.indexOf(id) === -1) ids.push(id);
      });
    });
    return ids;
  }

  /* ---------------------------- ticket table ---------------------------- */
  function badge(cls, text) { return '<span class="badge ' + cls + '">' + esc(text) + '</span>'; }
  function statusBadge(s, workflow) { return badge('status-' + s, ticketStatusName(s, workflow)); }
  function priBadge(p) { return badge('pri-' + p, t('priority.' + p)); }

  /* v3 F3: tags — comma-separated input -> string array; pills renderer. */
  function parseTags(s) {
    var seen = {};
    return String(s || '').split(',').map(function (x) { return x.trim(); })
      .filter(function (x) { return x && !seen[x] && (seen[x] = true); }).slice(0, 20);
  }
  function tagPills(tags) {
    tags = tags || [];
    if (!tags.length) return '';
    return '<span class="tag-pills">' + tags.map(function (x) {
      return '<span class="tag-pill">' + esc(x) + '</span>';
    }).join('') + '</span>';
  }

  /* v3 D7: single row HTML — "Load more" appends rows built by this. */
  function ticketHeading(ticket, project) {
    var description = (ticket.title || '').trim();
    var title = description.toLowerCase();
    return [project && project.name, ticket.serial_number].filter(function (part) {
      return part && !title.includes(part.toLowerCase());
    }).concat(description || []).join(' · ');
  }

  function ticketRowHtml(x, showSlaClocks) {
      var sla = L.ticketSla(x);
      var states = ['response', 'onsite', 'resolution'].map(function (k) { return sla[k].state; });
      /* v3 U4: worst-clock badge — breached > warning > ok */
      var bCls = states.indexOf('breached') !== -1 ? 'sla-breached' :
                 states.indexOf('warning') !== -1 ? 'sla-warning' : 'sla-ok';
      var bLbl = bCls === 'sla-breached' ? t('detail.sla.breached') :
                 bCls === 'sla-warning' ? t('detail.sla.warning') : t('detail.sla.ok');
      var slaDetails = showSlaClocks ? ['response', 'onsite', 'resolution'].map(function (clock) {
        var clockState = sla[clock].state;
        var label = sla[clock].remainingMs === null ? '—' :
          t('detail.sla.' + (clockState === 'ok' ? 'ok' : clockState));
        return '<div>' + esc(t('detail.sla.' + clock)) + ' · ' + badge('sla-' + clockState, label) + '</div>';
      }).join('') : badge(bCls, bLbl);
      /* v3 U3: unassigned open rows glow orange so stalled tickets can't be missed */
      var isOpen = L.TERMINAL_STATUSES.indexOf(x.status) === -1;
      var unassignedOpen = isOpen && !x.assigned_to;
      return '<tr class="clickable' + (x.is_ltsa ? ' is-ltsa' : '') +
        (unassignedOpen ? ' unassigned-open' : '') + (x.communication ? ' ticket-needs-update' : '') + '" data-id="' + x.id + '">' +
        '<td class="tnum ticket-row-number"><a href="#/ticket/' + x.id + '">' +
          esc(L.formatTicketNo(x.ticket_no)) + '</a></td>' +
        (state.v7 ? '<td class="ticket-row-tracker">' + trackerBadge(x.tracker) + '</td>' : '') +
        '<td class="ticket-row-title"><span class="ticket-communication-title">' + esc(ticketHeading(x, state.sites.find(function (site) { return site.id === x.site_id; }))) + '</span>' +
        (state.v26 ? '<div data-row-communication>' + communicationBadge(x.communication) + '</div>' : '') + '</td>' +
        '<td class="ticket-row-status">' + (x.status === 'open' ? badge('status-open', t('ui.statusNew')) : statusBadge(x.status, x.workflow_key)) + '</td>' +
        '<td class="ticket-row-priority">' + priBadge(x.priority) + '</td>' +
        '<td class="muted ticket-row-project">' + esc(siteShort(x.site_id)) + '</td>' +
        '<td class="ticket-row-assignee">' + (x.assigned_to ? esc(displayName(x.assigned_to))
                                : '<span class="pill-unassigned">' + esc(t('list.unassigned')) + '</span>') +
          /* v6.1: routed support group badge */
          (state.v61 && x.assigned_group_id
            ? ' <span class="badge status-assigned">' + esc(groupName(x.assigned_group_id)) + '</span>' : '') +
        '</td>' +
        '<td class="ticket-row-sla">' + slaDetails +
             (x.escalated ? ' ' + badge('escalated', t('detail.escalated')) : '') + '</td>' +
        '<td class="muted ticket-row-updated">' + esc(fmtDate(x.updated_at)) + '</td>' +
      '</tr>';
  }

  /** v7.7: tracker badge (color-coded). v8: registry-driven label/color. */
  function trackerBadge(tracker) {
    var tr = trackerByKey(tracker) || trackerByKey('support');
    return '<span class="badge" style="background:' + tr.color + '22;color:' + tr.color +
      ';border:1px solid ' + tr.color + '55">' + esc(trackerName(tr.key)) + '</span>';
  }

  /* v9.1 (#5, R4): sortable columns — server-side order via fetchTickets.
     Priority sorts alphabetically server-side (high/low/medium/urgent). */
  var SORTABLE_COLS = { ticket_no: 'list.columns.ticket', title: 'list.columns.title',
    status: 'common.status', priority: 'common.priority', updated_at: 'common.updatedAt' };
  function sortTh(key, sort) {
    var arrow = sort && sort.key === key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '';
    return '<th class="sortable" data-sort="' + key + '" style="cursor:pointer;white-space:nowrap">' +
      esc(t(SORTABLE_COLS[key])) + arrow + '</th>';
  }
  function ticketTable(tickets, sort, compact, showSlaClocks) {
    if (!tickets.length) return '<div class="empty">' + esc(t('list.noResults')) + '</div>';
    var rows = tickets.map(function (ticket) { return ticketRowHtml(ticket, showSlaClocks); }).join('');
    return '<div class="ticket-table-wrap' + (compact ? ' ticket-table-compact' : '') +
      '"><table class="tbl" role="table"><thead><tr>' +
      sortTh('ticket_no', sort) +
      (state.v7 ? '<th>' + esc(t('tickets.tracker')) + '</th>' : '') +
      sortTh('title', sort) +
      sortTh('status', sort) +
      sortTh('priority', sort) +
      '<th>' + esc(t('list.columns.site')) + '</th>' +
      '<th>' + esc(t('list.columns.assignee')) + '</th>' +
      '<th>SLA</th>' +
      sortTh('updated_at', sort) +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function siteShort(siteId) {
    var s = state.sites.find(function (x) { return x.id === siteId; });
    return s ? s.code : '—';
  }

  function bindTableNav(view) {
    view.querySelectorAll('[data-nav]').forEach(function (el) {
      el.onclick = function () {
        /* v9.1 (#1, R4): dashboard quick-filter cards carry their filter
           preset — apply it before navigating to the ticket list. */
        var f = el.getAttribute('data-list-filter');
        if (f) {
          try {
            state.listFilters = Object.assign(blankFilters(), JSON.parse(f));
            state.listPage = 0;
          } catch (e) {}
        }
        nav(el.getAttribute('data-nav'));
      };
    });
    view.querySelectorAll('tr.clickable[data-id]').forEach(function (el) {
      el.onclick = function () { nav('#/ticket/' + el.getAttribute('data-id')); };
    });
  }

  /* ----------------------------- ticket list ---------------------------- */
  /* v3 D7: page size for the ticket list. v9.1 (#5, R4): 20 rows + pager. */
  var LIST_PAGE_SIZE = 20;

  /* v3 U5: statuses shown as tracker tabs (excludes the unused 'pending'). */
  var TRACKER_STATUSES = ['open', 'in_progress', 'pending_customer', 'resolved', 'closed'];

  /* v3 U12: saved views live in localStorage — UI PREFERENCE ONLY.
     Ticket/user data is NEVER written to localStorage (old-demo bug). */
  var VIEWS_KEY = 'bess_views';
  function blankFilters() {
    return { status: '', tracker: '', priority: '', source: '', site: '', segment: '', assignee: '', q: '', tag: '', customer: '',
             unassignedOnly: false, contractOnly: false, group: '' /* v6.1 */, subtree: false /* v9 */ };
  }
  function loadSavedViews() {
    try {
      var raw = localStorage.getItem(VIEWS_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }
  function storeSavedViews(arr) {
    try { localStorage.setItem(VIEWS_KEY, JSON.stringify(arr)); } catch (e) {}
  }

  function inboxRefreshStamp(count, tickets, updates) {
    return JSON.stringify([count, tickets.map(function (row) {
      return [row.id, row.status, row.updated_at, row.title, row.assigned_to];
    }), updates]);
  }

  async function viewInbox(view, site, requestedPage, background) {
    var heading = '<div class="page-head"><h1>Inbox</h1></div>';
    if (!site || !state.v15) {
      view.innerHTML = heading + '<div class="empty">' + esc(t('list.noResults')) + '</div>';
      return;
    }
    function inboxTickets(columns, options) {
      return baseTicketQuery(columns, options).eq('site_id', site.id).eq('status', 'open');
    }
    var count = await inboxTickets('id', { count: 'exact', head: true });
    if (count.error) throw count.error;
    var page = L.paginate(count.count, requestedPage, LIST_PAGE_SIZE);
    var result = count.count ? await inboxTickets().order('updated_at', { ascending: false }).order('id')
      .range(page.offset, page.offset + LIST_PAGE_SIZE - 1) : { data: [] };
    if (result.error) throw result.error;
    var tickets = result.data || [];
    var updates = await communicationUpdates(tickets.map(function (row) { return row.id; }));
    var updatesById = new Map(updates.map(function (update) { return [update.ticket_id, update]; }));
    tickets.forEach(function (row) { row.communication = updatesById.get(row.id); });
    await resolveNames(collectIds(tickets));
    if (!view.isConnected || (background &&
        (view.dataset.inboxPaging || deskEditInProgress(view) || Number(view.dataset.inboxPage) !== requestedPage))) return;
    view.dataset.inboxSite = site.id;
    view.dataset.inboxPage = page.page;
    refreshView = view;
    refreshStamp = inboxRefreshStamp(count.count, tickets, updates);
    var pager = page.pages > 1 ? '<div class="form-actions">' +
      '<button class="btn btn-sm" data-inbox-page="' + (page.page - 1) + '"' +
      (page.hasPrev ? '' : ' disabled') + '>' + esc(t('list.pagePrev')) + '</button>' +
      '<span class="muted">' + esc(t('list.pageOf', { p: page.page + 1, n: page.pages })) + '</span>' +
      '<button class="btn btn-sm" data-inbox-page="' + (page.page + 1) + '"' +
      (page.hasNext ? '' : ' disabled') + '>' + esc(t('list.pageNext')) + '</button></div>' : '';
    view.classList.add('ticket-list-page');
    view.innerHTML = heading + '<div class="card">' + ticketTable(tickets, null, true) + pager + '</div>';
    bindTableNav(view);
    view.querySelectorAll('[data-inbox-page]').forEach(function (button) {
      button.onclick = async function () {
        view.dataset.inboxPaging = 'true';
        view.querySelectorAll('[data-inbox-page]').forEach(function (control) { control.disabled = true; });
        try { await viewInbox(view, site, Number(button.dataset.inboxPage)); }
        catch (error) {
          apiError(error);
          view.querySelectorAll('[data-inbox-page]').forEach(function (control) {
            var nextPage = Number(control.dataset.inboxPage);
            control.disabled = nextPage < 0 || nextPage >= page.pages;
          });
        } finally {
          delete view.dataset.inboxPaging;
        }
      };
    });
  }

  async function viewTicketList(view) {
    view.classList.add('ticket-list-page');
    var f = state.listFilters;
    /* v9.1 (#5, R4): reset to page 0 only when the filters/sort changed —
       pager clicks re-render with the same signature and keep their page. */
    var listSig = JSON.stringify({ f: f, s: state.listSort });
    if (state._listSig !== listSig) { state._listSig = listSig; state.listPage = 0; }
    var tickets = await fetchTickets(f, { limit: LIST_PAGE_SIZE, offset: state.listPage * LIST_PAGE_SIZE, sort: state.listSort });
    var updates = await communicationUpdates(tickets.map(function (row) { return row.id; }));
    var updatesById = new Map(updates.map(function (update) { return [update.ticket_id, update]; }));
    tickets.forEach(function (row) { row.communication = updatesById.get(row.id); });
    /* v9.1 (#4, R4): assignee-filter options — the assignable pool. */
    var assignees = [];
    try {
      var ar = await sb.from('profiles').select('id,display_name,email')
        .in('role', ['engineer', 'tech_manager']).eq('is_active', true).order('display_name');
      assignees = ar.data || [];
    } catch (e) {}
    await runEscalationJob(tickets);
    await resolveNames(collectIds(tickets));

    /* v3 U8/D7: scope/filter transparency — never silently hide records.
       filteredCount = matches for the CURRENT filters (all pages);
       totalVisible  = unfiltered visible count (RLS already applied). */
    var filteredCount = await countTickets(f);
    var totalVisible = filteredCount;
    try {
      var cntRes = await baseTicketQuery('id', { count: 'exact', head: true });
      if (cntRes && cntRes.count != null) totalVisible = cntRes.count;
    } catch (e) {}

    /* v3 U5: tracker-tab counts respect every filter EXCEPT the tab (status) itself. */
    var fNoStatus = Object.assign({}, f, { status: '' });
    var tabCounts = {};
    tabCounts[''] = await countTickets(fNoStatus);
    for (var ti = 0; ti < TRACKER_STATUSES.length; ti++) {
      var tst = TRACKER_STATUSES[ti];
      tabCounts[tst] = await countTickets(Object.assign({}, fNoStatus, { status: tst }));
    }

    /* v9.1 (#5, R4): the page may be out of range after the filters
       shrank the result — clamp and re-fetch the page once. */
    var pg = L.paginate(filteredCount, state.listPage, LIST_PAGE_SIZE);
    if (pg.page !== state.listPage) {
      state.listPage = pg.page;
      if (filteredCount > 0) {
        tickets = await fetchTickets(f, { limit: LIST_PAGE_SIZE, offset: pg.offset, sort: state.listSort });
        await runEscalationJob(tickets);
        await resolveNames(collectIds(tickets));
      }
    }

    var role = state.profile.role;
    var extraFilterCount = [f.status, f.tracker, f.priority, f.source, f.segment, f.assignee,
      f.group, f.tag, f.customer, f.unassignedOnly, f.contractOnly, f.site && f.subtree].filter(Boolean).length;
    var filtersActive = Boolean(extraFilterCount || f.site || f.q);
    var scopeLimited = role === 'customer';
    /* v3 D7: "Showing X of Y" = loaded rows vs. filter matches (all pages). */
    function scopeLineInner(loaded) {
      return esc(t('list.showing').replace('{x}', String(loaded)).replace('{y}', String(filteredCount))) +
        (scopeLimited ? ' · ' + esc(t('list.scopeLimited')) : '') +
        (filtersActive && totalVisible > filteredCount
          ? ' · ' + esc(t('list.filtersHide').replace('{n}', String(totalVisible - filteredCount))) : '');
    }

    function opt(val, label, sel) {
      return '<option value="' + esc(val) + '"' + (sel === val ? ' selected' : '') + '>' + esc(label) + '</option>';
    }
    function selectOpts(values, labelKey, sel) {
      return '<option value="">' + esc(t('common.all')) + '</option>' +
        values.map(function (v) { return opt(v, t(labelKey + v), sel); }).join('');
    }
    var siteOpts = '<option value="">' + esc(t('common.all')) + '</option>' +
      state.sites.map(function (s) { return opt(s.id, s.code + ' — ' + s.name, f.site); }).join('');

    /* v3 U5: status tracker tabs with counts (above the filter card). */
    var tabBtns = [{ st: '', label: t('list.tab.all') }].concat(TRACKER_STATUSES.map(function (st) {
      return { st: st, label: t('status.' + st) };
    })).map(function (tb) {
      return '<button data-tab="' + tb.st + '"' + (f.status === tb.st ? ' class="active"' : '') + '>' +
        esc(tb.label) + ' <span class="tab-count">' + (tabCounts[tb.st] || 0) + '</span></button>';
    }).join('');

    /* v3 U12: saved views (localStorage, UI preference only). */
    var savedViews = loadSavedViews();
    var viewsSel = '<select id="view-sel" style="max-width:220px"><option value="">' + esc(t('list.views')) + '</option>' +
      savedViews.map(function (v, i) {
        return '<option value="' + i + '">' + esc(v.name) + '</option>';
      }).join('') + '</select>';

    /* v3 U11: CSV export — dispatcher/admin/pm only. */
    var canExport = ['admin', 'dispatcher', 'pm'].indexOf(role) !== -1;

    var sort = state.listSort || { key: 'updated_at', dir: 'desc' };
    var sortChoices = {};
    Object.keys(SORTABLE_COLS).forEach(function (key) {
      sortChoices[key + ':asc'] = t(SORTABLE_COLS[key]) + ' ↑';
      sortChoices[key + ':desc'] = t(SORTABLE_COLS[key]) + ' ↓';
    });
    view.innerHTML =
      '<div class="page-head"><h1>' + esc(t('list.title')) + '</h1>' +
      (L.can('ticket.create', role)
        ? '<button class="btn btn-primary" id="new-ticket-btn">+ ' + esc(t('nav.newTicket')) + '</button>' : '') +
      '</div>' +
      '<div class="tabs" id="status-tabs">' + tabBtns + '</div>' +
      '<div class="card ticket-filter-card' + (state.ticketFiltersExpanded ? ' ticket-filters-expanded' : '') +
        '"><div class="filters">' +
        '<div class="f search"><label for="f-q">' + esc(t('common.search')) + '</label>' +
          '<input type="text" id="f-q" placeholder="' + esc(t('list.searchPh')) + '" value="' + esc(f.q) + '"></div>' +
        '<div class="f ticket-filter-project"><label for="f-site">' + esc(t('list.filter.site')) + '</label>' +
          '<select id="f-site">' + siteOpts + '</select></div>' +
        '<button class="btn ticket-filter-toggle" id="ticket-filter-toggle" aria-controls="ticket-filter-options" aria-expanded="' +
          Boolean(state.ticketFiltersExpanded) + '">' + esc(t('list.mobileFilters')) +
          (extraFilterCount ? ' <span class="tab-count">' + extraFilterCount + '</span>' : '') + '</button>' +
        '<button class="btn" id="f-clear"' + (filtersActive ? '' : ' hidden') + '>' + esc(t('common.clear')) + '</button>' +
        '<div class="ticket-filter-options" id="ticket-filter-options">' +
        '<div class="f ticket-mobile-sort"><label for="ticket-mobile-sort">' + esc(t('list.mobileSort')) + '</label>' +
          '<select id="ticket-mobile-sort">' + selectOptions(sortChoices, sort.key + ':' + sort.dir) + '</select></div>' +
        '<div class="f"><label>' + esc(t('list.filter.status')) + '</label>' +
          '<select id="f-status">' + selectOptions(Object.assign({ '': t('common.all') }, Object.fromEntries(ticketStatusKeys().map(function (status) { return [status, ticketStatusName(status)]; }))), f.status) + '</select></div>' +
        /* v7.7: tracker filter */
        (state.v7
          ? '<div class="f"><label>' + esc(t('tickets.tracker')) + '</label>' +
            '<select id="f-tracker"><option value="">' + esc(t('common.all')) + '</option>' +
            state.trackers.map(function (tr) {
              return '<option value="' + esc(tr.key) + '"' + (f.tracker === tr.key ? ' selected' : '') + '>' +
                esc(trackerName(tr.key)) + '</option>';
            }).join('') + '</select></div>'
          : '') +
        '<div class="f"><label>' + esc(t('list.filter.priority')) + '</label>' +
          '<select id="f-priority">' + selectOpts(L.PRIORITIES, 'priority.', f.priority) + '</select></div>' +
        '<div class="f"><label>' + esc(t('list.filter.source')) + '</label>' +
          '<select id="f-source">' + '<option value="">' + esc(t('common.all')) + '</option>' +
          ((state.v43 ? TICKET_REPORT_CHANNELS.map(function (key) { return { key: key }; }) : []).concat((state.sources || []).filter(function (source) { return !state.v43 || !TICKET_REPORT_CHANNELS.includes(source.key); }))).map(function (s) {
            return '<option value="' + esc(s.key) + '"' + (f.source === s.key ? ' selected' : '') + '>' +
              esc(sourceLabel(s.key)) + '</option>';
          }).join('') + '</select></div>' +
        /* v9 (#25): include subprojects in the project filter */
        ('<div class="f"><label>&nbsp;</label><label class="checkbox" style="padding-top:6px">') +
          '<input type="checkbox" id="f-subtree"' + (f.subtree ? ' checked' : '') + '> ' +
          esc(t('list.filter.subtree')) + '</label></div>' +
        /* v9.1 (#15, R4): business-line filter */
        '<div class="f"><label>' + esc(t('list.filter.segment')) + '</label>' +
          '<select id="f-segment"><option value="">' + esc(t('common.all')) + '</option>' +
          state.segments.map(function (sg) {
            return '<option value="' + esc(sg.key) + '"' + (f.segment === sg.key ? ' selected' : '') + '>' +
              esc(segmentLabel(sg.key)) + '</option>';
          }).join('') + '</select></div>' +
        /* v9.1 (#4, R4): per-person assignee filter */
        '<div class="f"><label>' + esc(t('list.filter.assignee')) + '</label>' +
          '<select id="f-assignee"><option value="">' + esc(t('common.all')) + '</option>' +
          assignees.map(function (a) {
            return '<option value="' + a.id + '"' + (f.assignee === a.id ? ' selected' : '') + '>' +
              esc(a.display_name || a.email || a.id) + '</option>';
          }).join('') + '</select></div>' +
        /* v6.1: support group filter */
        (state.v61
          ? '<div class="f"><label>' + esc(t('list.filter.group')) + '</label>' +
            '<select id="f-group"><option value="">' + esc(t('common.all')) + '</option>' +
            state.groups.map(function (g) {
              return '<option value="' + g.id + '"' + (f.group === g.id ? ' selected' : '') + '>' +
                esc(g.name) + '</option>';
            }).join('') + '</select></div>'
          : '') +
        (state.v3
          ? '<div class="f"><label>' + esc(t('list.filter.tag')) + '</label>' +
            '<input type="text" id="f-tag" placeholder="' + esc(t('list.filter.tagPh')) +
            '" value="' + esc(f.tag || '') + '"></div>'
          : '') +
        (state.v3
          ? '<div class="f"><label>' + esc(t('list.filter.customer')) + '</label>' +
            '<select id="f-customer"><option value="">' + esc(t('common.all')) + '</option>' +
            state.customers.map(function (c) {
              return '<option value="' + c.id + '"' + (f.customer === c.id ? ' selected' : '') + '>' +
                esc(c.company_name) + '</option>';
            }).join('') + '</select></div>'
          : '') +
        /* v3 U6: quick-filter toggle chips */
        ('<div class="f"><label>&nbsp;</label><div class="qf-chips">') +
          '<button class="chip' + (f.unassignedOnly ? ' active' : '') + '" id="qf-unassigned">' +
            esc(t('list.quickFilter.unassignedOnly')) + '</button>' +
          '<button class="chip' + (f.contractOnly ? ' active' : '') + '" id="qf-contract">' +
            esc(t('list.quickFilter.contractOnly')) + '</button>' +
        '</div></div>' +
      '</div></div>' +
      '<div class="ticket-filter-actions">' +
        (canExport ? '<button class="btn btn-sm" id="export-csv">' + esc(t('list.exportCsv')) + '</button>' : '') +
        viewsSel +
        '<button class="btn btn-sm" id="view-save">' + esc(t('list.saveView')) + '</button>' +
        '<button class="btn btn-sm btn-danger" id="view-del">' + esc(t('list.viewDelete')) + '</button>' +
      '</div>' +
      '<div class="list-scope-line" id="list-scope-line">' + scopeLineInner(tickets.length) + '</div>' +
      '<div id="list-result">' + ticketTable(tickets, state.listSort, true) + '</div>' +
      /* v9.1 (#5, R4): pager — "load more" is replaced by prev/next. */
      '<div style="margin-top:12px;display:flex;gap:8px;align-items:center;justify-content:center">' +
        '<button class="btn btn-sm" id="page-prev"' + (pg.hasPrev ? '' : ' disabled') + '>' +
          esc(t('list.pagePrev')) + '</button>' +
        '<span class="muted">' + esc(t('list.pageOf').replace('{p}', String(pg.page + 1)).replace('{n}', String(pg.pages))) + '</span>' +
        '<button class="btn btn-sm" id="page-next"' + (pg.hasNext ? '' : ' disabled') + '>' +
          esc(t('list.pageNext')) + '</button></div>' +
      '</div>';

    if (L.can('ticket.create', role)) {
      document.getElementById('new-ticket-btn').onclick = function () { nav('#/new'); };
    }
    document.getElementById('ticket-filter-toggle').onclick = function () {
      state.ticketFiltersExpanded = !state.ticketFiltersExpanded;
      this.setAttribute('aria-expanded', String(state.ticketFiltersExpanded));
      this.closest('.ticket-filter-card').classList.toggle('ticket-filters-expanded', state.ticketFiltersExpanded);
    };
    document.getElementById('ticket-mobile-sort').onchange = function () {
      var values = this.value.split(':');
      state.listSort = { key: values[0], dir: values[1] };
      render();
    };
    var deb = null;
    function refetch() {
      f.status = document.getElementById('f-status').value;
      var trkEl = document.getElementById('f-tracker');
      if (trkEl) f.tracker = trkEl.value;
      f.priority = document.getElementById('f-priority').value;
      f.source = document.getElementById('f-source').value;
      f.site = document.getElementById('f-site').value;
      var subEl = document.getElementById('f-subtree');
      if (subEl) f.subtree = subEl.checked;
      f.q = document.getElementById('f-q').value;
      var grpEl = document.getElementById('f-group');
      if (grpEl) f.group = grpEl.value;
      var tagEl = document.getElementById('f-tag');
      if (tagEl) f.tag = tagEl.value.trim();
      var custEl = document.getElementById('f-customer');
      if (custEl) f.customer = custEl.value;
      var segEl = document.getElementById('f-segment');
      if (segEl) f.segment = segEl.value;
      var asgEl = document.getElementById('f-assignee');
      if (asgEl) f.assignee = asgEl.value;
      render();
    }
    /* v3 U5: tab click sets the status filter and re-renders. */
    view.querySelectorAll('#status-tabs button').forEach(function (b) {
      b.onclick = function () { f.status = b.getAttribute('data-tab'); render(); };
    });
    /* v9.1 (#5, R4): column-header sorting — same key toggles direction,
       a new key starts asc (desc for updated_at); page resets via the
       signature change. */
    view.querySelectorAll('th[data-sort]').forEach(function (th) {
      th.onclick = function () {
        var key = th.getAttribute('data-sort');
        var cur = state.listSort || { key: 'updated_at', dir: 'desc' };
        if (cur.key === key) state.listSort = { key: key, dir: cur.dir === 'asc' ? 'desc' : 'asc' };
        else state.listSort = { key: key, dir: key === 'updated_at' ? 'desc' : 'asc' };
        render();
      };
    });
    /* v3 U6: quick-filter chips toggle and re-render. */
    document.getElementById('qf-unassigned').onclick = function () {
      f.unassignedOnly = !f.unassignedOnly; render();
    };
    document.getElementById('qf-contract').onclick = function () {
      f.contractOnly = !f.contractOnly; render();
    };
    ['f-status', 'f-tracker', 'f-priority', 'f-source', 'f-site', 'f-segment', 'f-assignee', 'f-group'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.onchange = refetch;
    });
    var subCb = document.getElementById('f-subtree');
    if (subCb) subCb.onchange = refetch;
    var custSel = document.getElementById('f-customer');
    if (custSel) custSel.onchange = refetch;
    document.getElementById('f-q').oninput = function () {
      clearTimeout(deb); deb = setTimeout(refetch, 400);
    };
    var tagInput = document.getElementById('f-tag');
    if (tagInput) tagInput.oninput = function () {
      clearTimeout(deb); deb = setTimeout(refetch, 400);
    };
    document.getElementById('f-clear').onclick = function () {
      state.listFilters = blankFilters();
      render();
    };
    /* v3 U12: saved views. */
    document.getElementById('view-save').onclick = function () {
      var name = window.prompt(t('list.viewName'), '');
      if (name == null) return;
      name = name.trim();
      if (!name) return;
      var arr = loadSavedViews();
      var dup = arr.some(function (v) { return v.name === name; });
      if (dup) { toast(t('list.viewExists'), 'error'); return; }
      arr.push({ name: name, filters: {
        status: f.status, priority: f.priority, source: f.source, site: f.site,
        segment: f.segment || '', assignee: f.assignee || '',
        tag: f.tag || '', customer: f.customer || '',
        unassignedOnly: !!f.unassignedOnly, contractOnly: !!f.contractOnly, q: f.q || ''
      } });
      storeSavedViews(arr);
      toast(t('list.viewSaved'), 'ok');
      render();
    };
    document.getElementById('view-sel').onchange = function () {
      var idx = this.value;
      if (idx === '') return;
      var v = loadSavedViews()[Number(idx)];
      if (!v) return;
      var nf = blankFilters();
      Object.keys(nf).forEach(function (k) {
        if (v.filters && v.filters[k] != null) nf[k] = v.filters[k];
      });
      state.listFilters = nf;
      render();
    };
    document.getElementById('view-del').onclick = function () {
      var sel = document.getElementById('view-sel');
      if (sel.value === '') return;
      var arr = loadSavedViews();
      arr.splice(Number(sel.value), 1);
      storeSavedViews(arr);
      toast(t('list.viewDeleted'), 'ok');
      render();
    };
    /* v3 U11: CSV export (all pages of the current filters, capped). */
    var expBtn = document.getElementById('export-csv');
    if (expBtn) expBtn.onclick = function () { exportTicketsCsv(f, expBtn); };
    /* v9.1 (#5, R4): pager — same filters/sort, so the signature keeps
       the page instead of resetting to 0. */
    var prevBtn = document.getElementById('page-prev');
    if (prevBtn) prevBtn.onclick = function () { if (state.listPage > 0) { state.listPage--; render(); } };
    var nextBtn = document.getElementById('page-next');
    if (nextBtn) nextBtn.onclick = function () { state.listPage++; render(); };
    bindTableNav(view);
    var activityRows = Array.from(view.querySelectorAll('tr[data-id]'));
    if (state.v26 && activityRows.length && state.profile.role !== 'customer') {
      var checkingActivity = false;
      var activityTimer = setInterval(async function () {
        if (!activityRows[0].isConnected) { clearInterval(activityTimer); return; }
        if (checkingActivity || document.hidden) return;
        checkingActivity = true;
        try {
          var current = await communicationUpdates(activityRows.map(function (row) { return row.dataset.id; }));
          var byId = new Map(current.map(function (item) { return [item.ticket_id, item]; }));
          activityRows.forEach(function (row) {
            var update = byId.get(row.dataset.id);
            row.classList.toggle('ticket-needs-update', Boolean(update));
            var slot = row.querySelector('[data-row-communication]');
            if (slot) slot.innerHTML = communicationBadge(update);
          });
        } finally { checkingActivity = false; }
      }, 30000);
    }

  }

  /* v3 U11: export the CURRENTLY filtered tickets (all pages, cap 2000).
     Semicolon delimiter + UTF-8 BOM so Excel opens it directly. */
  async function exportTicketsCsv(f, btn) {
    btn.disabled = true;
    try {
      var rows = await fetchTickets(f, { limit: 2000 });
      await resolveNames(collectIds(rows));
      function cell(v) {
        var s = v == null ? '' : String(v);
        if (/[;"\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
        return s;
      }
      var lines = [[ 'ticket_no', 'title', 'status', 'priority', 'site', 'assignee',
                     'created_at', 'updated_at', 'sla_response_at', 'sla_onsite_at', 'sla_resolve_at'
                   ].map(cell).join(';')];
      rows.forEach(function (x) {
        lines.push([
          L.formatTicketNo(x.ticket_no), x.title, x.status, x.priority,
          siteShort(x.site_id), x.assigned_to ? displayName(x.assigned_to) : '',
          x.created_at, x.updated_at, x.sla_response_at, x.sla_onsite_at, x.sla_resolve_at
        ].map(cell).join(';'));
      });
      function p2(n) { return String(n).padStart(2, '0'); }
      var d = new Date();
      var fname = 'tickets-' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) +
                  '-' + p2(d.getHours()) + p2(d.getMinutes()) + '.csv';
      var blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
      toast(t('list.exported', { n: rows.length }), 'ok');
    } catch (e) { apiError(e); }
    btn.disabled = false;
  }

  /* ---------------------------- ticket detail --------------------------- */
  function taskLink(ticketId, taskId) {
    return '#/ticket/' + ticketId + '?task=' + taskId;
  }

  async function blockedTaskIds(tasks) {
    var ids = tasks.filter(function (row) { return !row.completed_at && row.depends_on_task_id; })
      .map(function (row) { return row.id; });
    if (!state.v30 || !ids.length) return new Set();
    var result = await sb.rpc('ticket_task_blocked', { p_tasks: ids });
    if (result.error) throw result.error;
    return new Set((result.data || []).filter(function (row) { return row.blocked; }).map(function (row) { return row.task_id; }));
  }

  function taskCard(task, prerequisite, blocked, ownTicket) {
    var canEdit = state.v30 && !task.completed_at && ownTicket && (
      [task.assignee_id, task.created_by].includes(state.profile.id) || ['admin', 'dispatcher'].includes(state.profile.role));
    return '<details class="task-card' + (blocked ? ' task-blocked' : '') + '" id="task-' + task.id + '"><summary><strong>' +
      esc(task.description) + '</strong> <span class="task-assignee">' + esc(displayName(task.assignee_id)) + ' · ' +
      esc(t(task.completed_at ? 'task.done' : blocked ? 'task.blocked' : 'task.open')) + '</span></summary>' +
      '<small>' + esc(displayName(task.created_by) + ' · ' + fmtDate(task.created_at)) + '</small>' +
      (task.depends_on_task_id ? '<p>' + esc(t('task.depends')) + ' · ' + (prerequisite
        ? '<a href="' + taskLink(prerequisite.ticket_id, prerequisite.id) + '">' + esc(prerequisite.description) +
          '</a> · ' + esc(displayName(prerequisite.assignee_id) + ' · ' + t(prerequisite.completed_at ? 'task.done' : 'task.open'))
        : esc(t('task.unavailable'))) + '</p>' : '') +
      (task.completed_at ? '<p>' + esc(t('task.done') + ' · ' + displayName(task.completed_by) + ' · ' + fmtDate(task.completed_at)) + '</p>' : '') +
      (!ownTicket ? '<a class="btn btn-sm" href="' + taskLink(task.ticket_id, task.id) + '">' + esc(t('task.ticket')) + '</a>' : '') +
      (canEdit ? '<button class="btn btn-sm" data-task-dependency="' + task.id + '">' + esc(t('task.dependency')) + '</button>' : '') +
      (!task.completed_at && ownTicket && task.assignee_id === state.profile.id ?
        '<button class="btn btn-primary btn-sm" data-task-complete="' + task.id + '"' + (blocked ? ' disabled' : '') + '>' +
        esc(t('task.complete')) + '</button>' : '') + '</details>';
  }

  async function viewMyTasks(view) {
    if (!state.v29 || state.profile.role === 'customer') return;
    var result = await sb.from('ticket_tasks').select('*').eq('assignee_id', state.profile.id).order('created_at', { ascending: false });
    if (result.error) throw result.error;
    var tasks = result.data || [];
    var blocked = await blockedTaskIds(tasks);
    var ids = Array.from(new Set(tasks.map(function (row) { return row.ticket_id; })));
    var tickets = ids.length ? await sb.from('tickets').select('id,ticket_no,title').in('id', ids) : { data: [] };
    if (tickets.error) throw tickets.error;
    await resolveNames(tasks.flatMap(function (row) { return [row.created_by, row.completed_by]; }).filter(Boolean));
    var ticketMap = new Map((tickets.data || []).map(function (row) { return [row.id, row]; }));
    view.innerHTML = '<div class="page-head"><h1>' + esc(t('task.mine')) + '</h1></div><div class="card">' +
      (tasks.sort(function (a,b) { return Number(Boolean(a.completed_at))-Number(Boolean(b.completed_at)); })
        .filter(function (row) { return ticketMap.has(row.ticket_id); }).map(function (row) {
          var ticket = ticketMap.get(row.ticket_id);
          return '<article class="task-list-row"><a href="' + taskLink(row.ticket_id, row.id) + '"><strong>' +
            esc(L.formatTicketNo(ticket.ticket_no) + ' · ' + ticket.title) + '</strong><span>' +
            esc(row.description) + '</span></a>' + badge(row.completed_at ? 'sla-ok' : 'status-open',
              t(row.completed_at ? 'task.done' : blocked.has(row.id) ? 'task.blocked' : 'task.open')) + '</article>';
        }).join('') || '<p>' + esc(t('task.empty')) + '</p>') + '</div>';
  }

  async function renderTicketTasks(ticket, selected) {
    var panel = document.getElementById('ticket-task-panel');
    if (!panel) return;
    var familyResult = state.v30 ? await sb.rpc('ticket_task_family', { p_ticket: ticket.id }) : { data: [] };
    if (!panel.isConnected) return;
    if (familyResult.error) { panel.textContent = translateRpcError(familyResult.error.message); return; }
    var family = familyResult.data && familyResult.data.length ? familyResult.data : [{
      ticket_id: ticket.id, parent_id: null, depth: ticket.parent_ticket_id ? 1 : 0,
      ticket_no: ticket.ticket_no, title: ticket.title
    }];
    var result = await sb.from('ticket_tasks').select('*').in('ticket_id', family.map(function (row) {
      return row.ticket_id;
    })).order('created_at', { ascending: false });
    if (!panel.isConnected) return;
    if (result.error) { panel.textContent = translateRpcError(result.error.message); return; }
    var tasks = result.data || [];
    var blocked = await blockedTaskIds(tasks);
    await resolveNames(tasks.flatMap(function (row) { return [row.assignee_id, row.created_by, row.completed_by]; }).filter(Boolean));
    if (!panel.isConnected) return;
    var familyById = new Map(family.map(function (row) { return [row.ticket_id, row]; }));
    var tasksById = new Map(tasks.map(function (row) { return [row.id, row]; }));
    var viewTicket = familyById.get(ticket.id);
    function branch(row) {
      var own = row.ticket_id === ticket.id;
      var branchTasks = tasks.filter(function (task) {
        return task.ticket_id === row.ticket_id && (own || !viewTicket.depth || !task.completed_at);
      });
      var children = family.filter(function (child) { return child.parent_id === row.ticket_id; });
      return '<section class="task-tree-branch' + (own ? ' task-tree-current' : '') + '"><h3>' +
        (own ? esc(L.formatTicketNo(row.ticket_no) + ' · ' + row.title) :
          '<a href="#/ticket/' + row.ticket_id + '">' + esc(L.formatTicketNo(row.ticket_no) + ' · ' + row.title) + '</a>') +
        ' <small>' + branchTasks.filter(function (task) { return !task.completed_at; }).length + ' · ' + esc(t('task.open')) + '</small></h3>' +
        (branchTasks.map(function (task) { return taskCard(task, tasksById.get(task.depends_on_task_id), blocked.has(task.id), own); }).join('') ||
          '<p class="muted">' + esc(t('task.empty')) + '</p>') + children.map(branch).join('') + '</section>';
    }
    var pending = tasks.filter(function (task) { return !task.completed_at; }).length;
    panel.innerHTML = '<h2>' + ticketHelp('tasks', 'task.ticket') + '</h2><p class="task-tree-count">' +
      esc(t('task.treeCount', { count: pending })) + '</p>' + family.filter(function (row) {
        return !familyById.has(row.parent_id);
      }).map(branch).join('');
    panel.querySelectorAll('[data-task-dependency]').forEach(function (button) {
      button.onclick = function () {
        var task = tasksById.get(button.dataset.taskDependency);
        var options = { '': t('common.none') };
        tasks.filter(function (candidate) { return candidate.id !== task.id; }).forEach(function (candidate) {
          options[candidate.id] = L.formatTicketNo(familyById.get(candidate.ticket_id).ticket_no) + ' · ' +
            candidate.description + ' · ' + displayName(candidate.assignee_id);
        });
        var close = openModal(t('task.dependency'), '<div class="field"><label for="dependency-task">' +
          esc(t('task.depends')) + '</label><select id="dependency-task">' + selectOptions(options, task.depends_on_task_id || '') +
          '</select></div>', '<button class="btn btn-primary" id="dependency-save">' + esc(t('common.save')) + '</button>');
        document.getElementById('dependency-save').onclick = async function () {
          var save = this;
          save.disabled = true;
          try {
            var result = await sb.rpc('set_ticket_task_dependency', { p_task: task.id,
              p_prerequisite: document.getElementById('dependency-task').value || null });
            if (result.error) throw result.error;
            close();
            await renderTicketTasks(ticket, task.id);
          } catch (error) { apiError(error); save.disabled = false; }
        };
      };
    });
    panel.querySelectorAll('[data-task-complete]').forEach(function (b) {
      b.onclick = async function () {
        b.disabled = true;
        try {
          var response = await sb.rpc('complete_ticket_task', { p_task: b.dataset.taskComplete });
          if (response.error) throw response.error;
          await renderTicketTasks(ticket, b.dataset.taskComplete);
        } catch (error) { apiError(error); b.disabled = false; }
      };
    });
    if (selected) {
      var detail = document.getElementById('task-' + selected);
      if (detail && panel.contains(detail)) {
        detail.open = true;
        detail.classList.add('task-focused');
        detail.querySelector('summary').focus({ preventScroll: true });
        detail.scrollIntoView({ block: 'center' });
      } else {
        panel.insertAdjacentHTML('beforeend', '<p>' + esc(t('task.unavailable')) + '</p>');
        panel.scrollIntoView({ block: 'center' });
      }
    }
  }

  async function bindTaskMention(ticket, view) {
    var field = view.querySelector('#task-mention');
    if (!field) return;
    var result = await sb.rpc('ticket_task_candidates', { p_ticket: ticket.id });
    if (!field.isConnected || result.error) return;
    var people = result.data || [];
    var body = view.querySelector('#comment-input');
    var select = field.querySelector('select');
    var checkbox = field.querySelector('input');
    people.forEach(function (person) { select.add(new Option(person.display_name, person.id)); });
    select.onchange = function () {
      var person = people.find(function (p) { return p.id === select.value; });
      checkbox.disabled = !person;
      if (!person) { checkbox.checked = false; return; }
      var cursor = body.selectionStart;
      var prefix = body.value.slice(0, cursor);
      var mention = prefix.match(/(?:^|\s)@[^@\n]*$/);
      var start = mention ? prefix.lastIndexOf('@') : cursor;
      var spacer = start > 0 && !/\s/.test(body.value[start - 1]) ? ' ' : '';
      body.setRangeText(spacer + '@' + person.display_name + ' ', start, cursor, 'end');
      body.focus();
    };
    body.addEventListener('input', function () {
      var token = /(?:^|\s)@([^@\n]*)$/.exec(body.value.slice(0, body.selectionStart));
      if (!token || select.value) return;
      var term = token[1].toLocaleLowerCase(currentLocale());
      Array.from(select.options).slice(1).forEach(function (option) {
        option.hidden = !option.text.toLocaleLowerCase(currentLocale()).includes(term);
      });
      field.classList.add('mention-active');
    });
    field.hidden = !people.length;
  }

  async function showChatOnly(view, id) {
    if (!state.v28 || state.profile.role === 'customer') return false;
    var result = await sb.rpc('ticket_chat_context', { p_ticket: id });
    var ticket = result.data && result.data[0];
    if (result.error || !ticket || !view.isConnected) return false;
    ticket.id = id;
    await resolveNames(ticket.assigned_to ? [ticket.assigned_to] : []);
    view.innerHTML = '<div class="page-head"><h1>' + esc(L.formatTicketNo(ticket.ticket_no)) +
      '</h1><a class="btn" href="#/tickets">' + esc(t('detail.backToList')) +
      '</a></div><section class="card" id="ticket-chat-panel"></section>';
    await renderTicketChat(ticket);
    return true;
  }

  var MASTER_TRACKERS = {
    technical_support: 'Technical support',
    onsite_request: 'On-site intervention request',
    spare_parts_request: 'Spare parts request',
    rma_request: 'RMA'
  };
  var MASTER_SUBTICKETS = { spares: 'Spare parts', onsite: 'On-site intervention', rma: 'RMA' };
  var MASTER_ENUMS = {
    payment_status: { ok: 'OK', anomaly: 'Anomaly' },
    approval: { approved: 'Approved', rejected: 'Rejected' },
    operating_condition: { operating: 'Operating', limited: 'Operating with limitations', stopped: 'Completely stopped' },
    active_alarm: { yes: 'Yes', no: 'No' },
    support_level: { l1: 'L1', l2: 'L2', l3: 'L3 HQ' },
    solved: { yes: 'Yes', no: 'No' },
    fault_attribution: { longi: 'LONGi fault · In warranty', external: 'External cause · Out of warranty' }
  };

  function masterEnabled() {
    return state.wfStates.some(function (item) { return item.workflow_key === 'master'; });
  }

  function masterTrackerOptions(plant) {
    return plant && plant.quotation_project ? { quotation_request: 'Quotation request' } :
      Object.assign({ '': 'Select tracker' }, MASTER_TRACKERS);
  }

  function masterField(label, name, control, required) {
    return '<div class="field"><label for="' + name + '">' + esc(label) +
      (required ? '<span class="req"> *</span>' : '') + '</label>' + control + '</div>';
  }

  function masterSelect(name, options, value, multiple) {
    return '<select id="' + name + '"' + (multiple ? ' multiple' : '') + '>' +
      (multiple ? Object.entries(options).map(function (item) {
        return '<option value="' + esc(item[0]) + '"' + ((value || []).includes(item[0]) ? ' selected' : '') +
          '>' + esc(item[1]) + '</option>';
      }).join('') : selectOptions(Object.assign({ '': 'Select' }, options), value)) + '</select>';
  }

  function masterCustomerField(prefix, value) {
    var name = prefix + '-customer';
    var company = state.customers.find(function (item) { return item.id === value; });
    var options = state.customers.map(function (item) { return '<option value="' + esc(item.company_name) + '"></option>'; }).join('');
    return masterField('Customer', name, '<input id="' + name + '" list="' + prefix + '-companies" value="' +
      esc(company ? company.company_name : '') + '"><datalist id="' + prefix + '-companies">' + options + '</datalist>');
  }

  function masterCustomerId(input, plant) {
    if (plant && !plant.is_inbox) return plant.customer_id || null;
    if (!input || !input.value.trim()) return null;
    var matches = state.customers.filter(function (item) {
      return item.company_name.trim().toLowerCase() === input.value.trim().toLowerCase();
    });
    if (matches.length !== 1) throw new Error('Select a customer from the company directory.');
    return matches[0].id;
  }

  function masterProductFields(prefix, required) {
    return masterField('Product category', prefix + '-product-category', masterSelect(prefix + '-product-category', {})) +
      masterField('Product code', prefix + '-product', masterSelect(prefix + '-product', {}), required);
  }

  function bindMasterProducts(prefix, products, selected, segment, initialCategory) {
    var category = document.getElementById(prefix + '-product-category');
    var code = document.getElementById(prefix + '-product');
    function refresh() {
      var available = products.filter(function (item) { return !segment() || item.segment === segment(); });
      var current = available.find(function (item) { return item.id === selected; });
      var categoryOptions = Object.fromEntries(available.map(function (item) { return [item.category, item.category]; }));
      category.innerHTML = selectOptions(Object.assign({ '': 'Select' }, categoryOptions), current ? current.category : category.value || initialCategory);
      function codes() {
        code.innerHTML = selectOptions(Object.assign({ '': 'Select' }, Object.fromEntries(available
          .filter(function (item) { return item.category === category.value; })
          .map(function (item) { return [item.id, segment() ? item.code : item.code + ' · ' + item.segment]; }))), selected);
        selected = code.value;
      }
      category.onchange = function () { selected = ''; codes(); };
      code.onchange = function () { selected = code.value; };
      codes();
    }
    refresh();
    return refresh;
  }

  function ticketStatusOptions(ticket, destinations) {
    var states = [ticket.status].concat(destinations.filter(function (status) { return status !== ticket.status; }));
    return selectOptions(Object.fromEntries(states.map(function (status) {
      return [status, ticketStatusName(status, ticket.workflow_key)];
    })), ticket.status);
  }

  function bindTicketStatusControl(view, ticket, destinations) {
    var select = view.querySelector('#ticket-status-next');
    var apply = view.querySelector('#ticket-status-apply');
    select.innerHTML = ticketStatusOptions(ticket, destinations);
    select.disabled = !destinations.length;
    select.onchange = function () {
      apply.disabled = select.value === ticket.status;
      view.querySelector('#ticket-status-error').hidden = true;
    };
    select.onchange();
  }

  async function renderMasterWorkflow(ticket, plant) {
    var box = document.getElementById('master-workflow');
    if (!box) return;
    var editable = state.profile.role !== 'customer';
    var values = ticket.custom_values || {};
    var results = await Promise.all([
      sb.from('master_field_rules').select('*').eq('state', ticket.status),
      sb.rpc('master_can_manage', { p_id: ticket.id }),
      sb.from('master_products').select('*').order('code'),
      sb.from('master_field_options').select('*').order('value'),
      sb.from('master_alarms').select('*').order('code')
    ]);
    if (!box.isConnected) return;
    var failure = results.find(function (result) { return result.error; });
    if (failure) { box.textContent = failure.error.message; return; }
    editable = editable && results[1].data;
    var rules = results[0].data;
    var products = results[2].data;
    var options = results[3].data;
    var product = products.find(function (item) { return item.id === ticket.product_id; });
    var lookup = Object.fromEntries(rules.map(function (item) { return [item.field, item]; }));
    var phaseFields = {
      open: ['tracker','site_id','customer_id','customer_contacts','description','product_id'],
      verification: ['tracker','site_id','product_id','serial_number','sale_date','warranty_years','sales_contract_no'],
      payment_check: plant?.support_type === 'ltsa' ? ['payment_status'] : ['payment_status','sales_referent'],
      manager_approval: ['approval','approval_note'],
      troubleshooting: ['operating_condition','active_alarm','alarm_code','support_level'],
      resolution: ['tests_performed','troubleshooting_notes','solution'],
      solution_check: ['solved'],
      warranty_statement: ['fault_attribution']
    };
    var people = [];
    if (ticket.status === 'payment_check') {
      var profiles = await sb.from('profiles').select('id,display_name,email').eq('is_active', true).neq('role', 'customer').order('display_name');
      if (!box.isConnected) return;
      if (profiles.error) { box.textContent = profiles.error.message; return; }
      people = profiles.data;
    }
    function field(key) {
      var rule = lookup[key];
      var name = 'master-' + key;
      var value = values[key];
      if (key === 'tracker') return masterField(rule.label, name, masterSelect(name, masterTrackerOptions(plant), ticket.tracker), rule.required);
      if (key === 'site_id') return masterField(rule.label, name, masterSelect(name, Object.fromEntries(state.sites
        .filter(function (site) { return !site.is_inbox; }).map(function (site) { return [site.id, site.name]; })), ticket.site_id), rule.required);
      if (key === 'customer_id') return masterCustomerField('master', ticket.customer_id);
      if (key === 'product_id') return masterProductFields('master', rule.required);
      if (key === 'payment_status' && plant && plant.support_type === 'ltsa') {
        return '<p>Payment status · ' + esc(MASTER_ENUMS.payment_status[plant.payment_status] || 'Not recorded in project settings') + '</p>';
      }
      var choices = MASTER_ENUMS[key];
      if (key === 'sales_referent') choices = Object.fromEntries(people.map(function (person) { return [person.id, person.display_name || person.email]; }));
      if (key === 'alarm_code') choices = Object.fromEntries(results[4].data.filter(function (alarm) {
        return product && alarm.family === product.family;
      }).map(function (alarm) { return [alarm.code, alarm.code + (alarm.description ? ' · ' + alarm.description : '')]; }));
      if (key === 'solution' || key === 'tests_performed') choices = Object.fromEntries(options.filter(function (item) {
        return item.field === key;
      }).map(function (item) { return [item.value, item.value]; }));
      if (choices) return masterField(rule.label, name, masterSelect(name, choices, value, key === 'tests_performed'), rule.required);
      if (key === 'description' || key === 'serial_number') value = ticket[key];
      if (key === 'warranty_years') value = value ?? 5;
      var control = ['description','troubleshooting_notes','approval_note'].includes(key)
        ? '<textarea id="' + name + '">' + esc(value || '') + '</textarea>'
        : '<input id="' + name + '" type="' + (key === 'sale_date' ? 'date' : key === 'warranty_years' ? 'number' : 'text') +
          '"' + (key === 'warranty_years' ? ' min="0" max="100"' : '') + ' value="' + esc(value ?? '') + '">';
      return masterField(rule.label, name, control, rule.required);
    }

    var edges = (state.wfTrans.master || {})[ticket.status] || [];
    if (ticket.status === 'closed') edges = state.profile.role === 'admin'
      ? wfStateList('master').filter(function (item) { return item.key !== 'closed'; }).map(function (item) { return item.key; }) : [];
    if (!editable || ticket.tracker === 'quotation_request' || (plant && plant.is_inbox)) edges = [];
    var canEditFields = editable && ticket.status !== 'closed' &&
      (ticket.status !== 'manager_approval' || state.profile.aftersales_manager);
    var fields = ticket.tracker === 'quotation_request' ? [] : phaseFields[ticket.status] || [];
    var metadata = plant && !plant.is_inbox
      ? [state.customers.find(function (company) { return company.id === plant.customer_id; })?.company_name,
          zonePath(state.zones.find(function (zone) { return zone.id === plant.zone_id; })), plant.segment === 'ci' ? 'C&I all-in-one' : plant.segment === 'utility' ? 'Utility' : '',
          ({ltsa:'LTSA',std_sla:'SLA'})[plant.support_type] || 'No contract',
          ({ standard: 'Standard support', sla: 'SLA coverage' })[ticket.support_coverage]].filter(Boolean).join(' · ') : '';
    bindTicketStatusControl(box.closest('#view'), ticket, edges);
    box.innerHTML = '<h2>' + ticketHelp('workflow', 'ticket.fields.currentStage') + '</h2>' +
      (metadata ? '<p class="muted">' + esc(metadata) + '</p>' : '') +
      (ticket.tracker === 'quotation_request' ? '<p>Quotation workflow pending configuration.</p>' : '') +
      (plant && plant.is_inbox ? '<p>Route the email to a project before starting verification.</p>' : '') +
      '<form id="master-workflow-form"><fieldset class="ticket-field-grid"' + (canEditFields ? '' : ' disabled') + '>' +
      fields.map(field).join('') + '</fieldset><div class="inline-err" role="alert" hidden></div>' +
      '<div class="form-actions ticket-stage-actions">' +
      (canEditFields && fields.length ? '<button class="btn" type="submit">' +
        (ticket.status === 'payment_check' ? 'Verify payment status' : 'Save fields') + '</button>' : '') +
      (ticket.status === 'open' && editable ? '<button type="button" class="btn" id="master-request-info">Request information</button>' : '') +
      (ticket.status === 'rejected' && editable ? '<button type="button" class="btn" id="master-rejection-email">Prepare rejection email</button>' : '') +
      '</div></form>';
    var siteInput = box.querySelector('#master-site_id');
    var trackerInput = box.querySelector('#master-tracker');
    function selectedPlant() {
      return siteInput ? state.sites.find(function (item) { return item.id === siteInput.value; }) : plant;
    }
    var updateProducts = fields.includes('product_id') ? bindMasterProducts('master', products, ticket.product_id, function () {
      return selectedPlant()?.segment || '';
    }, values.product_category) : function () {};
    function updatePlant() {
      var current = selectedPlant();
      var customer = box.querySelector('#master-customer');
      if (customer) {
        customer.readOnly = Boolean(current && !current.is_inbox);
        if (customer.readOnly) customer.value = state.customers.find(function (item) { return item.id === current.customer_id; })?.company_name || '';
      }
      if (trackerInput) trackerInput.innerHTML = selectOptions(masterTrackerOptions(current), trackerInput.value);
      updateProducts();
    }
    if (siteInput) siteInput.onchange = updatePlant;
    updatePlant();
    var alarmActive = box.querySelector('#master-active_alarm');
    if (alarmActive) {
      alarmActive.onchange = function () { box.querySelector('#master-alarm_code').closest('.field').hidden = alarmActive.value !== 'yes'; };
      alarmActive.onchange();
    }
    var approval = box.querySelector('#master-approval');
    if (approval) {
      approval.onchange = function () { box.querySelector('#master-approval_note').closest('.field').hidden = approval.value !== 'approved'; };
      approval.onchange();
    }
    var requestInfo = box.querySelector('#master-request-info');
    if (requestInfo) requestInfo.onclick = function () {
      openTicketMailComposer(ticket, null, null, null, [], null, [],
        'Could you please share the missing information so we can review your service request?').catch(apiError);
    };
    var rejection = box.querySelector('#master-rejection-email');
    if (rejection) rejection.onclick = function () {
      sb.from('email_templates').select('body_html').eq('key', 'master_admin_rejection')
        .eq('lang', 'en').eq('is_active', true).maybeSingle().then(function (result) {
          if (result.error) throw result.error;
          if (!box.isConnected) return;
          var template = new DOMParser().parseFromString(result.data?.body_html ||
            'At this time, we are unable to proceed with your service request for administrative reasons.', 'text/html');
          return openTicketMailComposer(ticket, null, null, null, [], null, [], template.body.textContent);
        }).catch(apiError);
    };
    box.querySelector('form').onsubmit = async function (event) {
      event.preventDefault();
      var submission = event.submitter;
      var isTransition = submission && submission.value === 'transition';
      var inlineError = box.querySelector('[role="alert"]');
      var statusError = document.getElementById('ticket-status-error');
      var errorBox = isTransition ? statusError : inlineError;
      inlineError.hidden = statusError.hidden = true;
      if (submission) submission.disabled = true;
      try {
        var next = isTransition ? document.getElementById('ticket-status-next').value : '';
        if (isTransition && !edges.includes(next)) return;
        var patch = {};
        var custom = Object.assign({}, values);
        if (canEditFields) {
          fields.forEach(function (key) {
            var input = box.querySelector('#master-' + key);
            if (key === 'customer_id') patch.customer_id = masterCustomerId(box.querySelector('#master-customer'), selectedPlant());
            else if (key === 'product_id') {
              patch.product_id = box.querySelector('#master-product').value || null;
              custom.product_category = box.querySelector('#master-product-category').value;
              if (patch.product_id !== ticket.product_id) delete custom.alarm_code;
            } else if (input && ['site_id','tracker','description','serial_number'].includes(key)) {
              patch[key] = input.value || (['tracker','description','serial_number'].includes(key) ? '' : null);
            } else if (input) {
              var value = input.multiple ? Array.from(input.selectedOptions, function (option) { return option.value; }) : input.value.trim();
              if (value.length) custom[key] = value;
              else delete custom[key];
            }
          });
          if (custom.active_alarm === 'no') delete custom.alarm_code;
          if (custom.approval === 'rejected') delete custom.approval_note;
          patch.custom_values = custom;
        }
        if (next) patch.status = next;
        var result = ticket.status === 'manager_approval' && state.profile.aftersales_manager
          ? await sb.rpc('save_master_approval', { p_ticket: ticket.id, p_approval: custom.approval || null,
            p_note: custom.approval_note || null, p_next: next || null })
          : await sb.from('tickets').update(patch).eq('id', ticket.id).eq('status', ticket.status).select('id').single();
        if (result.error) throw result.error;
        await render();
      } catch (error) {
        errorBox.textContent = error.message || t('common.error');
        errorBox.hidden = false;
      } finally { if (submission) submission.disabled = false; }
    };
  }

  function ticketHelp(topic, labelKey, forId) {
    var label = t(labelKey);
    var tipId = 'ticket-help-' + topic;
    return '<span class="ticket-help-anchor">' +
      (forId ? '<label for="' + esc(forId) + '">' + esc(label) + '</label>' : '<span>' + esc(label) + '</span>') +
      '<button class="ticket-help-button" type="button" aria-label="' + esc(t('ticket.help.open', { section: label })) +
      '" aria-describedby="' + tipId + '">?</button>' +
      '<span class="ticket-help-tip" id="' + tipId + '" role="tooltip">' + esc(t('ticket.help.' + topic)) + '</span></span>';
  }

  document.addEventListener('click', function (event) {
    var button = event.target.closest?.('.ticket-help-button');
    var anchor = button?.closest('.ticket-help-anchor');
    document.querySelectorAll('.ticket-help-anchor.is-pinned').forEach(function (item) {
      if (item !== anchor) {
        item.classList.remove('is-pinned');
        item.classList.add('is-dismissed');
      }
    });
    if (!anchor) return;
    event.preventDefault();
    var pinned = anchor.classList.toggle('is-pinned');
    anchor.classList.toggle('is-dismissed', !pinned);
  });

  function resetTicketHelp(event) {
    var anchor = event.target.closest?.('.ticket-help-anchor');
    if (anchor && !anchor.contains(event.relatedTarget)) anchor.classList.remove('is-dismissed');
  }
  document.addEventListener('pointerover', resetTicketHelp);
  document.addEventListener('focusin', resetTicketHelp);
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    document.querySelectorAll('.ticket-help-anchor:is(:hover, :focus-within, .is-pinned)').forEach(function (anchor) {
      anchor.classList.remove('is-pinned');
      anchor.classList.add('is-dismissed');
    });
  });

  var ticketWorkspace = null;

  function ticketWorkspacePanel(key, content) {
    return '<section id="ticket-panel-' + key + '" role="tabpanel" aria-labelledby="ticket-tab-' +
      key + '" tabindex="0" data-ticket-panel="' + key + '">' + content + '</section>';
  }

  function bindTicketWorkspace(view, tabs, active) {
    var buttons = Array.from(tabs.querySelectorAll('[role="tab"]'));
    var panels = Array.from(view.querySelectorAll('[data-ticket-panel]'));
    function show(key) {
      buttons.forEach(function (button) {
        var selected = button.dataset.ticketTab === key;
        button.setAttribute('aria-selected', String(selected));
        button.tabIndex = selected ? 0 : -1;
        button.classList.toggle('active', selected);
      });
      panels.forEach(function (panel) { panel.hidden = panel.dataset.ticketPanel !== key; });
      active.tab = key;
    }
    tabs.onclick = function (event) {
      var button = event.target.closest('[data-ticket-tab]');
      if (button) show(button.dataset.ticketTab);
    };
    tabs.onkeydown = function (event) {
      var index = buttons.indexOf(event.target);
      if (index < 0) return;
      var next;
      switch (event.key) {
        case 'ArrowLeft': next = (index + buttons.length - 1) % buttons.length; break;
        case 'ArrowRight': next = (index + 1) % buttons.length; break;
        case 'Home': next = 0; break;
        case 'End': next = buttons.length - 1; break;
        default: return;
      }
      event.preventDefault();
      show(buttons[next].dataset.ticketTab);
      buttons[next].focus();
    };
    show(active.tab);
    return show;
  }

  async function viewTicketDetail(view, id, target, item) {
    var tr = await sb.from('tickets').select('*').eq('id', id).single();
    if (tr.error || !tr.data) {
      if (await showChatOnly(view, id)) return;
      /* v7.15: a missing or RLS-hidden ticket surfaces PostgREST's raw
         PGRST116 text ("Cannot coerce the result to a single JSON
         object"). Show a friendly notice instead; not-found and
         no-access stay deliberately indistinguishable. */
      view.innerHTML = '<div class="inline-err">' +
        esc(t('detail.notFoundOrNoAccess')) + '</div>' +
        '<button class="btn" id="back-btn">' + esc(t('detail.backToList')) + '</button>';
      document.getElementById('back-btn').onclick = function () { nav('#/tickets'); };
      return;
    }
    var ticket = tr.data;
    if (ticket.mail_merged_into) {
      view.innerHTML = ('<div class="card"><p>' + esc(t('ui.ingresso')) + ' ') + esc(L.formatTicketNo(ticket.ticket_no)) +
        (' ' + esc(t('ui.archiviato.la.conversazione.e.disponibile.nel.ticket.di.destinazione')) + '</p>') +
        '<a class="btn btn-primary" href="#/ticket/' + esc(ticket.mail_merged_into) + ('">' + esc(t('ui.apri.ticket.di.destinazione')) + '</a></div>');
      return;
    }
    // Client-side visibility check mirrors the contract (RLS already filtered).
    if (!L.canViewTicket(ticket, state.profile)) {
      if (await showChatOnly(view, id)) return;
      view.innerHTML = '<div class="inline-err">' + esc(t('common.noPermissionView')) + '</div>';
      return;
    }
    await runEscalationJob([ticket]);
    if (ticket.escalated) {
      var re = await sb.from('tickets').select('escalated').eq('id', id).single();
      if (!re.error && re.data) ticket.escalated = re.data.escalated;
    }

    var cr = await sb.from('ticket_comments').select('*').eq('ticket_id', id).order('created_at');
    var comments = cr.error ? [] : (cr.data || []);
    if (cr.error) apiError(cr.error);
    var ar = await sb.from('ticket_attachments').select('*').eq('ticket_id', id).order('created_at');
    var photos = ar.error ? [] : (ar.data || []);
    if (ar.error) apiError(ar.error);
    /* v8.2: audit events for the timeline (status changes, assignments). */
    var events = [];
    if (state.v82) {
      var evr = await sb.from('ticket_events').select('*').eq('ticket_id', id).order('created_at');
      if (!evr.error) events = evr.data || [];
    }
    await resolveNames(collectIds([ticket]).concat(
      comments.map(function (c) { return c.author_id; }),
      photos.map(function (p) { return p.uploaded_by; }),
      events.map(function (e) { return e.actor_id; }),
      events.filter(function (e) { return e.kind === 'assigned' && e.detail && e.detail.indexOf('u:') === 0; })
        .map(function (e) { return e.detail.slice(2); })
    ));

    var p = state.profile, role = p.role;
    var ctx = L.transitionCtx(ticket, p);
    var transitions = ticketTransitions(ticket, role, ctx);
    var inboxTicket = state.v15 && state.sites.some(function (site) { return site.id === ticket.site_id && site.is_inbox; });
    var canAssign = !inboxTicket && (ticket.workflow_key !== 'master' || ticket.status !== 'closed') && L.can('ticket.assign', role);
    if (inboxTicket) transitions = [];
    var canFieldReport = L.can('ticket.fieldreport', role) && ((role !== 'engineer' && role !== 'tech_manager') || ctx.isAssignee);
    var canEditCore = !inboxTicket && (L.can('ticket.edit.core', role) ||
                      (role === 'customer' && ctx.isCreator && ticket.status === 'open'));
    var canUpload = L.canUploadPhoto(ticket, p);
    var ticketSite = state.sites.find(function (site) { return site.id === ticket.site_id; });
    var canRoute = state.v15 && ticket.status === 'open' && L.can('ticket.edit.core', role);
    var canTriageEmail = state.v25 && canRoute && inboxTicket && ticket.intake_channel === 'email' &&
      ['admin', 'dispatcher'].includes(role);
    var canTakeCharge = state.v15 && !L.responseStoppedAt(ticket) && ticketSite && !ticketSite.is_inbox &&
      !['resolved', 'closed'].includes(ticket.status) &&
      ((ctx.isAssignee && ['engineer', 'tech_manager'].includes(role)) || L.can('ticket.edit.core', role));
    var isCustomer = role === 'customer';
    var externalTechnician = !isCustomer && ticket.assigned_subcontractor_contact_id &&
      state.contacts.find(function (person) { return person.id === ticket.assigned_subcontractor_contact_id; });
    var projectResolution = ((ticketSite || {}).plant_sla || {}).resolution_types || {};
    var showResolution = ['warranty_statement', 'pending_customer', 'resolved', 'closed'].includes(ticket.status);
    var lastResolutionEvent = ticket.workflow_key === 'master' && showResolution
      ? events.slice().reverse().find(function (event) {
          return event.kind === 'status' && (event.detail === 'solution_check → warranty_statement' ||
            / → (troubleshooting|open|verification)$/.test(event.detail || ''));
        }) : null;
    var resolutionReached = ticket.resolved_at ||
      (lastResolutionEvent?.detail === 'solution_check → warranty_statement' ? lastResolutionEvent.created_at : null);
    var resolutionOptions = Object.fromEntries(Object.entries(resolutionTypes()).filter(function (entry) {
      return projectResolution[entry[0]];
    }));
    var canSetResolution = state.v33 && !isCustomer && !inboxTicket &&
      !['resolved', 'closed'].includes(ticket.status) && (['admin', 'dispatcher', 'pm'].includes(role) ||
        (ctx.isAssignee && ['engineer', 'tech_manager'].includes(role)));

    /* ----- SLA badges ----- */
    var clocks = L.ticketSla(resolutionReached ? Object.assign({}, ticket, { resolved_at: resolutionReached }) : ticket);
    function clockCard(key) {
      var c = clocks[key];
      var stopped = key === 'response' ? L.responseStoppedAt(ticket) :
                    key === 'onsite' ? ticket.visited_at : resolutionReached;
      var cls = c.state === 'breached' ? 'sla-breached' :
                c.state === 'warning' ? 'sla-warning' : 'sla-ok';
      var label = c.state === 'breached' ? t('detail.sla.breached') :
                  c.state === 'warning' ? t('detail.sla.warning') : t('detail.sla.ok');
      var sub = stopped ? t('detail.sla.stopped') + ' · ' + fmtDate(stopped) : slaCountdown(c);
      var deadline = { response: ticket.sla_response_at, onsite: ticket.sla_onsite_at, resolution: ticket.sla_resolve_at }[key];
      if (!deadline) return '';
      return '<div class="sla-clock"><div class="clock-name">'  + esc(t('detail.sla.' + key)) + '</div>' +
        '<div class="clock-line">' + badge(cls, label) +
        '<span class="clock-time">' + esc(sub) + '</span></div></div>';
    }

    if (!view.isConnected) return;
    /* ----- header ----- */
    var header =
      '<header class="ticket-header">' +
      '<div class="ticket-header-tools">' +
      '<button class="btn btn-sm" id="back-btn">← ' + esc(t('detail.backToList')) + '</button>' +
      /* v4: print icon is inline SVG (no emoji). */
      /* v5: customers can print their own ticket's service report too —
         the report body filters to public comments only and skips the
         parts section for customers (no part.view). */
      ' <button class="btn btn-sm" id="print-report-btn">' +
        '<span class="note-ic">' + icon('printer', 12) + '</span> ' +
        esc(t('detail.printReport')) + '</button>' +
      (role === 'admin' ? ' <button class="btn btn-sm btn-danger" id="delete-ticket-btn">' +
        esc(t('ticket.delete')) + '</button>' : '') +
      '</div><div class="detail-head"><span class="tnum">' + esc(L.formatTicketNo(ticket.ticket_no)) + '</span>' +
        (ticket.status === 'open' ? badge('status-open', t('ui.statusNew')) : statusBadge(ticket.status, ticket.workflow_key)) + priBadge(ticket.priority) +
        trackerBadge(ticket.tracker) +
        (ticket.is_ltsa ? badge('escalated', t('detail.contractTicket')) : '') +
        (ticket.escalated ? badge('escalated', t('detail.escalated')) : '') +
        '</div>' +
      '<h1 class="detail-title">' + esc(ticketHeading(ticket, state.sites.find(function (site) { return site.id === ticket.site_id; }))) + '</h1>' +
      (!ticket.site_id && ticket.intake_zone_id ? '<p class="ticket-header-meta muted">' +
        esc([zonePath(state.zones.find(function (zone) { return zone.id === ticket.intake_zone_id; })),
          ticket.intake_segment ? segmentLabel(ticket.intake_segment) : ''].filter(Boolean).join(' · ')) + '</p>' : '') +
      (externalTechnician ? '<p class="ticket-header-meta">' + esc(t('company.technician')) + ' · <strong>' +
        esc([externalTechnician.first_name, externalTechnician.last_name].filter(Boolean).join(' ')) + '</strong></p>' : '') +
      (state.v26 && !isCustomer ? '<div id="ticket-communication-heading"></div>' : '') +
      '<div class="ticket-header-actions"><form class="ticket-status-control" id="ticket-status-form">' +
        ticketHelp('status', 'detail.transitions', 'ticket-status-next') + '<div class="mail-actions">' +
        '<select id="ticket-status-next" disabled>' + ticketStatusOptions(ticket, []) + '</select>' +
        '<button class="btn btn-primary btn-sm" type="submit" id="ticket-status-apply" value="transition"' +
        (ticket.workflow_key === 'master' && !isCustomer ? ' form="master-workflow-form"' : '') + ' disabled>' +
        esc(t('common.save')) + '</button></div><div class="inline-err" id="ticket-status-error" role="alert" hidden></div></form>' +
      '<div class="ticket-header-secondary">' +
      (canTriageEmail ? '<button class="btn btn-primary btn-sm" id="link-inbox-email">' +
        esc(t('ticketMail.linkToTicket')) + '</button> ' : '') +
      (canRoute ? '<button class="btn btn-sm" id="route-ticket">' +
        (canTriageEmail ? t('ui.smista.email') : t('ui.route.to.project')) + '</button> ' : '') +
      (canTakeCharge ? ('<button class="btn btn-primary btn-sm" id="take-charge">' + esc(t('ui.take.charge')) + '</button>') : '') +
      (state.v28 && !isCustomer ? '<button class="btn btn-sm" id="ticket-overview-btn">' +
        esc(t('ticketReader.timeline')) + '</button>' : '') +
      '</div></div></header>';
    var masterCard = ticket.workflow_key === 'master' && !isCustomer
      ? '<section class="card" id="master-workflow"></section>' : '';
    var overview = '<div class="t-detail"><div class="ticket-panel-stack">' + masterCard +
        '<div class="card"><div class="ticket-card-heading"><h2>' + ticketHelp('description', 'detail.description') + '</h2>' +
          (canEditCore ? '<button class="btn btn-sm" id="edit-core-btn">' +
            esc(t('detail.editTicket')) + '</button>' : '') + '</div>' +
          '<div class="ticket-description">' + esc(ticket.description || '—') + '</div>' +
          '<dl class="ticket-field-values">' +
            '<div><dt>' + esc(t('detail.serialNumber')) + '</dt><dd>' + esc(ticket.serial_number || '—') + '</dd></div>' +
            (ticket.firmware_version ? '<div><dt>' + esc(t('detail.firmwareVersion')) + '</dt><dd>' + esc(ticket.firmware_version) + '</dd></div>' : '') +
            (ticket.error_code ? '<div><dt>' + esc(t('detail.errorCode')) + '</dt><dd>' + esc(ticket.error_code) + '</dd></div>' : '') +
            (ticket.actions_taken ? '<div><dt>' + esc(t('detail.actionsTaken')) + '</dt><dd>' + esc(ticket.actions_taken) + '</dd></div>' : '') +
            /* v9.1 (#4, R4): tags are a visible, labelled field — the header
               pills only render when tags exist, so an untagged ticket
               showed no tags field at all. */
            (state.v3 ? '<div><dt>' + esc(t('new.field.tags')) + '</dt><dd>' +
              (ticket.tags && ticket.tags.length ? tagPills(ticket.tags) : '—') + '</dd></div>' : '') +
          '</dl>' +
        '</div>' +
        (state.v7 && ticket.workflow_key !== 'master'
          ? '<div class="card"><h2>' + ticketHelp('customFields', 'cf.title') + '</h2>' +
          '<div id="cf-list"><div class="empty">' + esc(t('common.loading')) + '</div></div>' +
          (canEditCore ? '<div style="margin-top:10px"><button class="btn btn-sm" id="cf-edit-btn">' +
            esc(t('common.edit')) + '</button></div>' : '') +
        '</div>'
          : '') +
      '</div><aside class="ticket-panel-stack">' +
        '<div class="card"><h2>' + ticketHelp('sla', 'detail.sla') + '</h2>' +
          (!isCustomer && ticket.first_notified_at ? '<p>' + esc(t('new.notificationTime')) + ' · ' +
            esc(fmtDate(ticket.first_notified_at)) + '</p>' : '') +
          (!isCustomer && ticket.event_started_at ? '<p>' + esc(t('new.eventStartTime')) + ' · ' +
            esc(fmtDate(ticket.event_started_at)) + '</p>' : '') +
          (state.v15 ? ('<p>' + esc(t('ui.first.response')) + ' <strong id="first-response-elapsed"></strong>') +
            (ticket.sla_response_at ? ' ' + t('ui.due') + ' ' + esc(fmtDate(ticket.sla_response_at)) : '') + '</p>' : '') +
          '<div class="sla-clocks">' + clockCard('response') + clockCard('onsite') + (showResolution ? clockCard('resolution') : '') + '</div>' +
          (showResolution && resolutionReached ? '<p>' + esc(t('ui.resolution.time')) + ' · <strong>' +
            esc(L.elapsedHHMM(ticket.first_notified_at || ticket.created_at, resolutionReached)) + '</strong></p>' : '') +
          (showResolution && state.v33 && Object.keys(resolutionOptions).length ? '<div class="field"><label for="ticket-resolution-type">' +
            esc(t('plant.resolutionType')) + '</label><select id="ticket-resolution-type"' +
            (canSetResolution ? '' : ' disabled') + '>' +
            selectOptions(Object.assign({ '': t('ui.select') }, resolutionOptions), ticket.sla_resolution_type) +
            '</select></div>' : '') +
          /* v7.9: contract SLA terms driving these clocks (LTSA tickets). */
          (ticket.is_ltsa && ticket.sla_reaction_minutes == null && state.contracts[ticket.site_id]
            ? '<div class="hint" style="margin-top:8px">' + esc(t('ticket.contractReq')) + '： ' +
              (showResolution ? esc(t('ticket.contractReqLine', {
                resp: state.contracts[ticket.site_id].response_hours != null
                  ? state.contracts[ticket.site_id].response_hours : '—',
                res: state.contracts[ticket.site_id].resolve_hours != null
                  ? state.contracts[ticket.site_id].resolve_hours : '—'
              })) : esc(t('ui.first.response')) + ' · ' +
                esc(state.contracts[ticket.site_id].response_hours ?? '—') + ' ' + esc(t('ui.hours'))) +
              (state.contracts[ticket.site_id].availability_pct != null
                ? ' · ' + esc(t('contract.availability')) + ' ' +
                  esc(String(state.contracts[ticket.site_id].availability_pct)) + '%'
                : '') +
              (state.contracts[ticket.site_id].support_24_7 ? ' · 24/7' : '') +
              '</div>'
            : '') +
        '</div>' +
        '<div class="card"><h2>' + ticketHelp('details', 'common.details') + '</h2>' +
          '<div class="sf-row"><span class="k">' + esc(t('detail.source')) + '</span>' +
            '<span class="v">' + esc(ticketSourceLabel(ticket)) + '</span></div>' +
          '<div class="sf-row"><span class="k">' + esc(t('detail.site')) + '</span>' +
            '<span class="v">' + esc(siteLabel(ticket.site_id)) + '</span></div>' +
          '<div class="sf-row"><span class="k">' + esc(t('detail.createdBy')) + '</span>' +
            '<span class="v">' + esc(displayName(ticket.created_by)) + '</span></div>' +
          '<div class="sf-row"><span class="k">' + esc(t('common.createdAt')) + '</span>' +
            '<span class="v">' + esc(fmtDate(ticket.created_at)) + '</span></div>' +
          '<div class="sf-row"><span class="k">' + esc(t('common.updatedAt')) + '</span>' +
            '<span class="v">' + esc(fmtDate(ticket.updated_at)) + '</span></div>' +
          (ticket.escalated_at ? '<div class="sf-row"><span class="k">' + esc(t('detail.escalated')) + '</span>' +
            '<span class="v">' + esc(fmtDate(ticket.escalated_at)) + '</span></div>' : '') +
        '</div>' +
        (canAssign
          ? '<details class="card ticket-assignment" id="ticket-assignment"><summary>' + ticketHelp('assignment', 'detail.assignment') +
            '<span class="muted"> · ' + esc(ticketAssigneeName(ticket)) +
            '</span></summary><div id="assign-box"><div class="empty">' +
            esc(t('common.loading')) + '</div></div></details>'
          : '<div class="card"><h2>' + ticketHelp('assignment', 'detail.assignment') + '</h2>' +
            '<div class="sf-row"><span class="k">' + esc(t('detail.assignee')) + '</span>' +
              '<span class="v">' + esc(ticketAssigneeName(ticket)) + '</span></div>' +
            '<div class="sf-row"><span class="k">' + esc(t('detail.plannedCheckAt')) + '</span>' +
              '<span class="v">' + esc(fmtDate(ticket.planned_check_at)) + '</span></div>' +
            '</div>') +
        '<details class="card ticket-history" id="ticket-history"><summary>' + ticketHelp('timeline', 'detail.timeline') +
          '</summary><ul class="timeline" id="timeline"></ul></details>' +
      '</aside></div>';
    var communication = '<div class="ticket-panel-stack">' +
        (state.v24 && !isCustomer ? '<section class="card" id="ticket-mail-panel"></section>' : '') +
        (state.v26 && !isCustomer ? '<section class="card" id="ticket-chat-panel"></section>' : '') +
        '<div class="card"><h2>' + ticketHelp('comments', 'detail.comments') + '</h2>' +
          '<div class="tabs" id="comment-tabs">' +
            '<button data-tab="public" class="active">' + esc(t('detail.comments.public')) + '</button>' +
            (isCustomer ? '' : '<button data-tab="internal">' + esc(t('detail.comments.internal')) + '</button>') +
          '</div>' +
          (isCustomer ? '' : '<div class="hint" style="font-size:12px;color:var(--text-muted);margin-bottom:8px">' +
            esc(t('detail.comments.internalOnly')) + '</div>') +
          '<div id="comment-list"></div>' +
          '<div class="field" style="margin-top:10px"><textarea id="comment-input" placeholder="' +
            esc(t('detail.comments.addPh')) + '"></textarea></div>' +
          (state.v29 && !isCustomer ? '<div id="task-mention" class="task-mention" hidden><label>' + esc(t('task.mention')) +
            '<select id="task-person"><option value="">—</option></select></label>' +
            '<label><input type="checkbox" id="task-assign" disabled> ' + esc(t('task.assign')) + '</label></div>' : '') +
          '<div class="form-actions" style="margin-top:0"><button class="btn btn-primary btn-sm" id="comment-post">' +
            esc(t('detail.comments.post')) + '</button></div>' +
        '</div>' + '</div>';
    var people = !isCustomer && state.v8tc
      ? '<div class="card"><h2>' + ticketHelp('people', 'detail.people') + '</h2>' +
        '<div id="tk-people-list"><div class="empty">' + esc(t('common.loading')) + '</div></div>' +
        (state.v52 && ticketSite && !inboxTicket ? '<button type="button" class="btn btn-sm ticket-people-defaults" id="tk-add-project-watchers">' +
          esc(t('project.watchers.addDefaults')) + '</button>' : '') +
        '<details class="ticket-people-add" id="tk-add-people"><summary>' + esc(t('ticket.people.add')) + '</summary>' +
          '<div class="field"><label for="tk-contact-add">' + esc(t('detail.contacts')) + '</label>' +
            '<div class="ticket-people-controls"><select id="tk-contact-add"></select>' +
            '<button class="btn btn-sm" id="tk-contact-add-btn">+ ' + esc(t('common.add')) + '</button>' +
            '<button class="btn btn-sm" id="tk-contact-new-btn">+ ' + esc(t('contacts.new')) + '</button></div></div>' +
          '<div class="field"><label for="tk-watcher-add">' + esc(t('ticket.people.internalWatcher')) + '</label>' +
            '<div class="ticket-people-controls"><select id="tk-watcher-add"></select>' +
            '<button class="btn btn-sm" id="tk-watcher-add-btn">+ ' + esc(t('common.add')) + '</button></div></div>' +
          (state.sites.some(projectWatcherSettingsAvailable) ? '<div class="field"><label for="tk-contact-watcher-add">' +
            esc(t('project.watchers.addContact')) + '</label><div class="ticket-people-controls">' +
            '<select id="tk-contact-watcher-add"></select><button class="btn btn-sm" id="tk-contact-watcher-btn">+ ' +
            esc(t('common.add')) + '</button></div></div>' : '') + '</details></div>'
      : '';
    if (people) communication = '<div class="t-detail">' + communication +
      '<aside class="ticket-panel-stack">' + people + '</aside></div>';
    var work = '<div class="ticket-panel-stack">' +
      (state.v29 && !isCustomer ? '<section class="card" id="ticket-task-panel"></section>' : '') +
        (state.v3 && !isCustomer
          ? '<div class="card"><h2>' + ticketHelp('related', 'detail.relatedTickets') + '</h2>' +
            '<div id="related-list"><div class="empty">' + esc(t('common.loading')) + '</div></div>' +
            '<div style="margin-top:10px"><button class="btn btn-sm" id="link-ticket-btn">+ ' +
              esc(t('detail.linkTicket')) + '</button></div></div>'
          : '') +
        /* v7.10: master/sub-tickets (parent_ticket_id hierarchy). */
        (!isCustomer && state.v7
          ? '<div class="card"><h2>' + ticketHelp('subTickets', 'ticket.subTickets') + '</h2>' +
            '<div id="sub-list"><div class="empty">' + esc(t('common.loading')) + '</div></div>' +
            '<div style="margin-top:10px;display:flex;gap:8px">' +
              (ticket.workflow_key !== 'master' || ticket.status === 'resolution'
                ? '<button class="btn btn-sm" id="new-sub-btn">+ ' + esc(t('ticket.newSub')) + '</button>' : '') +
            '</div></div>'
          : '') +
        '<div class="card"><h2>' + ticketHelp('fieldReport', 'detail.fieldReport') + '</h2>' +
          '<dl class="kv">' +
            '<dt>' + esc(t('detail.visitedAt')) + '</dt><dd>' + esc(fmtDate(ticket.visited_at)) + '</dd>' +
            '<dt>' + esc(t('detail.problemCategory')) + '</dt><dd>' + esc(ticket.problem_category || '—') + '</dd>' +
            '<dt>' + esc(t('detail.resolution')) + '</dt><dd style="white-space:pre-wrap">' + esc(ticket.resolution || '—') + '</dd>' +
          '</dl>' +
          (canFieldReport ? '<div style="margin-top:10px"><button class="btn btn-sm" id="fieldreport-btn">' +
            esc(t('common.edit')) + '</button></div>' : '') +
        '</div>' +
        '<div id="parts-block"></div>' +
        (state.v3 && !isCustomer
          ? '<div class="card"><h2 class="section-title">' + ticketHelp('fieldActivity', 'detail.fieldActivity') + '</h2>' +
            '<div class="fact-grid">' +
              '<div class="fact"><span class="fact-label">' + esc(t('detail.onsiteFrom')) + '</span>' +
                '<span class="fact-value">' + esc(ticket.onsite_from ? fmtDate(ticket.onsite_from) : '—') + '</span></div>' +
              '<div class="fact"><span class="fact-label">' + esc(t('detail.onsiteTo')) + '</span>' +
                '<span class="fact-value">' + esc(ticket.onsite_to ? fmtDate(ticket.onsite_to) : '—') + '</span></div>' +
            '</div>' +
            '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">' +
              '<button class="btn btn-sm" id="onsite-edit-btn">' + esc(t('detail.setOnsiteDates')) + '</button>' +
              (canAssign ? '<button class="btn btn-sm btn-primary" id="book-resource-btn">' +
                esc(t('detail.bookResource')) + '</button>' : '') +
            '</div></div>'
          : '') +
      '</div>';
    var documents = '<div class="ticket-panel-stack">' +
        (state.v37 ? '<section class="card" id="ticket-repository"></section>' : '') +
        /* v7.11: service reports (mandatory before close, with signature). */
        (!isCustomer && state.v7
          ? '<div class="card"><h2>' + ticketHelp('serviceReport', 'ticket.serviceReport') + '</h2>' +
            '<div id="report-list"><div class="empty">' + esc(t('common.loading')) + '</div></div>' +
            '<div style="margin-top:10px"><button class="btn btn-sm btn-primary" id="report-upload-btn">' +
              esc(t('ticket.uploadReport')) + '</button></div></div>'
          : '') +
        '<div class="card"><h2>' + ticketHelp('photos', 'detail.photos') + '</h2>' +
          '<div id="photo-gallery"></div>' +
          (canUpload
            ? '<div style="margin-top:10px"><input type="file" id="photo-input" accept="image/*,video/*" multiple>' +
              '<div class="hint" style="font-size:12px;color:var(--text-muted);margin:6px 0">' +
              esc(t('detail.photos.hint')) + '</div>' +
              '<button class="btn btn-sm btn-primary" id="photo-upload-btn">' + esc(t('common.upload')) + '</button></div>'
            : '') +
        '</div>' +
      '</div>';
    var location = window.location.hash;
    if (ticketWorkspace?.id === id && ticketWorkspace.location === location) {
      target = item = null;
    } else {
      ticketWorkspace = { id: id, location: location,
        tab: target === 'task' ? 'work' : ['email', 'chat'].includes(target) ? 'communication' : 'overview' };
    }
    var sections = [
      ['overview', t('sites.tabOverview'), overview],
      ['communication', t('ticket.tab.communications'), communication],
      ['work', t('nav.group.work'), work],
      ['documents', t('repository.documents'), documents]
    ];
    view.classList.add('ticket-detail-page');
    view.innerHTML = header + '<div class="tabs ticket-workspace-tabs" role="tablist" aria-label="' +
      esc(t('common.details')) + '">' + sections.map(function (entry) {
        return '<button type="button" id="ticket-tab-' + entry[0] + '" role="tab" data-ticket-tab="' + entry[0] +
          '" aria-controls="ticket-panel-' + entry[0] + '">' + esc(entry[1]) + '</button>';
      }).join('') + '</div>' + sections.map(function (entry) {
        return ticketWorkspacePanel(entry[0], entry[2]);
      }).join('');
    var showTab = bindTicketWorkspace(view, view.querySelector('.ticket-workspace-tabs'), ticketWorkspace);
    var communicationLink = view.querySelector('#ticket-communication-heading');
    if (communicationLink) communicationLink.onclick = function () {
      showTab('communication');
      view.querySelector('#ticket-tab-communication').focus();
    };
    if (ticket.workflow_key === 'master' && !isCustomer) {
      var statusInput = view.querySelector('#ticket-status-next');
      statusInput.addEventListener('change', function () {
        if (statusInput.value !== ticket.status) showTab('overview');
      });
      view.querySelector('#ticket-status-apply').addEventListener('click', function () { showTab('overview'); });
    }
    renderTicketRepository(view.querySelector('#ticket-repository'), ticket).catch(apiError);
    var resolutionSelect = document.getElementById('ticket-resolution-type');
    if (resolutionSelect && canSetResolution) resolutionSelect.onchange = async function () {
      resolutionSelect.disabled = true;
      try {
        var result = await sb.from('tickets').update({ sla_resolution_type: resolutionSelect.value || null })
          .eq('id', ticket.id).select('id').single();
        if (result.error) throw result.error;
        if (view.isConnected) render();
      } catch (error) {
        apiError(error);
        resolutionSelect.value = ticket.sla_resolution_type || '';
        resolutionSelect.disabled = false;
      }
    };

    if (state.v15) {
      var elapsed = document.getElementById('first-response-elapsed');
      var updateElapsed = function () {
        elapsed.textContent = L.elapsedHHMM(ticket.first_notified_at || ticket.created_at, L.responseStoppedAt(ticket));
      };
      updateElapsed();
      if (!L.responseStoppedAt(ticket)) {
        var clockId = setInterval(function () {
          if (!elapsed.isConnected) { clearInterval(clockId); return; }
          updateElapsed();
        }, 1000);
      }
    }
    if (canTriageEmail) document.getElementById('link-inbox-email').onclick = function () {
      openInboxEmailTriage(ticket, 'merge');
    };
    if (canRoute) document.getElementById('route-ticket').onclick = function () {
      if (canTriageEmail) openInboxEmailTriage(ticket);
      else openTicketRouting(ticket);
    };
    if (canTakeCharge) document.getElementById('take-charge').onclick = async function () {
      this.disabled = true;
      try {
        var result = await sb.rpc('take_ticket_in_charge', { p_ticket_id: ticket.id });
        if (result.error) throw result.error;
        render();
      } catch (error) { apiError(error); this.disabled = false; }
    };
    document.getElementById('back-btn').onclick = function () { nav('#/tickets'); };
    var deleteButton = view.querySelector('#delete-ticket-btn');
    if (deleteButton) deleteButton.onclick = function () { openTicketDelete(ticket); };
    /* v3 F9: print report (staff only). */
    var prBtn = document.getElementById('print-report-btn');
    if (prBtn) prBtn.onclick = function () { printServiceReport(ticket, comments, photos, events); };
    renderPartsBlock(ticket);

    /* ----- edit core fields ----- */
    if (canEditCore) {
      document.getElementById('edit-core-btn').onclick = function () {
        openTicketEditModal(ticket, function () { render(); });
      };
    }

    /* ----- field report modal ----- */
    if (canFieldReport) {
      document.getElementById('fieldreport-btn').onclick = function () {
        openFieldReportModal(ticket, function () { render(); });
      };
    }

    /* ----- assignment ----- */
    if (canAssign) renderAssignBox(ticket, function () { render(); });

    /* ----- v3 I2: field activity dates + resource booking ----- */
    var oseBtn = document.getElementById('onsite-edit-btn');
    if (oseBtn) oseBtn.onclick = function () {
      openOnsiteDatesModal(ticket, function () { render(); });
    };
    var brBtn = document.getElementById('book-resource-btn');
    if (brBtn) brBtn.onclick = function () {
      openBookResourceModal(ticket, function () { render(); });
    };

    /* ----- transitions ----- */
    if (ticket.workflow_key !== 'master' || isCustomer) {
      bindTicketStatusControl(view, ticket, transitions);
      view.querySelector('#ticket-status-form').onsubmit = async function (event) {
        event.preventDefault();
        var btn = view.querySelector('#ticket-status-apply');
        var select = view.querySelector('#ticket-status-next');
        var to = select.value;
        var allowed = ticketTransitions(ticket, role, L.transitionCtx(ticket, state.profile));
        if (allowed.indexOf(to) === -1) return;
        btn.disabled = true;
        select.disabled = true;
        try {
          /* v7.11: close gate — a service report (with customer signature)
             must be uploaded before the ticket can be closed.
             v12 (M9-06): approval sub-tickets are exempt — they are
             internal approvals of a parts issue and never carry a service
             report; without the exemption a rejection (→closed) would be
             impossible and the parent-close rule could never be satisfied. */
          if (to === 'closed' && state.v7 && !(state.v12 && L.isApprovalSubTicket(ticket))) {
            var gate = L.canCloseTicket(ticket, photos, ticket.custom_values);
            if (!gate.ok) {
              toast(t(gate.reason === 'signature_missing' ? 'ticket.signatureMissing'
                                                          : 'ticket.reportRequired'), 'error');
              btn.disabled = false; return;
            }
          }
          /* v12 (M9-06, §6.7): a parent ticket cannot close while any of
             its approval sub-tickets is still open (neither approved nor
             rejected). A query failure is reported, not silently ignored. */
          if (to === 'closed' && state.v12) {
            var subs = await sb.from('tickets').select('id,status,source_transaction_id')
              .eq('parent_ticket_id', ticket.id);
            if (subs.error) { apiError(subs.error); btn.disabled = false; return; }
            if (L.hasOpenApprovalSubTickets(subs.data || [])) {
              toast(t('parts.approval.closeBlocked'), 'error');
              btn.disabled = false; return;
            }
          }
          /* v12.1 (M9-06): approving a returned issue must be blocked
             BEFORE the status change. finalize() always fails for a
             returned issue, and the old "status first" flow left the
             sub-ticket resolved with no deduction — a false approval
             record. A fetch failure is reported, not silently ignored. */
          if (to === 'resolved' && state.v12 && L.isApprovalSubTicket(ticket) && ticket.source_transaction_id) {
            var txn = await sb.from('part_transactions').select('reservation_status')
              .eq('id', ticket.source_transaction_id);
            if (txn.error) { apiError(txn.error); btn.disabled = false; return; }
            var txnRow = (txn.data || [])[0];
            if (txnRow && txnRow.reservation_status === 'returned') {
              toast(t('parts.approval.alreadyReturned'), 'error');
              btn.disabled = false; return;
            }
          }
          var transitionValues = null;
          if (missingTrackerFields(ticket, to, ticket.custom_values)) {
            transitionValues = await new Promise(function (resolve) {
              promptCustomTicketValues(ticket, to, function (values) { resolve(values); }, function () { resolve(null); });
            });
            if (!transitionValues) { btn.disabled = false; return; }
          }
          var patch = { status: to };
          if (transitionValues) patch.custom_values = transitionValues;
          // v2: resolved_at is set when entering resolved OR pending_customer
          // (customer confirmation); cleared when rework starts.
          if (to === 'resolved' || to === 'pending_customer') {
            patch.resolved_at = new Date().toISOString();
          }
          if (to === 'in_progress' &&
              (ticket.status === 'resolved' || ticket.status === 'pending_customer')) {
            patch.resolved_at = null;
          }
          // v2: closed_at is set when entering closed.
          if (to === 'closed') patch.closed_at = new Date().toISOString();
          var r = await sb.from('tickets').update(patch).eq('id', ticket.id).eq('status', ticket.status).select('id').single();
          if (r.error) throw r.error;
          /* v12 (M9-06, §6.8): approval sub-ticket inventory linkage.
             Status first, inventory second: if the finalize/release RPC
             fails, the status change already stands and the reservation
             stays held (no over-issue), and the dispatcher retries by
             moving the sub-ticket back and approving/rejecting again —
             the RPCs are idempotent, so the retry is safe. Doing it the
             other way round (inventory first) would be worse: a failed
             status update after a successful finalize could never be
             undone by a later rejection. A DB trigger was rejected for
             the same reason — it would couple inventory to every status
             write (bulk/recompute paths included) and a trigger failure
             would block legitimate status changes. */
          var invErr = null;
          if (state.v12 && L.isApprovalSubTicket(ticket)) {
            var invAction = L.approvalInventoryAction(to);
            if (invAction && ticket.source_transaction_id) {
              var ir = await sb.rpc(invAction === 'finalize'
                ? 'finalize_part_reservation' : 'release_part_reservation',
                { p_transaction_id: ticket.source_transaction_id });
              if (ir.error) invErr = ir.error;
            }
          }
          /* v6.2 item 15: notify status change (separate from assignment
             notifications — that path never reaches here). */
          notifyTicketEvent('status_changed', Object.assign({}, ticket, { status: to }), null);
          /* v8.2: audit event so the timeline shows every transition. */
          await logTicketEvent(ticket.id, 'status', ticket.status + ' → ' + to);
          /* v3 F7: reopening a closed ticket leaves an internal timeline note
             (internal ⇒ does not stop the response clock). */
          if (ticket.status === 'closed' && to === 'open') {
            try {
              await sb.from('ticket_comments').insert({
                ticket_id: ticket.id, author_id: state.profile.id,
                body: t('detail.reopened', { name: state.profile.display_name || state.profile.email }),
                is_internal: true
              });
            } catch (e) { apiError(e); }
          }
          if (invErr) toast(t('parts.approval.inventoryFailed'), 'error');
          else toast(t('detail.transition.done'), 'ok');
          render();
        } catch (e) {
          var errorBox = view.querySelector('#ticket-status-error');
          errorBox.textContent = translateRpcError(e.message || t('common.error'));
          errorBox.hidden = false;
        } finally {
          select.disabled = false;
          btn.disabled = select.value === ticket.status;
        }
      };
    }

    /* ----- photos ----- */
    renderGallery(photos, ticket);
    if (canUpload) {
      document.getElementById('photo-upload-btn').onclick = async function () {
        var input = document.getElementById('photo-input');
        var files = Array.prototype.slice.call(input.files || []);
        if (!files.length) return;
        /* v5 P4: hard media limits against the already-attached files. */
        var existingVideos = photos.filter(function (p) {
          return (p.content_type || '').indexOf('video/') === 0;
        }).length;
        var limErrs = L.checkMediaLimits(files.map(function (f) {
          return { name: f.name, size: f.size, type: f.type };
        }), existingVideos, photos.length);
        if (limErrs.length) { toast(mediaLimitMsg(limErrs[0]), 'error'); return; }
        var btn = this; btn.disabled = true; btn.textContent = t('common.uploading');
        try {
          for (var i = 0; i < files.length; i++) {
            await uploadPhoto(ticket, await prepareUploadFile(files[i]));
          }
          toast(t('detail.photoUploaded'), 'ok');
          render();
        } catch (e) { apiError(e); btn.disabled = false; btn.textContent = t('common.upload'); }
      };
    }

    /* ----- comments ----- */
    var activeTab = 'public';
    function renderComments() {
      var list = comments.filter(function (c) {
        return activeTab === 'public' ? !c.is_internal : c.is_internal;
      });
      document.getElementById('comment-list').innerHTML = list.length
        ? list.map(function (c) {
            return '<div class="comment' + (c.is_internal ? ' internal' : '') + '">' +
              '<div class="meta"><b>' + esc(displayName(c.author_id)) + '</b>' +
              '<span>' + esc(fmtDate(c.created_at)) + '</span>' +
              (c.is_internal ? badge('status-pending', t('detail.comments.internal')) : '') + '</div>' +
              '<div class="body">' + esc(c.body) + '</div></div>';
          }).join('')
        : '<div class="empty">—</div>';
    }
    renderComments();
    document.querySelectorAll('#comment-tabs button').forEach(function (b) {
      b.onclick = function () {
        document.querySelectorAll('#comment-tabs button').forEach(function (x) { x.classList.remove('active'); });
        b.classList.add('active');
        activeTab = b.getAttribute('data-tab');
        renderComments();
      };
    });
    document.getElementById('comment-post').onclick = async function () {
      var bodyEl = document.getElementById('comment-input');
      var body = bodyEl.value.trim();
      if (!body) return;
      var isInternal = activeTab === 'internal';
      if (isInternal && !L.canPostInternal(state.profile)) {
        toast(t('common.noPermission'), 'error'); return;
      }
      var btn = this; btn.disabled = true;
      try {
        var person = view.querySelector('#task-person');
        var ins = person && person.value ? await sb.rpc('post_targeted_ticket_comment', {
          p_ticket: ticket.id, p_body: body, p_internal: isInternal,
          p_person: person.value, p_task: view.querySelector('#task-assign').checked
        }) : await sb.from('ticket_comments').insert({
          ticket_id: ticket.id, author_id: state.profile.id,
          body: body, is_internal: isInternal
        });
        if (ins.error) throw ins.error;
        /* v6.2 item 15: notify comment; internal comments stay inside
           staff (no customers, no external contacts/remote addresses). */
        notifyTicketEvent('comment_added', ticket, { comment: body },
          { staffOnly: isInternal });
        // First PUBLIC comment stops the response clock (contract §4).
        if (!isInternal && !ticket.first_notified_at && !ticket.responded_at) {
          var up = await sb.from('tickets')
            .update({ responded_at: new Date().toISOString() }).eq('id', ticket.id);
          if (!up.error) toast(t('detail.comments.firstPublic'), 'ok');
        }
        toast(t('detail.comments.posted'), 'ok');
        render();
      } catch (e) { apiError(e); btn.disabled = false; }
    };

    /* ----- timeline (synthesized — no audit table in v1 contract) ----- */
    var timelineButton = document.getElementById('ticket-overview-btn');
    if (timelineButton) timelineButton.onclick = function () { openTicketOverviewTimeline(ticket, events); };
    renderTimeline(ticket, comments, photos, events);
    if (ticket.workflow_key === 'master' && !isCustomer) await renderMasterWorkflow(ticket, ticketSite);
    if (state.v3 && !isCustomer) loadRelatedTickets(ticket.id);
    if (!isCustomer && state.v7) loadSubTickets(ticket);
    if (!isCustomer && state.v8tc) loadTicketPeople(ticket);
    /* v7.11: service reports + v7.14 custom fields */
    if (!isCustomer && state.v7) loadServiceReports(ticket);
    if (state.v7) renderCustomFieldValues(ticket);
    if (state.v26 && !isCustomer) await Promise.all([
      renderTicketMail(ticket), renderTicketChat(ticket), refreshCommunicationHeading(ticket)
    ]);
    else if (state.v24 && !isCustomer) await renderTicketMail(ticket);
    var cfBtn = document.getElementById('cf-edit-btn');
    if (cfBtn) cfBtn.onclick = function () { openCustomFieldsModal(ticket, function () { render(); }); };
    var ruBtn = document.getElementById('report-upload-btn');
    if (ruBtn) ruBtn.onclick = function () {
      openServiceReportModal(ticket, function () { render(); });
    };
    if (state.v29 && !isCustomer) await Promise.all([
      bindTaskMention(ticket, view), renderTicketTasks(ticket, target === 'task' ? item : null)
    ]);
    if (view.isConnected && !isCustomer && item && (target === 'email' || target === 'chat')) {
      var message = target === 'email' ? view.querySelector('#ticket-mail-panel [data-email-open="' + CSS.escape(item) + '"]') :
        view.querySelector('#chat-' + CSS.escape(item));
      if (message) {
        var thread = message.closest('[data-ticket-thread]');
        if (thread) thread.open = true;
        if (target === 'chat') {
          message.tabIndex = -1;
          message.classList.add('chat-timeline-focus');
        }
        message.focus({ preventScroll: true });
        message.scrollIntoView({ block: 'center' });
        if (target === 'email') message.click();
      } else toast(t('detail.notFoundOrNoAccess'), 'error');
    }
    var nsb = document.getElementById('new-sub-btn');
    if (nsb) nsb.onclick = function () {
      if (ticket.workflow_key === 'master') {
        var close = openModal('New sub-ticket', masterField('Type', 'master-sub-kind', masterSelect('master-sub-kind', MASTER_SUBTICKETS)),
          '<button class="btn btn-primary" id="master-sub-continue">Continue</button>');
        document.getElementById('master-sub-continue').onclick = function () {
          var kind = document.getElementById('master-sub-kind').value;
          if (!kind) return;
          close();
          newTicketPrefill = { parentTicketId: ticket.id, siteId: ticket.site_id, subticketKind: kind,
            title: MASTER_SUBTICKETS[kind] + ' — ' + ticket.title };
          nav('#/new');
        };
        return;
      }
      /* v7.10: spare-part approval sub-ticket goes to HQ (dispatcher/admin). */
      newTicketPrefill = {
        parentTicketId: ticket.id,
        siteId: ticket.site_id,
        tracker: 'spare',
        title: t('tracker.spare') + ' — ' + ticket.title
      };
      nav('#/new');
    };
  }

  /* v7.11: service reports list (attachments kind='service_report'). */
  async function loadServiceReports(ticket) {
    var box = document.getElementById('report-list');
    if (!box) return;
    try {
      var r = await sb.from('ticket_attachments').select('*')
        .eq('ticket_id', ticket.id).eq('kind', 'service_report').order('created_at');
      if (r.error) throw r.error;
      var rows = r.data || [];
      if (!rows.length) {
        box.innerHTML = '<div class="inline-warn">' + esc(t('ticket.reportRequired')) + '</div>';
        return;
      }
      box.innerHTML = rows.map(function (a) {
        var signed = a.meta && a.meta.signed;
        return '<div class="related-row"><span class="ttl">' + esc(a.file_name || 'report') + '</span> ' +
          badge(signed ? 'sla-ok' : 'sla-warning',
            esc(t(signed ? 'ticket.signed' : 'ticket.signatureMissing'))) +
          ' <span class="muted">' + esc(fmtDate(a.created_at)) + '</span></div>';
      }).join('');
    } catch (e) {
      box.innerHTML = '<div class="inline-err">' + esc(translateRpcError(e.message || t('common.error'))) + '</div>';
    }
  }

  /**
   * v7.11: service-report upload modal — file upload + customer signature pad.
   * The signature is drawn on a canvas and stored (data URL) in the
   * attachment meta; canCloseTicket() gates the close transition.
   */
  function openServiceReportModal(ticket, done) {
    var body =
      '<div class="field"><label>' + esc(t('ticket.serviceReport')) + '</label>' +
        '<input type="file" id="sr-file" accept=".pdf,.doc,.docx,image/*"></div>' +
      '<div class="field"><label>' + esc(t('ticket.signHere')) + '</label>' +
        '<canvas id="sr-sig" width="520" height="160" style="border:1px solid var(--border);border-radius:6px;touch-action:none;width:100%"></canvas>' +
        '<div style="margin-top:6px"><button class="btn btn-sm" id="sr-clear">' +
          esc(t('ticket.clearSig')) + '</button> ' +
          '<label style="font-weight:normal"><input type="checkbox" id="sr-signed"> ' +
          esc(t('ticket.signed')) + '</label></div></div>';
    var close = openModal(t('ticket.uploadReport'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>', true);
    document.getElementById('m-cancel').onclick = close;
    var canvas = document.getElementById('sr-sig');
    var ctx2 = canvas.getContext('2d');
    var drawing = false, hasDrawn = false;
    function pos(e) {
      var r = canvas.getBoundingClientRect();
      var src = e.touches ? e.touches[0] : e;
      return { x: (src.clientX - r.left) * (canvas.width / r.width),
               y: (src.clientY - r.top) * (canvas.height / r.height) };
    }
    /* v7.2: ANY stroke start (pointer/mouse/touch) marks the pad as drawn.
       Previously hasInk was only set inside move() after a mouse/touch
       down, so pointer-driven input (and a simple tap) never registered
       and the saved report kept reporting "signature missing". */
    function down(e) {
      drawing = true; hasDrawn = true;
      var p = pos(e); ctx2.beginPath(); ctx2.moveTo(p.x, p.y); e.preventDefault();
    }
    function move(e) {
      if (!drawing) return;
      var p = pos(e); ctx2.lineTo(p.x, p.y); ctx2.strokeStyle = '#1f2937'; ctx2.lineWidth = 2; ctx2.stroke();
      hasDrawn = true;
    }
    function up() { drawing = false; }
    canvas.addEventListener('pointerdown', down); canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('mousedown', down); canvas.addEventListener('mousemove', move);
    canvas.addEventListener('mouseup', up); canvas.addEventListener('mouseleave', up);
    canvas.addEventListener('touchstart', down); canvas.addEventListener('touchmove', move);
    canvas.addEventListener('touchend', up);
    document.getElementById('sr-clear').onclick = function () {
      ctx2.clearRect(0, 0, canvas.width, canvas.height); hasDrawn = false;
    };
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var fileEl = document.getElementById('sr-file');
        var file = fileEl.files && fileEl.files[0];
        if (!file) { toast(t('new.fillRequired'), 'error'); btn.disabled = false; return; }
        /* v7.2: ink on the pad alone attests the signature (previously
           signed required the checkbox AND ink, so a drawn signature was
           still saved as unsigned). The checkbox remains as a manual
           attestation for reports the customer signed on paper. */
        var signed = hasDrawn || document.getElementById('sr-signed').checked;
        var path = L.photoPath(ticket.id, file.name);
        /* v7.3: no uid segment — with uid the path is deterministic
           (ticket/user/filename), so re-saving the same file hits the SAME
           storage object and upsert's UPDATE leg is RLS-denied (the bucket
           has no UPDATE policy). A random unique path keeps every save a
           pure INSERT, exactly like uploadPhoto. */
        var up = await sb.storage.from('ticket-photos').upload(path, file, {
          contentType: file.type || 'application/octet-stream', upsert: true
        });
        if (up.error) throw up.error;
        var ins = await sb.from('ticket_attachments').insert({
          ticket_id: ticket.id, storage_path: path, file_name: file.name,
          content_type: file.type || null, size_bytes: file.size || null,
          uploaded_by: state.profile.id, kind: 'service_report',
          meta: { signed: signed, signature: hasDrawn ? canvas.toDataURL('image/png') : null }
        });
        if (ins.error) throw ins.error;
        toast(t('ticket.reportSaved'), 'ok');
        close(); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  /** v7.14: render this ticket's custom-field values (read-only list). */
  function renderCustomFieldValues(ticket) {
    var box = document.getElementById('cf-list');
    if (!box) return;
    var values = ticket.custom_values || {};
    var fields = fieldsForTicketState(ticket, ticket.status).filter(function (field) {
      return L.fieldDepVisible(field, values);
    });
    if (!fields.length) {
      box.closest('.card').hidden = true;
      return;
    }
    box.innerHTML = '<dl class="ticket-field-values">' + fields.map(function (f) {
      var v = values[f.key];
      var label = customFieldLabel(f);
      var disp;
      if (f.type === 'checkbox') disp = v ? '✓' : '—';
      else if (f.type === 'checklist') disp = Array.isArray(v) ? esc(v.join(', ')) : '—';
      else if (f.type === 'signature') disp = v ? '✓' : '—';
      else disp = v == null || v === '' ? '—' : esc(String(v));
      return '<div' + (f.type === 'textarea' ? ' class="ticket-field-wide"' : '') + '><dt>' + esc(label) +
        (L.fieldRequiredIn(f, ticket.status) ? '<span class="req">*</span>' : '') + '</dt><dd>' + disp + '</dd></div>';
    }).join('') + '</dl>';
  }

  function customFieldInput(f, values, status, prefix) {
    var label = customFieldLabel(f);
    var v = values[f.key];
    if (f.workflow_mode === 'readonly') {
      return '<div class="field"><label>' + esc(label) + (' · ' + esc(t('ui.read.only')) + '</label><div>') +
        esc(Array.isArray(v) ? v.join(', ') : v == null || v === '' ? '—' : String(v)) + '</div></div>';
    }
    var opts = Array.isArray(f.options) ? f.options : [];
    var inner;
    switch (f.type) {
      case 'textarea':
        inner = '<textarea id="' + prefix + 'cf-' + esc(f.key) + '" style="height:70px">' + esc(v == null ? '' : v) + '</textarea>';
        break;
      case 'number':
        inner = '<input type="number" step="any" id="' + prefix + 'cf-' + esc(f.key) + '" value="' + esc(v == null ? '' : v) + '">';
        break;
      case 'date':
        inner = '<input type="date" id="' + prefix + 'cf-' + esc(f.key) + '" value="' + esc(v == null ? '' : v) + '">';
        break;
      case 'url':
        inner = '<input type="url" id="' + prefix + 'cf-' + esc(f.key) + '" value="' + esc(v == null ? '' : v) + '">';
        break;
      case 'dropdown':
        inner = '<select id="' + prefix + 'cf-' + esc(f.key) + '"><option value=""></option>' + opts.map(function (o) {
          return '<option value="' + esc(o) + '"' + (String(v) === String(o) ? ' selected' : '') + '>' +
            esc(o) + '</option>';
        }).join('') + '</select>';
        break;
      case 'checkbox':
        inner = '<input type="checkbox" id="' + prefix + 'cf-' + esc(f.key) + '"' + (v ? ' checked' : '') + '>';
        break;
      case 'checklist':
        inner = opts.map(function (o) {
          var on = Array.isArray(v) && v.indexOf(o) !== -1;
          return '<label style="display:block;font-weight:normal"><input type="checkbox" class="' + prefix + 'cf-cl-' +
            esc(f.key) + '" value="' + esc(o) + '"' + (on ? ' checked' : '') + '> ' + esc(o) + '</label>';
        }).join('');
        break;
      case 'signature':
        inner = '<input type="text" id="' + prefix + 'cf-' + esc(f.key) + '" placeholder="data:…" value="' +
          esc(v ? '✓' : '') + '" disabled>';
        break;
      default:
        inner = '<input type="text" id="' + prefix + 'cf-' + esc(f.key) + '" value="' + esc(v == null ? '' : v) + '">';
    }
    return '<div class="field" id="' + prefix + 'cfw-' + esc(f.key) + '"><label>' + esc(label) +
      (L.fieldRequiredIn(f, status) ? '<span class="req">*</span>' : '') + '</label>' + inner + '</div>';
  }

  function bindCustomTicketInputs(container, fields, values, prefix) {
    function read() {
      var out = Object.assign({}, values || {});
      fields.forEach(function (field) {
        if (field.workflow_mode === 'readonly' || field.type === 'signature') return;
        var wrapper = container.querySelector('#' + prefix + 'cfw-' + CSS.escape(field.key));
        var input = wrapper && wrapper.querySelector('#' + prefix + 'cf-' + CSS.escape(field.key));
        if (field.type === 'checklist' && wrapper) {
          out[field.key] = Array.from(wrapper.querySelectorAll('input:checked'), function (entry) { return entry.value; });
        } else if (input) {
          out[field.key] = field.type === 'checkbox' ? input.checked : input.value.trim();
        }
      });
      return out;
    }
    function refresh() {
      var current = read();
      fields.forEach(function (field) {
        var wrapper = container.querySelector('#' + prefix + 'cfw-' + CSS.escape(field.key));
        if (wrapper) wrapper.hidden = !L.fieldDepVisible(field, current);
      });
    }
    container.oninput = refresh;
    container.onchange = refresh;
    refresh();
    return read;
  }

  function promptCustomTicketValues(ticket, status, onSave, onCancel) {
    var fields = fieldsForTicketState(ticket, status);
    var values = ticket.custom_values || {};
    var close = openModal(t('cf.title'), '<div id="cf-editor" class="ticket-field-grid">' + fields.map(function (field) {
      return customFieldInput(field, values, status, '');
    }).join('') + '</div>',
    '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
    '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    var read = bindCustomTicketInputs(document.getElementById('cf-editor'), fields, values, '');
    var cancel = function () { close(); if (onCancel) onCancel(); };
    document.getElementById('m-cancel').onclick = cancel;
    document.getElementById('m-x').onclick = cancel;
    document.getElementById('m-back').onclick = function (event) { if (event.target === this) cancel(); };
    document.getElementById('m-save').onclick = async function () {
      this.disabled = true;
      try {
        var out = read();
        if (L.validateCustomValues(fields, out, status).length) throw new Error(t('cf.invalid'));
        await onSave(out);
        close();
      } catch (error) { apiError(error); this.disabled = false; }
    };
  }

  function openCustomFieldsModal(ticket, done) {
    promptCustomTicketValues(ticket, ticket.status, async function (values) {
      var result = await sb.from('tickets').update({ custom_values: values }).eq('id', ticket.id)
        .eq('status', ticket.status).select('id').single();
      if (result.error) throw result.error;
      done();
    });
  }

  function ticketPersonRow(person, id, open, badges, actions) {
    var fields = [
      ['contacts.email', person.email], ['contacts.phone', person.phone], ['contacts.role', person.role]
    ].filter(function (field) { return field[1]; });
    return '<details class="ticket-contact-row" id="' + esc(id) + '"' + (open ? ' open' : '') + '>' +
      '<summary><span class="ticket-contact-line"><span class="ticket-contact-identity"><strong>' + esc(person.name) + '</strong>' +
      (person.company ? '<span class="muted">' + esc(person.company) + '</span>' : '') + '</span>' +
      '<span class="ticket-people-badges">' + badges + '</span></span></summary>' +
      '<div class="ticket-contact-details">' +
      (fields.length ? '<dl>' + fields.map(function (field) {
        return '<div><dt>' + esc(t(field[0])) + '</dt><dd>' + esc(field[1]) + '</dd></div>';
      }).join('') + '</dl>' : '<span class="muted">' + esc(t('common.none')) + '</span>') +
      actions + '</div></details>';
  }

  /* v8: related contacts + watchers on the ticket detail page. */
  async function loadTicketPeople(ticket) {
    var box = document.getElementById('tk-people-list');
    if (!box) return;
    try {
      var results = await Promise.all([
        sb.from('ticket_contacts').select('*').eq('ticket_id', ticket.id),
        sb.from('ticket_watchers').select('*').eq('ticket_id', ticket.id),
        sb.from('profiles').select('id,display_name,email,role').eq('is_active', true).order('display_name')
      ]);
      if (!box.isConnected) return;
      var failure = results[0].error || results[1].error;
      if (failure) throw failure;
      var links = results[0].data || [];
      var watchers = results[1].data || [];
      var profiles = results[2].data || [];
      var profileById = new Map(profiles.map(function (user) {
        state.nameCache[user.id] = user.display_name || user.email;
        return [user.id, user];
      }));
      await resolveNames(watchers.map(function (watcher) { return watcher.user_id; }));
      if (!box.isConnected) return;
      var expanded = new Set(Array.from(box.querySelectorAll('details[open]'), function (row) { return row.id; }));
      var linkedIds = new Set(links.map(function (link) { return link.contact_id; }));
      var watcherIds = new Set(watchers.map(function (watcher) { return watcher.user_id; }));
      var contactWatcherIds = new Set(links.filter(function (link) {
        return link.team_watcher || link.manual_watcher;
      }).map(function (link) { return link.contact_id; }));
      var directory = state.contacts || [];
      var watcherBadge = badge('ticket-person-watcher', t('ticketReader.watcher'));
      var contactBadge = badge('ticket-person-contact', t('groups.type.contact'));

      var people = links.flatMap(function (link) {
        var contact = directory.find(function (person) { return person.id === link.contact_id; });
        if (!contact) return [];
        var company = (state.subcontractors || []).find(function (entry) { return entry.id === contact.subcontractor_id; }) ||
          (state.customers || []).find(function (entry) { return entry.id === contact.customer_id; });
        var id = 'ticket-contact-' + link.id;
        var name = [contact.first_name, contact.last_name].filter(Boolean).join(' ') || t('groups.type.contact');
        var badges = contactBadge + (contactWatcherIds.has(contact.id) ? watcherBadge : '');
        var actions = '<button type="button" class="btn btn-sm" data-tcdel="' + esc(link.id) + '">' +
          esc(t('ticket.people.remove')) + '</button>';
        if (link.manual_watcher) actions += ' <button type="button" class="btn btn-sm" data-contact-watcher-remove="' +
          esc(link.id) + '">' + esc(t(link.team_watcher ? 'ticket.people.removeManualWatcher' : 'ticket.people.removeWatcher')) +
          '</button>';
        return [{ name: name, html: ticketPersonRow(Object.assign({}, contact, {
          name: name, company: company?.company_name || contact.company
        }), id, expanded.has(id), badges, actions) }];
      });
      watchers.forEach(function (watcher) {
        var profile = profileById.get(watcher.user_id);
        var name = displayName(watcher.user_id);
        var id = 'ticket-watcher-' + watcher.id;
        people.push({ name: name, html: ticketPersonRow({
          name: name, email: profile?.email, role: profile?.role ? t('role.' + profile.role) : ''
        }, id, expanded.has(id), watcherBadge,
          '<button type="button" class="btn btn-sm" data-twdel="' + esc(watcher.id) + '">' +
          esc(t('ticket.people.removeWatcher')) + '</button>') });
      });
      people.sort(function (left, right) { return left.name.localeCompare(right.name, currentLocale()); });
      box.innerHTML = people.map(function (person) { return person.html; }).join('') || '<div class="empty">—</div>';

      var contactOptions = directory.filter(function (contact) { return !linkedIds.has(contact.id); });
      var watcherOptions = profiles.filter(function (user) { return user.role !== 'customer' && !watcherIds.has(user.id); });
      var contactWatcherOptions = directory.filter(function (contact) {
        return contact.is_active !== false && !contactWatcherIds.has(contact.id);
      });
      function fill(id, rows, label) {
        var select = document.getElementById(id);
        if (!select) return null;
        var previous = select.value;
        select.replaceChildren(new Option(t('common.none'), ''));
        rows.forEach(function (row) { select.add(new Option(label(row), row.id)); });
        if (rows.some(function (row) { return row.id === previous; })) select.value = previous;
        return select;
      }
      function contactLabel(contact) {
        return [contact.first_name, contact.last_name].filter(Boolean).join(' ') || contact.email || '—';
      }
      var cSel = fill('tk-contact-add', contactOptions, contactLabel);
      var wSel = fill('tk-watcher-add', watcherOptions, function (user) { return user.display_name || user.email; });
      var contactWatcher = fill('tk-contact-watcher-add', contactWatcherOptions, contactLabel);

      async function change(button, write) {
        button.disabled = true;
        try {
          var result = await write();
          if (result.error) throw result.error;
          if (box.isConnected) await loadTicketPeople(ticket);
        } catch (error) { apiError(error); }
        finally { button.disabled = false; }
      }
      var addDefaults = document.getElementById('tk-add-project-watchers');
      if (addDefaults) addDefaults.onclick = function () {
        change(addDefaults, async function () {
          var result = await sb.rpc('add_ticket_project_watchers', { p_ticket: ticket.id });
          if (!result.error) toast(t('common.saved'), 'ok');
          return result;
        });
      };
      box.querySelectorAll('[data-tcdel]').forEach(function (button) {
        button.onclick = function () {
          change(button, function () { return sb.from('ticket_contacts').delete().eq('id', button.dataset.tcdel); });
        };
      });
      box.querySelectorAll('[data-twdel]').forEach(function (button) {
        button.onclick = function () {
          change(button, function () { return sb.from('ticket_watchers').delete().eq('id', button.dataset.twdel); });
        };
      });
      box.querySelectorAll('[data-contact-watcher-remove]').forEach(function (button) {
        button.onclick = function () {
          change(button, function () { return sb.from('ticket_contacts').update({ manual_watcher: false })
            .eq('id', button.dataset.contactWatcherRemove); });
        };
      });
      var caBtn = document.getElementById('tk-contact-add-btn');
      if (caBtn) caBtn.onclick = function () {
        if (!cSel?.value) return;
        change(caBtn, function () {
          return sb.from('ticket_contacts').insert({ ticket_id: ticket.id, contact_id: cSel.value, added_by: state.profile.id });
        });
      };
      var cnBtn = document.getElementById('tk-contact-new-btn');
      if (cnBtn) cnBtn.onclick = function () {
        openQuickContactModal(async function (contact) {
          if (!contact?.id) return;
          await change(cnBtn, function () {
            return sb.from('ticket_contacts').insert({ ticket_id: ticket.id, contact_id: contact.id, added_by: state.profile.id });
          });
        });
      };
      var waBtn = document.getElementById('tk-watcher-add-btn');
      if (waBtn) waBtn.onclick = function () {
        if (!wSel?.value) return;
        change(waBtn, function () {
          return sb.from('ticket_watchers').insert({ ticket_id: ticket.id, user_id: wSel.value, added_by: state.profile.id });
        });
      };
      var addContactWatcher = document.getElementById('tk-contact-watcher-btn');
      if (addContactWatcher) addContactWatcher.onclick = function () {
        if (!contactWatcher?.value) return;
        change(addContactWatcher, function () {
          return sb.from('ticket_contacts').upsert({
            ticket_id: ticket.id, contact_id: contactWatcher.value, added_by: state.profile.id, manual_watcher: true
          }, { onConflict: 'ticket_id,contact_id' });
        });
      };
    } catch (error) {
      if (box.isConnected) box.innerHTML = '<div class="inline-err">' + esc(translateRpcError(error.message || t('common.error'))) + '</div>';
    }
  }

  /* v7.10: load child tickets (parent_ticket_id) + show their status. */
  async function loadSubTickets(ticket) {
    var box = document.getElementById('sub-list');
    if (!box) return;
    try {
      /* v12 (M9-06): the approval badge needs source_transaction_id; the
         column does not exist on an un-migrated backend, so gate the select. */
      var subCols = state.v12
        ? 'id,ticket_no,title,status,tracker,assigned_to,source_transaction_id' + (masterEnabled() ? ',subticket_kind' : '')
        : 'id,ticket_no,title,status,tracker,assigned_to';
      var r = await sb.from('tickets').select(subCols)
        .eq('parent_ticket_id', ticket.id).order('created_at');
      if (r.error) throw r.error;
      var rows = r.data || [];
      /* v8.4: a sub-ticket shows its parent at the top of this card
         (the parent link used to be invisible from the child). */
      var parentHtml = '';
      if (ticket.parent_ticket_id) {
        var pr = await sb.from('tickets').select('id,ticket_no,title,status')
          .eq('id', ticket.parent_ticket_id).single();
        if (!pr.error && pr.data) {
          parentHtml = '<div class="related-row"><span class="muted">' +
            esc(t('ticket.parentTicket')) + ':</span> ' +
            '<a href="#/ticket/' + pr.data.id + '" class="tnum">' +
              esc(L.formatTicketNo(pr.data.ticket_no)) + '</a> ' +
            '<span class="ttl">' + esc(pr.data.title) + '</span> ' +
            statusBadge(pr.data.status) + '</div>';
        }
      }
      if (!rows.length && !parentHtml) {
        box.innerHTML = '<div class="empty">—</div>';
        return;
      }
      await resolveNames(rows.map(function (x) { return x.assigned_to; }));
      box.innerHTML = parentHtml + rows.map(function (x) {
        return '<div class="related-row">' +
          '<a href="#/ticket/' + x.id + '" class="tnum">' + esc(L.formatTicketNo(x.ticket_no)) + '</a> ' +
          (x.subticket_kind ? badge('contract', MASTER_SUBTICKETS[x.subticket_kind]) : trackerBadge(x.tracker)) + ' ' +
          /* v12 (M9-06): approval sub-tickets carry the approval badge. */
          (state.v12 && x.source_transaction_id ? badge('contract', t('parts.approval.badge')) + ' ' : '') +
          '<span class="ttl">' + esc(x.title) + '</span> ' + statusBadge(x.status) +
          (x.assigned_to ? ' <span class="muted">' + esc(displayName(x.assigned_to)) + '</span>' : '') +
          '</div>';
      }).join('');
    } catch (e) {
      box.innerHTML = '<div class="inline-err">' + esc(translateRpcError(e.message || t('common.error'))) + '</div>';
    }
  }

  function ticketAssigneeName(ticket) {
    var contact = ticket.assigned_subcontractor_contact_id &&
      state.contacts.find(function (person) { return person.id === ticket.assigned_subcontractor_contact_id; });
    if (ticket.assigned_to) return displayName(ticket.assigned_to);
    return contact ? [contact.first_name, contact.last_name].filter(Boolean).join(' ') || contact.email : t('common.none');
  }

  async function renderAssignBox(ticket, done) {
    var box = document.getElementById('assign-box');
    var res;
    var eligibleRoles = state.v52 ? ['admin','dispatcher','pm','engineer','tech_manager'] : ['engineer','tech_manager'];
    try {
      /* v4: extra columns feed the assignment recommendation. */
      res = await sb.from('profiles').select('id,display_name,email,country,country_code,regions,skills,remote_capable')
        .in('role', eligibleRoles).eq('is_active', true).order('display_name');
    } catch (e) { res = { error: e }; }
    if (!box || !box.isConnected) return;
    if (res.error) {
      box.innerHTML = '<div class="inline-err">' + esc(res.error.message || t('common.error')) + '</div>';
      return;
    }
    var engs = res.data || [];
    engs.forEach(function (e) { state.nameCache[e.id] = e.display_name || e.email; });
    /* v4: REAL ranking — region match first, then name (L.rankEngineers). */
    var site = (state.sites || []).filter(function (x) { return x.id === ticket.site_id; })[0] || {};
    var siteRegion = L.regionOfCountry(site.country);
    var dedicated = dedicatedProjectGroup(site);
    var teamIds = dedicated ? new Set(teamMemberIds(dedicated.id, 'profile')) : null;
    if (state.v44) {
      var candidates = await sb.rpc('ticket_assignment_candidates', { p_ticket: ticket.id });
      if (!box.isConnected) return;
      if (candidates.error) {
        box.innerHTML = '<div class="inline-err">' + esc(candidates.error.message) + '</div>';
        return;
      }
      var allowed = new Set((candidates.data || []).map(function (candidate) { return candidate.id; }));
      engs = engs.filter(function (engineer) { return allowed.has(engineer.id); });
    } else if (teamIds) {
      engs = engs.filter(function (engineer) { return teamIds.has(engineer.id); });
    }
    var ranked = L.rankEngineers(engs, site.country);
    var technicians = state.v36 ? subcontractorTechnicians(site) : [];
    var subcontractorAssignment = state.v36 && (technicians.length || ticket.assigned_subcontractor_contact_id);
    var vendor = state.v36 && state.subcontractors.find(function (company) { return company.id === site.subcontractor_id; });
    var assigned = Boolean(ticket.assigned_to || ticket.assigned_subcontractor_contact_id);
    box.innerHTML =
      '<dl class="kv" style="margin-bottom:12px">' +
        '<dt>' + esc(t('detail.assignee')) + '</dt><dd>' + esc(ticketAssigneeName(ticket)) + '</dd>' +
        '<dt>' + esc(t('detail.plannedCheckAt')) + '</dt><dd>' + esc(fmtDate(ticket.planned_check_at)) + '</dd>' +
        /* v6.1: routed support group on the assignee card. */
        (state.v61
          ? '<dt>' + esc(t('detail.assignedGroup')) + '</dt><dd>' +
            esc(ticket.assigned_group_id ? groupName(ticket.assigned_group_id) : '—') + '</dd>'
          : '') +
      '</dl>' +
      (state.v61
        ? '<div class="field"><label>' + esc(t('detail.assignedGroup')) + '</label>' +
          '<select id="assign-group"' + (dedicated ? ' disabled' : '') + '><option value="">' + esc(t('common.none')) + '</option>' +
          state.groups.filter(function (g) { return g.is_active !== false; }).map(function (g) {
            return '<option value="' + g.id + '"' +
              ((dedicated ? dedicated.id : ticket.assigned_group_id) === g.id ? ' selected' : '') + '>' + esc(g.name) + '</option>';
          }).join('') + '</select></div>'
        : '') +
      '<div class="field"><label>' + esc(t(state.v52 ? 'assign.internalStaff' : 'assign.ranked')) +
        (siteRegion ? ' <span class="muted">· ' + esc(t('assign.siteRegion')) + ': ' +
          esc(regionName(siteRegion)) + '</span>' : '') + '</label>' +
        (ranked.length ? candidateListHtml(ranked, ticket.assigned_to, 'assign-eng') :
          '<p class="hint">' + esc(t('assign.noInternalStaff')) + '</p>') + '</div>' +
      '<div class="field"><label>' + esc(t('detail.plannedCheckAt')) + '</label>' +
        '<input type="datetime-local" id="assign-planned" value="' + fmtInputDateTime(ticket.planned_check_at) + '"></div>' +
      (subcontractorAssignment ? '<div class="field"><label for="assign-subcontractor-tech">' +
        esc(t('company.technician')) + (vendor ? ' · ' + esc(vendor.company_name) : '') +
        '</label><select id="assign-subcontractor-tech">' +
        subcontractorTechnicianOptions(site, ticket.assigned_subcontractor_contact_id || '') +
        '</select><button class="btn btn-sm" id="assign-subcontractor-save">' + esc(t('common.save')) +
        '</button></div>' : vendor && state.v52
          ? '<p class="hint">' + esc(t('assign.noVendorTechnicians', { company: vendor.company_name })) + '</p>' : '') +
      '<div class="form-actions">' +
        '<button class="btn btn-primary btn-sm" id="assign-btn">' +
          esc(assigned ? t('detail.reassign') : t('detail.assign')) + '</button>' +
        (ticket.assigned_to ? '<button class="btn btn-sm" id="unassign-btn">' + esc(t('detail.unassign')) + '</button>' : '') +
      '</div>';
    var saveTechnician = document.getElementById('assign-subcontractor-save');
    if (saveTechnician) saveTechnician.onclick = async function () {
      saveTechnician.disabled = true;
      try {
        var id = document.getElementById('assign-subcontractor-tech').value || null;
        var patch = { assigned_subcontractor_contact_id: id };
        if (dedicated && id) patch.assigned_to = null;
        var result = await sb.from('tickets').update(patch)
          .eq('id', ticket.id).select('id').single();
        if (result.error) throw result.error;
        if (id) {
          var person = technicians.find(function (contact) { return contact.id === id; });
          if (person) await logTicketEvent(ticket.id, 'assigned',
            [person.first_name, person.last_name].filter(Boolean).join(' ') || person.email);
        }
        await render();
      } catch (error) { apiError(error); saveTechnician.disabled = false; }
    };
    document.getElementById('assign-btn').onclick = async function () {
      var engId = candidateValue('assign-eng');
      /* v6.1: the ticket can be routed to a support group even without
         picking an individual engineer. */
      var gsel = document.getElementById('assign-group');
      var gid = gsel ? (gsel.value || null) : null;
      if (!engId && !(state.v61 && gid)) { toast(t('users.pickEngineer'), 'error'); return; }
      var planned = document.getElementById('assign-planned').value;
      var btn = this; btn.disabled = true;
      try {
        var patch = { planned_check_at: planned ? new Date(planned).toISOString() : null };
        if (engId) {
          patch.assigned_to = engId;
          if (dedicated) patch.assigned_subcontractor_contact_id = null;
        }
        if (state.v61) patch.assigned_group_id = gid;
        // Assigning from "open" also moves the ticket to "assigned" (contract §5).
        if (ticket.workflow_key !== 'master' && ticket.status === 'open' && ticketTrackerAllows(ticket, 'assigned') &&
            trackerTransitionAllows(ticket, 'assigned') && !missingTrackerFields(ticket, 'assigned', ticket.custom_values)) {
          patch.status = 'assigned';
        }
        var r = await sb.from('tickets').update(patch).eq('id', ticket.id).select('id').single();
        if (r.error) throw r.error;
        /* v6.2 item 15: notify assignment (single event — the implied
           open→assigned status change does not send a second mail). */
        notifyTicketEvent('ticket_assigned', Object.assign({}, ticket, patch), null);
        /* v8.2: audit events (detail stores 'u:<userId>' / 'g:<groupId>'
           for assignments so names resolve at render time). */
        if (patch.assigned_to) logTicketEvent(ticket.id, 'assigned', 'u:' + patch.assigned_to);
        else if (patch.assigned_group_id) logTicketEvent(ticket.id, 'assigned', 'g:' + patch.assigned_group_id);
        if (patch.status) logTicketEvent(ticket.id, 'status', ticket.status + ' → ' + patch.status);
        toast(t('common.saved'), 'ok');
        done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
    var un = document.getElementById('unassign-btn');
    if (un) un.onclick = function () {
      /* v9.1 (#6, R4): window.confirm blocks the JS thread and hung the
         page twice in automated browsers — use the in-app modal instead. */
      var closeUn = openModal(t('detail.unassign'), t('detail.unassignConfirm'),
        '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
        '<button class="btn btn-primary" id="m-ok">' + esc(t('common.confirm')) + '</button>');
      document.getElementById('m-cancel').onclick = closeUn;
      document.getElementById('m-ok').onclick = async function () {
        try {
          // "assigned → open" is an allowed transition for dispatcher/admin.
          var allowed = ticketTransitions(ticket, state.profile.role,
            L.transitionCtx(ticket, state.profile));
          var isMaster = ticket.workflow_key === 'master';
          if (!isMaster && allowed.indexOf('open') === -1) { toast(t('common.noPermission'), 'error'); closeUn(); return; }
          var patch = isMaster ? { assigned_to: null } : { assigned_to: null, status: 'open' };
          var r = await sb.from('tickets').update(patch).eq('id', ticket.id);
          if (r.error) throw r.error;
          if (!isMaster) logTicketEvent(ticket.id, 'status', ticket.status + ' → open');
          toast(t('common.saved'), 'ok');
          closeUn();
          done();
        } catch (e) { closeUn(); apiError(e); }
      };
    };
  }

  /* v5 P4: human-readable message for a checkMediaLimits rejection. */
  function mediaLimitMsg(err) {
    if (err.key === 'videoSize') return t('media.limit.videoSize').replace('{name}', err.file);
    if (err.key === 'videoCount') return t('media.limit.videoCount');
    return t('media.limit.fileCount');
  }

  /* v5 P3: client-side image compression (Supabase free tier = 1GB).
     Images larger than IMAGE_MAX_DIM px are downscaled and re-encoded
     as JPEG 0.8; small images and non-images pass through untouched. */
  function prepareUploadFile(file) {
    return new Promise(function (resolve) {
      var isImg = (file.type || '').indexOf('image/') === 0;
      if (!isImg || typeof Image === 'undefined' || !document.createElement('canvas').getContext) {
        resolve(file); return;
      }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var ts = L.computeTargetSize(img.naturalWidth || img.width,
          img.naturalHeight || img.height, L.IMAGE_MAX_DIM);
        if (!ts) { resolve(file); return; } /* small enough — keep original */
        try {
          var cv = document.createElement('canvas');
          cv.width = ts.w; cv.height = ts.h;
          cv.getContext('2d').drawImage(img, 0, 0, ts.w, ts.h);
          cv.toBlob(function (blob) {
            if (!blob) { resolve(file); return; }
            var nm = file.name.replace(/\.[^.]+$/, '') + '.jpg';
            try { resolve(new File([blob], nm, { type: 'image/jpeg' })); }
            catch (e) { resolve(file); }
          }, 'image/jpeg', 0.8);
        } catch (e) { resolve(file); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }

  async function uploadPhoto(ticket, file) {
    var path = L.photoPath(ticket.id, file.name);
    var up = await sb.storage.from('ticket-photos').upload(path, file, {
      contentType: file.type || 'application/octet-stream', upsert: true
    });
    if (up.error) throw up.error;
    var ins = await sb.from('ticket_attachments').insert({
      ticket_id: ticket.id, storage_path: path, file_name: file.name,
      content_type: file.type || null, size_bytes: file.size || null,
      uploaded_by: state.profile.id
    });
    if (ins.error) {
      // Roll back the orphaned object — best effort.
      try { await sb.storage.from('ticket-photos').remove([path]); } catch (e) {}
      throw ins.error;
    }
  }

  async function renderGallery(photos, ticket) {
    var el = document.getElementById('photo-gallery');
    if (!photos.length) { el.innerHTML = '<div class="empty">' + esc(t('detail.photos.empty')) + '</div>'; return; }
    el.innerHTML = '<div class="empty">' + esc(t('common.loading')) + '</div>';
    var items = [];
    for (var i = 0; i < photos.length; i++) {
      var ph = photos[i], url = null;
      try {
        var s = await sb.storage.from('ticket-photos').createSignedUrl(ph.storage_path, 3600);
        if (!s.error) url = s.data.signedUrl;
      } catch (e) {}
      items.push({ ph: ph, url: url });
    }
    el.innerHTML = '<div class="gallery">' + items.map(function (it) {
      var ph = it.ph;
      /* v5 P4: videos render as <video>, images as before. */
      var isVideo = (ph.content_type || '').indexOf('video/') === 0;
      var media = it.url
        ? (isVideo
          ? '<video controls preload="metadata" src="' + esc(it.url) + '" class="gv"></video>'
          : '<a href="' + esc(it.url) + '" target="_blank" rel="noopener"><img src="' + esc(it.url) + '" alt=""></a>')
        : '<div class="empty">—</div>';
      return '<div class="photo">' + media +
        '<div class="pmeta" title="' + esc(ph.file_name || '') + '">' +
          esc(ph.file_name || ph.storage_path) + '<br>' + esc(fmtDate(ph.created_at)) + '</div>' +
        (L.canViewTicket(ticket, state.profile)
          ? '<button class="btn btn-sm btn-danger pdel" data-del="' + ph.id + '" data-path="' + esc(ph.storage_path) + '">✕</button>'
          : '') +
      '</div>';
    }).join('') + '</div>';
    /* v7.2: ONE delegated handler on the gallery container. The old
       per-button onclick bindings were attached to nodes built after
       several awaits and were stranded whenever the gallery HTML was
       rebuilt, leaving the ✕ visible but inert. The container node
       itself survives innerHTML rebuilds, and onclick assignment keeps
       repeat renders idempotent. Steps unchanged: confirm → delete the
       ticket_attachments row → remove the storage object → re-render. */
    el.onclick = function (e) {
      var b = e.target;
      while (b && b !== el && !(b.getAttribute && b.getAttribute('data-del'))) b = b.parentNode;
      if (!b || b === el) return;
      var delId = b.getAttribute('data-del'), delPath = b.getAttribute('data-path');
      (async function () {
        if (!window.confirm(t('detail.deletePhotoConfirm'))) return;
        try {
          var dr = await sb.from('ticket_attachments').delete().eq('id', delId);
          if (dr.error) throw dr.error;
          try { await sb.storage.from('ticket-photos').remove([delPath]); } catch (e2) {}
          toast(t('common.deleted'), 'ok');
          render();
        } catch (e3) { apiError(e3); }
      })();
    };
  }

  /* v3 U7: icon timeline — each event kind gets its own icon dot + color,
     so status changes, assignments, part issues and notes are instantly
     distinguishable (matters for LTSA penalty disputes). */
  /* v3 U7: icon timeline — each event kind gets its own icon dot + color,
     so status changes, assignments, part issues and notes are instantly
     distinguishable (matters for LTSA penalty disputes).
     v4: the emoji entries are inline SVG (same icon set as the duty badges);
     the plain glyphs stay as text. */
  var TL_ICONS = {
    created: '＋', responded: '↗', visited: '⚒', escalated: '⚠',
    resolved: '✓', closed: '■', status: '⇄', assigned: '↦',
    comment: icon('message', 12), internal: icon('lock', 12), photo: icon('camera', 12)
  };
  /* v8.2: 'open → assigned' style detail → localized status names.
     Unknown keys (custom workflows) fall back to the raw key. */
  var TL_STATUS_KEYS = ['open', 'assigned', 'in_progress', 'on_site',
    'pending_customer', 'resolved', 'closed', 'hq_approval'];
  function statusLabelPair(detail, workflow) {
    if (!detail) return '';
    return detail.split(' → ').map(function (s) {
      return workflow === 'master' ? ticketStatusName(s, workflow) :
        TL_STATUS_KEYS.indexOf(s) !== -1 ? t('status.' + s) : s;
    }).join(' → ');
  }
  function renderTimeline(ticket, comments, photos, events) {
    var el = document.getElementById('timeline');
    var ev = [];
    function add(ts, label, kind) { if (ts) ev.push({ ts: ts, label: label, kind: kind || 'created' }); }
    add(ticket.created_at, t('detail.tl.created'), 'created');
    add(L.responseStoppedAt(ticket), t('detail.tl.responded'), 'responded');
    add(ticket.visited_at, t('detail.tl.visited'), 'visited');
    add(ticket.escalated_at, t('detail.tl.escalated'), 'escalated');
    add(ticket.resolved_at || (ticket.workflow_key !== 'master' && ticket.status === 'closed' ? ticket.updated_at : null),
      t('detail.tl.resolved'), 'resolved');
    add(ticket.closed_at, t('detail.tl.closed'), 'closed');
    /* v8.2: audit events (status transitions + assignments). */
    (events || []).forEach(function (e) {
      var who = e.actor_id ? ' — ' + displayName(e.actor_id) : '';
      if (e.kind === 'status') {
        add(e.created_at, t('detail.tl.status') + ': ' + statusLabelPair(e.detail, ticket.workflow_key) + who, 'status');
      } else if (e.kind === 'assigned') {
        var target = '';
        if (e.detail && e.detail.indexOf('u:') === 0) target = displayName(e.detail.slice(2));
        else if (e.detail && e.detail.indexOf('g:') === 0) target = groupName(e.detail.slice(2));
        else target = e.detail || '';
        add(e.created_at, t('detail.tl.assigned') + ': ' + target + who, 'assigned');
      }
    });
    comments.forEach(function (c) {
      add(c.created_at, t('detail.tl.comment') + ' — ' + displayName(c.author_id) +
        (c.is_internal ? ' (' + t('detail.comments.internal') + ')' : ''),
        c.is_internal ? 'internal' : 'comment');
    });
    photos.forEach(function (p) {
      add(p.created_at, t('detail.tl.photo') + ' — ' + (p.file_name || ''), 'photo');
    });
    ev.sort(function (a, b) { return new Date(b.ts) - new Date(a.ts); });
    el.innerHTML = ev.map(function (e) {
      var ic = TL_ICONS[e.kind] || TL_ICONS.created;
      return '<li><i class="tl-ic k-' + e.kind + '">' + ic + '</i>' + esc(e.label) +
        '<div class="t-time">' + esc(fmtDate(e.ts)) + '</div></li>';
    }).join('') || '<li>—</li>';
  }

  /* v3 F9: printable service report. A print-only #print-report div is
     populated on click; @media print shows ONLY that div (sidebar/topbar/
     buttons/nav hidden). Includes public comments only — internal notes
     never go on the customer-facing report. */
  async function printServiceReport(ticket, comments, attachments, events) {
    attachments = attachments || [];
    var pr = document.getElementById('print-report');
    if (!pr) {
      pr = document.createElement('div');
      pr.id = 'print-report';
      document.body.appendChild(pr);
    }
    /* v5: customers have no part.view — skip the parts section for them. */
    var showParts = state.profile.role !== 'customer';
    /* parts used on this ticket */
    var txRows = '';
    if (showParts) {
    try {
      var trx = await sb.from('part_transactions').select('*').eq('ticket_id', ticket.id).order('created_at');
      var txs = trx.error ? [] : (trx.data || []);
      if (txs.length) {
        var pids = [];
        txs.forEach(function (x) { if (x.part_id && pids.indexOf(x.part_id) === -1) pids.push(x.part_id); });
        var pmap = {};
        if (pids.length) {
          try {
            var pr2 = await sb.from('spare_parts').select('id,code,name,unit').in('id', pids);
            (pr2.error ? [] : (pr2.data || [])).forEach(function (p) { pmap[p.id] = p; });
          } catch (e) {}
        }
        txRows = txs.map(function (x) {
          var p = pmap[x.part_id] || {};
          return '<tr><td>' + esc(p.code || '—') + '</td><td>' + esc(p.name || '') + '</td>' +
            '<td>' + esc(String(x.qty_delta)) + ' ' + esc(p.unit || '') + '</td>' +
            '<td>' + esc(fmtDate(x.created_at)) + '</td><td>' + esc(x.note || '') + '</td></tr>';
        }).join('');
      }
    } catch (e) { /* parts section renders empty — non-fatal */ }
    } /* end if (showParts) */
    /* status history (oldest first) */
    var hist = [];
    function hadd(ts, label) { if (ts) hist.push({ ts: ts, label: label }); }
    hadd(ticket.created_at, t('detail.tl.created'));
    hadd(L.responseStoppedAt(ticket), t('detail.tl.responded'));
    hadd(ticket.visited_at, t('detail.tl.visited'));
    hadd(ticket.resolved_at || (ticket.status === 'closed' ? ticket.updated_at : null), t('detail.tl.resolved'));
    hadd(ticket.closed_at, t('detail.tl.closed'));
    /* v8.2: audit status transitions join the printed history. */
    (events || []).forEach(function (e) {
      if (e.kind === 'status') hadd(e.created_at, t('detail.tl.status') + ': ' + statusLabelPair(e.detail, ticket.workflow_key));
    });
    hist.sort(function (a, b) { return new Date(a.ts) - new Date(b.ts); });
    /* public comments only */
    var pubComments = (comments || []).filter(function (c) { return !c.is_internal; });
    /* v7.12/7.14: photos for the report (signed URLs, images only) + custom fields. */
    var imgRows = attachments.filter(function (a) {
      return (a.content_type || '').indexOf('image/') === 0 && a.storage_path;
    });
    var imgUrls = [];
    for (var ii = 0; ii < imgRows.slice(0, 12).length; ii++) {
      try {
        var sg = await sb.storage.from('ticket-photos').createSignedUrl(imgRows[ii].storage_path, 3600);
        if (!sg.error && sg.data) imgUrls.push(sg.data.signedUrl);
      } catch (e) {}
    }
    var cfVals = ticket.custom_values || {};
    var cfFields = fieldsForTicketState(ticket, ticket.status).filter(function (field) {
      return L.fieldDepVisible(field, cfVals);
    });
    function row(k, v) {
      return '<tr><th style="width:200px">' + esc(k) + '</th><td>' + esc(v) + '</td></tr>';
    }
    pr.innerHTML =
      '<h1>' + esc(t('report.title')) + ' — ' + esc(L.formatTicketNo(ticket.ticket_no)) + '</h1>' +
      '<div class="pr-meta">' + esc(t('report.generatedAt')) + ': ' + esc(fmtDate(new Date().toISOString())) + '</div>' +
      '<h2>' + esc(ticket.title) + '</h2>' +
      '<table><tbody>' +
        row(t('detail.site'), siteLabel(ticket.site_id)) +
        row(t('common.status'), ticketStatusName(ticket.status, ticket.workflow_key)) +
        row(t('common.priority'), t('priority.' + ticket.priority)) +
        row(t('detail.source'), ticketSourceLabel(ticket)) +
        row(t('detail.assignee'), displayName(ticket.assigned_to)) +
        row(t('detail.createdBy'), displayName(ticket.created_by)) +
        row(t('common.createdAt'), fmtDate(ticket.created_at)) +
        row(t('common.updatedAt'), fmtDate(ticket.updated_at)) +
      '</tbody></table>' +
      '<h2>' + esc(t('detail.description')) + '</h2><div>' + esc(ticket.description || '—') + '</div>' +
      '<h2>' + esc(t('detail.fieldReport')) + '</h2>' +
      '<table><tbody>' +
        row(t('detail.visitedAt'), fmtDate(ticket.visited_at)) +
        row(t('detail.problemCategory'), ticket.problem_category || '—') +
        row(t('detail.resolution'), ticket.resolution || '—') +
      '</tbody></table>' +
      /* v5: parts section hidden for customers (no part.view). */
      (showParts
        ? '<h2>' + esc(t('report.partsUsed')) + '</h2>' +
          (txRows
            ? '<table><thead><tr><th>' + esc(t('report.partCode')) + '</th><th>' + esc(t('report.partName')) +
              '</th><th>' + esc(t('report.qty')) + '</th><th>' + esc(t('report.date')) +
              '</th><th>' + esc(t('report.note')) + '</th></tr></thead><tbody>' + txRows + '</tbody></table>'
            : '<div>—</div>')
        : '') +
      '<h2>' + esc(t('report.statusHistory')) + '</h2>' +
      '<table><tbody>' + hist.map(function (h) {
        return '<tr><td style="width:200px">' + esc(fmtDate(h.ts)) + '</td><td>' + esc(h.label) + '</td></tr>';
      }).join('') + '</tbody></table>' +
      (cfFields.length
        ? '<h2>' + esc(t('cf.title')) + '</h2><table><tbody>' +
          cfFields.map(function (f) {
            var label = customFieldLabel(f);
            var v = cfVals[f.key];
            var disp = Array.isArray(v) ? v.join(', ') : (v == null || v === '' ? '—' : String(v));
            return row(label, disp);
          }).join('') + '</tbody></table>'
        : '') +
      (imgUrls.length
        ? '<h2>' + esc(t('detail.photos')) + '</h2>' +
          '<div>' + imgUrls.map(function (u) {
            return '<img src="' + esc(u) + '" style="max-width:300px;max-height:220px;margin:4px;border:1px solid #ddd">';
          }).join('') + '</div>'
        : '') +
      '<h2>' + esc(t('detail.comments')) + '</h2>' +
      (pubComments.length
        ? pubComments.map(function (c) {
            return '<div style="margin-bottom:8px"><b>' + esc(displayName(c.author_id)) + '</b> · ' +
              esc(fmtDate(c.created_at)) + '<div>' + esc(c.body) + '</div></div>';
          }).join('')
        : '<div>—</div>');
    window.print();
  }

  /* v3 F2: related tickets — bidirectional links via ticket_links.
     Stored normalized (ticket_a < ticket_b) to satisfy uq_ticket_links_pair. */
  function normPair(id1, id2) {
    return id1 < id2 ? [id1, id2] : [id2, id1];
  }
  async function loadRelatedTickets(ticketId) {
    var box = document.getElementById('related-list');
    if (!box) return;
    try {
      var lr = await sb.from('ticket_links').select('*')
        .or('ticket_a.eq.' + ticketId + ',ticket_b.eq.' + ticketId);
      if (lr.error) throw lr.error;
      var links = lr.data || [];
      if (!links.length) {
        box.innerHTML = '<div class="empty">' + esc(t('detail.related.none')) + '</div>';
      } else {
        var otherIds = links.map(function (l) {
          return l.ticket_a === ticketId ? l.ticket_b : l.ticket_a;
        });
        var tr = await sb.from('tickets').select('id,ticket_no,title,status')
          .in('id', otherIds);
        var map = {};
        (tr.error ? [] : (tr.data || [])).forEach(function (x) { map[x.id] = x; });
        box.innerHTML = links.map(function (l) {
          var o = l.ticket_a === ticketId ? l.ticket_b : l.ticket_a;
          var x = map[o];
          if (!x) return '';
          return '<div class="related-row">' +
            '<a href="#/ticket/' + x.id + '" class="tnum">' + esc(L.formatTicketNo(x.ticket_no)) + '</a> ' +
            '<span class="ttl">' + esc(x.title) + '</span> ' + statusBadge(x.status) +
            ' <button class="btn-link danger" data-unlink="' + l.id + '" title="' +
              esc(t('common.remove')) + '">✕</button></div>';
        }).join('');
        box.querySelectorAll('[data-unlink]').forEach(function (b) {
          b.onclick = async function () {
            try {
              var dr = await sb.from('ticket_links').delete().eq('id', b.getAttribute('data-unlink'));
              if (dr.error) throw dr.error;
              toast(t('detail.related.unlinked'), 'ok');
              loadRelatedTickets(ticketId);
            } catch (e) { apiError(e); }
          };
        });
      }
      var btn = document.getElementById('link-ticket-btn');
      if (btn) btn.onclick = function () { openLinkTicketModal(ticketId, function () { loadRelatedTickets(ticketId); }); };
    } catch (e) {
      box.innerHTML = '<div class="inline-err">' + esc(translateRpcError(e.message || t('common.error'))) + '</div>';
    }
  }
  function openLinkTicketModal(ticketId, done) {
    var body =
      '<div class="field"><label>' + esc(t('detail.related.searchPh')) + '</label>' +
        '<input type="text" id="lt-q" placeholder="' + esc(t('list.searchPh')) + '"></div>' +
      '<div id="lt-results" style="max-height:260px;overflow-y:auto"></div>';
    var close = openModal(t('detail.linkTicket'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    var deb = null;
    async function search() {
      var q = document.getElementById('lt-q').value.trim();
      var box = document.getElementById('lt-results');
      if (!q) { box.innerHTML = ''; return; }
      try {
        /* v8.4: accept ticket numbers (T-0075 / 75) like the list
           search does — title/description alone missed number lookups. */
        var mNo = q.match(/^t-?0*(\d+)$/i);
        var lq = baseTicketQuery('id,ticket_no,title,status').neq('id', ticketId);
        if (mNo) lq = lq.eq('ticket_no', parseInt(mNo[1], 10));
        else {
          var likeQ = '%' + q.replace(/[%_]/g, '') + '%';
          lq = lq.or('title.ilike.' + likeQ + ',description.ilike.' + likeQ);
        }
        var r = await lq.order('updated_at', { ascending: false }).limit(15);
        if (r.error) throw r.error;
        box.innerHTML = (r.data || []).map(function (x) {
          return '<div class="related-row">' +
            '<a href="#/ticket/' + x.id + '" class="tnum">' + esc(L.formatTicketNo(x.ticket_no)) + '</a> ' +
            '<span class="ttl">' + esc(x.title) + '</span> ' + statusBadge(x.status) +
            ' <button class="btn btn-sm" data-link="' + x.id + '">' + esc(t('common.add')) + '</button></div>';
        }).join('') || '<div class="empty">' + esc(t('list.noResults')) + '</div>';
        box.querySelectorAll('[data-link]').forEach(function (b) {
          b.onclick = async function () {
            try {
              var pair = normPair(ticketId, b.getAttribute('data-link'));
              var ir = await sb.from('ticket_links').insert({
                ticket_a: pair[0], ticket_b: pair[1], created_by: state.profile.id
              });
              if (ir.error) throw ir.error;
              toast(t('detail.related.linked'), 'ok');
              close(); done();
            } catch (e) { apiError(e); }
          };
        });
      } catch (e) { apiError(e); }
    }
    document.getElementById('lt-q').oninput = function () {
      clearTimeout(deb); deb = setTimeout(search, 400);
    };
  }
  function openModal(title, bodyHtml, footHtml, wide, onClose) {
    var root = document.getElementById('modal-root');
    root.innerHTML =
      '<div class="modal-backdrop" id="m-back"><div class="modal' + (wide ? ' wide' : '') + '" role="dialog">' +
        '<div class="modal-head"><h2>' + esc(title) + '</h2>' +
        '<button class="btn-link" id="m-x">✕</button></div>' +
        '<div class="modal-body">' + bodyHtml + '</div>' +
        (footHtml ? '<div class="modal-foot">' + footHtml + '</div>' : '') +
      '</div></div>';
    function close() { root.innerHTML = ''; if (onClose) onClose(); }
    document.getElementById('m-x').onclick = close;
    var backdrop = document.getElementById('m-back');
    var startedOnBackdrop = false;
    var changed = false;
    backdrop.addEventListener('input', function () { changed = true; });
    backdrop.addEventListener('change', function () { changed = true; });
    backdrop.onpointerdown = function (event) { startedOnBackdrop = event.target === backdrop; };
    backdrop.onclick = function (event) {
      if (event.target === backdrop && startedOnBackdrop && !changed) close();
    };
    return close;
  }

  /* v4: ranked engineer candidate list — the assignment recommendation,
     made REAL: region matches first (site region from site.country), then
     name. Each candidate shows a region-match badge, skills text and a
     remote-capable icon. Used by the ticket assign box and the booking flow. */
  function candidateListHtml(ranked, selectedId, inputName) {
    return '<div class="cand-list" role="radiogroup" aria-label="' + esc(t('assign.ranked')) + '">' +
      ranked.map(function (r, i) {
        var e = r.eng;
        var checked = (selectedId && e.id === selectedId) || (!selectedId && i === 0);
        var rc = e.remote_capable !== false;
        var regs = r.regions.length ? r.regions.map(regionName).join(', ') : '—';
        return '<label class="cand"><input type="radio" name="' + inputName + '" value="' + e.id + '"' +
          (checked ? ' checked' : '') + '>' +
          '<span class="cand-name">' + esc(e.display_name || e.email) + '</span>' +
          '<span class="region-badge ' + (r.regionMatch ? 'match' : 'nomatch') + '" title="' +
            esc(t('assign.region') + ': ' + regs) + '">' +
            (r.regionMatch ? '✓ ' + esc(t('assign.regionMatch')) : esc(regs)) + '</span>' +
          (e.skills ? '<span class="cand-skills">' + esc(e.skills) + '</span>' : '') +
          '<span class="cand-remote' + (rc ? '' : ' off') + '" title="' +
            esc(rc ? t('assign.remoteCapable') : t('assign.noRemoteCapable')) + '">' +
            icon('laptop', 14) + '</span></label>';
      }).join('') + '</div>';
  }
  function candidateValue(inputName) {
    var el = document.querySelector('input[name="' + inputName + '"]:checked');
    return el ? el.value : null;
  }
  /* ------------------------- modals: edit ticket ------------------------ */

  /* v3 I2: field-activity dates + "book resource" with conflict warnings.
     Dates live on tickets (onsite_from/to); booking writes shifts rows
     (status=assigned, ticket_id set) so the planning board shows the work. */
  function openOnsiteDatesModal(ticket, done) {
    var body =
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('detail.onsiteFrom')) + '</label>' +
          '<input type="date" id="os-from" value="' + esc(ticket.onsite_from || '') + '"></div>' +
        '<div class="field"><label>' + esc(t('detail.onsiteTo')) + '</label>' +
          '<input type="date" id="os-to" value="' + esc(ticket.onsite_to || '') + '"></div>' +
      '</div>' +
      '<div class="hint">' + esc(t('detail.onsiteHint')) + '</div>';
    var close = openModal(t('detail.setOnsiteDates'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var from = document.getElementById('os-from').value || null;
      var to = document.getElementById('os-to').value || null;
      if (from && to && to < from) { toast(t('detail.onsiteDateErr'), 'error'); return; }
      this.disabled = true;
      try {
        var r = await sb.from('tickets').update({ onsite_from: from, onsite_to: to }).eq('id', ticket.id);
        if (r.error) throw r.error;
        close(); toast(t('common.saved'), 'ok'); done();
      } catch (e) { apiError(e); this.disabled = false; }
    };
  }
  function eachDay(from, to) {
    var out = [], d = new Date(from + 'T12:00:00'), end = new Date(to + 'T12:00:00');
    while (d <= end) { out.push(ymd(d)); d.setDate(d.getDate() + 1); }
    return out;
  }
  async function openBookResourceModal(ticket, done) {
    if (!ticket.onsite_from || !ticket.onsite_to) {
      toast(t('detail.bookNeedsDates'), 'error');
      return;
    }
    /* v4: booking requires an assigned engineer first. */
    if (!ticket.assigned_to) {
      toast(t('detail.bookNeedsAssignee'), 'error');
      return;
    }
    var er = await sb.from('profiles').select('id,display_name,email,country,country_code,regions,skills,remote_capable')
      .in('role', ['engineer', 'tech_manager']).eq('is_active', true).order('display_name');
    if (er.error) { apiError(er.error); return; }
    var engineers = er.data || [];
    /* v4: rank engineers by region match (REAL ranking, not decorative). */
    var bSite = (state.sites || []).filter(function (x) { return x.id === ticket.site_id; })[0] || {};
    var bSiteRegion = L.regionOfCountry(bSite.country);
    var bRanked = L.rankEngineers(engineers, bSite.country);
    var body =
      '<div class="field"><label>' + esc(t('assign.ranked')) +
        (bSiteRegion ? ' <span class="muted">· ' + esc(t('assign.siteRegion')) + ': ' +
          esc(regionName(bSiteRegion)) + '</span>' : '') + '</label>' +
        candidateListHtml(bRanked, ticket.assigned_to, 'bk-eng') + '</div>' +
      '<div class="muted">' + esc(t('detail.bookRange')
        .replace('{from}', fmtDate(ticket.onsite_from)).replace('{to}', fmtDate(ticket.onsite_to))) + '</div>' +
      '<div id="bk-warnings" style="margin-top:10px"></div>';
    var close = openModal(t('detail.bookResource'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn" id="bk-check">' + esc(t('detail.checkConflicts')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('detail.bookConfirm')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    var lastCheck = null;
    async function check() {
      var engId = candidateValue('bk-eng');
      var box = document.getElementById('bk-warnings');
      box.innerHTML = '<div class="empty">' + esc(t('common.loading')) + '</div>';
      var warnings = [];
      try {
        var days = eachDay(ticket.onsite_from, ticket.onsite_to);
        /* v4: conflicts cover the new absence types (vacation/sick/training/
           travel) plus legacy leave, other assignments, holidays and weekends. */
        var sr = await sb.from('shifts').select('day,status,day_part').eq('engineer_id', engId)
          .gte('day', ticket.onsite_from).lte('day', ticket.onsite_to);
        (sr.error ? [] : (sr.data || [])).forEach(function (s) {
          if (L.ABSENCE_TO_DEF[s.status]) {
            warnings.push({ day: s.day, kind: 'absence', status: s.status, dayPart: s.day_part });
          } else if (s.status === 'assigned' || s.status === 'field') {
            warnings.push({ day: s.day, kind: 'busy' });
          }
        });
        // 2) holidays in the engineer's country
        var eng = engineers.filter(function (e) { return e.id === engId; })[0] || {};
        var cc = ((eng.country_code || eng.country) || '').toUpperCase();
        if (cc && state.v3) {
          var hr = await sb.from('holidays').select('day,name').eq('country_code', cc)
            .gte('day', ticket.onsite_from).lte('day', ticket.onsite_to);
          (hr.error ? [] : (hr.data || [])).forEach(function (h) {
            warnings.push({ day: h.day, kind: 'holiday', name: h.name });
          });
        }
        // 3) weekends
        days.forEach(function (d) {
          var dw = new Date(d + 'T12:00:00').getDay();
          if (dw === 0 || dw === 6) warnings.push({ day: d, kind: 'weekend' });
        });
        lastCheck = { engId: engId, days: days, warnings: warnings };
        /* v4: amber info-box naming the engineer + dates — warn, don't block. */
        box.innerHTML = warnings.length
          ? '<div class="inline-warn"><div class="warn-head">' + icon('alert', 14) +
            esc(t('detail.warn.conflictTitle')
              .replace('{name}', eng.display_name || eng.email || '')) + '</div>' +
            warnings.map(function (w) {
              var lbl = w.kind === 'absence'
                ? statusLabel(absenceDefKey(w.status)) +
                  (w.dayPart && w.dayPart !== 'full' ? ' · ' + dayPartLabel(w.dayPart) : '')
                : w.kind === 'busy' ? t('detail.warn.busy')
                : w.kind === 'holiday' ? t('detail.warn.holiday').replace('{name}', w.name || '')
                : t('detail.warn.weekend');
              return '<div>' + esc(w.day) + ' — ' + esc(lbl) + '</div>';
            }).join('') +
            '<div class="warn-note">' + esc(t('detail.warn.conflictNote')) + '</div></div>'
          : '<div class="ok-line">' + esc(t('detail.warn.none')) + '</div>';
      } catch (e) {
        box.innerHTML = '<div class="inline-err">' + esc(translateRpcError(e.message || t('common.error'))) + '</div>';
      }
    }
    document.getElementById('bk-check').onclick = check;
    document.getElementById('m-save').onclick = async function () {
      if (!lastCheck || lastCheck.engId !== candidateValue('bk-eng')) {
        toast(t('detail.bookCheckFirst'), 'error');
        return;
      }
      if (lastCheck.warnings.length &&
          !window.confirm(t('detail.bookWarnConfirm').replace('{n}', String(lastCheck.warnings.length)))) return;
      this.disabled = true;
      try {
        var rows = lastCheck.days.map(function (d) {
          return {
            engineer_id: lastCheck.engId, day: d, status: 'assigned',
            site_id: ticket.site_id || null, ticket_id: ticket.id,
            note: L.formatTicketNo(ticket.ticket_no)
          };
        });
        var r = await sb.from('shifts').upsert(rows, { onConflict: 'engineer_id,day' });
        if (r.error) throw r.error;
        // Keep the ticket's assignee in sync with the booked engineer.
        if (ticket.assigned_to !== lastCheck.engId) {
          await sb.from('tickets').update({ assigned_to: lastCheck.engId }).eq('id', ticket.id);
        }
        close(); toast(t('detail.booked'), 'ok'); done();
      } catch (e) { apiError(e); this.disabled = false; }
    };
  }
  function openTicketDelete(ticket) {
    var close = openModal(t('ticket.delete'),
      '<p>' + esc(t('ticket.deleteConfirm', { number: L.formatTicketNo(ticket.ticket_no) })) + '</p>' +
        '<p><strong>' + esc(ticket.title) + '</strong></p><div id="ticket-delete-error" class="inline-err" role="alert" hidden></div>',
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-danger" id="m-delete-ticket">' + esc(t('ticket.delete')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-delete-ticket').onclick = async function () {
      var button = this;
      var errorBox = document.getElementById('ticket-delete-error');
      button.disabled = true;
      errorBox.hidden = true;
      try {
        var result = await sb.rpc('delete_ticket', { p_ticket: ticket.id });
        if (result.error) {
          if (result.error.code === 'PGRST202') throw new Error(t('common.migrationRequired', { v: 'v48' }));
          throw result.error;
        }
        close();
        toast(t(result.data ? 'ticket.deleted' : 'detail.notFoundOrNoAccess'), result.data ? 'ok' : 'warn');
        nav('#/tickets');
      } catch (error) {
        errorBox.textContent = translateRpcError(error.message || t('common.error'));
        errorBox.hidden = false;
        button.disabled = false;
      }
    };
  }

  function openTicketEditModal(ticket, done) {
    var body =
      '<div class="field"><label>' + esc(t('new.field.title')) + '<span class="req">*</span></label>' +
        '<input type="text" id="et-title" value="' + esc(ticket.title) + '"></div>' +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('new.field.priority')) + '</label>' +
          '<select id="et-priority">' + L.PRIORITIES.map(function (pr) {
            return '<option value="' + pr + '"' + (ticket.priority === pr ? ' selected' : '') + '>' +
              esc(t('priority.' + pr)) + '</option>';
          }).join('') + '</select></div>' +
        (state.v15 && ticket.status === 'open' ? '' : '<div class="field"><label>' + esc(t('new.field.site')) + '</label>' +
          '<select id="et-site"><option value="">' + esc(t('common.none')) + '</option>' +
          state.sites.filter(function (s) { return !s.is_inbox; }).map(function (s) {
            return '<option value="' + s.id + '"' + (ticket.site_id === s.id ? ' selected' : '') + '>' +
              esc(s.code + ' — ' + s.name) + '</option>';
          }).join('') + '</select></div>') +
      '</div>' +
      '<div class="field"><label>' + esc(t('new.field.description')) + '</label>' +
        '<textarea id="et-desc">' + esc(ticket.description || '') + '</textarea></div>' +
      (state.v3
        ? '<div class="field"><label>' + esc(t('new.field.tags')) + '</label>' +
          '<input type="text" id="et-tags" placeholder="' + esc(t('new.field.tagsPh')) +
          '" value="' + esc((ticket.tags || []).join(', ')) + '"></div>'
        : '');
    var close = openModal(t('detail.editTicket'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var title = document.getElementById('et-title').value.trim();
      if (!title) { toast(t('new.fillRequired'), 'error'); return; }
      this.disabled = true;
      try {
        var upd = {
          title: title,
          description: document.getElementById('et-desc').value,
          priority: document.getElementById('et-priority').value,
          site_id: document.getElementById('et-site') ? document.getElementById('et-site').value || null : ticket.site_id
        };
        if (state.v3) {
          var etTags = document.getElementById('et-tags');
          upd.tags = etTags ? parseTags(etTags.value) : (ticket.tags || []);
        }
        var r = await sb.from('tickets').update(upd).eq('id', ticket.id);
        if (r.error) throw r.error;
        close(); toast(t('detail.editSaved'), 'ok'); done();
      } catch (e) { apiError(e); this.disabled = false; }
    };
  }

  function openFieldReportModal(ticket, done) {
    var body =
      '<div class="field"><label>' + esc(t('detail.visitedAt')) + '</label>' +
        '<input type="datetime-local" id="fr-visited" value="' + fmtInputDateTime(ticket.visited_at) + '">' +
        '<div class="hint">' + esc(t('detail.sla.onsite')) + ': ' + esc(t('detail.sla.stopped')) + '</div></div>' +
      '<div class="field"><label>' + esc(t('detail.problemCategory')) + '</label>' +
        '<input type="text" id="fr-cat" value="' + esc(ticket.problem_category || '') + '"></div>' +
      '<div class="field"><label>' + esc(t('detail.description')) + '</label>' +
        '<textarea id="fr-desc">' + esc(ticket.description || '') + '</textarea></div>' +
      '<div class="field"><label>' + esc(t('detail.resolution')) + '</label>' +
        '<textarea id="fr-res">' + esc(ticket.resolution || '') + '</textarea></div>';
    var close = openModal(t('detail.fieldReport'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('detail.saveFieldReport')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      this.disabled = true;
      try {
        var v = document.getElementById('fr-visited').value;
        var r = await sb.from('tickets').update({
          visited_at: v ? new Date(v).toISOString() : null,
          problem_category: document.getElementById('fr-cat').value.trim() || null,
          description: document.getElementById('fr-desc').value,
          resolution: document.getElementById('fr-res').value.trim() || null
        }).eq('id', ticket.id);
        if (r.error) throw r.error;
        close(); toast(t('detail.fieldReport.saved'), 'ok'); done();
      } catch (e) { apiError(e); this.disabled = false; }
    };
  }

  /* ------------------------------ new ticket ---------------------------- */
  function newTicketProjectSla(site) {
    if (!site || site.support_type === 'std_no_sla') return '';
    var sla = site.plant_sla || {};
    var contract = state.contracts[site.id];
    var rows = [];
    function add(label, text) {
      if (text) rows.push('<dt>' + esc(label) + '</dt><dd>' + esc(text) + '</dd>');
    }
    function bandText(bands) {
      return (bands || []).filter(function (band) { return band.enabled; }).map(function (band) {
        return band.start + '–' + band.end + ' · ' + formatHours(band.minutes / 60);
      }).join(' / ');
    }
    function formatHours(amount) {
      return new Intl.NumberFormat(lang, { maximumFractionDigits: 3 }).format(amount) + ' ' + t('ui.hours');
    }
    function termText(term) {
      if (!term || !term.enabled) return '';
      return term.value + ' ' + t({ hours: 'ui.hours', working_hours: 'plant.workingHours',
        working_days: 'ui.working.days', calendar_days: 'ui.calendar.days' }[term.unit] || 'ui.time');
    }
    if (site.support_type) {
      add(t('ui.plant.time.zone'), sla.timezone);
      add(t('ui.first.response'), bandText(sla.bands) || (sla.response_minutes > 0 ? formatHours(sla.response_minutes / 60) : ''));
      add(t('ui.boot.on.site'), Array.isArray(sla.onsite_bands) ? bandText(sla.onsite_bands) : termText(sla.onsite));
      if (sla.working_schedule) add(t('plant.workingSchedule'), sla.working_schedule.start + '–' + sla.working_schedule.end);
      if (sla.availability) add(t('ui.availability.guarantee'), sla.availability_pct + '%');
    } else if (L.isContractActive(contract)) {
      add(t('ui.first.response'), contract.response_hours != null ? formatHours(contract.response_hours) : '');
      add(t('ui.boot.on.site'), contract.onsite_hours != null ? formatHours(contract.onsite_hours) : '');
    }
    return rows.length ? '<h3>' + esc(t('ui.support.and.sla')) + '</h3><dl class="kv">' + rows.join('') + '</dl>' : '';
  }

  function ticketTimeZone(site) {
    return (site && site.plant_sla && site.plant_sla.timezone) ||
      (site && String(site.country).toUpperCase() === 'IT' ? 'Europe/Rome' :
        Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  }

  function ticketLocalInstant(value, zone) {
    if (!value) return null;
    var clock = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    });
    function localAsUtc(instant) {
      var parts = Object.fromEntries(clock.formatToParts(instant).map(function (part) {
        return [part.type, Number(part.value)];
      }));
      return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    }
    var wallTime = Date.parse(value + 'Z');
    if (!Number.isFinite(wallTime)) return null;
    var offsets = new Set([-36, 0, 36].map(function (hours) {
      var sample = wallTime + hours * 3600000;
      return localAsUtc(new Date(sample)) - sample;
    }));
    var candidates = Array.from(offsets).map(function (offset) { return wallTime - offset; })
      .filter(function (instant) { return localAsUtc(new Date(instant)) === wallTime; });
    return candidates.length === 1 ? new Date(candidates[0]) : null;
  }

  async function viewNewTicket(view) {
    if (!L.can('ticket.create', state.profile.role)) {
      view.innerHTML = '<div class="inline-err">' + esc(t('common.noPermissionView')) + '</div>';
      return;
    }
    var role = state.profile.role;
    /* v8 (#17): sources come from the maintained dictionary. */
    var sources = role === 'customer'
      ? ['customer_feedback']
      : state.v43 ? TICKET_REPORT_CHANNELS : state.sources.map(function (s) { return s.key; });
    /* v5 P1: role-differentiated required fields. Customers only need
       title + site + description + a photo/video; serial number is optional for customers. */
    var isCustomer = (role === 'customer');
    var generalIntake = state.v15 && state.v41 && !isCustomer;
    var selectedProjectId = new URLSearchParams(window.location.hash.split('?')[1] || '').get('project');
    if (selectedProjectId) newTicketPrefill = null;
    var useMaster = masterEnabled() && !(newTicketPrefill && newTicketPrefill.parentTicketId);
    var legacyTrackers = state.trackers.filter(function (tracker) {
      return !Object.hasOwn(MASTER_TRACKERS, tracker.key) && tracker.key !== 'quotation_request';
    });
    var products = [];
    if (useMaster) {
      var productResult = await sb.from('master_products').select('*').order('code');
      if (!view.isConnected) return;
      if (productResult.error) throw productResult.error;
      products = productResult.data || [];
    }
    var reqIds = useMaster ? ['nt-title'] : L.requiredNewTicketFields(role);
    if (!useMaster && state.v15 && !generalIntake && state.sites.some(function (site) { return !site.is_inbox; })) {
      if (reqIds.indexOf('nt-site') === -1) reqIds.push('nt-site');
    } else if (isCustomer && !state.sites.length) {
      /* Edge: a customer with no sites in scope must not be dead-ended. */
      reqIds = reqIds.filter(function (id) { return id !== 'nt-site'; });
    }
    var need = function (id) { return reqIds.indexOf(id) !== -1; };
    var star = function (id) { return need(id) ? '<span class="req">*</span>' : ''; };
    var reqAttr = function (id) { return need(id) ? ' required' : ''; };
    var ifKnown = isCustomer
      ? '<div class="hint">' + esc(t('new.hint.ifKnown')) + '</div>' : '';
    var projectField = '<div class="field"><label>' + esc(t('new.field.site')) + star('nt-site') + '</label>' +
          '<select id="nt-site"' + reqAttr('nt-site') + '><option value="">' + esc(t('common.none')) + '</option>' +
          state.sites.filter(function (site) { return !site.is_inbox; }).map(function (s) {
            return '<option value="' + s.id + '">' + esc(s.code + ' — ' + s.name) + '</option>';
          }).join('') + '</select>' +
          '<div class="hint" id="nt-contract-notice" hidden></div></div>';
    view.innerHTML =
      '<div class="page-head"><h1>' + esc(t('new.title')) + '</h1></div>' +
      /* v4: banner when launched from the planning cell workbench. */
      (newTicketPrefill
        ? '<div class="inline-warn" style="margin-bottom:16px">' +
          esc(t('new.prefillField')
            .replace('{name}', newTicketPrefill.engineerName || '')
            .replace('{day}', newTicketPrefill.day || '')) + '</div>'
        : '') +
      '<div class="card"><h2>' + esc(t('new.formTitle')) + ' ' + badge('status-open', t('ui.statusNew')) + '</h2>' +
      '<form id="new-form" class="nt-grid">' +
        '<div class="nt-route-row span2">' + (state.v15 ? projectPickerHtml('nt-route', projectField) : projectField) + '</div>' +
        /* v7.7: tracker selection (hidden until migration_v7).
           v8 (#19/#21): options come from the governed tracker registry. */
        (state.v7
          ? '<div class="field"><label>' + esc(t('new.tracker')) + '</label>' +
            '<select id="nt-tracker">' + L.availableTrackers(legacyTrackers, null).map(function (tr) {
              return '<option value="' + esc(tr.key) + '"' + (tr.key === 'support' ? ' selected' : '') + '>' +
                esc(trackerName(tr.key)) + '</option>';
            }).join('') + '</select></div>'
          : '') +
        (useMaster ? masterCustomerField('nt-master', null) +
          masterField('Customer contacts', 'nt-master-contacts', '<input id="nt-master-contacts" placeholder="Email or phone">') +
          masterProductFields('nt-master') : '') +
        (state.v15 && !isCustomer ? '<details class="nt-event-timing"><summary>' + esc(t('new.eventTiming')) + '</summary>' +
          (state.v42 ? '<div class="field"><label for="nt-event-start">' + esc(t('new.eventStartTime')) +
            '</label><input id="nt-event-start" type="datetime-local"></div>' : '') +
          '<p class="hint">' + esc(t('new.notificationAtCreation')) + '</p><p class="hint" id="nt-time-zone"></p></details>' : '') +
        '<div class="field span2"><label for="nt-title">' + esc(t('new.field.title')) + star('nt-title') + '</label>' +
          '<input type="text" id="nt-title"' + reqAttr('nt-title') + '><output id="nt-title-preview" class="hint" for="nt-title nt-site nt-serial"></output></div>' +
        '<div class="field"><label for="nt-serial">' + esc(t('detail.serialNumber')) + star('nt-serial') + '</label>' +
          '<input type="text" id="nt-serial"' + reqAttr('nt-serial') + '>' + ifKnown + '</div>' +
        '<div class="field span2"><label for="nt-desc">' + esc(t('new.field.description')) + star('nt-desc') + '</label>' +
          '<textarea id="nt-desc"' + reqAttr('nt-desc') + '></textarea></div>' +
        '<section class="span2" id="nt-project-sla" hidden></section>' +
        (state.v36 && L.can('ticket.assign', state.profile.role) ?
          '<div class="field" hidden><label for="nt-subcontractor-tech">' + esc(t('company.technician')) +
          '</label><select id="nt-subcontractor-tech"></select></div>' : '') +
        '<div class="field"><label>' + esc(t('new.field.priority')) + '</label>' +
          '<select id="nt-priority">' + L.PRIORITIES.map(function (pr) {
            return '<option value="' + pr + '"' + (pr === 'low' ? ' selected' : '') + '>' +
              esc(t('priority.' + pr)) + '</option>';
          }).join('') + '</select></div>' +
        '<div class="field"><label>' + esc(t('new.field.source')) + '<span class="req">*</span></label>' +
          '<select id="nt-source">' + sources.map(function (s) {
            return '<option value="' + esc(s) + '">' + esc(sourceLabel(s)) + '</option>';
          }).join('') + '</select>' +
          (isCustomer ? '<div class="hint">' + esc(t('new.sourceHint.customer')) + '</div>' : '') + '</div>' +
        /* v6.1: support group assignment — defaults to the site's
           default group (Massimo's dispatch rule). */
        (state.v61
          ? '<div class="field"><label>' + esc(t('new.field.group')) + '</label>' +
            '<select id="nt-group"><option value="">' + esc(t('common.none')) + '</option>' +
            state.groups.filter(function (g) { return g.is_active !== false; }).map(function (g) {
              return '<option value="' + g.id + '">' + esc(g.name) + '</option>';
            }).join('') + '</select></div>'
          : '') +
        (state.v43 && L.can('ticket.assign', role) ? '<div class="field" hidden><label for="nt-team-assignee">' +
          esc(t('detail.assignee')) + '</label><select id="nt-team-assignee"></select></div>' : '') +
        /* v5 P2: photo/video picker right on the form. Customers must
           attach at least one file (it replaces the technical fields). */
        '<div class="field span2"><label>' + esc(t('new.field.attachments')) +
          '<span class="req" id="nt-files-req" style="display:' +
            (!useMaster && L.requiresPhoto(sources[0]) ? 'inline' : 'none') + '">*</span></label>' +
          '<input type="file" id="nt-files" accept="image/*,video/*" multiple>' +
          '<div class="hint">' + esc(t('new.attachments.hint')) + '</div>' +
          '<div id="nt-preview" class="nt-preview"></div></div>' +
        (state.v3
          ? '<div class="field span2"><label>' + esc(t('new.field.tags')) + '</label>' +
            '<input type="text" id="nt-tags" placeholder="' + esc(t('new.field.tagsPh')) + '"></div>'
          : '') +
        (state.v8tc && !isCustomer
          ? '<div class="field span2"><label>' + esc(t('new.watchers')) + '</label>' +
            '<div id="nt-default-watchers" class="hint"></div><details><summary>' + esc(t('new.extraWatchers')) + '</summary>' +
            '<div id="nt-watchers" class="check-list"></div></details></div>'
          : '') +
        (state.v23 ? '<div class="span2" id="nt-custom-fields"></div>' : '') +
        '<div class="form-actions span2">' +
          '<button type="submit" class="btn btn-primary" id="nt-submit">' + esc(t('common.create')) + '</button>' +
          '<button type="button" class="btn" id="nt-cancel">' + esc(t('common.cancel')) + '</button>' +
        '</div>' +
      '</form></div>';
    document.getElementById('nt-cancel').onclick = function () { nav('#/tickets'); };
    var ntWatcherSel = new Set();
    var ntContactWatcherSel = new Set();
    var watcherProfiles = [];
    function renderNewWatchers(site) {
      var box = document.getElementById('nt-watchers');
      if (!box) return;
      var team = dedicatedProjectGroup(site);
      var defaultIds = new Set((team ? teamMemberIds(team.id, 'profile') : []).filter(function (id) {
        return projectWatcherEnabled(site, 'profile', id);
      }));
      var contacts = projectTeamContacts(site);
      var defaultNames = watcherProfiles.filter(function (user) { return defaultIds.has(user.id); })
        .map(function (user) { return user.display_name || user.email; });
      function label(person) { return [person.first_name, person.last_name].filter(Boolean).join(' ') || person.email; }
      contacts.filter(function (person) { return projectWatcherEnabled(site, 'contact', person.id); })
        .forEach(function (person) { defaultNames.push(label(person)); });
      document.getElementById('nt-default-watchers').textContent = defaultNames.filter(Boolean).join(', ') || t('common.none');
      function option(id, name, kind, selected) {
        return '<label><input type="checkbox" class="nt-watcher" data-watcher-kind="' + kind + '" value="' +
          esc(id) + '"' + (selected.has(id) ? ' checked' : '') + '> ' + esc(name) + '</label>';
      }
      var contactIds = new Set(contacts.filter(function (person) {
        return !projectWatcherEnabled(site, 'contact', person.id);
      }).map(function (person) { return person.id; }));
      ntContactWatcherSel.forEach(function (id) { if (!contactIds.has(id)) ntContactWatcherSel.delete(id); });
      var choices = watcherProfiles.filter(function (user) {
        return user.id !== state.profile.id && !defaultIds.has(user.id);
      }).map(function (user) { return option(user.id, user.display_name || user.email, 'profile', ntWatcherSel); });
      contacts.filter(function (person) { return contactIds.has(person.id); }).forEach(function (person) {
        choices.push(option(person.id, label(person), 'contact', ntContactWatcherSel));
      });
      box.innerHTML = choices.join('') || '<span class="muted">—</span>';
      box.querySelectorAll('.nt-watcher').forEach(function (checkbox) {
        checkbox.onchange = function () {
          var selected = checkbox.dataset.watcherKind === 'contact' ? ntContactWatcherSel : ntWatcherSel;
          if (checkbox.checked) selected.add(checkbox.value);
          else selected.delete(checkbox.value);
        };
      });
    }
    function refreshTitlePreview(site) {
      var title = ticketHeading({
        title: document.getElementById('nt-title').value.trim(), serial_number: document.getElementById('nt-serial').value.trim()
      }, site);
      document.getElementById('nt-title-preview').textContent =
        [t('new.numberOnSave'), title].filter(Boolean).join(' · ');
    }
    if (state.v8tc && !isCustomer) {
      sb.from('profiles').select('id,display_name,email,role').eq('is_active', true)
        .neq('role', 'customer').order('display_name').then(function (result) {
          if (!view.isConnected || result.error) return;
          watcherProfiles = result.data || [];
          renderNewWatchers(state.sites.find(function (site) { return site.id === siteSel.value; }));
        });
    }
    /* v2 R3: a site with an active LTSA contract forces is_ltsa + urgent + contract SLA. */
    var siteSel = document.getElementById('nt-site');
    var priSel = document.getElementById('nt-priority');
    ['nt-title', 'nt-serial'].forEach(function (id) {
      document.getElementById(id).oninput = function () {
        refreshTitlePreview(state.sites.find(function (site) { return site.id === siteSel.value; }));
      };
    });
    /* v4: apply the planning workbench prefill (site). */
    if (selectedProjectId || (newTicketPrefill && newTicketPrefill.siteId)) {
      siteSel.value = selectedProjectId || newTicketPrefill.siteId;
    }
    /* v7.10: sub-ticket prefill (parent + tracker + title). */
    if (newTicketPrefill && newTicketPrefill.parentTicketId) {
      if (newTicketPrefill.tracker) {
        var tsel = document.getElementById('nt-tracker');
        if (tsel) tsel.value = newTicketPrefill.tracker;
      }
      if (newTicketPrefill.title) {
        var tti = document.getElementById('nt-title');
        if (tti && !tti.value) tti.value = newTicketPrefill.title;
      }
    }
    /* v9 (#25): the tracker dropdown follows the selected project's
       configured tracker set (unrestricted projects keep all). */
    var updateMasterProducts = useMaster ? bindMasterProducts('nt-master', products, null, function () {
      var project = state.sites.find(function (item) { return item.id === siteSel.value; });
      return project?.segment || document.getElementById('nt-route-segment')?.value || '';
    }) : function () {};
    function refreshTrackerOptions() {
      var tsel = document.getElementById('nt-tracker');
      if (!tsel) return;
      if (useMaster) {
        var plant = state.sites.find(function (item) { return item.id === siteSel.value; });
        var options = masterTrackerOptions(plant);
        var selected = plant?.quotation_project ? 'quotation_request' : Object.hasOwn(options, tsel.value) ? tsel.value : '';
        tsel.innerHTML = selectOptions(options, selected);
        var customer = document.getElementById('nt-master-customer');
        customer.readOnly = Boolean(plant);
        if (plant) customer.value = state.customers.find(function (item) { return item.id === plant.customer_id; })?.company_name || '';
        updateMasterProducts();
        return;
      }
      if (!state.v9pt) return;
      var cur = tsel.value;
      var list = L.availableTrackers(legacyTrackers, state.projectTrackers[siteSel.value] || null);
      tsel.innerHTML = list.map(function (tr) {
        return '<option value="' + esc(tr.key) + '">' + esc(trackerName(tr.key)) + '</option>';
      }).join('');
      if (cur && list.some(function (tr) { return tr.key === cur; })) tsel.value = cur;
    }
    var newFields = [];
    var newFieldReader = null;
    function refreshNewCustomFields() {
      var container = document.getElementById('nt-custom-fields');
      if (!container || useMaster) return;
      var trackerSelect = document.getElementById('nt-tracker');
      var tracker = trackerSelect ? trackerSelect.value : 'support';
      var selectedSite = state.sites.find(function (site) { return site.id === siteSel.value; });
      var workflow = L.resolveWorkflowKey(trackerByKey(tracker), selectedSite ? selectedSite.segment : document.getElementById('nt-route-segment')?.value, state.segments);
      var previous = container.dataset.tracker === tracker && newFieldReader ? newFieldReader() : {};
      container.dataset.tracker = tracker;
      newFields = fieldsForTicketState({ tracker: tracker, workflow_key: workflow }, 'open')
        .filter(function (field) { return field.type !== 'signature'; });
      container.innerHTML = newFields.map(function (field) {
        return customFieldInput(field, previous, 'open', 'nt-');
      }).join('');
      newFieldReader = bindCustomTicketInputs(container, newFields, previous, 'nt-');
    }
    var ntTracker = document.getElementById('nt-tracker');
    if (ntTracker) ntTracker.onchange = refreshNewCustomFields;
    var eventInput = document.getElementById('nt-event-start');
    var teamProfiles = [];
    var teamAssignee = document.getElementById('nt-team-assignee');
    if (teamAssignee) {
      sb.from('profiles').select('id,display_name,email')
        .in('role', state.v52 ? ['admin','dispatcher','pm','engineer','tech_manager'] : ['engineer','tech_manager'])
        .eq('is_active', true).order('display_name').then(function (result) {
          if (!teamAssignee.isConnected || result.error) return;
          teamProfiles = result.data || [];
          refreshTeamAssignee(state.sites.find(function (site) { return site.id === siteSel.value; }));
        });
    }
    function refreshTeamAssignee(site) {
      if (!teamAssignee) return;
      var group = dedicatedProjectGroup(site);
      var allowed = group ? new Set(teamMemberIds(group.id, 'profile')) : new Set();
      var options = { '': t('groups.autoAssign') };
      teamProfiles.forEach(function (profile) {
        if (allowed.has(profile.id)) options[profile.id] = profile.display_name || profile.email;
      });
      var selected = teamAssignee.value;
      teamAssignee.innerHTML = selectOptions(options, selected);
      teamAssignee.closest('.field').hidden = !group || Object.keys(options).length < 2;
    }
    var manualPriority = 'low';
    priSel.onchange = function () { manualPriority = priSel.value; };
    function refreshContractState() {
      var c = state.contracts[siteSel.value];
      var selectedSite = state.sites.find(function (site) { return site.id === siteSel.value; });
      var timingZone = document.getElementById('nt-time-zone');
      if (timingZone) timingZone.textContent = t('ui.plant.time.zone') + ' · ' + ticketTimeZone(selectedSite);
      var technician = document.getElementById('nt-subcontractor-tech');
      if (technician) {
        var previousTechnician = technician.value;
        technician.innerHTML = subcontractorTechnicianOptions(selectedSite, '');
        technician.value = Array.from(technician.options).some(function (option) { return option.value === previousTechnician; })
          ? previousTechnician : '';
        technician.closest('.field').hidden = technician.options.length <= 1;
      }
      var active = selectedSite && selectedSite.support_type
        ? selectedSite.support_type === 'ltsa' : c && L.isContractActive(c);
      var notice = document.getElementById('nt-contract-notice');
      priSel.value = active ? (state.v41 ? 'high' : 'urgent') : manualPriority;
      priSel.disabled = Boolean(active);
      notice.hidden = !active;
      notice.textContent = t(state.v41 ? 'new.ltsaHigh' : 'new.contractNotice');
      var summary = document.getElementById('nt-project-sla');
      summary.innerHTML = newTicketProjectSla(selectedSite);
      summary.hidden = !summary.innerHTML;
      /* v6.1: route to the site's default support group. */
      var gsel = document.getElementById('nt-group');
      var st = state.sites.filter(function (x) { return x.id === siteSel.value; })[0];
      if (gsel) {
        var dedicated = dedicatedProjectGroup(st);
        gsel.value = (st && st.default_group_id) || '';
        gsel.disabled = Boolean(dedicated);
      }
      refreshTeamAssignee(st);
      refreshTitlePreview(st);
      renderNewWatchers(st);
      refreshTrackerOptions();
      refreshNewCustomFields();
    }
    if (state.v15) {
      var initialSite = state.sites.find(function (site) { return site.id === siteSel.value; });
      bindProjectPicker('nt-route', siteSel, initialSite, refreshContractState, true, true);
    } else {
      siteSel.onchange = refreshContractState;
      refreshContractState();
    }
    /* v9.1 (#3, R4): the photo-required star follows the source. */
    var srcSel = document.getElementById('nt-source');
    if (srcSel) srcSel.onchange = function () {
      var req = document.getElementById('nt-files-req');
      if (req) req.style.display = !useMaster && L.requiresPhoto(srcSel.value) ? 'inline' : 'none';
    };
    /* v5 P2: live preview thumbnails for the picked files. */
    var ntPrevUrls = [];
    document.getElementById('nt-files').onchange = function () {
      ntPrevUrls.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (e) {} });
      ntPrevUrls = [];
      var prev = document.getElementById('nt-preview');
      var files = this.files || [];
      var html = '';
      for (var i = 0; i < files.length; i++) {
        var f = files[i], url = URL.createObjectURL(f);
        ntPrevUrls.push(url);
        var isVideo = (f.type || '').indexOf('video/') === 0;
        html += '<div class="nt-thumb" title="' + esc(f.name) + '">' +
          (isVideo
            ? '<video src="' + url + '" preload="metadata"></video><span class="nt-vid">▶</span>'
            : '<img src="' + url + '" alt="">') +
          '</div>';
      }
      prev.innerHTML = html;
    };
    document.getElementById('new-form').onsubmit = async function (e) {
      e.preventDefault();
      var get = function (id) { return document.getElementById(id).value.trim(); };
      var zoneField = document.getElementById('nt-route-zone');
      var categoryField = document.getElementById('nt-route-segment');
      if (!useMaster && generalIntake && !siteSel.value && (!zoneField.value || zoneField.value === 'legacy' || !categoryField.value)) {
        toast(t('new.zoneCategoryRequired'), 'error');
        (zoneField.value && zoneField.value !== 'legacy' ? categoryField : zoneField).focus();
        return;
      }
      /* v5 P1: required set depends on the role. */
      var missing = reqIds.some(function (id) { return !get(id); });
      if (missing) { toast(t('new.fillRequired'), 'error'); return; }
      /* v9.1 (#3, R4): a photo/video is mandatory when the source is
         customer feedback — the rule follows the source, not the role. */
      var pickedFiles = Array.prototype.slice.call(
        (document.getElementById('nt-files') || {}).files || []);
      if (!useMaster && L.requiresPhoto(get('nt-source')) && !pickedFiles.length) {
        toast(t('new.attachments.required'), 'error'); return;
      }
      /* v5 P4: hard media limits before anything is uploaded. */
      var limErrs = L.checkMediaLimits(pickedFiles.map(function (f) {
        return { name: f.name, size: f.size, type: f.type };
      }), 0, 0);
      if (limErrs.length) { toast(mediaLimitMsg(limErrs[0]), 'error'); return; }
      var btn = document.getElementById('nt-submit');
      btn.disabled = true;
      try {
        var now = new Date();
        var siteVal = siteSel.value || null;
        var contract = (siteVal && state.contracts[siteVal]) || null;
        var siteRow = state.sites.find(function (site) { return site.id === siteVal; });
        var zone = ticketTimeZone(siteRow);
        var startedAt = eventInput && eventInput.value ? ticketLocalInstant(eventInput.value, zone) : null;
        if (eventInput && eventInput.value && !startedAt) {
          eventInput.closest('details').open = true;
          eventInput.focus();
          throw new Error(t('new.invalidLocalTime'));
        }
        if (startedAt && startedAt > now) {
          eventInput.closest('details').open = true;
          eventInput.focus();
          throw new Error(t('new.eventTimeOrder'));
        }
        var useContract = !((siteRow || {}).support_type) && L.isContractActive(contract);
        var priority = priSel.value;
        var isLtsa = (siteRow && siteRow.support_type === 'ltsa') || useContract;
        var slaR = null, slaO = null, slaS = null;
        if (useContract) {
          var ac = L.applyContract(now, contract);
          slaR = ac.sla_response_at; slaO = ac.sla_onsite_at; slaS = ac.sla_resolve_at;
        } else if (!(siteRow || {}).support_type && !(generalIntake && !siteVal)) {
          var dl = L.computeSlaDeadlines(now, priority, state.slaPolicies);
          slaR = dl.response && dl.response.toISOString();
          slaO = dl.onsite && dl.onsite.toISOString();
          slaS = dl.resolve && dl.resolve.toISOString();
        }
        /* v7.7/7.8: tracker + workflow key (from site segment), parent for sub-tickets. */
        var trackerEl = document.getElementById('nt-tracker');
        var trackerVal = trackerEl ? trackerEl.value : 'support';
        var insData = {
          title: get('nt-title'),
          description: get('nt-desc'),
          priority: priority,
          is_ltsa: Boolean(isLtsa),
          source: state.v43 && !isCustomer ? 'internal_discovery' : document.getElementById('nt-source').value,
          site_id: siteVal,
          serial_number: get('nt-serial'),
          status: 'open',
          created_by: state.profile.id,
          sla_response_at: slaR,
          sla_onsite_at: slaO,
          sla_resolve_at: slaS
        };
        if (state.v43) {
          insData.reported_via = isCustomer ? 'ticket' : get('nt-source');
          if (teamAssignee && teamAssignee.value) insData.assigned_to = teamAssignee.value;
        }
        if (startedAt) insData.event_started_at = startedAt.toISOString();
        if (generalIntake && !siteVal && zoneField.value && zoneField.value !== 'legacy' && categoryField.value) {
          insData.intake_zone_id = zoneField.value;
          insData.intake_segment = categoryField.value;
        }
        if (state.v7) {
          insData.tracker = trackerVal;
          /* v8 (#22): tracker binding wins, then segment binding. */
          insData.workflow_key = L.resolveWorkflowKey(
            trackerByKey(trackerVal), siteRow ? siteRow.segment : insData.intake_segment, state.segments);
          if (newFieldReader && newFields.length) {
            var values = newFieldReader();
            if (L.validateCustomValues(newFields, values, 'open').length) throw new Error(t('cf.invalid'));
            insData.custom_values = values;
          }
          if (newTicketPrefill && newTicketPrefill.parentTicketId) {
            insData.parent_ticket_id = newTicketPrefill.parentTicketId;
          }
        }
        if (state.v3) {
          var tagEl = document.getElementById('nt-tags');
          insData.tags = tagEl ? parseTags(tagEl.value) : [];
        }
        /* v6.1: support group routing (manual pick or site default). */
        if (state.v61) {
          var gEl = document.getElementById('nt-group');
          insData.assigned_group_id = gEl ? (gEl.value || null)
            : ((siteRow && siteRow.default_group_id) || null);
        }
        var subcontractorTech = document.getElementById('nt-subcontractor-tech');
        if (subcontractorTech && subcontractorTech.value) {
          insData.assigned_subcontractor_contact_id = subcontractorTech.value;
          if (state.v43 && dedicatedProjectGroup(siteRow)) delete insData.assigned_to;
        }
        if (useMaster) {
          insData.workflow_key = 'master';
          insData.customer_id = masterCustomerId(document.getElementById('nt-master-customer'), siteRow);
          insData.product_id = get('nt-master-product') || null;
          insData.custom_values = { customer_contacts: get('nt-master-contacts'),
            product_category: get('nt-master-product-category') };
        }
        if (newTicketPrefill?.subticketKind) insData.subticket_kind = newTicketPrefill.subticketKind;
        var ins = await sb.from('tickets').insert(insData)
          .select(state.v43 ? 'id,ticket_no,assigned_to,assigned_group_id' : 'id,ticket_no').single();
        if (ins.error) throw ins.error;
        /* Persist any extra watchers selected on the form. */
        if (state.v8tc) {
          try {
            var wRows = Array.from(ntWatcherSel)
              .map(function (uid) { return { ticket_id: ins.data.id, user_id: uid, added_by: state.profile.id }; });
            if (wRows.length) {
              var savedWatchers = await sb.from('ticket_watchers').upsert(wRows, { onConflict: 'ticket_id,user_id', ignoreDuplicates: true });
              if (savedWatchers.error) apiError(savedWatchers.error);
            }
            if (ntContactWatcherSel.size) {
              var contactRows = Array.from(ntContactWatcherSel, function (cid) {
                return { ticket_id: ins.data.id, contact_id: cid, added_by: state.profile.id, manual_watcher: true };
              });
              var savedContacts = await sb.from('ticket_contacts').upsert(contactRows, { onConflict: 'ticket_id,contact_id' });
              if (savedContacts.error) apiError(savedContacts.error);
            }
          } catch (e) { apiError(e); }
        }
        /* v6.2 item 15: notify creation (creator is excluded by the
           notifier itself — they don't need mail about their own action). */
        notifyTicketEvent('ticket_created',
          Object.assign({}, insData, ins.data), null);
        /* v4: planning workbench prefill — set the assignee and the field
           date right after creation, then consume the prefill. */
        var pf = newTicketPrefill; newTicketPrefill = null;
        if (pf && pf.engineerId && (!dedicatedProjectGroup(siteRow) || teamMemberIds(siteRow.default_group_id, 'profile').includes(pf.engineerId))) {
          try {
            await sb.from('tickets').update({
              assigned_to: pf.engineerId,
              onsite_from: pf.day || null,
              onsite_to: pf.day || null
            }).eq('id', ins.data.id);
          } catch (e) { /* assignee/date stay unset — non-fatal */ }
        }
        toast(t('new.created', { no: L.formatTicketNo(ins.data.ticket_no) }), 'ok');
        /* v5 P2: upload the form-picked files against the new ticket.
           Ticket stays even if some uploads fail — report the failures. */
        if (pickedFiles.length) {
          btn.textContent = t('common.uploading');
          var failed = [];
          for (var fi = 0; fi < pickedFiles.length; fi++) {
            try {
              await uploadPhoto({ id: ins.data.id }, await prepareUploadFile(pickedFiles[fi]));
            } catch (e) { failed.push(pickedFiles[fi].name); }
          }
          if (failed.length) {
            toast(t('new.upload.partial').replace('{names}', failed.join(', ')), 'warn');
          }
        }
        ntPrevUrls.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (e) {} });
        nav('#/ticket/' + ins.data.id);
      } catch (err) { apiError(err); btn.disabled = false; }
    };
  }

  /* --------------------------- user management -------------------------- */
  async function viewContracts(view) {
    var sites = state.sites.filter(function (site) {
      return !site.is_inbox && (!site.support_type || site.support_type === 'ltsa') &&
        L.isContractActive(state.contracts[site.id]);
    });
    var heading = '<div class="page-head"><h1>' + esc(t('ui.ltsa.contracts')) + '</h1></div>';
    var now = new Date();
    var cutoff = new Date(now.getTime() - 30 * 86400000).toISOString();
    var number = new Intl.NumberFormat(currentLocale(), { maximumFractionDigits: 1 });
    var statusList = '(' + L.TERMINAL_STATUSES.join(',') + ')';

    async function readRows(makeQuery) {
      var rows = [];
      var size = 200;
      var total;
      for (var offset = 0; ; offset += size) {
        var result = await makeQuery(offset ? undefined : { count: 'exact' })
          .order('id').range(offset, offset + size - 1);
        if (result.error) throw result.error;
        if (offset === 0) total = result.count;
        var page = result.data || [];
        rows = rows.concat(page);
        if (page.length < size || (total != null && rows.length >= total)) return rows;
      }
    }

    async function loadMetrics(site) {
      var projectIds = L.subtreeSiteIds(state.sites, site.id);
      var today;
      try {
        var dateParts = new Intl.DateTimeFormat('en', {
          timeZone: ticketTimeZone(site), year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(now);
        var parts = Object.fromEntries(dateParts.map(function (part) { return [part.type, part.value]; }));
        today = [parts.year, parts.month, parts.day].join('-');
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        today = ymd(now);
      }
      var year = Number(today.slice(0, 4));
      var timeColumns = state.v15 ? ',first_notified_at,taken_in_charge_at' : '';
      var fields = 'id,status,created_at,responded_at,closed_at,visited_at,resolved_at,sla_response_at,sla_onsite_at,sla_resolve_at' + timeColumns;
      var results = await Promise.allSettled([
        readRows(function (options) {
          return baseTicketQuery(fields, options).in('site_id', projectIds)
            .or('status.not.in.' + statusList + ',updated_at.gte.' + cutoff);
        }),
        state.v7 ? readRows(function (options) {
          return baseTicketQuery('id,status,planned_date', options).in('site_id', projectIds).eq('tracker', 'maintenance')
            .gte('planned_date', year + '-01-01').lt('planned_date', (year + 1) + '-01-01');
        }) : Promise.resolve([])
      ]);

      function medianHours(tickets, endTime) {
        var times = tickets.flatMap(function (ticket) {
          var end = Date.parse(endTime(ticket));
          var start = Date.parse(ticket.first_notified_at || ticket.created_at);
          return end >= Date.parse(cutoff) && end <= now.getTime() && end >= start ? [(end - start) / 3600000] : [];
        }).sort(function (a, b) { return a - b; });
        var middle = Math.floor(times.length / 2);
        if (!times.length) return '—';
        var value = times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2;
        return number.format(value) + ' h';
      }

      function metric(label, value, tone) {
        return '<div class="ltsa-metric' + (tone ? ' ' + tone : '') + '"><dt>' + esc(label) +
          '</dt><dd>' + esc(value) + '</dd></div>';
      }

      var ticketMetrics = '<p class="muted">' + esc(t('contract.metricsUnavailable')) + '</p>';
      if (results[0].status === 'fulfilled') {
        var tickets = results[0].value;
        var active = tickets.filter(function (ticket) { return !L.TERMINAL_STATUSES.includes(ticket.status); });
        var inProgress = active.filter(function (ticket) { return ticket.status === 'in_progress'; }).length;
        var breached = active.filter(function (ticket) { return L.isSlaBreached(ticket, now); }).length;
        ticketMetrics = '<dl class="ltsa-metrics">' +
          metric(t('ui.ticket.aperti'), active.length) +
          metric(t('status.in_progress'), inProgress) +
          metric(t('contract.slaBreached'), breached, breached ? 'ltsa-metric-alert' : '') +
          metric(t('contract.medianResponse'), medianHours(tickets, L.responseStoppedAt)) +
          metric(t('contract.medianClosure'), medianHours(tickets, function (ticket) { return ticket.closed_at; })) +
          '</dl>';
      }

      var maintenanceHtml = '<p class="muted">' + esc(t('contract.metricsUnavailable')) + '</p>';
      if (results[1].status === 'fulfilled') {
        var planned = results[1].value;
        var due = planned.filter(function (ticket) { return ticket.planned_date.slice(0, 10) <= today; });
        var maintenance = L.maintenanceProgress(due);
        maintenanceHtml = maintenance.total ?
          '<div class="ltsa-maint-value' + (maintenance.done < maintenance.total ? ' ltsa-maint-alert' : '') + '">' +
            '<strong>' + esc(new Intl.NumberFormat(currentLocale(), { style: 'percent' }).format(maintenance.done / maintenance.total)) + '</strong> ' +
            '<span>' + esc(t('contract.maintenanceRatio', { done: maintenance.done, due: maintenance.total })) + '</span></div>' +
            '<progress max="' + maintenance.total + '" value="' + maintenance.done + '" aria-label="' +
              esc(t('contract.maintenance')) + '"></progress>' :
          '<p class="muted">' + esc(t(planned.length ? 'contract.maintenanceNothingDue' : 'contract.maintenanceNoPlan')) + '</p>';
      }
      return ticketMetrics + '<div class="ltsa-maintenance"><h3>' + esc(t('contract.maintenance')) +
        '</h3>' + maintenanceHtml + '</div>';
    }

    view.innerHTML = heading + (sites.map(function (site, index) {
      var contract = state.contracts[site.id];
      var details = [contract.contract_reference, contract.contract_counterparty,
        contract.valid_from, contract.valid_to, contract.coverage].filter(Boolean).join(' · ');
      return '<section class="card ltsa-summary"><div class="ltsa-summary-info"><h2><a href="#/site/' +
        esc(site.id) + '">' + esc(site.name) + '</a></h2>' + contractBadgeFor(contract) +
        (details ? '<p class="muted">' + esc(details) + '</p>' : '') + '</div>' +
        '<div class="ltsa-summary-metrics" data-ltsa-kpis="' + index + '" aria-busy="true">' +
        '<p class="muted">' + esc(t('common.loading')) + '</p></div></section>';
    }).join('') || '<div class="empty">' + esc(t('plant.noActiveContracts')) + '</div>');

    await Promise.all(sites.map(async function (site, index) {
      var panel = view.querySelector('[data-ltsa-kpis="' + index + '"]');
      panel.innerHTML = await loadMetrics(site);
      panel.setAttribute('aria-busy', 'false');
    }));
  }

  async function openOperationsAssignments(user) {
    var result = await sb.from('ltsa_profile_assignments').select('site_id').eq('profile_id', user.id);
    if (result.error) { apiError(result.error); return; }
    var groups = state.groupMembers.filter(function (m) {
      return m.member_type === 'profile' && m.member_id === user.id;
    }).map(function (m) { return m.group_id; });
    var contracts = result.data.map(function (assignment) { return assignment.site_id; });
    function checks(label, items, selected, key) {
      return '<div class="field"><label>' + label + '</label><div class="check-list">' +
        (items.map(function (item) {
          return '<label><input type="checkbox" data-ops="' + key + '" value="' + item.id + '"' +
            (selected.includes(item.id) ? ' checked' : '') + '> ' + esc(item.name) + '</label>';
        }).join('') || '—') + '</div></div>';
    }
    var close = openModal(t('ui.teams.ltsa') + ' ' + (user.display_name || user.email),
      checks(t('ui.teams'), state.groups, groups, 'group') +
      checks(t('ui.ltsa.contracts.54'), state.sites.filter(function (s) { return state.contracts[s.id]; }), contracts, 'site'),
      ('<button class="btn btn-primary" id="ops-save">' + esc(t('ui.save')) + '</button>'));
    document.getElementById('ops-save').onclick = async function () {
      var button = this;
      button.disabled = true;
      function selected(key) {
        return Array.from(document.querySelectorAll('[data-ops="' + key + '"]:checked'), function (e) { return e.value; });
      }
      try {
        var saved = await sb.rpc('save_operations_user_assignments', {
          p_profile: user.id, p_groups: selected('group'), p_ltsa_sites: selected('site')
        });
        if (saved.error) throw saved.error;
        close();
        await loadReferenceData();
        await render();
      } catch (e) { apiError(e); }
      finally { button.disabled = false; }
    };
  }

  function communicationBadge(update) {
    if (!update) return '';
    var channels = [];
    if (Number(update.primary_email)) channels.push(t('ui.email.principale'));
    if (Number(update.parallel_email)) channels.push(t('ui.email.parallela'));
    if (Number(update.internal_chat)) channels.push(t('ui.chat.interna'));
    return channels.length ? ('<span class="communication-badge">' + esc(t('ui.da.aggiornare')) + ' ') + channels.join(' · ') + '</span>' : '';
  }

  async function communicationUpdates(ids) {
    if (!state.v26 || !ids.length || state.profile.role === 'customer') return [];
    var result = await sb.rpc('ticket_communication_updates', { p_tickets: ids });
    return result.error ? [] : result.data || [];
  }

  async function refreshCommunicationHeading(ticket) {
    var header = document.getElementById('ticket-communication-heading');
    if (!header) return;
    var updates = await communicationUpdates([ticket.id]);
    if (!header.isConnected) return;
    var summary = communicationBadge(updates[0]);
    header.innerHTML = summary ? '<button type="button" class="ticket-communication-shortcut">' + summary + '</button>' : '';
  }

  function communicationClock(start, stop) {
    return '<time class="communication-clock" data-start="' + esc(start) + '"' +
      (stop ? ' data-stop="' + esc(stop) + '"' : '') + '>' + esc(L.elapsedHHMM(start, stop)) + '</time>';
  }

  function startCommunicationClocks(panel) {
    if (panel.dataset.clockActive) return;
    panel.dataset.clockActive = 'true';
    var timer = setInterval(function () {
      if (!panel.isConnected) { clearInterval(timer); return; }
      panel.querySelectorAll('.communication-clock:not([data-stop])').forEach(function (clock) {
        clock.textContent = L.elapsedHHMM(clock.dataset.start);
      });
    }, 15000);
  }

  function staffFunction(value) {
    return L.ROLES.includes(value) ? t('role.' + value) : value || t('ui.team.assistenza');
  }

  async function renderTicketChat(ticket, reply) {
    var panel = document.getElementById('ticket-chat-panel');
    if (!panel) return;
    var results = await Promise.all([
      sb.from('ticket_chat_messages').select('*').eq('ticket_id', ticket.id).order('created_at'),
      sb.rpc(state.v28 ? 'ticket_chat_participants' : 'ticket_chat_colleagues', { p_ticket: ticket.id })
    ]);
    if (!panel.isConnected) return;
    var error = results[0].error || results[1].error;
    if (error) { panel.textContent = translateRpcError(error.message); return; }
    var messages = results[0].data || [];
    var colleagues = results[1].data || [];
    var me = state.profile.id;
    var addressed = messages.filter(function (m) { return m.recipient_id === me; });
    var read = addressed.length ? await sb.from('ticket_chat_reads').select('message_id').eq('profile_id', me)
      .in('message_id', addressed.map(function (m) { return m.id; })) : { data: [] };
    if (!panel.isConnected) return;
    if (read.error) { panel.textContent = read.error.message; return; }
    var seen = new Set((read.data || []).map(function (row) { return row.message_id; }));
    var unread = addressed.filter(function (m) { return !seen.has(m.id); });
    await resolveNames(messages.flatMap(function (m) { return [m.author_id, m.recipient_id]; }));
    if (!panel.isConnected) return;
    colleagues.forEach(function (p) { state.nameCache[p.id] = p.display_name; });
    var people = Object.create(null);
    people[''] = t('ui.scegli.un.collega');
    colleagues.forEach(function (p) { people[p.id] = p.display_name + ' · ' + staffFunction(p.staff_function); });
    var requested = reply && colleagues.some(function (p) { return p.id === reply.author_id; }) ? reply : null;
    var replies = new Map();
    messages.forEach(function (m) {
      if (m.reply_to_message_id && !replies.has(m.reply_to_message_id)) replies.set(m.reply_to_message_id, m);
    });
    var deliveries = new Map();
    messages.forEach(function (m) {
      var key = m.batch_id || m.id;
      if (!deliveries.has(key)) deliveries.set(key, []);
      deliveries.get(key).push(m);
    });
    function chatMessage(rows) {
      var m = rows[0];
      var personal = rows.find(function (row) { return row.recipient_id === me; });
      var referenced = rows.find(function (row) { return row.reply_to_message_id; });
      return '<article class="ticket-chat-message' + (personal && !seen.has(personal.id) ? ' communication-unread' : '') +
        '" id="chat-' + (m.batch_id || m.id) + '"><header><strong>' + esc(displayName(m.author_id)) + '</strong> · ' +
        esc(staffFunction(m.author_function)) + ' <small>' + esc(fmtDate(m.created_at)) + '</small></header>' +
        (referenced ? '<a href="#" data-chat-original="' + referenced.reply_to_message_id + '">' +
          esc(t('ui.vedi.richiesta')) + '</a>' : '') + '<div class="ticket-mail-body">' + esc(m.body) + '</div>' +
        rows.map(function (row) {
          var answer = replies.get(row.id);
          var target = staffFunction(row.recipient_function) + ' · ' + displayName(row.recipient_id);
          return '<div class="communication-time">' + esc((answer ? t('ui.risposta.di') : t('ui.in.attesa.di')) + ' ' + target) +
            ' · ' + communicationClock(row.created_at, answer && answer.created_at) + '</div>';
        }).join('') +
        (personal && colleagues.some(function (p) { return p.id === m.author_id; })
          ? '<button class="btn btn-sm" data-chat-reply="' + personal.id + '">' + esc(t('ui.rispondi.nella.chat')) + '</button>' : '') + '</article>';
    }
    var previousParticipants = new Set(messages.filter(function (m) { return m.batch_id; }).flatMap(function (m) {
      return [m.author_id, m.recipient_id];
    }));
    var defaultPeople = colleagues.filter(function (p) {
      return p.is_watcher || previousParticipants.has(p.id);
    }).map(function (p) { return p.id; });
    if (!defaultPeople.length && people[ticket.assigned_to]) defaultPeople.push(ticket.assigned_to);
    if (requested && !defaultPeople.includes(requested.author_id)) defaultPeople.push(requested.author_id);
    panel.innerHTML = ('<h2>' + ticketHelp('chat', 'ui.chat.interna.62')) + (unread.length ? ' <span class="communication-badge">' + unread.length + (' ' + esc(t('ui.da.leggere')) + '</span>') : '') +
      ('</h2><p><strong>' + esc(t('ui.assegnato.a')) + '</strong> ') + esc(displayName(ticket.assigned_to)) +
      (ticket.assigned_group_id ? ' · ' + esc(groupName(ticket.assigned_group_id)) : '') + '</p>' +
      (unread.length ? ('<button class="btn btn-sm" id="chat-mark-read">' + esc(t('ui.segna.chat.come.letta')) + '</button>') : '') +
      (Array.from(deliveries.values()).map(chatMessage).join('') || '<p class="muted">' + esc(t('ui.nessun.messaggio.interno')) + '</p>') +
      (colleagues.length ? (state.v28 && !requested ?
        '<button class="btn btn-primary" id="start-ticket-chat">' + esc(t('ticketReader.newChat')) + '</button>' : '') +
        '<form id="ticket-chat-form"' + (state.v28 && !requested ? ' hidden' : '') + '>' +
        (state.v28 ? '<fieldset class="chat-participants"><legend>' + esc(t('ticketReader.participants')) + '</legend>' +
          colleagues.map(function (p) {
            var required = requested && requested.author_id === p.id;
            return '<label><input type="checkbox" name="chat-participant" value="' + p.id + '"' +
              (defaultPeople.includes(p.id) ? ' checked' : '') + (required ? ' disabled' : '') + '> ' +
              esc(people[p.id]) + (p.is_watcher ? ' · ' + esc(t('ticketReader.watcher')) : '') + '</label>';
          }).join('') + '</fieldset>' :
          '<div class="field"><label for="chat-recipient">' + esc(t('ui.destinatario.interno')) + '</label>' +
          '<select id="chat-recipient" required' + (requested ? ' disabled' : '') + '>' +
          selectOptions(people, requested ? requested.author_id : people[ticket.assigned_to] ? ticket.assigned_to : '') + '</select></div>') +
        (requested ? ('<p>' + esc(t('ui.risposta.a')) + ' ') + esc(displayName(requested.author_id)) +
          (' <button type="button" class="btn btn-sm" id="chat-cancel-reply">' + esc(t('ui.annulla.risposta')) + '</button></p>') : '') +
        '<div class="field"><label for="chat-body">' + (requested ? t('ui.reply') : t('ui.messaggio.interno')) +
        '</label><textarea id="chat-body" maxlength="10000" required></textarea></div>' +
        ('<button class="btn btn-primary" type="submit">' + esc(t('ui.invia.nella.chat')) + '</button></form>') :
        ('<p class="muted">' + esc(t('ui.nessun.collega.con.accesso.a.questo.ticket')) + '</p>'));
    startCommunicationClocks(panel);
    panel.querySelectorAll('[data-chat-reply]').forEach(function (button) {
      button.onclick = async function () {
        await renderTicketChat(ticket, messages.find(function (m) { return m.id === button.dataset.chatReply; }));
        var body = document.getElementById('chat-body');
        if (body) body.focus();
      };
    });
    panel.querySelectorAll('[data-chat-original]').forEach(function (link) {
      link.onclick = function (event) {
        event.preventDefault();
        var originalRow = messages.find(function (m) { return m.id === link.dataset.chatOriginal; });
        var original = originalRow && document.getElementById('chat-' + (originalRow.batch_id || originalRow.id));
        if (original) original.scrollIntoView({ block: 'center' });
      };
    });
    var mark = panel.querySelector('#chat-mark-read');
    if (mark) mark.onclick = async function () {
      mark.disabled = true;
      var result = await sb.rpc('ack_ticket_communication', {
        p_ticket: ticket.id, p_email: [], p_chat: unread.map(function (m) { return m.id; })
      });
      if (result.error) { apiError(result.error); mark.disabled = false; return; }
      await Promise.all([renderTicketChat(ticket, requested), refreshCommunicationHeading(ticket)]);
    };
    var cancel = panel.querySelector('#chat-cancel-reply');
    if (cancel) cancel.onclick = function () { renderTicketChat(ticket); };
    var form = panel.querySelector('#ticket-chat-form');
    var start = panel.querySelector('#start-ticket-chat');
    if (start) start.onclick = function () {
      form.hidden = false;
      start.hidden = true;
      panel.querySelector('#chat-body').focus();
    };
    if (form) form.onsubmit = async function (event) {
      event.preventDefault();
      var body = panel.querySelector('#chat-body').value.trim();
      if (!body) return;
      var button = form.querySelector('[type=submit]');
      button.disabled = true;
      try {
        var params = { p_ticket: ticket.id, p_body: body, p_reply: requested ? requested.id : null };
        if (state.v28) {
          params.p_recipients = Array.from(form.querySelectorAll('[name="chat-participant"]:checked'), function (input) { return input.value; });
          if (!params.p_recipients.length) { toast(t('ticketReader.choosePeople'), 'error'); return; }
        } else params.p_recipient = panel.querySelector('#chat-recipient').value;
        var result = await sb.rpc(state.v28 ? 'post_ticket_group_chat' : 'post_ticket_chat', params);
        if (result.error) throw result.error;
        var mainView = panel.closest('#view');
        if (mainView) chatDraftViews.delete(mainView);
        await Promise.all([renderTicketChat(ticket), refreshCommunicationHeading(ticket)]);
      } catch (e) { apiError(e); }
      finally { button.disabled = false; }
    };
  }

  function ticketMailField(id, label, value, type) {
    return '<div class="field"><label for="' + id + '">' + label + '</label>' +
      (type === 'textarea'
        ? '<textarea id="' + id + '" rows="8">' + esc(value || '') + '</textarea>'
        : '<input id="' + id + '" type="' + (type || 'text') + '" value="' + esc(value || '') + '">') +
      '</div>';
  }

  async function renderTicketMail(ticket) {
    var panel = document.getElementById('ticket-mail-panel');
    if (!panel) return;
    if (!['admin', 'dispatcher', 'pm', 'engineer', 'tech_manager'].includes(state.profile.role)) {
      panel.remove();
      return;
    }
    var openThreads = new Set(Array.from(panel.querySelectorAll('[data-ticket-thread][open]'), function (thread) {
      return thread.dataset.ticketThread;
    }));
    var hasThreadView = Boolean(panel.querySelector('[data-ticket-thread]'));
    var results = await Promise.all([
      sb.from('ticket_mail_messages').select('*').eq('ticket_id', ticket.id).order('created_at', { ascending: false }),
      state.v25 ? sb.from('ticket_mail_threads').select('*').eq('ticket_id', ticket.id)
        .order('is_primary', { ascending: false }).order('id') : { data: [] }
    ]);
    var error = results[0].error || results[1].error;
    if (error) { panel.textContent = translateRpcError(error.message); return; }
    var messages = results[0].data || [];
    var threads = results[1].data || [];
    var inboundIds = messages.filter(function (m) { return m.direction === 'inbound'; })
      .map(function (m) { return m.id; });
    var read = state.v26 && inboundIds.length ? await sb.from('ticket_mail_reads').select('message_id')
      .eq('profile_id', state.profile.id).in('message_id', inboundIds) : { data: [] };
    if (!panel.isConnected) return;
    if (read.error) { panel.textContent = read.error.message; return; }
    var seen = new Set((read.data || []).map(function (row) { return row.message_id; }));
    if (state.v26) await resolveNames(messages.filter(function (m) { return m.direction === 'outbound'; })
      .map(function (m) { return m.author_id; }).filter(Boolean));
    if (!panel.isConnected) return;
    function known(email) {
      return state.contacts.some(function (c) { return (c.email || '').toLowerCase() === email.toLowerCase(); });
    }
    function emailReadState(unread) {
      return '<span class="mail-read-state' + (unread ? ' is-unread' : '') + '">' +
        esc(t(unread ? 'ui.da.leggere.79' : 'ticketReader.read')) + '</span>';
    }
    var readerMessages = new Map();
    function messageBody(text, heading) {
      return '<p class="muted">' + esc(heading) + '</p><div class="ticket-mail-body">' + esc(text.body) + '</div>' +
        (text.quoted ? '<details class="email-quote"><summary>' + esc(t('ui.mostra.testo.citato')) + '</summary>' +
          '<div class="ticket-mail-body">' + esc(text.quoted) + '</div></details>' : '');
    }
    function readerHistory(message, includeSelected) {
      var history = messages.filter(function (m) {
        return m.thread_id === message.thread_id && (m.status === 'sent' || m.status === 'received') &&
          (includeSelected || m.id !== message.id);
      }).sort(function (a, b) { return Date.parse(L.emailMessageTime(b)) - Date.parse(L.emailMessageTime(a)); });
      if (!history.length) return '';
      return '<details class="mail-reader-history" open><summary>' + esc(t('ticketReader.history')) +
        ' (' + history.length + ')</summary><div class="mail-reader-scroll">' + history.map(function (m) {
          var item = readerMessages.get(m.id);
          var received = m.direction === 'inbound';
          var sender = received ? m.sender_name || m.sender_email : displayName(m.author_id);
          return '<article class="ticket-mail-message reader-history-card ' + (received ? 'is-received' : 'is-sent') +
            '"><header><strong>' + esc(sender || m.subject) + '</strong><span>' +
            esc(t(received ? 'ui.mailReceived' : 'ui.mailSent')) + ' · ' + esc(fmtDate(L.emailMessageTime(m))) +
            '</span>' + (received ? emailReadState(!seen.has(m.id)) : '') + '</header>' + messageBody(item.text, item.heading) + item.timing + '</article>';
        }).join('') + '</div></details>';
    }
    function replyInThread(message, notice, back) {
      var mailboxAddresses = messages.filter(function (row) {
        return row.thread_id === message.thread_id && row.direction === 'outbound' && row.status === 'sent';
      }).map(function (row) { return row.sender_email; });
      return openTicketMailComposer(ticket, null, message, notice, readerHistory(message, true), back, mailboxAddresses);
    }

    function openReader(message) {
      var item = readerMessages.get(message.id);
      var inbound = message.direction === 'inbound';
      var unread = inbound && !seen.has(message.id);
      openModal(message.subject, '<section class="mail-reader-selected">' +
        '<div class="mail-message-meta"><small>' + esc(fmtDate(L.emailMessageTime(message))) + '</small>' +
        (inbound ? '<span id="reader-read-state">' + emailReadState(unread) + '</span>' : '') + '</div>' +
        messageBody(item.text, item.heading) +
        item.timing + '</section>' + readerHistory(message, false),
        (inbound ? '<button class="btn" id="reader-read"' + (unread ? '' : ' disabled') + '>' +
          esc(t(unread ? 'ticketReader.markRead' : 'ticketReader.read')) + '</button>' : '') +
        (['received', 'sent', 'draft'].includes(message.status) ? '<button class="btn btn-primary" id="reader-reply">' +
          esc(t(message.status === 'draft' ? 'ui.edit.draft' : 'ui.reply')) + '</button>' : ''), true);
      var modal = document.querySelector('#m-back .modal');
      modal.classList.add('mail-reader-modal');
      startCommunicationClocks(modal);
      var readButton = document.getElementById('reader-read');
      if (readButton && unread) readButton.onclick = async function () {
        readButton.disabled = true;
        try {
          var result = await sb.rpc('ack_ticket_communication', { p_ticket: ticket.id, p_email: [message.id], p_chat: [] });
          if (result.error) throw result.error;
          seen.add(message.id);
          if (readButton.isConnected) {
            readButton.textContent = t('ticketReader.read');
            modal.querySelector('#reader-read-state').innerHTML = emailReadState(false);
          }
          await Promise.all([renderTicketMail(ticket), refreshCommunicationHeading(ticket)]);
        } catch (error) { apiError(error); readButton.disabled = false; }
      };
      var replyButton = document.getElementById('reader-reply');
      if (replyButton) replyButton.onclick = function () {
        function back() { if (panel.isConnected) openReader(message); }
        var composer = message.status === 'draft'
          ? openTicketMailComposer(ticket, message, null, false, readerHistory(message, false), back)
          : replyInThread(message, false, back);
        composer.catch(apiError);
      };
    }
    function messageHtml(m, replies, previousBodies) {
      var inbound = m.direction === 'inbound';
      var unread = state.v26 && inbound && !seen.has(m.id);
      var text = state.v26 ? L.splitEmailQuote(m.body, previousBodies) : { body: m.body, quoted: '' };
      var at = L.emailMessageTime(m);
      var answer = replies && replies.get(m.id);
      var answerBy = answer && (inbound
        ? (answer.author_id ? displayName(answer.author_id) + ' · ' : '') + staffFunction(answer.author_function)
        : answer.sender_name || answer.sender_email || t('ui.mailCorrespondent'));
      var timing = state.v26 && (m.status === 'received' || m.status === 'sent') ?
        '<span class="communication-time email-row-time">' + esc(answer
          ? t('ui.risposta.di') + ' ' + answerBy + (answer.reply_to_message_id === m.id ? '' : ' (' + t('ui.estimated') + ')') : inbound ? t('ui.tempo.in.attesa.del.team') : t('ui.tempo.senza.risposta.dallinterlocutore')) +
        ' · ' + communicationClock(at, answer && L.emailMessageTime(answer)) + '</span>' : '';
      var sender = inbound ? m.sender_name || m.sender_email : m.author_id ? displayName(m.author_id) : '';
      var from = [sender, m.sender_email !== sender ? m.sender_email : ''].filter(Boolean).join(' · ');
      var recipients = (m.recipients_to || []).join(', ');
      var copies = (m.recipients_cc || []).join(', ');
      var heading = [from && t('ui.from') + ' ' + from, recipients && t('ui.to') + ' ' + recipients,
        copies && t('mail.copy') + ' ' + copies].filter(Boolean).join(' · ');
      var identity = state.v26 ? ' · ' + esc(inbound ? t('ui.mailReceived') : m.status === 'sent' ? t('ui.mailSent') : t('ui.mailStatus.' + m.status)) +
        (sender ? ' · ' + esc(sender) : '') + (!inbound ? ' · ' + esc(staffFunction(m.author_function)) : '') : ' · ' + esc(m.status);
      readerMessages.set(m.id, { text: text, heading: heading, timing: timing });
      var readState = state.v26 && inbound ? emailReadState(unread) : '';
      if (state.v28) return '<article class="ticket-mail-message' + (unread ? ' communication-unread' : '') +
        '"><button type="button" class="mail-reader-row" data-email-open="' + m.id + '">' +
        '<span class="mail-message-heading">' + readState + '<strong>' + esc(m.subject) + '</strong></span>' +
        '<span class="mail-message-meta">' + identity.slice(3) + ' · ' + esc(fmtDate(at)) + '</span>' +
        timing + '</button>' +
        (state.v26 && m.status === 'sent' ? '<button class="btn btn-sm" data-mail-followup="' + m.id + '">' +
          esc(t('ui.registra.risposta.a.questa.email')) + '</button>' : '') +
        (inbound && m.sender_email && !known(m.sender_email) && L.can('contact.manage', state.profile.role)
          ? ' <button class="btn btn-sm" data-mail-contact="' + m.id + '">' + esc(t('ui.create.contact')) + '</button>' : '') +
        '</article>';
      return '<details class="ticket-mail-message' + (unread ? ' communication-unread' : '') + '"><summary><strong>' +
        esc(m.subject) + '</strong>' + identity + ' · ' + esc(fmtDate(at)) +
        (readState ? ' ' + readState : '') + timing + '</summary>' +
        '<p>' + esc(heading) + '</p><div class="ticket-mail-body">' + esc(text.body) + '</div>' +
        (text.quoted ? ('<details class="email-quote"><summary>' + esc(t('ui.mostra.testo.citato')) + '</summary><div class="ticket-mail-body">') +
          esc(text.quoted) + '</div></details>' : '') + '<div class="mail-actions">' +
        (m.status === 'draft' ? '<button class="btn" data-mail-draft="' + m.id + ('">' + esc(t('ui.edit.draft')) + '</button>') : '') +
        (state.v26 && m.status === 'sent' ? '<button class="btn btn-sm" data-mail-followup="' + m.id +
          ('">' + esc(t('ui.registra.risposta.a.questa.email')) + '</button>') : '') +
        (inbound ? '<button class="btn" data-mail-reply="' + m.id + ('">' + esc(t('ui.reply')) + '</button>') : '') +
        (inbound && m.sender_email && !known(m.sender_email) && L.can('contact.manage', state.profile.role)
          ? '<button class="btn" data-mail-contact="' + m.id + ('">' + esc(t('ui.create.contact')) + '</button>') : '') + '</div></details>';
    }
    function renderEmailHistory(history) {
      if (!state.v26) return history.map(function (m) { return messageHtml(m); }).join('');
      var sorted = history.slice().sort(function (a, b) { return Date.parse(L.emailMessageTime(b)) - Date.parse(L.emailMessageTime(a)); });
      var replies = L.emailReplies(sorted);
      return sorted.map(function (m, index) {
        return messageHtml(m, replies, sorted.slice(index + 1, index + 13).map(function (older) { return older.body; }));
      }).join('');
    }
    var groups = threads.map(function (thread) {
      var history = messages.filter(function (message) { return message.thread_id === thread.id; });
      var firstEmail = history.slice().reverse().find(function (m) { return m.direction === 'inbound'; });
      var label = firstEmail ? firstEmail.subject : history.length ? history[history.length - 1].subject : '';
      var reply = history.find(function (message) { return message.direction === 'inbound'; });
      var latestSent = history.filter(function (m) { return m.status === 'sent'; }).sort(function (a, b) {
        return Date.parse(L.emailMessageTime(b)) - Date.parse(L.emailMessageTime(a));
      })[0];
      var latest = latestSent && (!reply || Date.parse(L.emailMessageTime(latestSent)) > Date.parse(L.emailMessageTime(reply)))
        ? latestSent : reply;
      var manualParent = latestSent || reply;
      var count = state.v26 ? history.filter(function (m) { return m.direction === 'inbound' && !seen.has(m.id); }).length : 0;
      var expanded = hasThreadView ? openThreads.has(thread.id) : thread.is_primary || count > 0;
      return '<details class="ticket-mail-thread' + (count ? ' communication-unread' : '') + '" data-ticket-thread="' + thread.id + '"' +
        (expanded ? ' open' : '') + '><summary><strong>' +
        (thread.is_primary ? t('ui.conversazione.principale') : t('ui.conversazione.parallela')) + '</strong>' +
        (label ? ' · ' + esc(label) : '') + (firstEmail ? ' · ' + esc(firstEmail.sender_name || firstEmail.sender_email) : '') +
        ' · ' + history.length + (history.length === 1 ? ' ' + t('ui.messageSingular') : ' ' + t('ui.messagePlural')) +
        (count ? ' <span class="mail-read-state is-unread">' + esc(t('ui.da.leggere.79')) + ' · ' + count + '</span>' : '') + '</summary>' +
        '<div class="mail-actions">' +
        (latest ? '<button class="btn btn-primary btn-sm" data-mail-reply="' + latest.id + '">' + esc(t('ui.reply')) + '</button>' : '') +
        (!thread.is_primary && reply ? '<button class="btn" data-mail-notice="' + reply.id + ('">' + esc(t('ui.comunica.il.numero.del.ticket')) + '</button>') : '') +
        (!thread.is_primary && firstEmail && ['admin', 'dispatcher'].includes(state.profile.role)
          ? '<button class="btn btn-sm" data-mail-split="' + thread.id + '">' + esc(t('ticketMail.createFromThread')) + '</button>' : '') +
        (count && !state.v28 ? '<button class="btn btn-sm" data-email-read="' + thread.id + ('">' + esc(t('ui.segna.conversazione.come.letta')) + '</button>') : '') +
        (state.v26 && manualParent ? '<button class="btn btn-sm" data-mail-followup="' + manualParent.id + ('">' + esc(t('ui.registra.risposta.ricevuta')) + '</button>') : '') +
        '</div>' + (renderEmailHistory(history) || ('<p class="muted">' + esc(t('ui.nessun.messaggio.nella.conversazione.principale')) + '</p>')) + '</details>';
    });
    var secondary = threads.filter(function (thread) { return !thread.is_primary; }).length;
    var unreadCount = state.v26 ? inboundIds.filter(function (id) { return !seen.has(id); }).length : 0;
    panel.innerHTML = '<div class="mail-panel-heading"><h2>' + ticketHelp('email', 'ui.ticket.email') + '</h2>' +
      (unreadCount ? '<span class="mail-read-state is-unread">' + esc(t('ui.da.leggere.79')) + ' · ' + unreadCount + '</span>' : '') + '</div>' +
      (secondary ? '<p class="muted">' + secondary + (secondary === 1 ? ' ' + t('ui.conversazione.parallela.92') : ' ' + t('ui.conversazioni.parallele')) + '</p>' : '') +
      ('<div class="mail-actions"><button class="btn btn-primary" data-mail-action="compose">' + esc(t('ui.compose.email')) + '</button>') +
      ('<button class="btn" data-mail-action="received">' + esc(t('ui.record.incoming.email')) + '</button></div>') +
      (groups.join('') || renderEmailHistory(messages) || ('<p class="muted">' + esc(t('ui.no.email.on.this.ticket')) + '</p>'));
    if (state.v26) startCommunicationClocks(panel);
    panel.querySelectorAll('[data-email-open]').forEach(function (button) {
      button.onclick = function () {
        var selected = messages.find(function (message) { return message.id === button.dataset.emailOpen; });
        if (selected) openReader(selected);
      };
    });
    panel.querySelectorAll('[data-mail-split]').forEach(function (button) {
      button.onclick = function () {
        openMailThreadSplit(ticket, button.dataset.mailSplit);
      };
    });
    panel.querySelectorAll('[data-email-read]').forEach(function (button) {
      button.onclick = async function () {
        button.disabled = true;
        var ids = messages.filter(function (m) {
          return m.thread_id === button.dataset.emailRead && m.direction === 'inbound' && !seen.has(m.id);
        }).map(function (m) { return m.id; });
        var result = await sb.rpc('ack_ticket_communication', { p_ticket: ticket.id, p_email: ids, p_chat: [] });
        if (result.error) { apiError(result.error); button.disabled = false; return; }
        await Promise.all([renderTicketMail(ticket), refreshCommunicationHeading(ticket)]);
      };
    });
    panel.querySelectorAll('[data-mail-followup]').forEach(function (button) {
      button.onclick = function () {
        openTicketMailReceipt(ticket, messages.find(function (m) { return m.id === button.dataset.mailFollowup; }));
      };
    });
    panel.querySelector('[data-mail-action="compose"]').onclick = function () { openTicketMailComposer(ticket); };
    panel.querySelector('[data-mail-action="received"]').onclick = function () { openTicketMailReceipt(ticket); };
    panel.querySelectorAll('[data-mail-draft],[data-mail-reply],[data-mail-contact],[data-mail-notice]').forEach(function (button) {
      button.onclick = function () {
        var message = messages.find(function (m) {
          return m.id === (button.dataset.mailDraft || button.dataset.mailReply || button.dataset.mailContact || button.dataset.mailNotice);
        });
        if (button.dataset.mailContact) {
          openContactModal({ first_name: message.sender_name || message.sender_email.split('@')[0], email: message.sender_email },
            async function () { await loadReferenceData(); await renderTicketMail(ticket); });
        } else {
          var composer = button.dataset.mailDraft ? openTicketMailComposer(ticket, message, null) :
            replyInThread(message, Boolean(button.dataset.mailNotice));
          composer.catch(apiError);
        }
      };
    });
  }

  async function openTicketOverviewTimeline(ticket, events, existing) {
    if (!existing) openModal(t('ticketReader.timeline') + ' · ' + L.formatTicketNo(ticket.ticket_no),
      '<div id="ticket-overview-timeline" aria-live="polite">' + esc(t('common.loading')) + '</div>', '', true);
    var container = existing || document.getElementById('ticket-overview-timeline');
    container.refreshTimeline = async function () {
      var latest = await Promise.all([
        sb.from('tickets').select('*').eq('id', ticket.id).single(),
        state.v82 ? sb.from('ticket_events').select('*').eq('ticket_id', ticket.id).order('created_at') : { data: [] }
      ]);
      if (latest[0].error || latest[1].error || !container.isConnected) return false;
      return openTicketOverviewTimeline(latest[0].data, latest[1].data, container);
    };
    try {
      var results = await Promise.all([
        sb.from('ticket_mail_threads').select('*').eq('ticket_id', ticket.id),
        sb.from('ticket_mail_messages').select('*').eq('ticket_id', ticket.id).in('status', ['sent', 'received']).order('created_at'),
        sb.from('ticket_chat_messages').select('*').eq('ticket_id', ticket.id).order('created_at'),
        sb.from('tickets').select('id,ticket_no,title,tracker,status,workflow_key,created_at,updated_at,resolved_at,closed_at')
          .eq('parent_ticket_id', ticket.id).order('created_at'),
        state.v30 ? sb.rpc('ticket_task_family', { p_ticket: ticket.id }) : { data: [] }
      ]);
      var error = results.find(function (result) { return result.error; });
      if (error) throw error.error;
      var threads = results[0].data || [];
      var mail = results[1].data || [];
      var chat = results[2].data || [];
      var children = results[3].data || [];
      var taskTickets = new Map((results[4].data || []).map(function (row) { return [row.ticket_id, row.ticket_no]; }));
      taskTickets.set(ticket.id, ticket.ticket_no);
      var taskResult = state.v29 ? await sb.from('ticket_tasks').select('*')
        .in('ticket_id', Array.from(taskTickets.keys())).order('created_at') : { data: [] };
      if (taskResult.error) throw taskResult.error;
      var tasks = taskResult.data || [];
      var blockedTasks = await blockedTaskIds(tasks);
      var read = mail.length ? await sb.from('ticket_mail_reads').select('message_id,acknowledged_at')
        .eq('profile_id', state.profile.id).in('message_id', mail.map(function (m) { return m.id; })) : { data: [] };
      if (read.error) throw read.error;
      await resolveNames(mail.map(function (m) { return m.author_id; }).concat(chat.flatMap(function (m) {
        return [m.author_id, m.recipient_id];
      }), tasks.map(function (task) { return task.assignee_id; }),
      (events || []).map(function (event) { return event.actor_id; })).filter(Boolean));
      if (!container.isConnected) return;

      var milestones = [];
      var now = new Date().toISOString();
      var closeAt = ticket.closed_at || (ticket.status === 'closed' ? ticket.updated_at : null);
      function add(at, label, lane, destination) {
        if (at && Number.isFinite(Date.parse(at))) milestones.push({ at: at, label: label, lane: lane, destination: destination });
      }
      add(ticket.created_at, t('detail.tl.created'), '');
      add(L.responseStoppedAt(ticket), t('detail.tl.responded'), '');
      add(ticket.visited_at, t('detail.tl.visited'), '');
      add(ticket.resolved_at, t('detail.tl.resolved'), '');
      add(closeAt, t('detail.tl.closed'), '');
      (events || []).filter(function (event) { return event.kind === 'status' || event.kind === 'assigned'; })
        .forEach(function (event) {
          var label = event.kind === 'status' ? statusLabelPair(event.detail, ticket.workflow_key) :
            event.detail && event.detail.indexOf('u:') === 0 ? displayName(event.detail.slice(2)) :
            event.detail && event.detail.indexOf('g:') === 0 ? groupName(event.detail.slice(2)) : event.detail;
          var actor = event.actor_id ? ' · ' + displayName(event.actor_id) : '';
          add(event.created_at, t(event.kind === 'status' ? 'detail.tl.status' : 'detail.tl.assigned') + ' · ' + (label || '') + actor, '');
        });

      var emailSections = threads.map(function (thread) {
        var messages = mail.filter(function (message) { return message.thread_id === thread.id; });
        var responses = L.emailReplies(messages);
        var name = t(thread.is_primary ? 'ui.conversazione.principale' : 'ui.conversazione.parallela');
        if (messages.length) name += ' · ' + messages[0].subject;
        return { name: name, tone: thread.is_primary ? 'ticket-time-email' : 'ticket-time-parallel', rows: messages.map(function (message) {
          var direction = t(message.direction === 'inbound' ? 'ui.mailReceived' : 'ui.mailSent');
          var answer = responses.get(message.id);
          var at = L.emailMessageTime(message);
          var label = direction + ' · ' + message.subject;
          var destination = { email: message.id };
          add(at, label, name, destination);
          var recipient = message.direction === 'inbound'
            ? answer && answer.author_id ? displayName(answer.author_id) + ' · ' + staffFunction(answer.author_function) : t('ui.team.assistenza')
            : answer ? answer.sender_name || answer.sender_email : (message.recipients_to || []).join(', ');
          if (recipient) label += ' → ' + recipient;
          if (answer && answer.reply_to_message_id !== message.id) label += ' (' + t('ui.estimated') + ')';
          var receipt = (read.data || []).find(function (r) { return r.message_id === message.id; });
          if (receipt) add(receipt.acknowledged_at, t('ticketReader.read') + ' · ' + message.subject, name, destination);
          return { start: at, stop: answer ? L.emailMessageTime(answer) : null, label: label, destination: destination };
        }) };
      });
      var replies = new Map();
      var chatMilestones = new Set();
      chat.forEach(function (row) {
        if (row.reply_to_message_id && !replies.has(row.reply_to_message_id)) replies.set(row.reply_to_message_id, row);
      });
      var chatRows = chat.map(function (row) {
        var reply = replies.get(row.id);
        var author = displayName(row.author_id) + ' · ' + staffFunction(row.author_function);
        var target = displayName(row.recipient_id) + ' · ' + staffFunction(row.recipient_function);
        var batch = row.batch_id || row.id;
        var destination = { chat: batch };
        if (!chatMilestones.has(batch)) add(row.created_at, author, t('ui.chat.interna.62'), destination);
        chatMilestones.add(batch);
        return { start: row.created_at, stop: reply && reply.created_at, label: author + ' → ' + target, destination: destination };
      });
      var childRows = children.map(function (child) {
        var label = L.formatTicketNo(child.ticket_no) + ' · ' + trackerName(child.tracker) + ' · ' + child.title;
        var destination = { link: '#/ticket/' + child.id };
        add(child.created_at, t('detail.tl.created') + ' · ' + label, t('ticketReader.subTickets'), destination);
        add(child.resolved_at, t('detail.tl.resolved') + ' · ' + label, t('ticketReader.subTickets'), destination);
        var childClose = child.closed_at || (child.status === 'closed' ? child.updated_at : null);
        add(childClose, t('detail.tl.closed') + ' · ' + label, t('ticketReader.subTickets'), destination);
        return { start: child.created_at, stop: childClose, label: label,
          destination: destination, note: ticketStatusName(child.status, child.workflow_key) };
      });
      var sections = emailSections.concat([
        { name: t('ui.chat.interna.62'), tone: 'ticket-time-chat', rows: chatRows },
        { name: t('ticketReader.subTickets'), tone: 'ticket-time-child', rows: childRows }
      ]);
      if (state.v29) sections.push({
        name: t('task.ticket'), tone: 'ticket-time-task', rows: tasks.map(function (task) {
          var label = L.formatTicketNo(taskTickets.get(task.ticket_id)) + ' · ' + task.description +
            ' · ' + displayName(task.assignee_id);
          var destination = { link: taskLink(task.ticket_id, task.id) };
          add(task.created_at, t('detail.tl.created') + ' · ' + label, t('task.ticket'), destination);
          add(task.completed_at, t('task.done') + ' · ' + label, t('task.ticket'), destination);
          return { start: task.created_at, stop: task.completed_at, label: label,
            destination: destination, live: !task.completed_at,
            note: t(task.completed_at ? 'task.done' : blockedTasks.has(task.id) ? 'task.blocked' : 'task.open') };
        })
      });
      var min = Date.parse(ticket.created_at);
      var max = closeAt ? Date.parse(closeAt) : Date.parse(now);
      sections.forEach(function (section) {
        section.rows.forEach(function (row) {
          min = Math.min(min, Date.parse(row.start));
          if (row.stop) max = Math.max(max, Date.parse(row.stop));
          if (row.live || Date.parse(row.start) > max) max = Math.max(max, Date.parse(now));
        });
      });
      milestones.forEach(function (event) {
        min = Math.min(min, Date.parse(event.at));
        max = Math.max(max, Date.parse(event.at));
      });
      var range = Math.max(1, max - min);
      function rowEnd(row) {
        return row.stop || (row.live ? now : closeAt && Date.parse(row.start) <= Date.parse(closeAt) ? closeAt : now);
      }
      function position(at) {
        return Math.max(0, Math.min(100, (Date.parse(at) - min) / range * 100));
      }
      function timelineAction(destination, label, attributes, contents) {
        if (!destination) return esc(label);
        var href = destination.link || '#/ticket/' + ticket.id +
          (destination.email ? '?email=' + encodeURIComponent(destination.email) : '?chat=' + encodeURIComponent(destination.chat));
        return '<a href="' + esc(href) + '" target="_blank" rel="noopener" data-timeline-ticket' +
          attributes + '>' + contents + '</a>';
      }
      function segment(row, graph) {
        var offset = position(row.start);
        var width = Math.max(0, position(rowEnd(row)) - offset);
        var style = ' style="inset-inline-start:' + offset + '%;width:' + width + '%"';
        var title = row.label + ' · ' + L.elapsedHHMM(row.start, rowEnd(row));
        if (graph && row.destination) return timelineAction(row.destination, title, ' data-timeline-segment' +
          (!row.stop ? ' data-pending' : '') + style + ' title="' + esc(title) + '" aria-label="' + esc(title) + '"', '');
        return '<i class="' + (!row.stop ? 'timeline-pending' : '') + '"' + style +
          (graph ? ' title="' + esc(title) + '"' : '') + '></i>';
      }
      function interval(row) {
        var stop = rowEnd(row);
        var heading = timelineAction(row.destination, row.label, '', esc(row.label));
        return '<article class="ticket-overview-interval"><strong>' + heading + '</strong> · ' +
          '<time>' + esc(L.elapsedHHMM(row.start, stop)) + '</time>' +
          (row.note ? ' · ' + esc(row.note) : !row.stop ? ' · ' + esc(t('ticketReader.pending')) : '') +
          '<small>' + esc(fmtDate(row.start)) + ' → ' + esc(row.live ? t('task.open') : fmtDate(stop)) + '</small>' +
          '<span class="timeline-track" aria-hidden="true">' + segment(row, false) + '</span></article>';
      }
      var tickFormat = new Intl.DateTimeFormat(currentLocale(), range > 86400000
        ? { month: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit' });
      var graph = '<div class="ticket-time-graph"><div class="ticket-time-axis" aria-hidden="true">' +
        [0, 0.5, 1].map(function (ratio) {
          return '<time>' + esc(tickFormat.format(new Date(min + ratio * range))) + '</time>';
        }).join('') + '</div><div class="ticket-time-lane ticket-time-lifecycle">' +
        '<button type="button" class="ticket-lane-label" data-timeline-lane="overview">' +
        esc(t('ticketReader.overview')) + '</button><div class="ticket-lane-track" aria-hidden="true">' +
        segment({ start: ticket.created_at, stop: closeAt, label: t('ticketReader.totalTime') }, true) +
        milestones.filter(function (event) { return !event.lane; }).map(function (event) {
          return '<b style="inset-inline-start:' + position(event.at) + '%" title="' +
            esc(event.label + ' · ' + fmtDate(event.at)) + '"></b>';
        }).join('') + '</div></div>' + sections.map(function (section, index) {
          if (!section.rows.length) return '';
          return '<div class="ticket-time-lane ' + section.tone + '"><button type="button" class="ticket-lane-label" ' +
            'data-timeline-lane="' + index + '">' + esc(section.name) + '</button>' +
            '<div class="ticket-lane-track">' + section.rows.map(function (row) {
              return segment(row, true);
            }).join('') + '</div></div>';
        }).join('') + '</div>';
      milestones.sort(function (a, b) { return Date.parse(a.at) - Date.parse(b.at); });
      var modal = container.closest('.modal');
      var focused = document.activeElement;
      var focusLane = container.contains(focused) && focused.dataset.timelineLane;
      var focusLink = container.contains(focused) && focused.getAttribute('href');
      var scroll = modal.scrollTop;
      var expanded = new Set(Array.from(container.querySelectorAll('details[open]'), function (item) {
        return item.querySelector('summary').textContent.replace(/ \(\d+\)$/, '');
      }));
      container.innerHTML = '<div class="ticket-overview-summary"><strong>' +
        esc(t('ticketReader.totalTime')) + ' · ' + esc(L.elapsedHHMM(ticket.created_at, closeAt, Date.parse(now))) +
        '</strong><p>' + esc(fmtDate(ticket.created_at)) + ' → ' + esc(closeAt ? fmtDate(closeAt) : t('ticketReader.pending')) +
        '</p><small>' + esc(t('ticketReader.overlap')) + '</small></div>' +
        graph + '<details id="timeline-lane-overview" class="ticket-overview-section" open><summary>' + esc(t('ticketReader.overview')) + '</summary>' +
        '<ol class="ticket-overview-events">' + milestones.map(function (event) {
          return '<li><time>' + esc(fmtDate(event.at)) + '</time> · ' + timelineAction(event.destination, event.label, '', esc(event.label)) +
            (event.lane ? '<small>' + esc(event.lane) + '</small>' : '') + '</li>';
        }).join('') + '</ol></details>' + sections.map(function (section, index) {
          return '<details id="timeline-lane-' + index + '" class="ticket-overview-section ' + section.tone + '"><summary>' + esc(section.name) + ' (' + section.rows.length +
            ')</summary>' + (section.rows.map(interval).join('') || '<p>—</p>') + '</details>';
        }).join('');
      if (existing) {
        container.querySelectorAll('details').forEach(function (item) {
          item.open = expanded.has(item.querySelector('summary').textContent.replace(/ \(\d+\)$/, ''));
        });
        modal.scrollTop = scroll;
        var replacement = focusLane ? container.querySelector('[data-timeline-lane="' + CSS.escape(focusLane) + '"]') :
          focusLink && Array.from(container.querySelectorAll('a')).find(function (link) {
            return link.getAttribute('href') === focusLink;
          });
        if (replacement) replacement.focus({ preventScroll: true });
      }
      container.querySelectorAll('[data-timeline-lane]').forEach(function (button) {
        button.onclick = function () {
          var section = document.getElementById('timeline-lane-' + button.dataset.timelineLane);
          if (!section) return;
          section.open = true;
          section.querySelector('summary').focus({ preventScroll: true });
          section.scrollIntoView({ block: 'nearest' });
        };
      });
      return true;
    } catch (error) {
      if (container.isConnected && !existing) container.textContent = translateRpcError(error.message);
    }
  }

  async function openTicketMailComposer(ticket, draft, reply, notice, history, back, mailboxAddresses, templateBody) {
    var bcc = [];
    if (draft) {
      var result = await sb.from('ticket_mail_bcc').select('recipients').eq('message_id', draft.id).maybeSingle();
      if (result.error) throw result.error;
      if (result.data) bcc = result.data.recipients;
    }
    var options = Object.create(null);
    options[''] = t('ui.select.contact');
    var knownAddresses = new Set();
    function addAddress(email, label) {
      var address = (email || '').trim();
      if (!address || knownAddresses.has(address.toLowerCase())) return;
      knownAddresses.add(address.toLowerCase());
      options[address] = label + ' · ' + address;
    }
    state.contacts.filter(function (contact) { return contact.email && contact.is_active !== false; }).forEach(function (contact) {
      var company = state.customers.find(function (entry) { return entry.id === contact.customer_id; }) ||
        state.subcontractors.find(function (entry) { return entry.id === contact.subcontractor_id; });
      addAddress(contact.email, [[contact.first_name, contact.last_name].filter(Boolean).join(' '),
        company ? company.company_name : contact.company].filter(Boolean).join(' · '));
    });
    var directoryAddresses = new Set(state.contacts.map(function (contact) { return (contact.email || '').trim().toLowerCase(); }));
    state.customers.forEach(function (customer) {
      if (!directoryAddresses.has((customer.contact_email || '').trim().toLowerCase())) {
        addAddress(customer.contact_email, [customer.contact_name, customer.company_name].filter(Boolean).join(' · '));
      }
    });
    var subject = draft ? draft.subject : reply ? (/^re:/i.test(reply.subject) ? reply.subject : 'Re: ' + reply.subject) : ticket.title || '';
    var noticeBody = notice ? t('mail.linkNotice', { number: L.formatTicketNo(ticket.ticket_no) }) : '';
    var ownAddresses = (Array.isArray(cfg.TICKET_MAILBOX_ADDRESSES) ? cfg.TICKET_MAILBOX_ADDRESSES : [])
      .concat(mailboxAddresses || [], [state.profile.email]);
    var replyRecipients = L.emailReplyRecipients(reply, ownAddresses);
    var recipientLabels = { to: t('ui.to'), cc: t('mail.copy'), bcc: t('mail.blindCopy') };
    var close = openModal(t('ui.compose.ticket.email'),
      ('<div class="field"><label for="mail-address-book">' + esc(t('ui.address.book')) + '</label><select id="mail-address-book">') +
      selectOptions(options, '') + '</select></div><div class="mail-actions">' +
      Object.keys(recipientLabels).map(function (kind) {
        return '<button class="btn" data-mail-add="' + kind + '">' +
          esc(t('mail.addRecipient', { field: recipientLabels[kind] })) + '</button>';
      }).join('') + '</div>' +
      ticketMailField('mail-to', esc(recipientLabels.to), draft ? draft.recipients_to.join(', ') : replyRecipients.to.join(', ')) +
      ticketMailField('mail-cc', esc(recipientLabels.cc), draft ? draft.recipients_cc.join(', ') : replyRecipients.cc.join(', ')) +
      ticketMailField('mail-bcc', esc(recipientLabels.bcc), bcc.join(', ')) +
      ticketMailField('mail-subject', t('ui.subject'), subject) + ticketMailField('mail-body', t('ui.message'), draft ? draft.body : templateBody || noticeBody, 'textarea') +
      '<div class="inline-err" id="mail-error" role="alert" hidden></div>' + (history || ''),
      ('<button class="btn" id="mail-cancel">' + esc(t('ui.cancel')) + '</button><button class="btn" id="mail-draft">' + esc(t('ui.save.draft')) + '</button>') +
      ('<button class="btn btn-primary" id="mail-send">' + esc(t('ui.send.email')) + '</button>'), true);
    function field(key) { return document.getElementById('mail-' + key); }
    function addresses(key) {
      return field(key).value.split(/[,;\s]+/).filter(Boolean);
    }
    document.querySelectorAll('[data-mail-add]').forEach(function (button) {
      button.onclick = function () {
        var email = field('address-book').value;
        var key = button.dataset.mailAdd;
        var list = addresses(key);
        if (email && !list.includes(email)) field(key).value = list.concat(email).join(', ');
      };
    });
    field('cancel').onclick = function () { close(); if (back) back(); };
    var activeDraft = draft && draft.id;
    async function save(send) {
      var buttons = [field('draft'), field('send')];
      var errorBox = field('error');
      errorBox.hidden = true;
      var canEdit = true;
      buttons.forEach(function (b) { b.disabled = true; });
      try {
        if (!addresses('to').length || !field('subject').value.trim() || !field('body').value.trim()) {
          throw new Error(t('ui.enter.a.to.address.subject.and.message'));
        }
        var saved = await sb.rpc('save_ticket_mail_draft', {
          p_ticket: ticket.id, p_draft: activeDraft || null, p_to: addresses('to'), p_cc: addresses('cc'),
          p_bcc: addresses('bcc'), p_subject: field('subject').value.trim(), p_body: field('body').value,
          p_reply: (draft && draft.reply_to_message_id) || (reply && reply.id) || null
        });
        if (saved.error) throw saved.error;
        if (typeof saved.data !== 'string' || !saved.data) throw new Error(t('mail.draftIdMissing'));
        activeDraft = saved.data;
        if (send) {
          var sent = await sb.functions.invoke('send-email', { body: { ticket_mail_id: activeDraft } });
          if (sent.error || !sent.data || !sent.data.ok) {
            var detail = sent.data && sent.data.error;
            if (!detail && sent.error && sent.error.context) {
              try { detail = (await sent.error.context.json()).error; } catch (e) {}
            }
            var message = /^['"]?to['"]? is required[.]?$/i.test(detail || '')
              ? t('mail.senderNeedsUpdate')
              : detail || t('ui.could.not.confirm.sending.check.the.email.status');
            throw new Error(message);
          }
          toast(sent.data.simulated ? t('ui.demo.email.simulated') : t('ui.email.accepted.by.the.mail.server'), 'ok');
        }
        close();
        await Promise.all([renderTicketMail(ticket), refreshCommunicationHeading(ticket)]);
      } catch (error) {
        errorBox.textContent = translateRpcError(error.message || t('common.error'));
        errorBox.hidden = false;
        if (send && activeDraft) {
          try {
            var current = await sb.from('ticket_mail_messages').select('status').eq('id', activeDraft).maybeSingle();
            if (current.data && current.data.status !== 'draft') {
              canEdit = false;
              await renderTicketMail(ticket);
            }
          } catch (statusError) {
            // Keep the original error visible when status lookup fails.
          }
        }
      } finally {
        if (canEdit) buttons.forEach(function (b) { b.disabled = false; });
      }
    }
    field('draft').onclick = function () { save(false); };
    field('send').onclick = function () { save(true); };
  }

  function openTicketMailReceipt(ticket, parent) {
    var close = openModal(t('ui.record.incoming.email'),
      ('<p class="muted">' + esc(t('ui.paste.an.email.received.in.your.mailbox')) + '</p>') +
      ticketMailField('mail-from', t('ui.sender.email'), '', 'email') +
      ticketMailField('mail-name', t('ui.sender.name')) + ticketMailField('mail-subject', t('ui.subject')) +
      ticketMailField('mail-body', t('ui.message'), '', 'textarea'),
      ('<button class="btn" id="mail-cancel">' + esc(t('ui.cancel')) + '</button><button class="btn btn-primary" id="mail-record">' + esc(t('ui.record.email')) + '</button>'), true);
    document.getElementById('mail-cancel').onclick = close;
    document.getElementById('mail-record').onclick = async function () {
      var button = this;
      button.disabled = true;
      function value(key) { return document.getElementById('mail-' + key).value.trim(); }
      try {
        var input = {
          p_ticket: ticket.id, p_sender: value('from'), p_sender_name: value('name'),
          p_subject: value('subject'), p_body: value('body')
        };
        if (parent) input.p_reply = parent.id;
        var result = await sb.rpc(parent ? 'record_ticket_mail_followup' : 'record_ticket_mail_received', input);
        if (result.error) throw result.error;
        close();
        await Promise.all([renderTicketMail(ticket), refreshCommunicationHeading(ticket)]);
      } catch (e) { apiError(e); }
      finally { button.disabled = false; }
    };
  }

  async function viewUsers(view) {
    var res = await sb.from('profiles').select('*').order('created_at', { ascending: false });
    if (res.error) {
      view.innerHTML = '<div class="inline-err">' + esc(res.error.message) + '</div>';
      return;
    }
    if (!view.isConnected) return;
    var users = (res.data || []).filter(function (user) { return !user.deleted_at; });
    var canDeleteUser = state.v44 && (res.data || []).some(function (user) {
      return Object.prototype.hasOwnProperty.call(user, 'deleted_at');
    });
    users.forEach(function (user) { state.nameCache[user.id] = user.display_name || user.email; });
    var rows = users.map(function (user) {
      var teamIds = state.groupMembers.filter(function (member) {
        return member.member_type === 'profile' && member.member_id === user.id;
      }).map(function (member) { return member.group_id; });
      var teams = state.groups.filter(function (group) { return teamIds.includes(group.id); });
      var zones = userZoneIds(user.id);
      teams.forEach(function (team) {
        if (team.is_active !== false && team.zone_id && !zones.includes(team.zone_id)) zones.push(team.zone_id);
      });
      var zoneNames = state.zones.filter(function (zone) { return zones.includes(zone.id); }).map(zonePath).sort().join(', ');
      var teamNames = teams.map(function (team) { return team.name; }).join(', ');
      return '<tr>' +
        '<td><b>' + esc(user.display_name || user.email || '—') + '</b></td>' +
        '<td>' + esc(user.email || '—') + '</td>' +
        '<td>' + esc(t('role.' + user.role)) + '</td>' +
        '<td class="users-summary" title="' + esc(zoneNames) + '">' + esc(zoneNames || '—') + '</td>' +
        '<td class="users-summary" title="' + esc(teamNames) + '">' + esc(teamNames || '—') + '</td>' +
        '<td>' + (user.is_active ? badge('sla-ok', t('users.active')) : badge('status-closed', t('users.inactive'))) + '</td>' +
        '<td><button class="btn btn-sm" data-edit="' + user.id + '">' + esc(t('common.edit')) + '</button> ' +
        (user.id === state.profile.id ? '' : user.is_active
          ? '<button class="btn btn-sm" data-deact="' + user.id + '">' + esc(t('users.deactivate')) + '</button>'
          : '<button class="btn btn-sm" data-react="' + user.id + '">' + esc(t('users.reactivate')) + '</button>') +
        (state.v24 ? ' <button class="btn btn-sm" data-assign="' + user.id + '">' + esc(t('ui.teams.ltsa.117')) + '</button>' : '') +
        (state.v24 && state.v62 ? ' <button class="btn btn-sm" data-user-notify="' + user.id + '">' + esc(t('ui.notifications')) + '</button>' : '') +
        (canDeleteUser && user.id !== state.profile.id ? ' <button class="btn btn-sm btn-danger" data-delete-user="' +
          user.id + '">' + esc(t('common.delete')) + '</button>' : '') +
        '</td></tr>';
    }).join('');
    view.innerHTML =
      '<div class="page-head"><h1>' + esc(t('users.title')) + '</h1>' +
      '<button class="btn btn-primary" id="user-new">+ ' + esc(t('users.new')) + '</button></div>' +
      '<div class="card"><div class="users-table-scroll"><table class="tbl users-table"><thead><tr>' +
      '<th>' + esc(t('users.displayName')) + '</th><th>' + esc(t('users.email')) + '</th><th>' + esc(t('common.role')) + '</th>' +
      '<th>' + esc(t('users.zones')) + '</th><th>' + esc(t('ui.teams')) + '</th>' +
      '<th>' + esc(t('common.status')) + '</th><th>' + esc(t('common.actions')) + '</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div></div>';
    document.getElementById('user-new').onclick = function () { openUserModal(null, users, render, canDeleteUser); };
    view.querySelectorAll('[data-assign]').forEach(function (b) {
      b.onclick = function () { openOperationsAssignments(users.find(function (u) { return u.id === b.dataset.assign; })); };
    });
    view.querySelectorAll('[data-user-notify]').forEach(function (b) {
      b.onclick = function () { openMyNotificationsModal(b.dataset.userNotify); };
    });
    view.querySelectorAll('[data-delete-user]').forEach(function (b) {
      b.onclick = function () {
        var user = users.find(function (item) { return item.id === b.dataset.deleteUser; });
        var close = openModal(t('users.deleteTitle'),
          '<p>' + esc(t('users.deleteConfirm', { name: user.display_name || user.email })) + '</p>',
          '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
          '<button class="btn btn-danger" id="m-delete-user">' + esc(t('common.delete')) + '</button>');
        document.getElementById('m-cancel').onclick = close;
        document.getElementById('m-delete-user').onclick = async function () {
          this.disabled = true;
          try {
            var result = await sb.rpc('delete_ticketing_user', { p_profile: user.id });
            if (result.error) throw result.error;
            close();
            toast(t('users.deleted'), 'ok');
            await loadReferenceData();
            await render();
          } catch (error) { apiError(error); this.disabled = false; }
        };
      };
    });
    view.querySelectorAll('[data-edit]').forEach(function (b) {
      b.onclick = function () {
        var u = users.find(function (x) { return x.id === b.getAttribute('data-edit'); });
        openUserModal(u, users, render, canDeleteUser);
      };
    });
    view.querySelectorAll('[data-react]').forEach(function (b) {
      b.onclick = async function () {
        var id = b.getAttribute('data-react');
        try {
          var r = await sb.from('profiles').update({ is_active: true }).eq('id', id);
          if (r.error) throw r.error;
          toast(t('users.reactivated'), 'ok'); render();
        } catch (e) { apiError(e); }
      };
    });
    view.querySelectorAll('[data-deact]').forEach(function (b) {
      b.onclick = function () {
        var u = users.find(function (x) { return x.id === b.getAttribute('data-deact'); });
        openDeactivateModal(u, users, function () { render(); });
      };
    });
  }

  function userZoneIds(id) {
    return (state.zoneMembers || []).filter(function (member) { return member.profile_id === id; })
      .map(function (member) { return member.zone_id; });
  }

  function openUserModal(user, users, done, canEditZones) {
    var isNew = !user;
    user = user || {};
    var createdUserId;
    var selectedZones = userZoneIds(user.id);
    var zones = state.zones.map(function (zone) { return { id: zone.id, label: zonePath(zone) }; })
      .sort(function (a, b) { return a.label.localeCompare(b.label); });
    var body =
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('users.displayName')) + '<span class="req">*</span></label>' +
          '<input type="text" id="u-name" value="' + esc(user.display_name || '') + '"></div>' +
        '<div class="field"><label>' + esc(t('users.email')) + '<span class="req">*</span></label>' +
          '<input type="email" id="u-email" value="' + esc(user.email || '') + '"' +
          (isNew ? '' : ' disabled') + '></div>' +
      '</div>' +
      (isNew
        ? '<div class="field"><label>' + esc(t('users.tempPassword')) + '<span class="req">*</span></label>' +
          '<input type="password" id="u-pass" autocomplete="new-password">' +
          '<div class="hint">' + esc(t('users.tempPasswordHint')) + '</div></div>'
        : '') +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('common.role')) + '</label>' +
          '<select id="u-role">' + L.ROLES.map(function (r) {
            return '<option value="' + r + '"' + (user.role === r ? ' selected' : '') + '>' +
              esc(t('role.' + r)) + '</option>';
          }).join('') + '</select></div>' +
        '<div class="field"><label>' + esc(t('common.language')) + '</label>' +
          '<select id="u-lang">' + L.LANGUAGES.map(function (l) {
            return '<option value="' + l + '"' + ((user.language || 'en') === l ? ' selected' : '') + '>' +
              esc(LANGUAGE_NAMES[l]) + '</option>';
          }).join('') + '</select></div>' +
      '</div>' +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('users.phone')) + '</label>' +
          '<input type="tel" id="u-phone" value="' + esc(user.phone || '') + '"></div>' +
        '<div class="field"><label>' + esc(t('users.country')) + '</label>' +
          '<input type="text" id="u-country" maxlength="2" placeholder="' + esc(t('users.countryPh')) +
          '" value="' + esc(user.country || '') + '" style="text-transform:uppercase"></div>' +
      '</div>' +
      (state.v26 ? ('<div class="field"><label for="u-function">' + esc(t('ui.funzione.nelle.comunicazioni')) + '</label>') +
        '<input type="text" id="u-function" maxlength="80" placeholder="Es. R&amp;D, Help Desk, Field Service" value="' +
        esc(user.staff_function || '') + '"></div>' : '') +
      (masterEnabled() && state.profile.role === 'admin'
        ? '<div class="field"><label><input id="u-aftersales" type="checkbox"' + (user.aftersales_manager ? ' checked' : '') +
          '> Aftersales Manager</label></div>' : '') +
      '<div class="field"><label>' + esc(t('users.skills')) + '</label>' +
        '<input type="text" id="u-skills" placeholder="' + esc(t('users.skillsPh')) +
        '" value="' + esc(user.skills || '') + '"></div>' +
      '<div class="field"><label>' + esc(t('users.certLevel')) + '</label>' +
        '<select id="u-cert"><option value="">' + esc(t('users.cert.none')) + '</option>' +
        '<option value="associate"' + (user.cert_level === 'associate' ? ' selected' : '') + '>' +
          esc(t('users.cert.associate')) + '</option>' +
        '<option value="professional"' + (user.cert_level === 'professional' ? ' selected' : '') + '>' +
          esc(t('users.cert.professional')) + '</option></select></div>' +
      (state.v4 ? '<div class="field"><label><input id="u-remote" type="checkbox"' +
        (user.remote_capable !== false ? ' checked' : '') + '> ' + esc(t('users.remoteCapable')) + '</label></div>' : '') +
      (canEditZones ? '<fieldset class="field" id="u-zones"><legend>' + esc(t('users.directZones')) + '</legend>' +
        '<div class="check-list">' + zones.map(function (zone) {
          return '<label><input type="checkbox" value="' + zone.id + '"' +
            (selectedZones.includes(zone.id) ? ' checked' : '') + '> ' + esc(zone.label) + '</label>';
        }).join('') + '</div></fieldset>' : '');
    var close = openModal(isNew ? t('users.new') : t('users.edit'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' +
        esc(isNew ? t('common.create') : t('common.save')) + '</button>', true);
    if (canEditZones) {
      var role = document.getElementById('u-role');
      role.onchange = function () { document.getElementById('u-zones').hidden = role.value === 'customer'; };
      role.onchange();
    }
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var zoneIds = Array.from(document.querySelectorAll('#u-zones input:checked'), function (input) {
          return input.value;
        });
        var fields = {
          display_name: document.getElementById('u-name').value.trim(),
          role: document.getElementById('u-role').value,
          language: document.getElementById('u-lang').value,
          phone: document.getElementById('u-phone').value.trim() || null,
          country: (document.getElementById('u-country').value.trim() || null),
          skills: document.getElementById('u-skills').value.trim() || null,
          cert_level: document.getElementById('u-cert').value || null
        };
        var aftersales = document.getElementById('u-aftersales');
        if (aftersales) fields.aftersales_manager = aftersales.checked;
        if (state.v4) fields.remote_capable = document.getElementById('u-remote').checked;
        if (state.v26) fields.staff_function = document.getElementById('u-function').value.trim() || null;
        if (fields.country) fields.country = fields.country.toUpperCase();
        if (!fields.display_name) { toast(t('new.fillRequired'), 'error'); btn.disabled = false; return; }
        if (isNew && !createdUserId) {
          createdUserId = await createUserLogin(users);
          document.getElementById('u-email').disabled = true;
          document.getElementById('u-pass').disabled = true;
        }
        var id = createdUserId || user.id;
        var result = await sb.from('profiles').update(fields).eq('id', id).select('id').single();
        if (result.error) throw result.error;
        if (canEditZones) {
          var savedZones = await sb.rpc('set_user_zones', { p_profile: id, p_zones: zoneIds });
          if (savedZones.error) throw savedZones.error;
          await loadReferenceData();
        }
        toast(isNew ? t('users.created', { email: document.getElementById('u-email').value.trim() }) : t('users.updated'), 'ok');
        close(); await done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  async function createUserLogin(users) {
    var email = document.getElementById('u-email').value.trim();
    var password = document.getElementById('u-pass').value;
    if (!email || password.length < 6) throw new Error(t('new.fillRequired'));
    if (users.some(function (user) { return (user.email || '').toLowerCase() === email.toLowerCase(); })) {
      throw new Error(t('users.emailInUse'));
    }
    var signupClient = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'bess-user-signup' }
    });
    var result = await signupClient.auth.signUp({
      email: email, password: password,
      options: { data: { display_name: document.getElementById('u-name').value.trim() } }
    });
    if (result.error) throw result.error;
    if (!result.data.user || (result.data.user.identities || []).length === 0) {
      throw new Error(t('users.emailInUse'));
    }
    return result.data.user.id;
  }

  function openDeactivateModal(user, users, done) {
    // GUARD 1: cannot deactivate self (old-demo P0 bug).
    if (user.id === state.profile.id) { toast(t('users.cannotDeactivateSelf'), 'error'); return; }
    // GUARD 2: cannot deactivate the last active admin.
    var activeAdmins = users.filter(function (u) { return u.is_active && u.role === 'admin'; });
    if (user.role === 'admin' && activeAdmins.length <= 1) {
      toast(t('users.cannotDeactivateLastAdmin'), 'error'); return;
    }
    // GUARD 3: open assigned tickets must be reassigned first (old-demo P0 bug).
    sb.from('tickets').select('id,ticket_no,title')
      .eq('assigned_to', user.id).not('status', 'in', '(resolved,closed)')
      .then(function (res) {
        if (res.error) { apiError(res.error); return; }
        var open = res.data || [];
        var body =
          '<p>' + esc(t('users.deactivateConfirm', { name: user.display_name || user.email })) + '</p>';
        var foot;
        if (!open.length) {
          foot = '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
            '<button class="btn btn-danger" id="m-deact">' + esc(t('users.deactivate')) + '</button>';
        } else {
          body += '<div class="inline-err">' +
            esc(t('users.hasOpenTickets', { name: user.display_name || user.email, n: open.length })) + '</div>' +
            '<ul style="padding-left:18px">' + open.map(function (x) {
              return '<li>' + esc(L.formatTicketNo(x.ticket_no) + ' — ' + x.title) + '</li>';
            }).join('') + '</ul>' +
            '<div class="field"><label>' + esc(t('users.reassignAllTo')) + '</label>' +
            '<select id="reassign-to"><option value="">' + esc(t('users.pickEngineer')) + '</option></select></div>';
          foot = '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
            '<button class="btn btn-danger" id="m-deact">' + esc(t('users.reassignAndDeactivate')) + '</button>';
        }
        var close = openModal(t('users.deactivateTitle'), body, foot);
        document.getElementById('m-cancel').onclick = close;
        if (open.length) {
          // Engineer picker for reassignment.
          sb.from('profiles').select('id,display_name,email')
            .eq('is_active', true).neq('id', user.id).order('display_name')
            .then(function (er) {
              if (!er.error) {
                document.getElementById('reassign-to').innerHTML =
                  '<option value="">' + esc(t('users.pickEngineer')) + '</option>' +
                  (er.data || []).map(function (e) {
                    return '<option value="' + e.id + '">' + esc((e.display_name || e.email) +
                      ' (' + t('role.' + (users.find(function (u) { return u.id === e.id; }) || {}).role || '') + ')') +
                      '</option>';
                  }).join('');
              }
            });
        }
        document.getElementById('m-deact').onclick = async function () {
          var btn = this; btn.disabled = true;
          try {
            if (open.length) {
              var to = document.getElementById('reassign-to').value;
              if (!to) { toast(t('users.pickEngineer'), 'error'); btn.disabled = false; return; }
              var rr = await sb.from('tickets').update({ assigned_to: to })
                .eq('assigned_to', user.id).not('status', 'in', '(resolved,closed)');
              if (rr.error) throw rr.error;
            }
            var dr = await sb.from('profiles').update({ is_active: false }).eq('id', user.id);
            if (dr.error) throw dr.error;
            close(); toast(t('users.deactivated'), 'ok'); done();
          } catch (e) { apiError(e); btn.disabled = false; }
        };
      });
  }

  /* ------------------------------- sites -------------------------------- */
  /** contractBadgeFor(contract) — active green / expiring ≤30d amber / none grey. */
  function daysUntil(dateStr) {
    if (!dateStr) return null;
    return Math.ceil((new Date(dateStr).getTime() - Date.now()) / 86400000);
  }
  function contractBadgeFor(contract) {
    if (!contract || !L.isContractActive(contract)) {
      return badge('contract-none', t('sites.contract.none'));
    }
    var days = daysUntil(contract.valid_to);
    if (days != null && days <= 30) {
      return badge('contract-expiring', t('sites.contract.expiring') +
        (days >= 0 ? ' · ' + t('sites.expiringIn', { n: days }) : ''));
    }
    return badge('contract-active', t('sites.contract.active'));
  }

  /** certBadge(level) — Associate/Professional pill. */
  function certBadge(level) {
    if (level === 'associate') return badge('cert-associate', t('plan.cert.associate'));
    if (level === 'professional') return badge('cert-professional', t('plan.cert.professional'));
    return '<span class="muted">—</span>';
  }

  var SUPPORT_TYPES = {
    ltsa: 'LTSA', get std_sla() { return t('ui.std.support.with.sla'); }, get std_no_sla() { return t('ui.std.support.no.sla'); }
  };
  var COMPONENT_FAMILIES = {
    bess: 'BESS / DC', pcs: 'PCS / AC', scada: 'SCADA', ppc: 'PPC / PPM'
  };
  var PLANT_SERVICES = {
    get remote() { return t('ui.standard.remote.support.09.0017.00.5.7'); },
    get warranty() { return t('ui.product.warranty.spares'); },
    get corrective() { return t('ui.on.site.corrective.maintenance'); },
    get performance() { return t('ui.performance.guarantee'); },
    get availability() { return t('ui.availability.guarantee'); },
    get monitoring() { return t('ui.monitoring'); },
    get preventive() { return t('ui.preventive.maintenance'); },
    get strategic() { return t('ui.strategic.spares.on.site'); },
    get extended() { return t('ui.extended.remote.support.08.0020.00.7.7'); },
    get h24() { return t('ui.24.hour.remote.support.7.7'); },
    get annual() { return t('ui.annual.visit'); },
    get training() { return t('ui.training'); }
  };

  function selectOptions(options, selected) {
    return Object.keys(options).map(function (key) {
      return '<option value="' + esc(key) + '"' + (key === selected ? ' selected' : '') + '>' +
        esc(options[key]) + '</option>';
    }).join('');
  }

  function zonePath(zone) {
    var path = [];
    var visited = new Set();
    while (zone && !visited.has(zone.id)) {
      visited.add(zone.id);
      path.unshift(zone.name);
      var parent = zone.parent_id;
      zone = state.zones.find(function (item) { return item.id === parent; });
    }
    return path.join(' / ');
  }

  function zoneOptions(selected, emptyLabel, excluded) {
    var options = { '': emptyLabel };
    state.zones.filter(function (zone) { return !excluded || !excluded(zone); }).sort(function (a, b) { return zonePath(a).localeCompare(zonePath(b)); })
      .forEach(function (zone) { options[zone.id] = zonePath(zone); });
    return selectOptions(options, selected || '');
  }

  async function openZoneModal(zone, done) {
    var current = zone || {};
    var savedZoneId = current.id;
    var zoneTechnicians = [];
    if (state.v44) {
      var technicians = await sb.from('profiles').select('id,display_name,email')
        .in('role', ['engineer', 'tech_manager']).eq('is_active', true).order('display_name');
      if (technicians.error) { apiError(technicians.error); return; }
      zoneTechnicians = technicians.data || [];
    }
    var selectedMembers = new Set(state.zoneMembers.filter(function (member) {
      return member.zone_id === current.id;
    }).map(function (member) { return member.profile_id; }));
    function isDescendant(candidate) {
      var seen = new Set();
      while (candidate && !seen.has(candidate.id)) {
        if (candidate.id === current.id) return true;
        seen.add(candidate.id);
        var parent = candidate.parent_id;
        candidate = state.zones.find(function (item) { return item.id === parent; });
      }
      return false;
    }
    var close = openModal(zone ? t('ui.edit.zone') : t('ui.create.zone'),
      ('<div class="field"><label for="zone-name">' + esc(t('ui.name')) + '</label><input id="zone-name" required value="') +
        esc(current.name || '') + '"></div>' +
      ('<div class="field"><label for="zone-parent">' + esc(t('ui.parent.zone')) + '</label><select id="zone-parent">') +
        zoneOptions(current.parent_id, t('ui.root'), zone ? isDescendant : null) + '</select></div>' +
      (state.v44 ? '<fieldset class="field"><legend>' + esc(t('zones.technicians')) + '</legend><div class="check-list" id="zone-members">' +
        zoneTechnicians.map(function (technician) {
          return '<label><input type="checkbox" value="' + technician.id + '"' +
            (selectedMembers.has(technician.id) ? ' checked' : '') + '> ' +
            esc(technician.display_name || technician.email) + '</label>';
        }).join('') + '</div></fieldset>' : '') +
      (state.v19 ? warehouseReferenceField('zone', current.warehouse_ref_id) +
        '<div class="field"><label><input id="zone-create-warehouse" type="checkbox"' +
          (current.create_warehouse ? ' checked' : '') + ('> ' + esc(t('ui.create.a.longi.warehouse.for.this.zone')) + '</label></div>') : ''),
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var name = document.getElementById('zone-name').value.trim();
      if (!name) { toast(t('new.fillRequired'), 'error'); return; }
      this.disabled = true;
      try {
        var parent = document.getElementById('zone-parent').value || null;
        var fields = { name: name, parent_id: parent };
        var parameters = { p_zone_id: current.id, p_name: name, p_parent_id: parent };
        if (state.v19) {
          fields.warehouse_ref_id = document.getElementById('zone-warehouse-ref').value || null;
          fields.create_warehouse = document.getElementById('zone-create-warehouse').checked;
          parameters.p_warehouse_ref_id = fields.warehouse_ref_id;
          parameters.p_create_warehouse = fields.create_warehouse;
        }
        parameters.p_zone_id = savedZoneId;
        var result = savedZoneId
          ? await sb.rpc('edit_project_zone', parameters)
          : await sb.from('project_zones').insert(fields).select('id').single();
        if (result.error) throw result.error;
        if (!savedZoneId) savedZoneId = result.data.id;
        if (state.v44) {
          var members = Array.from(document.querySelectorAll('#zone-members input:checked'), function (input) {
            return input.value;
          });
          var membership = await sb.rpc('set_zone_members', { p_zone: savedZoneId, p_members: members });
          if (membership.error) throw membership.error;
        }
        await loadReferenceData();
        close();
        done();
      } catch (error) { apiError(error); this.disabled = false; }
    };
  }

  function zoneHasChildren(zone) {
    return state.zones.some(function (child) { return child.parent_id === zone.id; }) ||
      state.sites.some(function (site) { return site.zone_id === zone.id; }) ||
      (state.warehouseReferences || []).some(function (warehouse) { return warehouse.zone_id === zone.id; });
  }

  function confirmDeleteZone(zone) {
    var close = openModal(t('ui.delete.zone'), ('<p>' + esc(t('ui.delete')) + ' <strong>') + esc(zonePath(zone)) + '</strong>?</p>',
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-danger" id="m-save">' + esc(t('common.delete')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      this.disabled = true;
      try {
        var result = await sb.from('project_zones').delete().eq('id', zone.id).select('id').single();
        if (result.error) throw result.error;
        await loadReferenceData();
        close();
        render();
      } catch (error) {
        if (error.code === '23503') {
          close();
          toast(t('ui.remove.the.projects.and.subzones.before.deleting.this.zone'), 'error');
          await loadReferenceData();
          render();
        } else {
          apiError(error);
          this.disabled = false;
        }
      }
    };
  }

  function openZoneCategoryModal(zone) {
    var close = openModal(t('ui.add.support.category'),
      ('<p>' + esc(t('ui.destination.zone')) + ' <strong>') + esc(zonePath(zone)) + '</strong></p>' +
      ('<div class="field"><label for="zone-category-segment">' + esc(t('ui.project.category')) + '</label>') +
        '<select id="zone-category-segment">' +
        selectOptions({ ci: 'C&I (AIO)', utility: t('ui.utility') }, 'utility') + '</select></div>' +
      ('<div class="field"><label for="zone-category-support">' + esc(t('ui.support.category')) + '</label>') +
        '<select id="zone-category-support">' + selectOptions(SUPPORT_TYPES, '') + '</select></div>',
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.add')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      this.disabled = true;
      try {
        var result = await sb.from('zone_support_categories').insert({
          zone_id: zone.id,
          segment: document.getElementById('zone-category-segment').value,
          support_type: document.getElementById('zone-category-support').value
        });
        if (result.error && result.error.code !== '23505') throw result.error;
        await loadReferenceData();
        close();
        render();
      } catch (error) { apiError(error); this.disabled = false; }
    };
  }

  function confirmDeleteZoneCategory(zone, segment, supportType) {
    var path = zonePath(zone) + ' / ' + segmentLabel(segment) + ' / ' + SUPPORT_TYPES[supportType];
    var close = openModal(t('ui.delete.support.category'), ('<p>' + esc(t('ui.delete')) + ' <strong>') + esc(path) + '</strong>?</p>',
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-danger" id="m-save">' + esc(t('common.delete')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      this.disabled = true;
      try {
        var result = await sb.rpc('delete_zone_support_category', {
          p_zone_id: zone.id, p_segment: segment, p_support_type: supportType
        });
        if (result.error) throw result.error;
        await loadReferenceData();
        close();
        render();
      } catch (error) { apiError(error); this.disabled = false; }
    };
  }

  function openMoveToZone(site, done) {
    var close = openModal(t('ui.move.to.zone'),
      ('<div class="field"><label for="move-zone">' + esc(t('ui.destination.zone')) + '</label><select id="move-zone">') +
      zoneOptions(site.zone_id, t('ui.select.zone')) + '</select></div>',
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      ('<button class="btn btn-primary" id="m-save">' + esc(t('ui.move')) + '</button>'));
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var zoneId = document.getElementById('move-zone').value;
      if (!zoneId) { toast(t('new.fillRequired'), 'error'); return; }
      this.disabled = true;
      try {
        var result = await sb.from('sites').update({ zone_id: zoneId, parent_site_id: null })
          .eq('id', site.id).select('id').single();
        if (result.error) throw result.error;
        await loadReferenceData();
        close();
        done();
      } catch (error) { apiError(error); this.disabled = false; }
    };
  }

  function projectPickerHtml(prefix, projectField) {
    return '<div class="field"><label for="' + prefix + ('-zone">' + esc(t('ui.zone')) + '</label><select id="') + prefix + '-zone"></select></div>' + (projectField || '') +
      '<div class="field"><label for="' + prefix + ('-segment">' + esc(t('ui.category')) + '</label><select id="') + prefix + '-segment">' +
      selectOptions({ '': t('ui.select.category'), ci: 'C&I (AIO)', utility: t('ui.utility') }, '') + '</select></div>';
  }

  function openMailThreadSplit(ticket, threadId) {
    var title = t('ticketMail.createFromThread');
    var close = openModal(title,
      '<p>' + esc(t('ticketMail.splitConfirm', { number: L.formatTicketNo(ticket.ticket_no) })) + '</p>' +
      '<div id="mail-split-error" class="inline-err" role="alert" hidden></div>',
      '<button class="btn" id="mail-split-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="mail-split-confirm">' + esc(title) + '</button>');
    var cancel = document.getElementById('mail-split-cancel');
    cancel.onclick = close;
    document.getElementById('mail-split-confirm').onclick = async function () {
      var button = this;
      var errorBox = document.getElementById('mail-split-error');
      button.disabled = cancel.disabled = true;
      errorBox.hidden = true;
      try {
        var result = await sb.rpc('create_ticket_from_mail_thread', { p_ticket: ticket.id, p_thread: threadId });
        if (result.error) {
          if (result.error.code === 'PGRST202') throw new Error(t('common.migrationRequired', { v: 'v49' }));
          throw result.error;
        }
        close();
        nav('#/ticket/' + result.data);
      } catch (error) {
        errorBox.textContent = translateRpcError(error.message || t('common.error'));
        errorBox.hidden = false;
        button.disabled = cancel.disabled = false;
      }
    };
  }

  function openInboxEmailTriage(ticket, initialAction) {
    var close = openModal(t(initialAction === 'merge' ? 'ticketMail.linkToTicket' : 'ui.smista.email.in.inbox'),
      ('<div class="field"' + (initialAction ? ' hidden' : '') + '><label for="inbox-mail-action">' + esc(t('ui.azione')) + '</label><select id="inbox-mail-action">') +
      ('<option value="">' + esc(t('ui.scegli.unazione')) + '</option>') +
      ('<option value="merge">' + esc(t('ui.collega.la.conversazione.a.un.ticket.esistente')) + '</option>') +
      ('<option value="subticket">' + esc(t('ui.crea.un.sottoticket.collegato')) + '</option>') +
      ('<option value="new">' + esc(t('ui.apri.un.ticket.indipendente')) + '</option></select></div>') +
      '<p id="inbox-mail-hint" class="muted"></p><fieldset id="inbox-mail-target-wrap" hidden>' +
      ('<form id="inbox-mail-search" class="field"><label for="inbox-mail-query">' + esc(t('ui.cerca.per.numero.o.titolo')) + '</label>') +
      ('<div class="mail-actions"><input id="inbox-mail-query" maxlength="160" placeholder="' + esc(t('ui.numero.o.titolo')) + '">') +
      ('<button class="btn" type="submit">' + esc(t('ui.cerca')) + '</button></div></form>') +
      ('<div class="field"><label for="inbox-mail-target">' + esc(t('ui.ticket.esistente')) + '</label><select id="inbox-mail-target"></select></div></fieldset>'),
      ('<button class="btn" id="inbox-mail-cancel">' + esc(t('ui.annulla')) + '</button>') +
      ('<button class="btn btn-primary" id="inbox-mail-confirm" disabled>' + esc(t('ui.continua')) + '</button>'), true);
    var action = document.getElementById('inbox-mail-action');
    var target = document.getElementById('inbox-mail-target');
    var confirm = document.getElementById('inbox-mail-confirm');
    var targetWrap = document.getElementById('inbox-mail-target-wrap');
    var pending = 0;
    async function search() {
      var request = ++pending;
      target.replaceChildren(new Option(t('ui.ricerca.in.corso'), ''));
      confirm.disabled = true;
      var term = document.getElementById('inbox-mail-query').value.trim();
      var ids = state.sites.filter(function (s) { return !s.is_inbox; }).map(function (s) { return s.id; });
      if (!ids.length) { target.replaceChildren(new Option(t('ui.nessun.ticket.disponibile'), '')); return; }
      var query = baseTicketQuery('id,ticket_no,title,site_id').in('site_id', ids)
        .not('status', 'in', '(closed,resolved)').order('updated_at', { ascending: false }).limit(50);
      var number = term.match(/^(?:t-?)?0*(\d+)$/i);
      if (number) query = query.eq('ticket_no', Number(number[1]));
      else if (term) query = query.ilike('title', '%' + term.replace(/[\\%_*]/g, '') + '%');
      try {
        var result = await query;
        if (request !== pending || !target.isConnected) return;
        if (result.error) throw result.error;
        target.replaceChildren(new Option(result.data.length ? t('ui.seleziona.un.ticket') : t('ui.nessun.ticket.trovato'), ''));
        result.data.forEach(function (item) {
          target.add(new Option(L.formatTicketNo(item.ticket_no) + ' · ' + item.title + ' · ' + siteShort(item.site_id), item.id));
        });
      } catch (e) { apiError(e); }
    }
    action.onchange = function () {
      ++pending;
      targetWrap.hidden = !action.value || action.value === 'new';
      confirm.disabled = action.value !== 'new';
      confirm.textContent = t(action.value === 'merge' ? 'ticketMail.linkConfirm' : 'ui.continua');
      document.getElementById('inbox-mail-hint').textContent = {
        merge: t('ui.la.conversazione.restera.separata.nel.ticket.scelto.lingresso.sara.rimosso.dalla.coda'),
        subticket: t('ui.lingresso.mantiene.il.proprio.numero.e.diventa.un.sottoticket.del.ticket.scelto'),
        new: t('ui.scegli.limpianto.di.destinazione.per.lavorare.su.questo.ticket.con.un.numero.autonomo')
      }[action.value] || '';
      if (!targetWrap.hidden) search();
    };
    target.onchange = function () { confirm.disabled = !target.value; };
    document.getElementById('inbox-mail-search').onsubmit = function (e) { e.preventDefault(); search(); };
    document.getElementById('inbox-mail-cancel').onclick = close;
    confirm.onclick = async function () {
      if (action.value === 'new') { close(); openTicketRouting(ticket); return; }
      if (!target.value) return;
      var selectedAction = action.value;
      confirm.disabled = true;
      action.disabled = true;
      targetWrap.disabled = true;
      try {
        var result = await sb.rpc('triage_inbox_email', {
          p_ticket_id: ticket.id, p_target_id: target.value, p_action: selectedAction
        });
        if (result.error) throw result.error;
        close();
        toast(selectedAction === 'merge' ? t('ui.conversazione.collegata') : t('ui.sottoticket.collegato'), 'ok');
        if (result.data === ticket.id) render();
        else nav('#/ticket/' + result.data);
      } catch (e) { apiError(e); }
      finally { confirm.disabled = !target.value; action.disabled = false; targetWrap.disabled = false; }
    };
    if (initialAction) {
      action.value = initialAction;
      action.onchange();
    }
  }

  function openTicketRouting(ticket) {
    var close = openModal(t('ui.route.to.project'), projectPickerHtml('route') +
      ('<div class="field"><label for="route-project">' + esc(t('ui.project')) + '</label><select id="route-project"></select></div>'),
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      ('<button class="btn btn-primary" id="m-save">' + esc(t('ui.route.ticket')) + '</button>'));
    var projectSelect = document.getElementById('route-project');
    var initial = state.sites.find(function (site) { return site.id === ticket.site_id && !site.is_inbox && site.zone_id; });
    bindProjectPicker('route', projectSelect, initial, null, false);
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var project = state.sites.find(function (site) { return site.id === projectSelect.value; });
      if (!project) { toast(t('new.fillRequired'), 'error'); return; }
      if (state.v9pt && !L.availableTrackers(state.trackers, state.projectTrackers[project.id] || null)
        .some(function (tracker) { return tracker.key === (ticket.tracker || 'support'); })) {
        toast(t('ui.the.destination.project.does.not.accept.this.ticket.tracker'), 'error');
        return;
      }
      this.disabled = true;
      try {
        var result = await sb.rpc('route_new_ticket', {
          p_ticket_id: ticket.id, p_current_site: ticket.site_id,
          p_target_site: project.id,
          p_workflow: L.resolveWorkflowKey(trackerByKey(ticket.tracker), project.segment, state.segments)
        });
        if (result.error) throw result.error;
        close();
        toast(t('common.saved'), 'ok');
        render();
      } catch (error) { apiError(error); this.disabled = false; }
    };
  }

  function ticketProjectZone(site, sitesById, zonesById) {
    var seen = new Set();
    var country = '';
    var ancestors = new Set();
    for (var entry = site; entry && !seen.has(entry.id); entry = sitesById.get(entry.parent_site_id)) {
      if (entry.zone_id) return entry.zone_id;
      seen.add(entry.id);
      if (!country && entry.country) country = String(entry.country).trim().toUpperCase();
      if (entry !== site) {
        ancestors.add(String(entry.code || '').trim().toLowerCase());
        ancestors.add(String(entry.name || '').trim().toLowerCase());
      }
    }
    if (!country && Array.from(ancestors).some(function (name) { return /^(italy|italia|it)(?:\s+-|$)/.test(name); })) country = 'IT';
    var names = new Set(ancestors);
    if (/^[A-Z]{2}$/.test(country)) {
      names.add(country.toLowerCase());
      [lang, 'en', 'it'].forEach(function (locale) {
        var name = new Intl.DisplayNames([locale], { type: 'region', fallback: 'none' }).of(country);
        if (name) names.add(name.toLowerCase());
      });
    }
    var namedZones = Array.from(zonesById.values()).filter(function (zone) {
      return names.has(zone.name.trim().toLowerCase());
    });
    return namedZones.length === 1 ? namedZones[0].id : '';
  }

  function bindProjectPicker(prefix, projectSelect, initial, changed, allowLegacy, projectFirst) {
    var zoneSelect = document.getElementById(prefix + '-zone');
    var segmentSelect = document.getElementById(prefix + '-segment');
    var projects = state.sites.filter(function (site) {
      return !site.is_inbox && (site.status === 'active' || !site.status || (initial && site.id === initial.id)) &&
        ((site.zone_id && site.support_type) || allowLegacy);
    });
    var zonesById = new Map(state.zones.map(function (zone) { return [zone.id, zone]; }));
    var sitesById = new Map(state.sites.map(function (site) { return [site.id, site]; }));
    var effectiveZones = new Map(projects.map(function (site) {
      return [site.id, projectFirst ? ticketProjectZone(site, sitesById, zonesById) : site.zone_id];
    }));
    function belongsToZone(site, zoneId) {
      var current = effectiveZones.get(site.id);
      if (!current) return zoneId === 'legacy';
      var seen = new Set();
      while (current && !seen.has(current)) {
        if (current === zoneId) return true;
        if (!projectFirst) return false;
        seen.add(current);
        current = zonesById.get(current)?.parent_id;
      }
      return false;
    }
    zoneSelect.innerHTML = zoneOptions(initial && effectiveZones.get(initial.id), t('ui.select.zone'));
    if (allowLegacy && projects.some(function (site) { return !effectiveZones.get(site.id); })) {
      zoneSelect.add(new Option(t('ui.projects.awaiting.a.zone'), 'legacy'));
    }
    if (initial) {
      zoneSelect.value = effectiveZones.get(initial.id) || 'legacy';
      segmentSelect.value = initial.segment || 'ci';
    }
    var inferredSegment = Boolean(initial && projectFirst);
    function refresh(selected) {
      segmentSelect.disabled = !projectFirst && !zoneSelect.value;
      var matches = projects.filter(function (site) {
        return (zoneSelect.value ? belongsToZone(site, zoneSelect.value) : projectFirst) &&
          ((projectFirst && (inferredSegment || !segmentSelect.value)) ||
            (site.segment || 'ci') === segmentSelect.value);
      });
      var groups = Object.assign({}, SUPPORT_TYPES, { legacy: t('ui.projects.awaiting.sla.configuration') });
      projectSelect.innerHTML = ('<option value="">' + esc(t('ui.select.project')) + '</option>') +
        Object.keys(groups).map(function (key) {
          var options = Object.create(null);
          matches.filter(function (site) {
            var contract = state.contracts[site.id];
            return (site.support_type || (contract && L.isContractActive(contract) ? 'ltsa' : 'legacy')) === key;
          }).forEach(function (site) { options[site.id] = site.name; });
          return Object.keys(options).length
            ? '<optgroup label="' + esc(groups[key]) + '">' + selectOptions(options, selected) + '</optgroup>'
            : '';
        }).join('');
      projectSelect.disabled = !matches.length;
      if (changed) changed();
    }
    zoneSelect.onchange = function () {
      var selected = projects.find(function (site) { return site.id === projectSelect.value; });
      if (!projectFirst || inferredSegment) segmentSelect.value = '';
      inferredSegment = false;
      refresh(projectFirst && selected && (!zoneSelect.value || belongsToZone(selected, zoneSelect.value)) ? selected.id : '');
      if (projectFirst && projectSelect.value && selected) {
        segmentSelect.value = selected.segment || 'ci';
        inferredSegment = true;
        refresh(selected.id);
      }
    };
    segmentSelect.onchange = function () {
      inferredSegment = false;
      var selected = projects.find(function (site) { return site.id === projectSelect.value; });
      refresh(projectFirst && selected && (!segmentSelect.value || (selected.segment || 'ci') === segmentSelect.value) ? selected.id : '');
    };
    projectSelect.onchange = function () {
      if (projectFirst) {
        var selected = projects.find(function (site) { return site.id === projectSelect.value; });
        if (selected) {
          inferredSegment = inferredSegment || !segmentSelect.value;
          zoneSelect.value = effectiveZones.get(selected.id) || 'legacy';
          segmentSelect.value = selected.segment || 'ci';
          refresh(selected.id);
          return;
        }
        if (inferredSegment) segmentSelect.value = '';
        inferredSegment = false;
      }
      if (changed) changed();
    };
    refresh(initial && initial.id);
  }

  function plantServiceChoices(family, service) {
    var choices = { no: t('ui.no'), yes: t('ui.yes'), na: t('ui.n.a.not.applicable'), outside: t('ui.n.a.outside.scope') };
    if (service === 'remote') choices = { yes: t('ui.yes.mandatory'), outside: t('ui.n.a.outside.scope') };
    if (family === 'pcs' && service === 'performance') choices.rte_only = t('plant.rteOnly');
    if (service === 'strategic') choices.quote = t('ui.mandatory.to.be.quoted');
    if (service === 'extended') choices.included = t('ui.included.availability');
    return choices;
  }

  function plantServiceCard(site) {
    var scope = site.service_scope || {};
    var families = Object.keys(COMPONENT_FAMILIES).filter(function (family) { return scope[family]; });
    var heading = '<section class="card"><h2>' + esc(t('ui.service.level')) + '</h2>';
    if (!families.length) {
      return heading + '<p class="muted">' + esc(t('common.none')) + '</p></section>';
    }
    var columns = families.map(function (family) {
      return '<th scope="col">' + esc(COMPONENT_FAMILIES[family]) + '</th>';
    }).join('');
    var rows = Object.keys(PLANT_SERVICES).map(function (service) {
      var cells = families.map(function (family) {
        var choices = plantServiceChoices(family, service);
        var value = scope[family][service];
        var label = Object.prototype.hasOwnProperty.call(choices, value) ? choices[value] : '—';
        return '<td>' + esc(label) + '</td>';
      }).join('');
      return '<tr><th scope="row">' + esc(PLANT_SERVICES[service]) + '</th>' + cells + '</tr>';
    }).join('');
    return heading + '<div class="table-wrap"><table class="tbl plant-service-matrix"><thead><tr>' +
      '<th scope="col">' + esc(t('ui.service')) + '</th>' + columns + '</tr></thead><tbody>' +
      rows + '</tbody></table></div></section>';
  }

  function resolutionTypes() {
    return {
      diagnostics: t('plant.diagnostics'),
      intervention: t('plant.intervention'),
      onsite_repair: t('plant.onsiteRepair')
    };
  }

  function plantServiceForm(site) {
    var sla = site.plant_sla || {};
    var bands = sla.bands || [];
    if (!bands.some(function (band) { return band.enabled; }) && sla.response_minutes > 0) {
      bands = [{ enabled: true, start: '00:00', end: '00:00', minutes: sla.response_minutes }];
    }
    var scope = site.service_scope || {};
    var yesNo = { '': t('ui.select'), yes: t('ui.yes'), no: t('ui.no') };
    function booleanField(id, label, value) {
      return '<label for="' + id + '">' + label + '</label><select id="' + id + '">' +
        selectOptions(yesNo, value == null ? '' : value ? 'yes' : 'no') + '</select>';
    }
    function numberField(id, label, value, step, min) {
      return '<label for="' + id + '">' + label + '</label><input type="number" id="' + id +
        '" min="' + min + '" step="' + step + '" value="' + esc(value == null ? '' : value) + '">';
    }
    function termFields(key, label) {
      var term = sla[key] || {};
      return '<div class="form-row"><div class="field">' +
        booleanField('plant-' + key + '-enabled', label + ' ' + t('ui.in.contract'), term.enabled) +
        '</div><div class="field">' + numberField('plant-' + key + '-value', t('ui.time'), term.value, 'any', 0) +
        '</div><div class="field"><label for="plant-' + key + ('-unit">' + esc(t('ui.unit')) + '</label><select id="plant-') + key + '-unit">' +
        selectOptions({ hours: t('ui.hours'), working_days: t('ui.working.days'), calendar_days: t('ui.calendar.days') }, term.unit) +
        '</select></div></div>';
    }
    function bandFields(group, rules, label) {
      return [0, 1, 2].map(function (i) {
        var band = rules[i] || {};
        var prefix = 'plant-' + group + '-' + i;
        return '<div class="plant-band-row"><div class="field">' +
          booleanField(prefix + '-enabled', label + ' ' + (i + 1), (rules.length ? !!band.enabled : group === 'band' && i === 0)) +
          '</div><div class="field"><label for="' + prefix + ('-start">' + esc(t('ui.from')) + '</label><input type="time" id="') + prefix +
          '-start" value="' + esc(band.start || '') + '"></div><div class="field"><label for="' + prefix +
          ('-end">' + esc(t('ui.to')) + '</label><input type="time" id="') + prefix + '-end" value="' + esc(band.end || '') +
          '"></div><div class="field">' + numberField(prefix + (state.v33 ? '-hours' : '-minutes'), state.v33 ? t('ui.hours') : t('ui.response.minutes'),
            state.v33 && band.minutes != null ? band.minutes / 60 : band.minutes, state.v33 ? 'any' : '1', state.v33 ? 0 : 1) + '</div></div>';
      }).join('');
    }
    function workingTimeField(key, label, value) {
      return '<div class="field"><label for="plant-' + key + '">' + esc(label) +
        '</label><input id="plant-' + key + '" type="time" value="' + esc(value) + '"></div>';
    }
    function resolutionFields() {
      var schedule = sla.working_schedule || {};
      return '<h4>' + esc(t('plant.workingSchedule')) + '</h4><div class="form-row">' +
        workingTimeField('work-start', t('ui.from'), schedule.start || '08:30') +
        workingTimeField('work-end', t('ui.to'), schedule.end || '17:30') + '</div>' +
        '<h4>' + esc(t('ui.resolution.time')) + '</h4>' +
        Object.entries(resolutionTypes()).map(function (entry) {
          var key = 'plant-res-' + entry[0];
          var selected = (sla.resolution_types || {})[entry[0]] || {};
          return '<div class="form-row"><div class="field">' +
            numberField(key + '-value', esc(entry[1]), selected.value, 'any', 0) +
            '</div><div class="field"><label for="' + key + '-unit">' + esc(t('ui.unit')) +
            '</label><select id="' + key + '-unit">' + selectOptions({
              working_hours: t('plant.workingHours'), working_days: t('ui.working.days')
            }, selected.unit) + '</select></div></div>';
        }).join('');
    }
    var familyKeys = Object.keys(COMPONENT_FAMILIES);
    return ('<h3>' + esc(t('ui.support.and.sla')) + '</h3><div class="field"><label for="plant-support">' + esc(t('ui.support.category')) + '</label>') +
      '<select id="plant-support" required>' +
      selectOptions(Object.assign({ '': t('ui.select.support.category') }, SUPPORT_TYPES), site.support_type ||
        (site.id && state.contracts[site.id] && L.isContractActive(state.contracts[site.id]) ? 'ltsa' : '')) +
      ('</select></div><p id="plant-no-sla" hidden>' + esc(t('ui.availability.no.sla.times.0.response.time.bands.disabled')) + '</p>') +
      '<div id="plant-terms"><div class="form-row"><div class="field">' +
      booleanField('plant-availability', t('ui.availability.guarantee'), sla.availability) +
      ('</div><div class="field"><label for="plant-pct">' + esc(t('ui.availability')) + '</label><select id="plant-pct">') +
      selectOptions({ '': t('ui.select'), 96: '96%', 97: '97%', 98: '98%', 99: '99%' }, String(sla.availability_pct || '')) +
      ('</select></div></div><div class="field"><label for="plant-timezone">' + esc(t('ui.plant.time.zone')) + '</label>') +
      '<input id="plant-timezone" placeholder="Europe/Rome" value="' + esc(sla.timezone || (String(site.country).toUpperCase() === 'IT' ? 'Europe/Rome' : '')) + '"></div>' +
      '<p class="muted">' + esc(t('plant.bandHelp')) + '</p>' +
      bandFields('band', bands, t('ui.response.band')) +
      (state.v33 ? '<h4>' + esc(t('ui.boot.on.site')) + '</h4>' +
        bandFields('onsite-band', sla.onsite_bands || (sla.onsite && sla.onsite.enabled && sla.onsite.unit === 'hours'
          ? [{ enabled: true, start: '00:00', end: '00:00', minutes: Math.round(sla.onsite.value * 60) }] : []),
          t('plant.onsiteBand')) + resolutionFields() :
        termFields('onsite', t('ui.boot.on.site')) + termFields('resolution', t('ui.resolution.time'))) +
      ('</div><h3>' + esc(t('ui.service.level')) + '</h3><div class="table-wrap"><table class="table plant-service-matrix"><thead><tr><th scope="col">' + esc(t('ui.service')) + '</th>') +
      familyKeys.map(function (family) {
        return '<th scope="col"><label for="plant-family-' + family + '">' + COMPONENT_FAMILIES[family] +
          (' ' + esc(t('ui.supplied')) + '</label><br><input type="checkbox" id="plant-family-') + family + '"' + (scope[family] ? ' checked' : '') + '>' +
          (family !== 'bess' ? '<br><button type="button" class="btn btn-sm" data-copy-bess="' + family + '">' +
            esc(t('plant.copyBess')) + '</button>' : '') + '</th>';
      }).join('') + '</tr></thead><tbody>' + Object.keys(PLANT_SERVICES).map(function (service) {
        return '<tr><th scope="row">' + PLANT_SERVICES[service] + '</th>' + familyKeys.map(function (family) {
          var choices = plantServiceChoices(family, service);
          return '<td><select id="plant-service-' + family + '-' + service + '" aria-label="' +
            esc(COMPONENT_FAMILIES[family] + ' – ' + PLANT_SERVICES[service]) + '">' +
            selectOptions(choices, (scope[family] || {})[service]) + '</select></td>';
        }).join('') + '</tr>';
      }).join('') + '</tbody></table></div>';
  }

  function bindPlantServiceForm() {
    var el = function (id) { return document.getElementById('plant-' + id); };
    function refresh() {
      var off = el('support').value === 'std_no_sla';
      el('no-sla').hidden = !off;
      el('terms').hidden = off;
      el('terms').querySelectorAll('input, select').forEach(function (field) { field.disabled = off; });
      el('availability').required = !off;
      el('timezone').required = !off;
      el('pct').disabled = off || el('availability').value !== 'yes';
      el('pct').required = !el('pct').disabled;
      (state.v33 ? [] : ['onsite', 'resolution']).forEach(function (term) {
        var enabled = !off && el(term + '-enabled').value === 'yes';
        el(term + '-enabled').required = !off;
        var deadline = el(term + '-value');
        var inDays = el(term + '-unit').value !== 'hours';
        deadline.step = inDays ? '1' : 'any';
        deadline.min = inDays ? '1' : '0';
        deadline.max = inDays ? '3650' : '';
        ['value', 'unit'].forEach(function (field) {
          el(term + '-' + field).disabled = !enabled;
          el(term + '-' + field).required = enabled;
        });
      });
      if (state.v33) {
        el('work-start').required = !off;
        el('work-end').required = !off;
      }
      var bands = state.v33 ? ['band', 'onsite-band'] : ['band'];
      bands.forEach(function (group) {
        [0, 1, 2].forEach(function (i) {
          var key = group + '-' + i;
          ['start', 'end', state.v33 ? 'hours' : 'minutes'].forEach(function (field) {
          var input = el(key + '-' + field);
          input.disabled = off || el(key + '-enabled').value !== 'yes';
          input.required = !input.disabled;
            input.closest('.field').hidden = input.disabled;
          });
        });
      });
      Object.keys(COMPONENT_FAMILIES).forEach(function (family) {
        Object.keys(PLANT_SERVICES).forEach(function (service) {
          var sel = el('service-' + family + '-' + service);
          var outside = !el('family-' + family).checked;
          var noAvailability = service === 'availability' && (off || el('availability').value !== 'yes');
          if (!sel.disabled && sel.value !== 'outside') sel.dataset.previous = sel.value;
          if (outside) sel.value = 'outside';
          else if (noAvailability) sel.value = 'no';
          else if (sel.disabled) sel.value = sel.dataset.previous || (service === 'remote' ? 'yes' : 'no');
          Array.from(sel.options).forEach(function (option) { if (option.value === 'outside') option.hidden = !outside; });
          sel.disabled = outside || noAvailability || service === 'remote';
        });
      });
    }
    var copyButtons = Array.from(document.querySelectorAll('[data-copy-bess]'));
    function refreshCopyButtons() {
      copyButtons.forEach(function (button) {
        button.disabled = !el('family-bess').checked || !el('family-' + button.dataset.copyBess).checked;
      });
    }
    copyButtons.forEach(function (button) {
      button.onclick = function () {
        Object.keys(PLANT_SERVICES).forEach(function (service) {
          var source = el('service-bess-' + service);
          var target = el('service-' + button.dataset.copyBess + '-' + service);
          if (!target.disabled && Array.from(target.options).some(function (option) {
            return option.value === source.value;
          })) target.value = source.value;
        });
        refresh();
      };
    });
    el('terms').onchange = refresh;
    el('support').onchange = refresh;
    Object.keys(COMPONENT_FAMILIES).forEach(function (family) {
      el('family-' + family).onchange = function () { refresh(); refreshCopyButtons(); };
    });
    refresh();
    refreshCopyButtons();
  }

  function readPlantService(site) {
    var el = function (id) { return document.getElementById('plant-' + id); };
    var value = function (id) { return el(id).value; };
    function term(key) {
      var enabled = value(key + '-enabled');
      if (!enabled) throw new Error(t('ui.specify.whether') + ' ' + key + ' ' + t('ui.is.in.the.contract'));
      return { enabled: enabled === 'yes', value: enabled === 'yes' ? Number(value(key + '-value')) : 0, unit: value(key + '-unit') };
    }
    function readBands(group) {
      return [0, 1, 2].map(function (i) {
        var key = group + '-' + i;
        return {
          enabled: value(key + '-enabled') === 'yes', start: value(key + '-start'),
          end: value(key + '-end'), minutes: state.v33 ? Math.round(Number(value(key + '-hours')) * 60) : Number(value(key + '-minutes'))
        };
      });
    }
    var type = value('support');
    if (!type) throw new Error(t('ui.select.a.support.category'));
    var serviceScope = {};
    Object.keys(COMPONENT_FAMILIES).forEach(function (family) {
      if (!el('family-' + family).checked) return;
      serviceScope[family] = {};
      Object.keys(PLANT_SERVICES).forEach(function (service) {
        serviceScope[family][service] = value('service-' + family + '-' + service);
      });
    });
    var sla = null;
    if (type !== 'std_no_sla') {
      if (!value('availability')) throw new Error(t('ui.specify.whether.availability.is.guaranteed'));
      sla = {
        availability: value('availability') === 'yes',
        availability_pct: value('availability') === 'yes' ? Number(value('pct')) : 0,
        timezone: value('timezone').trim(),
        response_policy: 'bands',
        onsite: state.v33 ? (site.plant_sla || {}).onsite || { enabled: false } : term('onsite'),
        resolution: state.v33 ? (site.plant_sla || {}).resolution || { enabled: false } : term('resolution'),
        bands: readBands('band')
      };
    }
    if (sla && state.v33) {
      var start = value('work-start');
      var end = value('work-end');
      if (!start || !end || start >= end) throw new Error(t('plant.workingScheduleInvalid'));
      sla.working_schedule = { start: start, end: end };
      sla.resolution_types = {};
      Object.keys(resolutionTypes()).forEach(function (key) {
        var input = el('res-' + key + '-value');
        if (input.value === '') return;
        var amount = Number(input.value);
        var unit = value('res-' + key + '-unit');
        if (!(amount > 0) || amount > 3650 || (unit === 'working_days' && !Number.isInteger(amount))) {
          input.focus();
          throw new Error(resolutionTypes()[key] + ': ' + t('plant.resolutionInvalid'));
        }
        sla.resolution_types[key] = { value: amount, unit: unit };
      });
      var onsiteBands = readBands('onsite-band');
      if (onsiteBands.some(function (band) { return band.enabled; }) || (site.plant_sla || {}).onsite_bands ||
        !sla.onsite.enabled || sla.onsite.unit === 'hours') sla.onsite_bands = onsiteBands;
    }
    if (sla && !sla.bands.some(function (band) { return band.enabled; })) throw new Error(t('plant.bandRequired'));
    (sla ? [sla.bands, sla.onsite_bands || []] : []).forEach(function (bands) {
      var enabled = bands.filter(function (band) { return band.enabled; });
      var occupied = new Set();
      enabled.forEach(function (band) {
        if (!band.start || !band.end || (band.start === band.end && band.start !== '00:00') ||
            !Number.isInteger(band.minutes) || band.minutes <= 0 || band.minutes > 2147483647) throw new Error(t(state.v33 ? 'plant.bandHoursInvalid' : 'plant.bandInvalid'));
        var start = Number(band.start.slice(0, 2)) * 60 + Number(band.start.slice(3));
        var end = Number(band.end.slice(0, 2)) * 60 + Number(band.end.slice(3));
        var duration = ((end - start + 1440) % 1440) || 1440;
        for (var offset = 0; offset < duration; offset++) {
          var minute = (start + offset) % 1440;
          if (occupied.has(minute)) throw new Error(t('plant.bandOverlap'));
          occupied.add(minute);
        }
      });
    });
    return { support_type: type, plant_sla: sla, service_scope: serviceScope };
  }

  var REPOSITORY_SHARED_ID = '00000000-0000-0000-0000-000000000000';
  var REPOSITORY_BUCKET = 'project-repository';
  var REPOSITORY_FORMATS = {
    pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    webp: 'image/webp', gif: 'image/gif', txt: 'text/plain', csv: 'text/csv',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint'
  };

  function repositoryLink(scope, id) {
    return '#/repository?' + new URLSearchParams({ scope: scope, owner: id });
  }

  function repositorySiteTree() {
    var zones = state.zones || [];
    var sites = state.sites.filter(function (site) { return !site.is_inbox; });
    var nodes = zones.map(function (zone) {
      return { key: 'zone:' + zone.id, label: zone.name, parent: zone.parent_id ? 'zone:' + zone.parent_id : '' };
    }).concat(sites.map(function (site) {
      var parentSite = sites.some(function (parent) { return parent.id === site.parent_site_id; });
      var inZone = zones.some(function (zone) { return zone.id === site.zone_id; });
      return { key: 'site:' + site.id, label: site.name, href: repositoryLink('site', site.id),
        parent: inZone ? 'zone:' + site.zone_id : parentSite ? 'site:' + site.parent_site_id : '' };
    }));
    var grouped = new Map();
    nodes.forEach(function (node) {
      if (!grouped.has(node.parent)) grouped.set(node.parent, []);
      grouped.get(node.parent).push(node);
    });
    function tree(parent) {
      return (grouped.get(parent) || []).slice().sort(function (a, b) { return a.label.localeCompare(b.label); })
        .map(function (node) {
          var title = node.href ? '<a href="' + node.href + '">' + esc(node.label) + '</a>' : esc(node.label);
          var children = list(node.key);
          return '<li>' + title + children + '</li>';
        }).join('');
    }
    function list(parent) {
      var content = tree(parent);
      return content ? '<ul>' + content + '</ul>' : '';
    }
    return list('');
  }

  async function previewModernOffice(url, mime) {
    var response = await fetch(url);
    if (!response.ok) throw new Error(t('common.error'));
    var buffer = await response.arrayBuffer();
    var zip = new DataView(buffer);
    var decoder = new TextDecoder();
    var directory = zip.byteLength - 22;
    var limit = Math.max(0, directory - 65535);
    while (directory >= limit && zip.getUint32(directory, true) !== 0x06054b50) directory--;
    if (directory < limit || directory < 0) throw new Error(t('repository.officePreview'));
    var count = zip.getUint16(directory + 10, true);
    var offset = zip.getUint32(directory + 16, true);
    var entries = new Map();
    for (var i = 0; i < count; i++) {
      if (zip.getUint32(offset, true) !== 0x02014b50) throw new Error(t('repository.officePreview'));
      var nameSize = zip.getUint16(offset + 28, true);
      var name = decoder.decode(new Uint8Array(buffer, offset + 46, nameSize));
      entries.set(name, { method: zip.getUint16(offset + 10, true), size: zip.getUint32(offset + 20, true),
        expanded: zip.getUint32(offset + 24, true), start: zip.getUint32(offset + 42, true) });
      offset += 46 + nameSize + zip.getUint16(offset + 30, true) + zip.getUint16(offset + 32, true);
    }
    var xmlSizeLimit = 12 * 1024 * 1024;
    async function readXml(name) {
      var entry = entries.get(name);
      if (!entry || entry.expanded > xmlSizeLimit || ![0, 8].includes(entry.method)) return null;
      var start = entry.start + 30 + zip.getUint16(entry.start + 26, true) + zip.getUint16(entry.start + 28, true);
      var data = new Uint8Array(buffer, start, entry.size);
      var contents;
      if (entry.method === 0) {
        contents = decoder.decode(data);
      } else {
        var reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
        var textDecoder = new TextDecoder();
        var size = 0;
        contents = '';
        while (true) {
          var chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > xmlSizeLimit) { await reader.cancel(); return null; }
          contents += textDecoder.decode(chunk.value, { stream: true });
        }
        contents += textDecoder.decode();
      }
      return new DOMParser().parseFromString(contents, 'application/xml');
    }
    function elements(node, name) { return node ? Array.from(node.getElementsByTagNameNS('*', name)) : []; }
    function textRuns(node) { return elements(node, 't').map(function (item) { return item.textContent; }).join(''); }
    function paragraphs(doc) {
      return elements(doc, 'p').map(textRuns).filter(Boolean).map(function (line) { return '<p>' + esc(line) + '</p>'; }).join('');
    }
    if (mime === REPOSITORY_FORMATS.docx) return paragraphs(await readXml('word/document.xml'));
    var slides = mime === REPOSITORY_FORMATS.pptx;
    var path = slides ? /^ppt\/slides\/slide([0-9]+)\.xml$/ : /^xl\/worksheets\/sheet([0-9]+)\.xml$/;
    var sections = Array.from(entries.keys()).filter(function (name) { return path.test(name); }).sort(function (a, b) {
      return Number(a.match(path)[1]) - Number(b.match(path)[1]);
    });
    var strings = slides ? [] : elements(await readXml('xl/sharedStrings.xml'), 'si').map(textRuns);
    var output = [];
    for (var section of sections.slice(0, 20)) {
      var xml = await readXml(section);
      output.push('<h3>' + esc(t(slides ? 'repository.slide' : 'repository.sheet')) + ' ' + esc(section.match(path)[1]) + '</h3>');
      output.push(slides ? paragraphs(xml) : '<div class="table-wrap"><table class="tbl"><tbody>' +
        elements(xml, 'row').slice(0, 200).map(function (row) {
          var column = 0;
          return '<tr>' + elements(row, 'c').slice(0, 40).map(function (cell) {
            var match = (cell.getAttribute('r') || '').match(/^[A-Z]+/);
            var position = match ? Array.from(match[0]).reduce(function (n, letter) {
              return n * 26 + letter.charCodeAt(0) - 64;
            }, 0) - 1 : column;
            if (position >= 40) return '';
            var empty = '<td></td>'.repeat(Math.max(0, position - column));
            column = position + 1;
            var raw = elements(cell, 'v')[0];
            var kind = cell.getAttribute('t');
            var display = kind === 's' && raw ? strings[Number(raw.textContent)] :
              kind === 'inlineStr' ? textRuns(cell) : raw && raw.textContent;
            return empty + '<td>' + esc(display || '') + '</td>';
          }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>');
    }
    return output.join('');
  }

  async function previewRepositoryDocument(doc) {
    var close = openModal(doc.alias, '<div id="repository-preview" class="repository-preview">' +
      esc(t('common.loading')) + '</div>', '', true);
    var preview = document.getElementById('repository-preview');
    try {
      var result = await sb.storage.from(REPOSITORY_BUCKET).createSignedUrl(doc.id, 600);
      if (result.error) throw result.error;
      if (!preview.isConnected) return;
      var url = result.data.signedUrl;
      if (doc.mime_type.startsWith('image/')) {
        preview.innerHTML = '<img alt="' + esc(doc.alias) + '" src="' + esc(url) + '">';
      } else if (['text/plain', 'text/csv'].includes(doc.mime_type)) {
        var response = await fetch(url);
        if (!response.ok) throw new Error(t('common.error'));
        var text = await response.text();
        if (preview.isConnected) preview.innerHTML = '<pre>' + esc(text) + '</pre>';
      } else if (doc.mime_type === 'application/pdf') {
        preview.innerHTML = '<iframe title="' + esc(doc.alias) + '" src="' + esc(url) + '"></iframe>';
      } else if ([REPOSITORY_FORMATS.docx, REPOSITORY_FORMATS.xlsx, REPOSITORY_FORMATS.pptx].includes(doc.mime_type)) {
        var content = '';
        try { content = await previewModernOffice(url, doc.mime_type); } catch (error) {}
        if (!preview.isConnected) return;
        preview.innerHTML = content ? '<p class="muted">' + esc(t('repository.simplified')) + '</p>' + content :
          '<p>' + esc(t('repository.officePreview')) + '</p>';
      } else {
        preview.innerHTML = '<p>' + esc(t('repository.officePreview')) + '</p>';
      }
      preview.insertAdjacentHTML('beforeend', '<p><a href="' + esc(url) + '" target="_blank" rel="noopener">' +
        esc(t('repository.openFile')) + '</a></p>');
    } catch (error) {
      if (preview.isConnected) { close(); apiError(error); }
    }
  }

  function repositoryFormDialog(title, body, save) {
    var close = openModal(title, body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var button = this;
      var invalid = document.querySelector('#modal-root input:invalid');
      if (invalid) { invalid.reportValidity(); return; }
      button.disabled = true;
      try { await save(); close(); await render(); }
      catch (error) { apiError(error); button.disabled = false; }
    };
  }

  async function uploadRepositoryFile(file, alias, scope, ownerId, folderId, documentId) {
    var mime = file && REPOSITORY_FORMATS[file.name.split('.').pop().toLowerCase()];
    if (!alias || !file || !mime || file.size > 52428800) throw new Error(t('repository.fileInvalid'));
    var id = documentId || crypto.randomUUID();
    var reserved = await sb.from('repository_documents').insert({ id: id, scope: scope, owner_id: ownerId,
      folder_id: folderId, alias: alias, file_name: file.name, mime_type: mime });
    if (reserved.error) throw reserved.error;
    var bucket = sb.storage.from(REPOSITORY_BUCKET);
    try {
      var upload = await bucket.upload(id, file, { contentType: mime, upsert: false });
      if (upload.error) throw upload.error;
      var ready = await sb.from('repository_documents').update({ ready: true }).eq('id', id).select('id').single();
      if (ready.error) throw ready.error;
    } catch (uploadError) {
      var removed = await bucket.remove([id]);
      if (!removed.error) await sb.from('repository_documents').delete().eq('id', id).eq('ready', false);
      throw uploadError;
    }
    return id;
  }

  document.addEventListener('click', async function (event) {
    var button = event.target.closest('[data-training-certificate]');
    if (!button) return;
    button.disabled = true;
    try {
      var result = await sb.from('repository_documents').select('id,alias,mime_type')
        .eq('id', button.dataset.trainingCertificate).eq('ready', true).single();
      if (result.error) throw result.error;
      if (button.isConnected) await previewRepositoryDocument(result.data);
    } catch (error) { apiError(error); }
    finally { button.disabled = false; }
  });

  var repositoryExpandedFolders = new Set();

  function repositoryFolderContents(path, folderId, folders, documents, folderHref) {
    var foldersByParent = new Map();
    var documentsByFolder = new Map();
    folders.forEach(function (folder) {
      var key = JSON.stringify(folder.path.slice(0, -1));
      if (!foldersByParent.has(key)) foldersByParent.set(key, []);
      foldersByParent.get(key).push(folder);
    });
    documents.forEach(function (doc) {
      if (!documentsByFolder.has(doc.folder_id)) documentsByFolder.set(doc.folder_id, []);
      documentsByFolder.get(doc.folder_id).push(doc);
    });
    function contents(currentPath, currentId) {
      var children = foldersByParent.get(JSON.stringify(currentPath)) || [];
      var files = documentsByFolder.get(currentId) || [];
      if (!children.length && !files.length) return '<p class="muted">' + esc(t('common.none')) + '</p>';
      return '<ul class="repository-items">' + children.sort(function (a, b) {
        return a.path.at(-1).localeCompare(b.path.at(-1));
      }).map(function (folder) {
        return '<li><details data-repository-folder="' + esc(folder.id) + '"' +
          (repositoryExpandedFolders.has(folder.id) ? ' open' : '') + '><summary>' +
          esc(folder.path.at(-1)) + '</summary><div class="repository-folder-content">' +
          '<a href="' + folderHref(folder) + '">' + esc(t('repository.openFolder')) + '</a>' +
          contents(folder.path, folder.id) + '</div></details></li>';
      }).join('') + files.map(function (doc) {
        return '<li><button class="btn-link" data-repository-file="' + esc(doc.id) + '">' + esc(doc.alias) +
          '</button> <span class="muted">' + esc(doc.file_name) + '</span> ' +
          '<button class="btn btn-sm" data-repository-move="' + esc(doc.id) + '">' +
          esc(t('repository.move')) + '</button></li>';
      }).join('') + '</ul>';
    }
    return contents(path, folderId);
  }

  async function viewRepository(view) {
    if (state.profile.role === 'customer') {
      view.innerHTML = '<p>' + esc(t('common.noPermissionView')) + '</p>';
      return;
    }
    var params = new URLSearchParams(window.location.hash.split('?')[1] || '');
    var scope = params.get('scope') || 'shared';
    var ownerId = scope === 'shared' ? REPOSITORY_SHARED_ID : params.get('owner');
    var owner = (scope === 'site' ? state.sites : scope === 'subcontractor' ? state.subcontractors : [])
      .find(function (entry) { return entry.id === ownerId; });
    if (scope !== 'shared' && (!owner || owner.is_inbox)) {
      view.innerHTML = '<a href="#/repository">' + esc(t('repository.title')) + '</a>';
      return;
    }
    var results = await Promise.all([
      sb.from('repository_folders').select('*').eq('scope', scope).eq('owner_id', ownerId),
      sb.from('repository_documents').select('*').eq('scope', scope).eq('owner_id', ownerId).eq('ready', true).order('alias')
    ]);
    if (!view.isConnected) return;
    var error = results.find(function (result) { return result.error; });
    if (error) {
      if (['42P01', 'PGRST205'].includes(error.error.code)) {
        view.innerHTML = '<div class="inline-err">' + esc(t('common.migrationRequired').replace('{v}', 'v37')) + '</div>';
        return;
      }
      throw error.error;
    }
    var folders = results[0].data || [];
    var documents = results[1].data || [];
    var folder = folders.find(function (row) { return row.id === params.get('folder'); }) || null;
    var path = folder ? folder.path : [];
    var root = repositoryLink(scope, ownerId);
    function folderHref(row) { return root + '&folder=' + row.id; }
    function samePath(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
    var parent = folders.find(function (row) { return samePath(row.path, path.slice(0, -1)); });
    var destinations = { '': t('repository.rootFolder') };
    folders.slice().sort(function (a, b) { return a.path.join(' / ').localeCompare(b.path.join(' / ')); })
      .forEach(function (row) { destinations[row.id] = row.path.join(' / '); });
    var title = owner ? owner.name || owner.company_name : t('repository.shared');
    view.innerHTML = '<div class="page-head"><h1>' + esc(t('repository.title')) + '</h1></div>' +
      '<div class="repository-layout"><section class="card repository-tree">' +
      '<p><a href="#/repository">' + esc(t('repository.shared')) + '</a></p><h2>' + esc(t('nav.sites')) + '</h2>' +
      repositorySiteTree() + '<h2>' + esc(t('company.subcontractors')) + '</h2><ul>' +
      state.subcontractors.map(function (entry) { return '<li><a href="' +
        repositoryLink('subcontractor', entry.id) + '">' + esc(entry.company_name) + '</a></li>'; }).join('') +
      '</ul></section><section class="card"><h2>' + esc([title].concat(path).join(' / ')) + '</h2>' +
      '<p class="muted">' + esc(t(scope === 'shared' ? 'repository.attachable' : 'repository.protected')) + '</p>' +
      (folder ? '<a href="' + (parent ? folderHref(parent) : root) + '">← ' + esc(t('repository.up')) + '</a>' : '') +
      '<div class="form-actions"><button class="btn" id="repository-new-folder">' + esc(t('repository.newFolder')) +
      '</button> <button class="btn btn-primary" id="repository-upload">' + esc(t('repository.upload')) + '</button></div>' +
      repositoryFolderContents(path, folder ? folder.id : null, folders, documents, folderHref) +
      '</section></div>';
    view.querySelectorAll('[data-repository-folder]').forEach(function (details) {
      details.ontoggle = function () {
        if (details.open) repositoryExpandedFolders.add(details.dataset.repositoryFolder);
        else repositoryExpandedFolders.delete(details.dataset.repositoryFolder);
      };
    });
    view.querySelectorAll('[data-repository-file]').forEach(function (button) {
      button.onclick = function () { previewRepositoryDocument(documents.find(function (doc) { return doc.id === button.dataset.repositoryFile; })); };
    });
    view.querySelectorAll('[data-repository-move]').forEach(function (button) {
      button.onclick = function () {
        var doc = documents.find(function (item) { return item.id === button.dataset.repositoryMove; });
        repositoryFormDialog(t('repository.move') + ' · ' + doc.alias,
          '<div class="field"><label for="repository-destination">' + esc(t('repository.destination')) +
          '</label><select id="repository-destination">' + selectOptions(destinations, doc.folder_id || '') +
          '</select></div>', async function () {
            var destination = document.getElementById('repository-destination').value || null;
            if (destination === doc.folder_id) return;
            var moved = await sb.rpc('move_repository_document', { p_document: doc.id, p_folder: destination });
            if (moved.error) {
              if (moved.error.code === 'PGRST202') throw new Error(t('common.migrationRequired').replace('{v}', 'v40'));
              throw moved.error;
            }
            if (!moved.data) throw new Error(t('repository.moveUnavailable'));
            var movedTo = folders.find(function (row) { return row.id === destination; });
            if (movedTo) {
              folders.forEach(function (row) {
                if (samePath(row.path, movedTo.path.slice(0, row.path.length))) repositoryExpandedFolders.add(row.id);
              });
            }
            toast(t('common.saved'), 'ok');
          });
      };
    });
    view.querySelector('#repository-new-folder').onclick = function () {
      repositoryFormDialog(t('repository.newFolder'), '<div class="field"><label for="repository-folder-name">' +
        esc(t('repository.folderName')) + '</label><input id="repository-folder-name" maxlength="100" required></div>', async function () {
        var name = document.getElementById('repository-folder-name').value.trim();
        if (!name || name.includes('/') || path.length >= 12) throw new Error(t('repository.folderInvalid'));
        var result = await sb.from('repository_folders').insert({ scope: scope, owner_id: ownerId, path: path.concat(name) });
        if (result.error) throw result.error;
      });
    };
    view.querySelector('#repository-upload').onclick = function () {
      repositoryFormDialog(t('repository.upload'), '<div class="field"><label for="repository-alias">' + esc(t('repository.alias')) +
        '</label><input id="repository-alias" maxlength="180" required></div><div class="field"><input type="file" id="repository-file" required accept="' +
        Object.keys(REPOSITORY_FORMATS).map(function (ext) { return '.' + ext; }).join(',') + '"></div>', async function () {
        var file = document.getElementById('repository-file').files[0];
        var alias = document.getElementById('repository-alias').value.trim();
        await uploadRepositoryFile(file, alias, scope, ownerId, folder ? folder.id : null);
      });
    };
  }

  async function renderTicketRepository(container, ticket) {
    if (!container) return;
    var result = await sb.from('ticket_repository_documents')
      .select('document_id, repository_documents(id,alias,file_name,mime_type)').eq('ticket_id', ticket.id);
    if (!container.isConnected) return;
    if (result.error) { container.textContent = translateRpcError(result.error.message); return; }
    var docs = (result.data || []).map(function (row) { return row.repository_documents; }).filter(Boolean);
    var staff = state.profile.role !== 'customer';
    container.innerHTML = '<h2>' + ticketHelp('repository', 'repository.title') + '</h2>' +
      (docs.map(function (doc) {
        return '<p><button class="btn-link" data-ticket-repository-file="' + esc(doc.id) + '">' + esc(doc.alias) + '</button>' +
          (staff ? ' <button class="btn btn-sm" data-ticket-repository-remove="' + esc(doc.id) + '">' + esc(t('common.remove')) + '</button>' : '') + '</p>';
      }).join('') || '<p class="muted">' + esc(t('common.none')) + '</p>') +
      (staff ? '<button class="btn btn-sm" id="ticket-repository-add">' + esc(t('repository.attach')) + '</button>' : '');
    container.querySelectorAll('[data-ticket-repository-file]').forEach(function (button) {
      button.onclick = function () { previewRepositoryDocument(docs.find(function (doc) { return doc.id === button.dataset.ticketRepositoryFile; })); };
    });
    container.querySelectorAll('[data-ticket-repository-remove]').forEach(function (button) {
      button.onclick = async function () {
        button.disabled = true;
        var removed = await sb.from('ticket_repository_documents').delete().eq('ticket_id', ticket.id)
          .eq('document_id', button.dataset.ticketRepositoryRemove);
        if (removed.error) { apiError(removed.error); button.disabled = false; return; }
        renderTicketRepository(container, ticket);
      };
    });
    var add = container.querySelector('#ticket-repository-add');
    if (!add) return;
    add.onclick = async function () {
      add.disabled = true;
      try {
        var shared = await sb.from('repository_documents').select('id,alias').eq('scope', 'shared').eq('ready', true).order('alias');
        if (shared.error) throw shared.error;
        if (!container.isConnected) return;
        var options = { '': t('ui.select') };
        (shared.data || []).forEach(function (doc) {
          if (!docs.some(function (attached) { return attached.id === doc.id; })) options[doc.id] = doc.alias;
        });
        var close = openModal(t('repository.attach'), '<div class="field"><label for="ticket-repository-select">' +
          esc(t('repository.shared')) + '</label><select required id="ticket-repository-select">' +
          selectOptions(options, '') + '</select></div>',
          '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
        document.getElementById('m-save').onclick = async function () {
          var select = document.getElementById('ticket-repository-select');
          if (!select.reportValidity()) return;
          var inserted = await sb.from('ticket_repository_documents').insert({ ticket_id: ticket.id, document_id: select.value });
          if (inserted.error && inserted.error.code !== '23505') { apiError(inserted.error); return; }
          close();
          renderTicketRepository(container, ticket);
        };
      } catch (error) { apiError(error); }
      finally { add.disabled = false; }
    };
  }

  async function viewSites(view) {
    var q = (state.siteSearch || '').trim().toLowerCase();
    var children = {};
    state.sites.forEach(function (s) {
      var k = s.zone_id || s.parent_site_id || '__root';
      (children[k] = children[k] || []).push(s);
    });
    Object.keys(children).forEach(function (k) {
      children[k].sort(function (a, b) { return a.code < b.code ? -1 : 1; });
    });
    // Open (non-terminal) ticket counts per site, role-aware like the list.
    var counts = {};
    try {
      var cr = await baseTicketQuery('site_id').not('status', 'in', '(resolved,closed)');
      (cr.data || []).forEach(function (r) {
        if (r.site_id) counts[r.site_id] = (counts[r.site_id] || 0) + 1;
      });
    } catch (e) {}
    await resolveNames(state.sites.map(function (s) { return s.remote_owner_id; }));

    function projectRow(type, depth) {
      return '<div class="tree-node project-node project-node--' + type +
        '" style="--project-depth:' + Math.min(depth, 6) + '">';
    }

    var canManageSites = L.can('site.manage', state.profile.role);

    function nodeHtml(s, depth, showCategory) {
      var contract = (state.contracts || {})[s.id];
      var statusBadge = (s.status && s.status !== 'active')
        ? badge('status-closed', t('sites.status.' + s.status)) : '';
      var owner = s.remote_owner_group_id ? groupName(s.remote_owner_group_id) :
        (s.remote_owner_id ? displayName(s.remote_owner_id) : '');
      return projectRow(s.is_inbox ? 'inbox' : 'plant', depth) +
        '<a class="project-node__link" href="#/site/' + esc(s.id) + '">' +
          '<strong>' + esc(s.name) + '</strong>' +
          (s.is_inbox ? '' : '<span class="project-node__code">' + esc(s.code) + '</span>') +
        '</a>' +
        '<div class="project-node__meta">' + statusBadge +
          (s.support_type ? badge('project-service project-service--' + s.support_type, SUPPORT_TYPES[s.support_type])
            : s.is_inbox ? '' : contractBadgeFor(contract)) +
          (showCategory && s.segment && !s.is_inbox ? '<span class="muted">' + esc(segmentLabel(s.segment)) + '</span>' : '') +
          badge('status-open', (counts[s.id] || 0) + ' ' + t('sites.openTickets')) +
          (owner ? '<span class="muted">' + esc(owner) + '</span>' : '') +
          (canManageSites && !s.is_inbox ? '<button type="button" class="btn btn-sm" data-project-edit="' +
            esc(s.id) + '">' + esc(t('sites.edit')) + '</button>' : '') +
        '</div></div>';
    }
    var bodyHtml;
    var segF = state.siteSegment || '';
    if (q || segF) {
      var hits = state.sites.filter(function (s) {
        var okQ = !q || ((s.code || '') + ' ' + (s.name || '')).toLowerCase().indexOf(q) !== -1;
        return okQ && (!segF || s.segment === segF);
      });
      bodyHtml = hits.map(function (s) { return nodeHtml(s, 0, true); }).join('') ||
        '<div class="empty">' + esc(t('list.noResults')) + '</div>';
    } else {
      var out = [];
      var seenWalk = {};
      function addSite(site, depth) {
        if (seenWalk[site.id]) return;
        seenWalk[site.id] = true;
        out.push(nodeHtml(site, depth));
        walk(site.id, depth + 1);
      }
      function walk(key, depth) {
        var sites = children[key] || [];
        sites.filter(function (site) { return site.is_inbox; }).forEach(function (site) {
          addSite(site, depth);
        });
        var grouped = sites.filter(function (site) { return site.zone_id && site.support_type && !site.is_inbox; });
        var enabled = (state.zoneSupportCategories || []).filter(function (row) { return row.zone_id === key; });
        ['ci', 'utility'].forEach(function (segment) {
          var enabledTypes = new Set(enabled.filter(function (row) { return row.segment === segment; })
            .map(function (row) { return row.support_type; }));
          var category = grouped.filter(function (site) { return site.segment === segment; });
          if (!category.length && !enabledTypes.size) return;
          out.push(projectRow('category', depth) + '<strong class="project-node__title">' +
            esc(segment === 'ci' ? 'C&I (AIO)' : 'Utility') + '</strong></div>');
          Object.keys(SUPPORT_TYPES).forEach(function (type) {
            var members = category.filter(function (site) { return site.support_type === type; });
            if (!members.length && !enabledTypes.has(type)) return;
            out.push(projectRow('service', depth + 1) +
              badge('project-service project-service--' + type, SUPPORT_TYPES[type]) +
              (canManageSites && enabledTypes.has(type) && !members.length
                ? '<button class="btn btn-sm btn-danger" data-delete-category="' + esc(key) +
                  '" data-segment="' + esc(segment) + '" data-support-type="' + esc(type) +
                  ('">' + esc(t('ui.delete.support.category')) + '</button>') : '') + '</div>');
            members.forEach(function (site) { addSite(site, depth + 2); });
          });
        });
        sites.filter(function (site) {
          return !site.is_inbox && (!site.zone_id || !site.support_type);
        }).forEach(function (site) { addSite(site, depth); });
        if (state.v15) state.zones.filter(function (zone) {
          return (zone.parent_id || '__root') === key;
        }).forEach(function (zone) {
          var occupied = zoneHasChildren(zone);
          out.push(projectRow(zone.parent_id ? 'zone' : 'root', depth) +
            '<strong class="project-node__title">' + esc(zone.name) + '</strong>' +
            (canManageSites
              ? '<div class="project-node__actions">' +
                '<button class="btn btn-sm" data-zone-edit="' + esc(zone.id) + ('">' + esc(t('ui.edit.zone')) + '</button>') +
                (state.v17 ? '<button class="btn btn-sm" data-zone-category="' + esc(zone.id) + ('">' + esc(t('ui.add.support.category')) + '</button>') : '') +
                '<button class="btn btn-sm btn-danger" data-zone-delete="' + esc(zone.id) + '"' +
                (occupied ? ' disabled aria-describedby="zone-occupied-' + esc(zone.id) + '"' : '') + ('>' + esc(t('ui.delete.zone')) + '</button>') +
                '</div>' + (occupied ? '<small class="project-node__note" id="zone-occupied-' +
                  esc(zone.id) + ('">' + esc(t('ui.remove.linked.projects.subzones.and.any.warehouses.first')) + '</small>') : '')
              : '') + '</div>');
          walk(zone.id, depth + 1);
        });
      }
      walk('__root', 0);
      bodyHtml = out.join('') || '<div class="empty">' + esc(t('list.noResults')) + '</div>';
    }
    /* v8 (#9): engineers get this page read-only (site.view without
       site.manage) — creation and the customer register stay gated. */
    view.innerHTML =
      '<div class="page-head projects-header"><h1>' + esc(t('sites.title')) + '</h1>' +
      (canManageSites
        ? '<div class="projects-header__actions">' +
          (state.v15 ? ('<button class="btn" id="zone-new">' + esc(t('ui.create.zone.216')) + '</button>') : '') +
          '<button class="btn btn-primary" id="site-new">+ ' + esc(t('sites.new')) + '</button></div>'
        : '<span class="muted">' + esc(t('sites.readOnly')) + '</span>') + '</div>' +
      '<div class="card projects-card"><h2 class="section-title">' + esc(t('sites.tree')) + '</h2>' +
      '<div class="projects-filters">' +
      '<div class="field"><input type="search" id="site-q" aria-label="Search projects" placeholder="' +
        esc(t('sites.searchPh')) + '" value="' + esc(state.siteSearch || '') + '"></div>' +
      /* v9.1 (#15, R4): business-line filter for the project list */
      ('<div class="field"><select id="site-segment" aria-label="' + esc(t('ui.project.category')) + '">') +
        '<option value="">' + esc(t('common.all')) + ' · ' + esc(t('list.filter.segment')) + '</option>' +
        state.segments.map(function (sg) {
          return '<option value="' + esc(sg.key) + '"' + (segF === sg.key ? ' selected' : '') + '>' +
            esc(segmentLabel(sg.key)) + '</option>';
        }).join('') + '</select></div></div>' +
      '<div id="site-tree" class="projects-tree">' + bodyHtml + '</div></div>' +
      (state.v3 && !state.v34 && canManageSites ? '<div class="card" id="customers-card"></div>' : '');
    var deb = null;
    document.getElementById('site-q').oninput = function () {
      var v = this.value;
      clearTimeout(deb);
      deb = setTimeout(function () {
        state.siteSearch = v;
        if (view.isConnected && !document.querySelector('#modal-root .modal')) render();
      }, 400);
    };
    var segSel = document.getElementById('site-segment');
    if (segSel) segSel.onchange = function () { state.siteSegment = this.value; render(); };
    var zoneNewBtn = document.getElementById('zone-new');
    if (zoneNewBtn) zoneNewBtn.onclick = function () { openZoneModal(null, render); };
    view.querySelectorAll('[data-zone-edit]').forEach(function (button) {
      button.onclick = function () {
        var zone = state.zones.find(function (item) { return item.id === button.dataset.zoneEdit; });
        if (zone) openZoneModal(zone, render);
      };
    });
    view.querySelectorAll('[data-zone-category]').forEach(function (button) {
      button.onclick = function () {
        var zone = state.zones.find(function (item) { return item.id === button.dataset.zoneCategory; });
        if (zone) openZoneCategoryModal(zone);
      };
    });
    view.querySelectorAll('[data-delete-category]').forEach(function (button) {
      button.onclick = function () {
        var zone = state.zones.find(function (item) { return item.id === button.dataset.deleteCategory; });
        if (zone) confirmDeleteZoneCategory(zone, button.dataset.segment, button.dataset.supportType);
      };
    });
    view.querySelectorAll('[data-zone-delete]').forEach(function (button) {
      button.onclick = function () {
        var zone = state.zones.find(function (item) { return item.id === button.dataset.zoneDelete; });
        if (zone && !zoneHasChildren(zone)) confirmDeleteZone(zone);
      };
    });
    view.querySelectorAll('[data-project-edit]').forEach(function (button) {
      button.onclick = function () {
        var site = state.sites.find(function (item) { return item.id === button.dataset.projectEdit; });
        if (site) openSiteModal(site, render);
      };
    });
    var siteNewBtn = document.getElementById('site-new');
    if (siteNewBtn) siteNewBtn.onclick = function () {
      openSiteModal(null, function () { render(); });
    };
    if (state.v3 && canManageSites) renderCustomersCard();
  }

  /* v3 F6: customer company register (admin/dispatcher via site.manage gate). */
  function renderCustomersCard() {
    var card = document.getElementById('customers-card');
    if (!card) return;
    var siteCount = {};
    state.sites.forEach(function (s) {
      if (s.customer_id) siteCount[s.customer_id] = (siteCount[s.customer_id] || 0) + 1;
    });
    card.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">' +
        '<h2 class="section-title" style="margin:0">' + esc(t('customers.title')) + '</h2>' +
        '<button class="btn btn-sm btn-primary" id="cust-new">+ ' + esc(t('customers.new')) + '</button></div>' +
      '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
      '<th>' + esc(t('customers.company')) + '</th><th>' + esc(t('common.country')) + '</th>' +
      '<th>' + esc(t('customers.contact')) + '</th><th>' + esc(t('sites.title')) + '</th>' +
      '<th>' + esc(t('common.actions')) + '</th></tr></thead><tbody>' +
      ((state.customers || []).map(function (c) {
        return '<tr><td><b>' + esc(c.company_name) + '</b></td>' +
          '<td class="muted">' + esc(c.country || '—') + '</td>' +
          '<td class="muted">' + esc(c.contact_name || c.contact_email || '—') + '</td>' +
          '<td>' + (siteCount[c.id] || 0) + '</td>' +
          '<td><button class="btn btn-sm" data-custedit="' + c.id + '">' + esc(t('common.edit')) + '</button></td></tr>';
      }).join('') || '<tr><td colspan="5"><div class="empty">' + esc(t('customers.none')) + '</div></td></tr>') +
      '</tbody></table></div>';
    document.getElementById('cust-new').onclick = function () {
      openCustomerModal(null, function () { loadReferenceData().then(render); });
    };
    card.querySelectorAll('[data-custedit]').forEach(function (b) {
      b.onclick = function () {
        var c = state.customers.filter(function (x) { return x.id === b.getAttribute('data-custedit'); })[0];
        openCustomerModal(c, function () { loadReferenceData().then(render); });
      };
    });
  }
  /* ================= v6.2: contacts (external, independent of profiles) ==== */
  async function viewContacts(view) {
    if (!state.v6) {
      view.innerHTML = '<div class="page"><div class="inline-err">' +
        esc(t('common.migrationRequired').replace('{v}', 'v6')) + '</div></div>';
      return;
    }
    var tabs = { people: t('contacts.people') };
    if (state.v3) tabs.customer = t('customers.title');
    if (state.v34) tabs.subcontractor = t('company.subcontractors');
    var tab = Object.prototype.hasOwnProperty.call(tabs, viewContacts._tab) ? viewContacts._tab : 'people';
    var header = '<div class="page-head"><h1>' + esc(t('contacts.title')) + '</h1>' +
      (tab === 'people' ? '<button class="btn btn-primary" id="contact-new">+ ' + esc(t('contacts.new')) + '</button>' : '') +
      '</div><div class="tabs" style="margin-bottom:14px">' + Object.keys(tabs).map(function (key) {
        return '<button data-contact-tab="' + key + '"' + (key === tab ? ' class="active" aria-current="true"' : '') +
          '>' + esc(tabs[key]) + '</button>';
      }).join('') + '</div>';
    function bindTabs() {
      view.querySelectorAll('[data-contact-tab]').forEach(function (button) {
        button.onclick = function () {
          viewContacts._tab = button.dataset.contactTab;
          viewContacts(view);
          view.querySelector('[data-contact-tab="' + button.dataset.contactTab + '"]').focus();
        };
      });
    }
    function refresh() {
      var open = Array.from(view.querySelectorAll('details[data-company-id][open]'), function (row) { return row.dataset.companyId; });
      loadReferenceData().then(function () {
        if (!view.isConnected) return;
        viewContacts(view);
        view.querySelectorAll('details[data-company-id]').forEach(function (row) {
          row.open = open.includes(row.dataset.companyId);
        });
      }).catch(apiError);
    }
    if (tab !== 'people') {
      view.innerHTML = header + companyDirectory(tab, tab === 'customer' ? state.customers : state.subcontractors);
      bindTabs();
      var create = view.querySelector('[data-company-new]');
      if (create) create.onclick = function () { openCustomerModal(null, refresh, null, tab); };
      view.querySelectorAll('[data-company-id]').forEach(function (row) {
        var company = (tab === 'customer' ? state.customers : state.subcontractors).find(function (entry) {
          return entry.id === row.dataset.companyId;
        });
        var edit = row.querySelector('[data-company-edit]');
        if (edit) edit.onclick = function () { openCustomerModal(company, refresh, null, tab); };
        var add = row.querySelector('[data-company-add-person]');
        if (add) add.onclick = function () { openContactModal(null, refresh, { kind: tab, company: company }); };
        row.querySelectorAll('[data-company-person]').forEach(function (button) {
          button.onclick = function () {
            openContactModal(state.contacts.find(function (person) { return person.id === button.dataset.companyPerson; }),
              refresh, { kind: tab, company: company });
          };
        });
      });
      return;
    }
    var q = (viewContacts._q || '').trim().toLowerCase();
    var list = state.contacts.filter(function (c) {
      if (!q) return true;
      return ((c.first_name || '') + ' ' + (c.last_name || '') + ' ' +
              (c.company || '') + ' ' + (c.email || '')).toLowerCase().indexOf(q) !== -1;
    });
    var siteMap = {};
    state.sites.forEach(function (s) { siteMap[s.id] = s; });
    var projByContact = {};
    state.contactProjects.forEach(function (r) {
      (projByContact[r.contact_id] = projByContact[r.contact_id] || []).push(r.site_id);
    });
    var rows = list.map(function (c) {
      var projs = (projByContact[c.id] || []).map(function (sid) {
        var s = siteMap[sid]; return s ? esc(s.code) : null;
      }).filter(Boolean).join(', ') || '<span class="muted">—</span>';
      return '<tr><td><b>' + esc(((c.first_name || '') + ' ' + (c.last_name || '')).trim() || '—') + '</b></td>' +
        '<td class="muted">' + esc(c.company || '—') + '</td>' +
        '<td class="muted">' + esc(c.role || '—') + '</td>' +
        '<td class="muted">' + esc(c.phone || '—') + '</td>' +
        '<td class="muted">' + esc(c.email || '—') + '</td>' +
        '<td>' + badge(c.is_active === false ? 'status-closed' : 'sla-ok',
            t(c.is_active === false ? 'contacts.inactive' : 'contacts.active')) + '</td>' +
        '<td class="muted">' + projs + '</td>' +
        '<td><button class="btn btn-sm" data-cedit="' + c.id + '">' + esc(t('common.edit')) + '</button> ' +
        '<button class="btn btn-sm btn-danger" data-cdel="' + c.id + '">' + esc(t('common.delete')) + '</button></td></tr>';
    }).join('');
    view.innerHTML = header +
      '<div class="card"><div style="margin-bottom:10px">' +
      '<input type="text" id="contact-q" class="input" style="max-width:320px" placeholder="' +
        esc(t('contacts.searchPh')) + '" value="' + esc(viewContacts._q || '') + '"></div>' +
      '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
      '<th>' + esc(t('contacts.firstName')) + '</th><th>' + esc(t('contacts.company')) + '</th>' +
      '<th>' + esc(t('contacts.role')) + '</th><th>' + esc(t('contacts.phone')) + '</th>' +
      '<th>' + esc(t('contacts.email')) + '</th><th>' + esc(t('contacts.active')) + '</th>' +
      '<th>' + esc(t('contacts.projects')) + '</th><th>' + esc(t('common.actions')) + '</th>' +
      '</tr></thead><tbody>' +
      (rows || '<tr><td colspan="8"><div class="empty">' + esc(t('contacts.none')) + '</div></td></tr>') +
      '</tbody></table></div></div>';
    bindTabs();
    document.getElementById('contact-q').oninput = function (e) {
      viewContacts._q = e.target.value;
      var pos = e.target.selectionStart;
      viewContacts(view);
      var el = document.getElementById('contact-q');
      if (el) { el.focus(); el.setSelectionRange(pos, pos); }
    };
    document.getElementById('contact-new').onclick = function () {
      openContactModal(null, function () { loadReferenceData().then(function () { viewContacts(view); }); });
    };
    view.querySelectorAll('[data-cedit]').forEach(function (b) {
      b.onclick = function () {
        var c = state.contacts.filter(function (x) { return x.id === b.getAttribute('data-cedit'); })[0];
        openContactModal(c, function () { loadReferenceData().then(function () { viewContacts(view); }); });
      };
    });
    view.querySelectorAll('[data-cdel]').forEach(function (b) {
      b.onclick = async function () {
        var c = state.contacts.filter(function (x) { return x.id === b.getAttribute('data-cdel'); })[0];
        if (!c || !window.confirm(t('contacts.confirmDelete'))) return;
        var r = await sb.from('contacts').delete().eq('id', c.id);
        if (r.error) { apiError(r.error); return; }
        toast(t('contacts.deleted'), 'ok');
        await loadReferenceData(); viewContacts(view);
      };
    });
  }

  /* v6.1: support groups — people (login profiles and/or external
     contacts) grouped for ticket dispatch (Massimo's dispatch rules).
     Gated on state.v61 (migration_v6_1). */
  function groupMemberName(m) {
    if (m.member_type === 'contact') {
      var c = state.contacts.filter(function (x) { return x.id === m.member_id; })[0];
      if (!c) return m.member_id;
      var nm = ((c.first_name || '') + ' ' + (c.last_name || '')).trim() || c.email || m.member_id;
      return nm + (c.company ? ' · ' + c.company : '');
    }
    return displayName(m.member_id);
  }

  function groupName(id) {
    var g = state.groups.filter(function (x) { return x.id === id; })[0];
    return g ? g.name : (id ? id.slice(0, 8) + '…' : t('common.unassigned'));
  }

  function companyPeople(companyId, kind) {
    return state.contacts.filter(function (contact) { return contact[kind + '_id'] === companyId; });
  }

  function companyContactList(people, editable) {
    if (!people.length) return '<p class="muted">' + esc(t('common.none')) + '</p>';
    return '<ul class="company-people">' + people.map(function (person) {
      var details = [person.role, person.email, person.phone].filter(Boolean).join(' · ');
      var training = '';
      if (state.v38 && person.subcontractor_id && state.profile.role !== 'customer') {
        training = '<div class="muted">' + (person.training_completed_on ?
          esc(t('company.trainingDone')) + ' · <time datetime="' + esc(person.training_completed_on) + '">' +
          esc(person.training_completed_on) + '</time>' : esc(t('company.trainingNotRecorded'))) +
          (person.training_certificate_id ? ' <button class="btn-link" data-training-certificate="' +
            esc(person.training_certificate_id) + '">' + esc(t('company.trainingCertificate')) + '</button>' : '') + '</div>';
      }
      return '<li><b>' + esc([person.first_name, person.last_name].filter(Boolean).join(' ')) + '</b>' +
        (details ? ' · ' + esc(details) : '') +
        (editable ? ' <button class="btn btn-sm" data-company-person="' + esc(person.id) + '">' +
          esc(t('common.edit')) + '</button>' : '') + training + '</li>';
    }).join('') + '</ul>';
  }

  function customerContactTable(people, editable) {
    var rows = people.map(function (person) {
      var name = [person.first_name, person.last_name].filter(Boolean).join(' ') || person.email || '—';
      return '<tr><td><b>' + esc(name) + '</b>' +
        (person.is_active === false ? ' ' + badge('status-closed', t('users.inactive')) : '') + '</td>' +
        '<td>' + esc(person.role || t('contract.roleNotSpecified')) + '</td>' +
        '<td>' + esc(person.email || '—') + '</td><td>' + esc(person.phone || '—') + '</td>' +
        (editable ? '<td><button class="btn btn-sm" data-company-person="' + esc(person.id) + '">' +
          esc(t('common.edit')) + '</button></td>' : '') + '</tr>';
    }).join('');
    return '<h3>' + esc(t('contacts.title')) + '</h3>' +
      (rows ? '<div class="customer-contacts-table"><table class="tbl"><thead><tr><th>' +
        esc(t('ui.name')) + '</th><th>' + esc(t('common.role')) + '</th><th>' +
        esc(t('contacts.email')) + '</th><th>' + esc(t('contacts.phone')) + '</th>' +
        (editable ? '<th>' + esc(t('common.actions')) + '</th>' : '') +
        '</tr></thead><tbody>' + rows + '</tbody></table></div>' :
        '<p class="muted">' + esc(t('common.none')) + '</p>');
  }

  function companyAddress(company) {
    return [company.address, company.postal_code, company.city, company.province, company.country]
      .filter(Boolean).join(', ');
  }

  function companyReferenceContact(company, people) {
    var reference = [company.contact_name, company.contact_email, company.contact_phone].filter(Boolean);
    var alreadyListed = company.contact_email && people.some(function (person) {
      return (person.email || '').toLowerCase() === company.contact_email.toLowerCase();
    });
    return reference.length && !alreadyListed ?
      '<p>' + esc(t('company.representative')) + ' · ' + esc(reference.join(' · ')) + '</p>' : '';
  }

  function companyDirectory(kind, companies) {
    var label = kind === 'customer' ? 'customers.title' : 'company.subcontractors';
    var canManageCompany = L.can('site.manage', state.profile.role);
    var canManagePeople = state.v34 && L.can('contact.manage', state.profile.role);
    return '<section class="card"><div class="page-head"><h2>' + esc(t(label)) + '</h2>' +
      (canManageCompany ? '<button class="btn btn-sm" data-company-new="' + kind + '">+ ' +
        esc(t(kind === 'customer' ? 'customers.new' : 'company.newSubcontractor')) + '</button>' : '') + '</div>' +
      (companies.map(function (company) {
        var people = companyPeople(company.id, kind);
        return '<details class="company-entry" data-company-kind="' + kind + '" data-company-id="' + esc(company.id) + '">' +
          '<summary><b>' + esc(company.company_name) + '</b>' +
          (company.vat_id ? ' · ' + esc(company.vat_id) : '') + '</summary>' +
          (companyAddress(company) ? '<p>' + esc(companyAddress(company)) + '</p>' : '') +
          (kind === 'subcontractor' ? state.sites.filter(function (site) {
            return site.subcontractor_id === company.id;
          }).map(function (site) {
            return '<p><a href="#/site/' + esc(site.id) + '">' + esc(site.name) + '</a>' +
              (site.subcontractor_contract_reference ? ' · ' + esc(site.subcontractor_contract_reference) : '') + '</p>';
          }).join('') : '') +
          (state.v37 && kind === 'subcontractor' ? '<p><a href="' + repositoryLink('subcontractor', company.id) +
            '">' + esc(t('repository.documents')) + '</a></p>' : '') +
          (company.note ? '<p>' + esc(company.note) + '</p>' : '') +
          ((canManageCompany || canManagePeople) ? '<div class="form-actions">' +
            (canManageCompany ? '<button class="btn btn-sm" data-company-edit>' + esc(t('common.edit')) + '</button> ' : '') +
            (canManagePeople ? '<button class="btn btn-sm" data-company-add-person>+ ' + esc(t('contacts.new')) + '</button>' : '') +
            '</div>' : '') +
          companyReferenceContact(company, people) +
          (kind === 'customer' ? customerContactTable(people, canManagePeople) : companyContactList(people, canManagePeople)) +
          '</details>';
      }).join('') || '<p class="muted">' + esc(t('common.none')) + '</p>') + '</section>';
  }

  function projectCompaniesCard(site, asPanels) {
    if (!state.v34 || state.profile.role === 'customer') return asPanels ? [] : '';
    var pairs = [['customer', state.customers, site.customer_id],
      ['subcontractor', state.subcontractors, site.subcontractor_id]];
    var cards = pairs.map(function (pair) {
      var company = pair[1].find(function (entry) { return entry.id === pair[2]; });
      if (!company) return '';
      var isCustomer = pair[0] === 'customer';
      var people = companyPeople(company.id, pair[0]);
      if (!isCustomer) people = people.filter(function (person) { return person.is_active !== false; });
      return '<div class="card"><h2>' + esc(t(pair[0] === 'customer' ? 'sites.customer' : 'company.subcontractor')) +
        '</h2><b>' + esc(company.company_name) + '</b>' +
        (company.vat_id ? '<p>' + esc(t('customers.vat')) + ' · ' + esc(company.vat_id) + '</p>' : '') +
        (companyAddress(company) ? '<p>' + esc(companyAddress(company)) + '</p>' : '') +
        companyReferenceContact(company, people) +
        (isCustomer ? customerContactTable(people, false) : companyContactList(people, false)) + '</div>';
    });
    return asPanels ? cards : cards.join('');
  }

  async function openLongiEngineerModal(engineer, refresh) {
    var contracts = state.v24 ? await sb.from('ltsa_profile_assignments').select('site_id').eq('profile_id', engineer.id) : null;
    if (contracts && contracts.error) { apiError(contracts.error); return; }
    var selected = state.groupMembers.filter(function (member) {
      return member.member_type === 'profile' && member.member_id === engineer.id;
    }).map(function (member) { return member.group_id; });
    var body = '<div class="field"><label for="engineer-name">' + esc(t('users.displayName')) +
      '</label><input id="engineer-name" required value="' + esc(engineer.display_name || '') + '"></div>' +
      '<fieldset class="field"><legend>' + esc(t('ui.teams')) + '</legend><div class="check-list">' +
      (state.groups.map(function (group) {
        return '<label><input type="checkbox" data-engineer-group value="' + esc(group.id) + '"' +
          (selected.includes(group.id) ? ' checked' : '') + '> ' + esc(group.name) + '</label>';
      }).join('') || esc(t('common.none'))) + '</div></fieldset>';
    var close = openModal(t('users.edit') + ' · ' + (engineer.display_name || engineer.email), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var btn = this;
      var name = document.getElementById('engineer-name');
      if (!name.value.trim()) { name.value = ''; name.reportValidity(); return; }
      var groups = Array.from(document.querySelectorAll('[data-engineer-group]:checked'), function (input) { return input.value; });
      btn.disabled = true;
      try {
        var profile = await sb.from('profiles').update({ display_name: name.value.trim() }).eq('id', engineer.id).select('id').single();
        if (profile.error) throw profile.error;
        if (contracts) {
          var assigned = await sb.rpc('save_operations_user_assignments', {
            p_profile: engineer.id, p_groups: groups,
            p_ltsa_sites: contracts.data.map(function (link) { return link.site_id; })
          });
          if (assigned.error) throw assigned.error;
        }
        state.nameCache[engineer.id] = name.value.trim();
        close();
        toast(t('common.saved'), 'ok');
        refresh();
      } catch (error) { apiError(error); }
      finally { btn.disabled = false; }
    };
  }

  function dedicatedProjectGroup(site) {
    return state.v43 && site && state.groups.find(function (group) {
      return group.id === site.default_group_id && group.is_active !== false && !group.coverage_only;
    });
  }

  function teamMemberIds(groupId, type) {
    return state.groupMembers.filter(function (member) {
      return member.group_id === groupId && member.member_type === type;
    }).map(function (member) { return member.member_id; });
  }

  function projectWatcherSettingsAvailable(site) {
    return Boolean(site && Array.isArray(site.default_watcher_exclusions));
  }

  function projectWatcherEnabled(site, kind, id) {
    return !projectWatcherSettingsAvailable(site) || !site.default_watcher_exclusions.includes(kind + ':' + id);
  }

  function projectTeamContacts(site) {
    var group = dedicatedProjectGroup(site);
    var ids = new Set(group ? teamMemberIds(group.id, 'contact') : []);
    return state.contacts.filter(function (person) {
      return person.is_active !== false &&
        (ids.has(person.id) || (site && site.subcontractor_id && person.subcontractor_id === site.subcontractor_id));
    });
  }

  function projectDefaultWatchersCard(site, staff, editable) {
    if (!projectWatcherSettingsAvailable(site)) return '';
    var group = dedicatedProjectGroup(site);
    var ids = new Set(group ? teamMemberIds(group.id, 'profile') : []);
    function row(kind, id, label, affiliation) {
      return '<tr><td>' + esc(label) + '<br><small class="muted">' + esc(affiliation) + '</small></td>' +
        '<td><input type="checkbox" data-project-watcher="' + esc(id) + '" data-watcher-kind="' + kind +
        '" aria-label="' + esc(t('project.watchers.for', { name: label })) + '"' +
        (projectWatcherEnabled(site, kind, id) ? ' checked' : '') + (editable ? '' : ' disabled') + '></td></tr>';
    }
    var rows = staff.filter(function (user) { return user.role !== 'customer' && ids.has(user.id); })
      .map(function (user) { return row('profile', user.id, user.display_name || user.email, t('contract.longiTeam')); });
    projectTeamContacts(site).forEach(function (person) {
      rows.push(row('contact', person.id, [person.first_name, person.last_name].filter(Boolean).join(' ') || person.email,
        t(person.subcontractor_id ? 'company.subcontractor' : 'groups.type.contact')));
    });
    return '<section class="card" id="project-default-watchers"><h2>' + esc(t('groups.dedicatedTeam')) + '</h2>' +
      (rows.length ? '<table class="tbl"><thead><tr><th>' + esc(t('detail.people')) + '</th><th>' +
        esc(t('project.watchers.default')) + '</th></tr></thead><tbody>' + rows.join('') + '</tbody></table>' +
        '<p class="hint">' + esc(t('project.watchers.hint')) + '</p>' : '<p class="muted">' +
        esc(t('project.watchers.empty')) + '</p>') + '</section>';
  }

  function bindProjectDefaultWatchers(view, site) {
    var controls = Array.from(view.querySelectorAll('[data-project-watcher]'));
    controls.forEach(function (input) {
      if (input.disabled) return;
      input.onchange = async function () {
        controls.forEach(function (control) { control.disabled = true; });
        try {
          var result = await sb.rpc('set_project_default_watcher', {
            p_site: site.id, p_kind: input.dataset.watcherKind, p_person: input.dataset.projectWatcher,
            p_enabled: input.checked
          });
          if (result.error) throw result.error;
          site.default_watcher_exclusions = result.data;
          toast(t('common.saved'), 'ok');
        } catch (error) { apiError(error); }
        finally {
          controls.forEach(function (control) {
            control.checked = projectWatcherEnabled(site, control.dataset.watcherKind, control.dataset.projectWatcher);
            control.disabled = false;
          });
        }
      };
    });
  }

  function projectSupportTeamCard(site, staff) {
    var group = dedicatedProjectGroup(site);
    var vendor = state.subcontractors.find(function (company) { return company.id === site.subcontractor_id; });
    var teamMembers = group ? state.groupMembers.filter(function (member) { return member.group_id === group.id; }) : [];
    var vendorPeople = vendor ? companyPeople(vendor.id, 'subcontractor').filter(function (person) {
      return person.is_active !== false;
    }) : [];
    var shown = new Set(vendorPeople.map(function (person) { return person.id; }));
    var longiPeople = teamMembers.flatMap(function (member) {
      if (member.member_type === 'profile') {
        var user = staff.find(function (profile) { return profile.id === member.member_id && profile.role !== 'customer'; });
        return user ? [{
          first_name: user.display_name || user.email,
          role: staffFunction(member.role || user.staff_function || user.role),
          email: user.email
        }] : [];
      }
      var person = state.contacts.find(function (contact) { return contact.id === member.member_id; });
      if (!person || person.is_active === false || shown.has(person.id)) return [];
      shown.add(person.id);
      return [Object.assign({}, person, { role: member.role || person.role })];
    });
    var otherPeople = state.contactProjects.flatMap(function (link) {
      if (link.site_id !== site.id || shown.has(link.contact_id)) return [];
      var person = state.contacts.find(function (contact) { return contact.id === link.contact_id; });
      return person ? [Object.assign({}, person, { role: link.role || person.role })] : [];
    });
    if (!group && !vendor && !otherPeople.length) return '';
    return '<div class="card"><h2>' + esc(t(group || vendor ? 'groups.dedicatedTeam' : 'sites.team')) + '</h2>' +
      (group ? '<h3>' + esc(t('contract.longiTeam')) + ' · ' + esc(group.name) + '</h3>' +
        companyContactList(longiPeople, false) : '') +
      (vendor ? '<h3>' + esc(t('company.subcontractor')) + ' · ' + esc(vendor.company_name) + '</h3>' +
        companyContactList(vendorPeople, false) : '') +
      (otherPeople.length ? (group || vendor ? '<h3>' + esc(t('contacts.title')) + '</h3>' : '') +
        companyContactList(otherPeople, false) : '') + '</div>';
  }

  function subcontractorTechnicians(site) {
    if (!site || !site.subcontractor_id) return [];
    var group = dedicatedProjectGroup(site);
    var eligible = group && !state.v52 ? new Set(teamMemberIds(group.id, 'contact')) : null;
    return companyPeople(site.subcontractor_id, 'subcontractor').filter(function (person) {
      return person.is_active !== false && person.is_subcontractor_technician && (!eligible || eligible.has(person.id));
    });
  }

  function subcontractorTechnicianOptions(site, current) {
    var options = { '': t('common.none') };
    subcontractorTechnicians(site).forEach(function (person) {
      options[person.id] = [person.first_name, person.last_name].filter(Boolean).join(' ');
    });
    if (current && !options[current]) {
      var previous = state.contacts.find(function (person) { return person.id === current; });
      options[current] = previous ? [previous.first_name, previous.last_name].filter(Boolean).join(' ') : '—';
    }
    return selectOptions(options, current);
  }

  async function viewGroups(view) {
    if (!state.v61) {
      view.innerHTML = '<div class="page"><div class="inline-err">' +
        esc(t('common.migrationRequired').replace('{v}', 'v6.1')) + '</div></div>';
      return;
    }
    var needIds = [];
    state.groupMembers.forEach(function (m) {
      if (m.member_type === 'profile' && !state.nameCache[m.member_id]) needIds.push(m.member_id);
    });
    if (needIds.length) await resolveNames(needIds);
    var memByGroup = {};
    state.groupMembers.forEach(function (m) {
      (memByGroup[m.group_id] = memByGroup[m.group_id] || []).push(m);
    });
    var rows = state.groups.map(function (g) {
      /* v8 (#6): projects linked to this group. */
      var gprojects = (state.groupSites || [])
        .filter(function (gs) { return gs.group_id === g.id; })
        .map(function (gs) { return siteShort(gs.site_id); }).filter(Boolean).join(', ') || '—';
      return '<tr><td><b>' + esc(g.name) + '</b></td>' +
        '<td class="muted">' + esc(g.description || '—') +
        (g.zone_id ? '<br>' + esc(zonePath(state.zones.find(function (z) { return z.id === g.zone_id; }))) : '') + '</td>' +
        '<td class="muted">' + esc(gprojects) + '</td>' +
        '<td>' + (memByGroup[g.id] || []).length + '</td>' +
        '<td>' + badge(g.is_active === false ? 'status-closed' : 'sla-ok',
            t(g.is_active === false ? 'groups.inactive' : 'groups.active')) + '</td>' +
        '<td><button class="btn btn-sm" data-gmem="' + g.id + '">' + esc(t('groups.members')) + '</button> ' +
        '<button class="btn btn-sm" data-gedit="' + g.id + '">' + esc(t('common.edit')) + '</button> ' +
        '<button class="btn btn-sm btn-danger" data-gdel="' + g.id + '">' + esc(t('common.delete')) + '</button></td></tr>';
    }).join('');
    view.innerHTML =
      '<div class="page-head"><h1>' + t('ui.engineers.teams') + '</h1>' +
      '<button class="btn btn-primary" id="group-new">+ ' + esc(t('groups.new')) + '</button></div>' +
      '<p class="muted">' + esc(t('groups.sub')) + '</p>' +
      '<div class="card"><div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
      '<th>' + esc(t('groups.name')) + '</th><th>' + esc(t('groups.description')) + '</th>' +
      '<th>' + esc(t('groups.projects')) + '</th>' +
      '<th>' + esc(t('groups.members')) + '</th><th>' + esc(t('groups.active')) + '</th>' +
      '<th>' + esc(t('common.actions')) + '</th>' +
      '</tr></thead><tbody>' +
      (rows || '<tr><td colspan="6"><div class="empty">' + esc(t('groups.none')) + '</div></td></tr>') +
      '</tbody></table></div></div>';
    var directory = await sb.from('profiles').select('id,display_name,email,role,country,skills,cert_level,is_active')
      .in('role', ['engineer', 'tech_manager']).order('display_name');
    if (!directory.error) {
      view.insertAdjacentHTML('beforeend', ('<section class="card"><h2>' + esc(t('company.longiEngineers')) + '</h2>') +
        (directory.data || []).map(function (u) {
          var teams = (state.groupMembers || []).filter(function (m) {
            return m.member_type === 'profile' && m.member_id === u.id;
          }).map(function (m) { return groupName(m.group_id); });
          var label = esc(u.display_name || u.email);
          return '<div class="sf-row"><span>' + (state.profile.role === 'admin' && state.v24 ?
            '<button class="btn-link" data-edit-longi-engineer="' + esc(u.id) + '">' + label + '</button>' : '<b>' + label + '</b>') + '<br>' +
            esc([u.country, u.skills].filter(Boolean).join(' · ')) + '</span><span>' +
            esc(teams.join(', ') || '—') + ' ' + certBadge(u.cert_level) + '</span></div>';
        }).join('') + ('<p><a href="#/planning">' + esc(t('ui.planning')) + '</a></p></section>'));
    }
    if (!view.isConnected) return;
    function refresh() {
      loadReferenceData().then(function () { if (view.isConnected) viewGroups(view); }).catch(apiError);
    }
    view.querySelectorAll('[data-edit-longi-engineer]').forEach(function (button) {
      button.onclick = function () {
        openLongiEngineerModal(directory.data.find(function (engineer) {
          return engineer.id === button.dataset.editLongiEngineer;
        }), refresh);
      };
    });
    document.getElementById('group-new').onclick = function () {
      openGroupModal(null, refresh);
    };
    view.querySelectorAll('[data-gedit]').forEach(function (b) {
      b.onclick = function () {
        var g = state.groups.filter(function (x) { return x.id === b.getAttribute('data-gedit'); })[0];
        openGroupModal(g, refresh);
      };
    });
    view.querySelectorAll('[data-gmem]').forEach(function (b) {
      b.onclick = function () {
        var g = state.groups.filter(function (x) { return x.id === b.getAttribute('data-gmem'); })[0];
        openGroupMembersModal(g, refresh);
      };
    });
    view.querySelectorAll('[data-gdel]').forEach(function (b) {
      b.onclick = async function () {
        var g = state.groups.filter(function (x) { return x.id === b.getAttribute('data-gdel'); })[0];
        if (!g || !window.confirm(t('groups.confirmDelete'))) return;
        var r = await sb.from('groups').delete().eq('id', g.id);
        if (r.error) { apiError(r.error); return; }
        toast(t('groups.deleted'), 'ok');
        refresh();
      };
    });
  }

  function openGroupModal(group, done) {
    group = group || {};
    /* v8 (#6): a group can be linked to projects (group_sites). */
    var linkedSites = {};
    (state.groupSites || []).forEach(function (gs) {
      if (group.id && gs.group_id === group.id) linkedSites[gs.site_id] = true;
    });
    var body =
      '<div class="field"><label>' + esc(t('groups.name')) + '<span class="req">*</span></label>' +
        '<input type="text" id="g-name" value="' + esc(group.name || '') + '"></div>' +
      '<div class="field"><label>' + esc(t('groups.description')) + '</label>' +
        '<textarea id="g-desc" style="height:52px">' + esc(group.description || '') + '</textarea></div>' +
      (state.v24 ? ('<div class="field"><label for="g-zone">' + esc(t('ui.coverage.zone')) + '</label><select id="g-zone">') +
        zoneOptions(group.zone_id, t('ui.no.zone.assigned')) + '</select></div>' : '') +
      (state.v44 ? '<div class="field"><label><input type="checkbox" id="g-coverage-only"' +
        (group.coverage_only ? ' checked' : '') + '> ' + esc(t('groups.coverageOnly')) + '</label></div>' : '') +
      (state.v8
        ? '<div class="field"><label>' + esc(t('groups.projects')) + '</label>' +
          '<div class="check-list">' +
          state.sites.map(function (s) {
            return '<label><input type="checkbox" class="g-site" value="' + s.id + '"' +
              (linkedSites[s.id] ? ' checked' : '') + '> ' + esc(s.code + ' — ' + s.name) + '</label>';
          }).join('') + '</div></div>'
        : '') +
      '<div class="field"><label><input type="checkbox" id="g-active"' +
        (group.is_active !== false ? ' checked' : '') + '> ' + esc(t('groups.active')) + '</label></div>';
    var close = openModal(group.id ? t('groups.edit') : t('groups.new'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    if (state.v44 && !group.id) {
      var zonePicker = document.getElementById('g-zone');
      var coverageOption = document.getElementById('g-coverage-only');
      zonePicker.onchange = function () {
        coverageOption.checked = state.zones.some(function (zone) {
          return zone.id === zonePicker.value && !zone.parent_id;
        });
      };
    }
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var row = {
          name: document.getElementById('g-name').value.trim(),
          description: document.getElementById('g-desc').value.trim() || null,
          is_active: document.getElementById('g-active').checked
        };
        if (state.v24) row.zone_id = document.getElementById('g-zone').value || null;
        if (state.v44) row.coverage_only = document.getElementById('g-coverage-only').checked;
        if (!row.name) { toast(t('new.fillRequired'), 'error'); btn.disabled = false; return; }
        var gid = group.id;
        if (gid) {
          var ru = await sb.from('groups').update(row).eq('id', gid);
          if (ru.error) throw ru.error;
        } else {
          var ri = await sb.from('groups').insert(row).select('id');
          if (ri.error) throw ri.error;
          gid = ri.data && ri.data[0] && ri.data[0].id;
        }
        /* v8 (#6): rewrite this group's project links. */
        if (state.v8 && gid) {
          var want = {};
          document.querySelectorAll('.g-site:checked').forEach(function (c) { want[c.value] = true; });
          await sb.from('group_sites').delete().eq('group_id', gid);
          var ids = Object.keys(want);
          if (ids.length) {
            var rl = await sb.from('group_sites').insert(
              ids.map(function (sid) { return { group_id: gid, site_id: sid }; }));
            if (rl.error) throw rl.error;
          }
        }
        toast(t('groups.saved'), 'ok');
        close(); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  async function openGroupMembersModal(group, done) {
    var pr = await sb.from('profiles').select('id,display_name,email,role')
      .eq('is_active', true).order('display_name');
    var profiles = pr.error ? [] : (pr.data || []).filter(function (u) { return u.role !== 'customer'; });
    profiles.forEach(function (u) { state.nameCache[u.id] = u.display_name || u.email; });
    function memberRow(m) {
      return '<div class="li" style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border)">' +
        '<div style="flex:1"><b>' + esc(groupMemberName(m)) + '</b>' +
        '<div class="muted" style="font-size:12px">' + esc(t(m.member_type === 'contact' && state.contacts.some(function (contact) {
          return contact.id === m.member_id && contact.subcontractor_id;
        }) ? 'company.subcontractors' : 'groups.type.' + m.member_type)) +
        (m.role ? ' · ' + esc(m.role) : '') + '</div></div>' +
        '<button class="btn btn-sm btn-danger" data-mdel="' + m.member_type + ':' + m.member_id + '">' +
        esc(t('groups.remove')) + '</button></div>';
    }
    var mems = state.groupMembers.filter(function (m) { return m.group_id === group.id; });
    var body =
      '<div id="gm-list">' +
      (mems.map(memberRow).join('') || '<div class="empty">' + esc(t('groups.noMembers')) + '</div>') + '</div>' +
      '<div class="form-row" style="margin-top:14px">' +
        '<div class="field"><label>' + esc(t('groups.memberType')) + '</label>' +
          '<select id="gm-type"><option value="profile">' + esc(t('groups.type.profile')) + '</option>' +
          '<option value="contact">' + esc(t('groups.type.contact')) + '</option>' +
          (state.v34 ? '<option value="subcontractor">' + esc(t('company.subcontractor')) + '</option>' : '') +
          '</select></div>' +
        '<div class="field"><label>' + esc(t('groups.member')) + '</label>' +
          '<div id="gm-member" class="check-list"></div></div>' +
      '</div>' +
      (state.v34 ? '<div class="field" id="gm-company-field" hidden><label for="gm-company">' +
        esc(t('company.subcontractor')) + '</label><select id="gm-company">' +
        selectOptions(Object.assign({ '': t('ui.select') }, Object.fromEntries(state.subcontractors.map(function (company) {
          return [company.id, company.company_name];
        }))), '') + '</select></div>' : '') +
      '<div class="field"><label>' + esc(t('groups.role')) + '</label>' +
        '<input type="text" id="gm-role" placeholder="' + esc(t('groups.rolePh')) + '"></div>';
    var close = openModal(t('groups.members') + ' — ' + group.name, body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="gm-add">' + esc(t('groups.addMembers')) + '</button>');
    function fillMembers() {
      var type = document.getElementById('gm-type').value;
      var sel = document.getElementById('gm-member');
      var company = document.getElementById('gm-company');
      if (company) company.parentElement.hidden = type !== 'subcontractor';
      var storedType = type === 'profile' ? 'profile' : 'contact';
      var taken = {};
      state.groupMembers.forEach(function (m) {
        if (m.group_id === group.id && m.member_type === storedType) taken[m.member_id] = true;
      });
      var opts = '';
      if (type === 'profile') {
        opts = profiles.filter(function (u) { return !taken[u.id]; }).map(function (u) {
          return '<label><input type="checkbox" value="' + u.id + '"> ' +
            esc((u.display_name || u.email) + ' (' + t('role.' + u.role) + ')') + '</label>';
        }).join('');
      } else {
        opts = state.contacts.filter(function (c) {
          return c.is_active !== false && !taken[c.id] &&
            (type === 'subcontractor' ? Boolean(company.value && c.subcontractor_id === company.value) : !c.subcontractor_id);
        }).map(function (c) {
          return '<label><input type="checkbox" value="' + c.id + '"> ' +
            esc(((c.first_name || '') + ' ' + (c.last_name || '')).trim() || c.email || c.id) + '</label>';
        }).join('');
      }
      sel.innerHTML = opts || '<div class="muted">' + esc(t('common.none')) + '</div>';
    }
    document.getElementById('gm-type').onchange = fillMembers;
    var companyPicker = document.getElementById('gm-company');
    if (companyPicker) companyPicker.onchange = fillMembers;
    fillMembers();
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('gm-add').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var selected = Array.from(document.querySelectorAll('#gm-member input:checked'));
        if (!selected.length) { toast(t('groups.pickMember'), 'error'); btn.disabled = false; return; }
        var type = document.getElementById('gm-type').value === 'profile' ? 'profile' : 'contact';
        var memberRole = document.getElementById('gm-role').value.trim() || null;
        var r = await sb.from('group_members').insert(selected.map(function (input) {
          return { group_id: group.id, member_type: type, member_id: input.value, role: memberRole };
        }));
        if (r.error) throw r.error;
        toast(t('groups.saved'), 'ok');
        close(); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
    document.getElementById('gm-list').querySelectorAll('[data-mdel]').forEach(function (b) {
      b.onclick = async function () {
        var parts = b.getAttribute('data-mdel').split(':');
        var r = await sb.from('group_members').delete()
          .eq('group_id', group.id).eq('member_type', parts[0]).eq('member_id', parts[1]);
        if (r.error) { apiError(r.error); return; }
        toast(t('groups.saved'), 'ok');
        close(); done();
      };
    });
  }

  /* v7.8: workflow management — states CRUD + transition matrix per
     template (C&I / Utility). DB rows drive ticketTransitions() at runtime. */
  /* v6.2 item 15: email notification admin — send log, templates,
     switches, test send. Gated on state.v62 (migration_v6_2). */
  /* ================= v8: settings (dictionaries + trackers) ============
   * #10/#17: Segment and Source dictionaries are maintained here and
   * stored as JSON in app_settings; forms read the merged registry from
   * logic.js, so defaults apply until something is saved here.
   * #21/#22 (governed): trackers are created/edited ONLY here, by
   * tracker.manage holders (admin + dispatcher since v8.1) — each
   * tracker binds a status workflow and the custom fields already
   * bind per tracker on the Fields page. */
  function renderMasterCatalogSettings(view) {
    var box = view.querySelector('#master-catalog-settings');
    if (!box) return;
    box.innerHTML = '<h2>Master workflow catalogs</h2>' +
      '<form><div class="field"><label for="master-import-kind">Catalog</label>' +
      masterSelect('master-import-kind', { products: 'Products', alarms: 'Alarms', options: 'Tests and solutions' }, 'products') +
      '<p class="hint" id="master-import-columns"></p></div>' +
      '<div class="field"><label for="master-import-file">Excel or CSV file</label>' +
      '<input id="master-import-file" type="file" accept=".xlsx,.xls,.csv" required></div>' +
      '<div class="form-actions"><button class="btn btn-primary" type="submit">Import</button></div>' +
      '<p role="status"></p></form>';
    var catalogs = {
      products: { table: 'master_products', keys: 'segment,category,code', columns: ['segment','category','family','code'] },
      alarms: { table: 'master_alarms', keys: 'family,code', columns: ['family','code','description'] },
      options: { table: 'master_field_options', keys: 'field,value', columns: ['field','value'] }
    };
    var select = box.querySelector('#master-import-kind');
    var hint = box.querySelector('#master-import-columns');
    select.onchange = function () {
      var catalog = catalogs[select.value];
      hint.textContent = catalog ? 'Column headers: ' + catalog.columns.join(', ') +
        (select.value === 'products' ? '. Segment values: ci, utility.' :
          select.value === 'options' ? '. Field values: tests_performed, solution.' : '.') : '';
    };
    select.onchange();
    box.querySelector('form').onsubmit = async function (event) {
      event.preventDefault();
      var status = box.querySelector('[role="status"]');
      var button = event.submitter;
      button.disabled = true;
      status.textContent = '';
      try {
        var catalog = catalogs[select.value];
        var file = box.querySelector('#master-import-file').files[0];
        if (!catalog || !file) throw new Error('Choose a catalog and file.');
        if (!window.XLSX) throw new Error('Excel import is unavailable. Reload the page.');
        var book = window.XLSX.read(await file.arrayBuffer());
        var records = window.XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { defval: '', raw: false });
        if (!records.length) throw new Error('The spreadsheet has no data rows.');
        var rowsByKey = new Map();
        records.forEach(function (record, index) {
          var row = Object.fromEntries(catalog.columns.map(function (column) { return [column, String(record[column] || '').trim()]; }));
          if (catalog.columns.some(function (column) { return column !== 'description' && !row[column]; })) {
            throw new Error('Missing catalog value on spreadsheet row ' + (index + 2) + '.');
          }
          var key = JSON.stringify(catalog.keys.split(',').map(function (column) { return row[column]; }));
          rowsByKey.set(key, row);
        });
        var result = await sb.from(catalog.table).upsert(Array.from(rowsByKey.values()), { onConflict: catalog.keys });
        if (result.error) throw result.error;
        status.textContent = 'Imported ' + rowsByKey.size + ' catalog entries.';
      } catch (error) {
        status.textContent = error.message || 'Import failed.';
      } finally { button.disabled = false; }
    };
  }

  async function viewSettings(view) {
    var wfKeys = state.v22 ? state.ticketWorkflows.map(function (row) { return row.key; }) : ['ci', 'utility'];
    (state.wfStates || []).forEach(function (s) {
      if (wfKeys.indexOf(s.workflow_key) === -1) wfKeys.push(s.workflow_key);
    });
    function wfOptions(sel) {
      return '<option value="">' + esc(t('common.none')) + '</option>' + wfKeys.map(function (k) {
        return '<option value="' + esc(k) + '"' + (sel === k ? ' selected' : '') + '>' + esc(state.v22 ? state.ticketWorkflows.find(function (row) { return row.key === k; })?.name || k : k) + '</option>';
      }).join('');
    }
    function dictRows(kind, items, withWorkflow) {
      return items.map(function (it, i) {
        return '<tr>' +
          '<td><input type="text" class="ds-key" data-k="' + kind + '" data-i="' + i + '" value="' + esc(it.key) + '"></td>' +
          '<td><input type="text" class="ds-en" data-k="' + kind + '" data-i="' + i + '" value="' + esc(it.name_en || '') + '"></td>' +
          '<td><input type="text" class="ds-zh" data-k="' + kind + '" data-i="' + i + '" value="' + esc(it.name_zh || '') + '"></td>' +
          (withWorkflow
            ? '<td><select class="ds-wf" data-k="' + kind + '" data-i="' + i + '">' + wfOptions(it.workflow_key || '') + '</select></td>'
            : '') +
          '<td><button class="btn btn-sm btn-danger" data-dsdel="' + kind + ':' + i + '">' + esc(t('common.delete')) + '</button></td></tr>';
      }).join('');
    }
    var canTrackers = L.can('tracker.manage', state.profile.role);
    var trackerRows = (state.trackers || []).map(function (tr, i) {
      return '<tr>' +
        '<td><input type="text" class="tk-key" data-i="' + i + '" value="' + esc(tr.key) + '"></td>' +
        '<td><input type="text" class="tk-en" data-i="' + i + '" value="' + esc(tr.name_en || '') + '"></td>' +
        '<td><input type="text" class="tk-zh" data-i="' + i + '" value="' + esc(tr.name_zh || '') + '"></td>' +
        '<td><input type="text" class="tk-prefix" data-i="' + i + '" value="' + esc(tr.prefix || '') + '" style="width:64px"></td>' +
        '<td><input type="color" class="tk-color" data-i="' + i + '" value="' + esc(tr.color || '#4f8ef7') + '"></td>' +
        '<td><select class="tk-wf" data-i="' + i + '">' + wfOptions(tr.workflow_key || '') + '</select></td>' +
        '<td><button class="btn btn-sm btn-danger" data-tkdel="' + i + '">' + esc(t('common.delete')) + '</button></td></tr>';
    }).join('');
    view.innerHTML =
      '<div class="page-head"><h1>' + esc(t('settings.title')) + '</h1></div>' +
      (masterEnabled() && state.profile.role === 'admin' ? '<section class="card" id="master-catalog-settings"></section>' : '') +
      '<div class="card"><h2 class="section-title">' + esc(t('settings.dictTitle')) + '</h2>' +
      '<p class="muted">' + esc(t('settings.dictSub')) + '</p>' +
      '<h3>' + esc(t('sites.segment')) + '</h3>' +
      ('<table class="tbl"><thead><tr><th>' + esc(t('ui.key')) + '</th><th>EN</th><th>中文</th><th>') + esc(t('settings.workflow')) + '</th><th></th></tr></thead>' +
      '<tbody id="ds-segments">' + dictRows('segments', state.segments, true) + '</tbody></table>' +
      '<button class="btn btn-sm" id="ds-seg-add">+ ' + esc(t('settings.addRow')) + '</button>' +
      '<h3 style="margin-top:18px">' + esc(t('settings.sources')) + '</h3>' +
      ('<table class="tbl"><thead><tr><th>' + esc(t('ui.key')) + '</th><th>EN</th><th>中文</th><th></th></tr></thead>') +
      '<tbody id="ds-sources">' + dictRows('sources', state.sources, false) + '</tbody></table>' +
      '<button class="btn btn-sm" id="ds-src-add">+ ' + esc(t('settings.addRow')) + '</button>' +
      '<div class="form-actions"><button class="btn btn-primary" id="ds-save">' + esc(t('common.save')) + '</button></div></div>' +
      (canTrackers
        ? '<div class="card"><h2 class="section-title">' + esc(t('settings.trackers')) + '</h2>' +
          '<p class="muted">' + esc(t('settings.trackersSub')) + '</p>' +
          ('<table class="tbl"><thead><tr><th>' + esc(t('ui.key')) + '</th><th>EN</th><th>中文</th><th>') + esc(t('settings.prefix')) + '</th>' +
          '<th>' + esc(t('settings.color')) + '</th><th>' + esc(t('settings.workflow')) + '</th><th></th></tr></thead>' +
          '<tbody id="tk-body">' + trackerRows + '</tbody></table>' +
          '<button class="btn btn-sm" id="tk-add">+ ' + esc(t('settings.addRow')) + '</button>' +
          '<div class="form-actions"><button class="btn btn-primary" id="tk-save">' + esc(t('common.save')) + '</button></div></div>'
        : '');
    renderMasterCatalogSettings(view);
    function collectDict(kind, withWorkflow) {
      var out = [];
      view.querySelectorAll('.ds-key[data-k="' + kind + '"]').forEach(function (inp) {
        var i = inp.getAttribute('data-i');
        var key = inp.value.trim();
        if (!key) return;
        var item = {
          key: key,
          name_en: view.querySelector('.ds-en[data-k="' + kind + '"][data-i="' + i + '"]').value.trim(),
          name_zh: view.querySelector('.ds-zh[data-k="' + kind + '"][data-i="' + i + '"]').value.trim()
        };
        if (withWorkflow) {
          item.workflow_key = view.querySelector('.ds-wf[data-k="' + kind + '"][data-i="' + i + '"]').value || '';
        }
        out.push(item);
      });
      return out;
    }
    async function saveSettingsKey(key, value) {
      var r = await sb.from('app_settings').upsert({ key: key, value: value }, { onConflict: 'key' });
      if (r.error) throw r.error;
      state.appSettings[key] = value;
    }
    view.querySelectorAll('[data-dsdel]').forEach(function (b) {
      b.onclick = function () {
        var row = b.closest('tr'); if (row) row.remove();
      };
    });
    function addDictRow(kind, withWorkflow) {
      var tb = document.getElementById(kind === 'segments' ? 'ds-segments' : 'ds-sources');
      var i = 'n' + Date.now();
      var tr = document.createElement('tr');
      tr.innerHTML =
        '<td><input type="text" class="ds-key" data-k="' + kind + '" data-i="' + i + '" value=""></td>' +
        '<td><input type="text" class="ds-en" data-k="' + kind + '" data-i="' + i + '" value=""></td>' +
        '<td><input type="text" class="ds-zh" data-k="' + kind + '" data-i="' + i + '" value=""></td>' +
        (withWorkflow ? '<td><select class="ds-wf" data-k="' + kind + '" data-i="' + i + '">' + wfOptions('') + '</select></td>' : '') +
        '<td><button class="btn btn-sm btn-danger" onclick="this.closest(\'tr\').remove()">' + esc(t('common.delete')) + '</button></td>';
      tb.appendChild(tr);
    }
    document.getElementById('ds-seg-add').onclick = function () { addDictRow('segments', true); };
    document.getElementById('ds-src-add').onclick = function () { addDictRow('sources', false); };
    document.getElementById('ds-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        await saveSettingsKey('dict_segments', collectDict('segments', true));
        await saveSettingsKey('dict_sources', collectDict('sources', false));
        await loadReferenceData();
        toast(t('common.saved'), 'ok'); render();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
    if (canTrackers) {
      view.querySelectorAll('[data-tkdel]').forEach(function (b) {
        b.onclick = function () { var row = b.closest('tr'); if (row) row.remove(); };
      });
      document.getElementById('tk-add').onclick = function () {
        var tb = document.getElementById('tk-body');
        var i = 'n' + Date.now();
        var tr = document.createElement('tr');
        tr.innerHTML =
          '<td><input type="text" class="tk-key" data-i="' + i + '" value=""></td>' +
          '<td><input type="text" class="tk-en" data-i="' + i + '" value=""></td>' +
          '<td><input type="text" class="tk-zh" data-i="' + i + '" value=""></td>' +
          '<td><input type="text" class="tk-prefix" data-i="' + i + '" value="" style="width:64px"></td>' +
          '<td><input type="color" class="tk-color" data-i="' + i + '" value="#4f8ef7"></td>' +
          '<td><select class="tk-wf" data-i="' + i + '">' + wfOptions('') + '</select></td>' +
          '<td><button class="btn btn-sm btn-danger" onclick="this.closest(\'tr\').remove()">' + esc(t('common.delete')) + '</button></td>';
        tb.appendChild(tr);
      };
      document.getElementById('tk-save').onclick = async function () {
        var btn = this; btn.disabled = true;
        try {
          var out = [];
          view.querySelectorAll('.tk-key').forEach(function (inp) {
            var i = inp.getAttribute('data-i');
            var key = inp.value.trim();
            if (!key) return;
            var previous = trackerByKey(key);
            var workflow = view.querySelector('.tk-wf[data-i="' + i + '"]').value || '';
            out.push({
              key: key,
              state_keys: previous && previous.workflow_key === workflow ? previous.state_keys : undefined,
              transition_edges: previous && previous.workflow_key === workflow ? previous.transition_edges : undefined,
              field_rules: previous && previous.workflow_key === workflow ? previous.field_rules : undefined,
              name_en: view.querySelector('.tk-en[data-i="' + i + '"]').value.trim(),
              name_zh: view.querySelector('.tk-zh[data-i="' + i + '"]').value.trim(),
              prefix: view.querySelector('.tk-prefix[data-i="' + i + '"]').value.trim().toUpperCase(),
              color: view.querySelector('.tk-color[data-i="' + i + '"]').value,
              workflow_key: view.querySelector('.tk-wf[data-i="' + i + '"]').value || '',
              is_active: true
            });
          });
          /* Deactivated = trackers that existed before but were removed
             from the table: mark them inactive so the registry merge
             drops them (their tickets keep the stored key). */
          (state.trackers || []).forEach(function (tr) {
            if (!out.some(function (o) { return o.key === tr.key; })) {
              out.push(Object.assign({}, tr, { is_active: false }));
            }
          });
          await saveSettingsKey('trackers', out);
          await loadReferenceData();
          toast(t('common.saved'), 'ok'); render();
        } catch (e) { apiError(e); btn.disabled = false; }
      };
    }
  }

  async function viewEmail(view) {
    if (!state.v62) {
      view.innerHTML = '<div class="page"><div class="inline-err">' +
        esc(t('common.migrationRequired').replace('{v}', 'v6.2')) + '</div></div>';
      return;
    }
    var logRes = await sb.from('email_log').select('*')
      .order('sent_at', { ascending: false }).limit(150);
    var tplRes = await sb.from('email_templates').select('*').order('key').order('lang');
    var logs = logRes.data || [];
    var tpls = tplRes.data || [];
    var sent = logs.filter(function (l) { return l.status === 'sent'; }).length;
    var failed = logs.filter(function (l) { return l.status === 'failed'; }).length;

    var logRows = logs.map(function (l) {
      return '<tr><td class="muted">' + esc(fmtDate(l.sent_at)) + '</td>' +
        '<td>' + esc(l.event_key ? t('email.event.' + l.event_key) : '—') + '</td>' +
        '<td>' + esc(l.recipient) + '</td>' +
        '<td>' + esc(l.subject || '') + '</td>' +
        '<td>' + (l.status === 'sent' ? badge('sla-ok', t('email.statusSent'))
                                       : badge('sla-breached', t('email.statusFailed'))) + '</td>' +
        '<td class="muted">' + esc(l.error || '') + '</td></tr>';
    }).join('');
    if (!logRows) logRows = '<tr><td colspan="6" class="muted">' + esc(t('email.logEmpty')) + '</td></tr>';

    var tplRows = L.EMAIL_EVENTS.map(function (k) {
      return tpls.filter(function (x) { return x.key === k; }).map(function (x) {
        return '<tr><td><b>' + esc(t('email.event.' + k)) + '</b><br>' +
          '<span class="muted">' + esc(x.key) + ' · ' + esc(x.lang.toUpperCase()) + '</span></td>' +
          '<td>' + esc(x.subject) + '</td>' +
          '<td>' + (x.is_active ? badge('sla-ok', t('email.active')) : badge('status-closed', t('email.inactive'))) + '</td>' +
          '<td><button class="btn btn-sm" data-tpl="' + x.id + '">' + esc(t('common.edit')) + '</button></td></tr>';
      }).join('');
    }).join('');

    view.innerHTML =
      '<div class="page-head"><h1>' + esc(t('email.title')) + '</h1></div>' +
      '<div class="card"><h3>' + esc(t('email.settings')) + '</h3>' +
        '<label class="checkbox"><input type="checkbox" id="em-enabled"' +
          (state.appSettings.email_enabled !== 'false' ? ' checked' : '') + '> ' +
          esc(t('email.masterSwitch')) + '</label>' +
        '<label class="checkbox"><input type="checkbox" id="em-cust"' +
          (state.appSettings.customer_email_notifications === 'true' ? ' checked' : '') + '> ' +
          esc(t('email.customerSwitch')) + '</label>' +
        '<div class="form-actions">' +
          '<button class="btn btn-primary btn-sm" id="em-test">' + esc(t('email.testSend')) + '</button>' +
          '<button class="btn btn-sm" id="em-sync-inbox">' + esc(t('email.syncInbox')) + '</button>' +
          '<span class="muted" style="margin-left:8px">' + esc(t('email.testSendHint')) + '</span>' +
        '</div>' +
        '<div class="muted" style="margin-top:6px">' +
          esc(t('email.recent')) + ': ' + sent + ' ' + esc(t('email.statusSent')) + ' / ' +
          failed + ' ' + esc(t('email.statusFailed')) + '</div>' +
      '</div>' +
      '<div class="hint" id="em-sync-result" role="status" hidden></div>' +
      '<div class="card"><h3>' + esc(t('email.templates')) + '</h3>' +
        '<div class="muted" style="margin-bottom:8px">' + esc(t('email.varsHint')) + '</div>' +
        '<table class="tbl"><thead><tr><th>' + esc(t('email.colEvent')) + '</th><th>' +
          esc(t('email.colSubject')) + '</th><th></th><th></th></tr></thead>' +
          '<tbody>' + tplRows + '</tbody></table></div>' +
      '<div class="card"><h3>' + esc(t('email.log')) + '</h3>' +
        '<table class="tbl"><thead><tr><th>' + esc(t('email.colTime')) + '</th><th>' +
          esc(t('email.colEvent')) + '</th><th>' + esc(t('email.colRecipient')) + '</th><th>' +
          esc(t('email.colSubject')) + '</th><th>' + esc(t('email.colStatus')) + '</th><th>' +
          esc(t('email.colError')) + '</th></tr></thead>' +
          '<tbody>' + logRows + '</tbody></table></div>';

    async function saveSetting(key, value) {
      var r = await sb.from('app_settings').upsert({ key: key, value: value }, { onConflict: 'key' });
      if (r.error) { apiError(r.error); return; }
      state.appSettings[key] = value;
      toast(t('common.saved'), 'ok');
    }
    document.getElementById('em-enabled').onchange = function () {
      saveSetting('email_enabled', this.checked ? 'true' : 'false');
    };
    document.getElementById('em-cust').onchange = function () {
      saveSetting('customer_email_notifications', this.checked ? 'true' : 'false');
    };
    document.getElementById('em-sync-inbox').onclick = async function () {
      var button = this;
      var output = document.getElementById('em-sync-result');
      output.hidden = false;
      output.textContent = t('common.loading');
      button.disabled = true;
      try {
        var result = await sb.functions.invoke('receive-email', { body: {} });
        if (result.error || !result.data?.ok) {
          var detail = result.data;
          try { if (result.error?.context) detail = await result.error.context.json(); } catch (e) {}
          throw new Error([detail?.error || result.error?.message || t('common.error'), detail?.stage].filter(Boolean).join(' · '));
        }
        output.textContent = t('email.syncResult', result.data);
      } catch (error) {
        output.textContent = error.message || t('common.error');
      } finally { button.disabled = false; }
    };
    document.getElementById('em-test').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var res = await sb.functions.invoke('send-email', {
          body: {
            to: state.profile.email,
            subject: t('email.testSubject'),
            html: '<p>' + esc(t('email.testBody')) + '</p>',
            event_key: 'test'
          }
        });
        if (res.error) throw res.error;
        toast(t('email.testSent'), 'ok');
        setTimeout(function () { viewEmail(view); }, 600);
      } catch (e) {
        toast(t('email.testFailed') + ': ' + (e.message || e), 'error');
        btn.disabled = false;
      }
    };
    view.querySelectorAll('[data-tpl]').forEach(function (btn) {
      btn.onclick = function () {
        var tpl = tpls.filter(function (x) { return x.id === btn.getAttribute('data-tpl'); })[0];
        if (!tpl) return;
        var close = openModal(t('email.editTemplate') + ' — ' + tpl.key + ' (' + tpl.lang.toUpperCase() + ')',
          '<div class="field"><label>' + esc(t('email.colSubject')) + '</label>' +
          '<input type="text" id="tpl-subject" value="' + esc(tpl.subject) + '"></div>' +
          '<div class="field"><label>' + esc(t('email.bodyHtml')) + '</label>' +
          '<textarea id="tpl-body" rows="12" style="width:100%">' + esc(tpl.body_html) + '</textarea></div>' +
          '<label class="checkbox"><input type="checkbox" id="tpl-active"' +
            (tpl.is_active ? ' checked' : '') + '> ' + esc(t('email.active')) + '</label>',
          '<button class="btn btn-primary" id="tpl-save">' + esc(t('common.save')) + '</button>');
        document.getElementById('tpl-save').onclick = async function () {
          var r = await sb.from('email_templates').upsert({
            key: tpl.key, lang: tpl.lang,
            subject: document.getElementById('tpl-subject').value,
            body_html: document.getElementById('tpl-body').value,
            is_active: document.getElementById('tpl-active').checked
          }, { onConflict: 'key,lang' });
          if (r.error) { apiError(r.error); return; }
          toast(t('common.saved'), 'ok');
          close();
          viewEmail(view);
        };
      };
    });
  }

  /* v6.2 item 15: personal notification preferences — every logged-in
     user toggles each event for themselves (absent row = enabled). */
  async function openMyNotificationsModal(target) {
    var userId = typeof target === 'string' ? target : state.profile.id;
    if (!state.v62) { toast(t('nav.myNotifications') + ': ' +
      t('common.migrationRequired').replace('{v}', 'v6.2'), 'error'); return; }
    var mine = {};
    try {
      var r = await sb.from('notification_preferences').select('*')
        .eq('user_id', userId);
      if (!r.error) (r.data || []).forEach(function (x) { mine[x.event_key] = !!x.enabled; });
    } catch (e) { /* defaults apply */ }
    var body = '<div class="muted" style="margin-bottom:8px">' + esc(t('email.prefsHint')) + '</div>' +
      L.EMAIL_EVENTS.map(function (k) {
        var on = mine[k] !== false;
        return '<label class="checkbox"><input type="checkbox" data-ev="' + k + '"' +
          (on ? ' checked' : '') + '> ' + esc(t('email.event.' + k)) + '</label>';
      }).join('');
    var close = openModal(t('nav.myNotifications'), body,
      '<button class="btn btn-primary" id="np-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('np-save').onclick = async function () {
      var rows = [];
      document.querySelectorAll('[data-ev]').forEach(function (cb) {
        rows.push({ user_id: userId, event_key: cb.getAttribute('data-ev'),
                    enabled: cb.checked,
                    updated_at: new Date().toISOString() });
      });
      var r = await sb.from('notification_preferences')
        .upsert(rows, { onConflict: 'user_id,event_key' });
      if (r.error) { apiError(r.error); return; }
      toast(t('common.saved'), 'ok');
      close();
    };
  }

  function workflowOptions(selected, first) {
    var options = first ? { '': first } : {};
    (state.ticketWorkflows || []).forEach(function (workflow) { options[workflow.key] = workflow.name; });
    return selectOptions(options, selected);
  }

  function openWorkflowCreate(view) {
    var close = openModal(t('ui.new.workflow'),
      ('<div class="field"><label for="wf-new-name">' + esc(t('ui.workflow.name')) + '</label><input id="wf-new-name"></div>') +
      ('<div class="field"><label for="wf-new-template">' + esc(t('ui.start.from')) + '</label><select id="wf-new-template">') +
      workflowOptions('', t('ui.blank.workflow')) + '</select></div>',
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var name = document.getElementById('wf-new-name').value.trim();
      if (!name) { toast(t('new.fillRequired'), 'error'); return; }
      this.disabled = true;
      var key = 'wf_' + crypto.randomUUID().replace(/-/g, '');
      try {
        var result = await sb.rpc('create_ticket_workflow', {
          p_key: key, p_name: name, p_template: document.getElementById('wf-new-template').value || null
        });
        if (result.error) throw result.error;
        viewWorkflow._wf = key;
        await loadReferenceData();
        close();
        viewWorkflow(view);
      } catch (error) { apiError(error); this.disabled = false; }
    };
  }

  function openWorkflowTracker(view, tracker, currentWorkflow) {
    var existing = tracker || {};
    var selectedWorkflow = existing.workflow_key || currentWorkflow;
    var close = openModal(tracker ? t('ui.edit.tracker.workflow') : t('ui.new.tracker'),
      ('<div class="form-row"><div class="field"><label for="wf-tracker-name">' + esc(t('ui.tracker.name')) + '</label>') +
        '<input id="wf-tracker-name" value="' + esc(existing.name_en || '') + '"></div>' +
      ('<div class="field"><label for="wf-tracker-prefix">' + esc(t('ui.ticket.prefix')) + '</label>') +
        '<input id="wf-tracker-prefix" value="' + esc(existing.prefix || '') + '"></div></div>' +
      ('<div class="field"><label for="wf-tracker-workflow">' + esc(t('ui.workflow')) + '</label><select id="wf-tracker-workflow">') +
        workflowOptions(selectedWorkflow) + '</select></div>' +
      ('<fieldset class="check-list"><legend>' + esc(t('ui.states.available.in.this.tracker')) + '</legend>') +
      '<div id="wf-tracker-states"></div></fieldset>' +
      (state.v23 ? '<div id="wf-tracker-rules"></div>' : ''),
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    var workflowSelect = document.getElementById('wf-tracker-workflow');
    var choices = document.getElementById('wf-tracker-states');
    var rulesPanel = document.getElementById('wf-tracker-rules');
    var configuration = { field_rules: {}, transition_edges: null };
    function resetTrackerRules() {
      if (!rulesPanel) return;
      var sameWorkflow = workflowSelect.value === existing.workflow_key;
      configuration.field_rules = sameWorkflow ? structuredClone(existing.field_rules || {}) : {};
      configuration.transition_edges = sameWorkflow && Array.isArray(existing.transition_edges)
        ? structuredClone(existing.transition_edges) : null;
      rulesPanel.innerHTML =
        ('<fieldset class="tracker-rule-group"><legend>' + esc(t('ui.tracker.transitions')) + '</legend>') +
        '<label><input id="wf-tracker-inherit" type="checkbox"' +
          (configuration.transition_edges === null ? ' checked' : '') + ('> ' + esc(t('ui.use.workflow.transitions')) + '</label>') +
        '<div id="wf-tracker-edges" style="overflow-x:auto"></div></fieldset>' +
        ('<fieldset class="tracker-rule-group"><legend>' + esc(t('ui.custom.fields.by.state')) + '</legend>') +
        ('<div class="field"><label for="wf-field-state">' + esc(t('ui.state')) + '</label><select id="wf-field-state"></select></div>') +
        '<div id="wf-field-rules"></div></fieldset>';
      var inherit = document.getElementById('wf-tracker-inherit');
      function drawEdges() {
        var matrix = document.getElementById('wf-tracker-edges');
        matrix.hidden = inherit.checked;
        var states = selectedTrackerStates();
        var edges = L.buildTransitions(configuration.transition_edges || []);
        matrix.innerHTML = ('<table class="tbl"><thead><tr><th>' + esc(t('ui.from.to')) + '</th>') +
          states.map(function (row) { return '<th>' + esc(wfStateName(row)) + '</th>'; }).join('') +
          '</tr></thead><tbody>' + states.map(function (from) {
            return '<tr><th>' + esc(wfStateName(from)) + '</th>' + states.map(function (to) {
              if (from.key === to.key) return '<td>—</td>';
              return '<td><input type="checkbox" aria-label="' + esc(wfStateName(from) + ' → ' + wfStateName(to)) +
                '" data-tracker-edge-from="' + esc(from.key) + '" data-tracker-edge-to="' + esc(to.key) + '"' +
                ((edges[from.key] || []).includes(to.key) ? ' checked' : '') + '></td>';
            }).join('') + '</tr>';
          }).join('') + '</tbody></table>';
      }
      inherit.onchange = function () {
        if (inherit.checked) configuration.transition_edges = null;
        else {
          var source = wfTransitions(workflowSelect.value);
          configuration.transition_edges = Object.keys(source).flatMap(function (from) {
            return source[from].map(function (to) { return { from_key: from, to_key: to }; });
          });
        }
        drawEdges();
      };
      rulesPanel.querySelector('#wf-tracker-edges').onchange = function (event) {
        var from = event.target.dataset.trackerEdgeFrom;
        var to = event.target.dataset.trackerEdgeTo;
        if (!from || !to) return;
        configuration.transition_edges = (configuration.transition_edges || []).filter(function (edge) {
          return edge.from_key !== from || edge.to_key !== to;
        });
        if (event.target.checked) configuration.transition_edges.push({ from_key: from, to_key: to });
      };
      var stateSelect = document.getElementById('wf-field-state');
      function drawFieldRules() {
        var modes = { '': 'Default', required: 'Required', editable: 'Editable', readonly: 'Read-only', hidden: 'Hidden' };
        var current = configuration.field_rules[stateSelect.value] || {};
        var container = document.getElementById('wf-field-rules');
        container.innerHTML = state.customFields.map(function (field) {
          return '<div class="field"><label>' + esc(customFieldLabel(field)) +
            '<select data-tracker-field="' + esc(field.key) + '">' +
            selectOptions(field.type === 'signature' ? { '': 'Default', readonly: 'Read-only', hidden: 'Hidden' } : modes,
              (Object.hasOwn(current, field.key) ? current[field.key] : '')) + '</select></label></div>';
        }).join('') || ('<p class="muted">' + esc(t('ui.create.a.custom.field.on.the.fields.page.first')) + '</p>');
        container.onchange = function (event) {
          var key = event.target.dataset.trackerField;
          if (!key) return;
          var row = configuration.field_rules[stateSelect.value] || {};
          if (event.target.value) row[key] = event.target.value;
          else delete row[key];
          configuration.field_rules[stateSelect.value] = row;
        };
      }
      function drawSelectedStates() {
        var selected = stateSelect.value;
        stateSelect.innerHTML = selectOptions(Object.fromEntries(selectedTrackerStates().map(function (row) {
          return [row.key, wfStateName(row)];
        })), selected);
        drawEdges();
        drawFieldRules();
      }
      stateSelect.onchange = drawFieldRules;
      choices.onchange = drawSelectedStates;
      drawSelectedStates();
    }
    function selectedTrackerStates() {
      var selected = new Set(Array.from(choices.querySelectorAll('input:checked'), function (input) { return input.value; }));
      return wfStateList(workflowSelect.value).filter(function (row) { return selected.has(row.key); });
    }
    function showStates() {
      var included = workflowSelect.value === existing.workflow_key ? existing.state_keys : null;
      choices.innerHTML = wfStateList(workflowSelect.value).map(function (stateRow) {
        return '<label><input type="checkbox" value="' + esc(stateRow.key) + '"' +
          (stateRow.key === 'open' || !included || included.includes(stateRow.key) ? ' checked' : '') +
          (stateRow.key === 'open' ? ' disabled' : '') + '> ' + esc(wfStateName(stateRow)) + '</label>';
      }).join('');
      resetTrackerRules();
    }
    workflowSelect.onchange = showStates;
    showStates();
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var name = document.getElementById('wf-tracker-name').value.trim();
      if (!name) { toast(t('new.fillRequired'), 'error'); return; }
      this.disabled = true;
      var generatedPrefix = name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4) || 'TRK';
      var key = existing.key || 'tr_' + crypto.randomUUID().replace(/-/g, '');
      var row = Object.assign({ color: '#4f8ef7', is_active: true }, existing, {
        key: key, name_en: name, name_zh: existing.name_zh || name,
        prefix: document.getElementById('wf-tracker-prefix').value.trim().toUpperCase() || generatedPrefix,
        workflow_key: workflowSelect.value,
        state_keys: Array.from(choices.querySelectorAll('input:checked'), function (input) { return input.value; })
      });
      if (rulesPanel) {
        row.transition_edges = configuration.transition_edges && configuration.transition_edges.filter(function (edge) {
          return row.state_keys.includes(edge.from_key) && row.state_keys.includes(edge.to_key);
        });
        row.field_rules = configuration.field_rules;
      }
      try {
        var result = await sb.rpc('save_workflow_tracker', { p_tracker: row });
        if (result.error) throw result.error;
        await loadReferenceData();
        close();
        viewWorkflow(view);
      } catch (error) { apiError(error); this.disabled = false; }
    };
  }

  async function viewWorkflow(view) {
    if (!state.v7) {
      view.innerHTML = ('<div class="page"><div class="inline-err">' + esc(t('ui.migration.v7.required')) + '</div></div>');
      return;
    }
    var workflows = state.v22 ? state.ticketWorkflows : Object.keys(L.WORKFLOW_TEMPLATES).map(function (key) {
      return { key: key, name: t('workflow.template.' + key) };
    });
    var wfKey = viewWorkflow._wf || 'ci';
    if (!workflows.some(function (workflow) { return workflow.key === wfKey; })) wfKey = 'ci';
    var states = wfStateList(wfKey);
    var map = wfTransitions(wfKey);
    var matHtml = states.map(function (fs) {
      return '<tr><td><b>' + esc(wfStateName(fs)) + '</b><div class="muted" style="font-size:11px">' +
        esc(fs.key) + '</div></td>' + states.map(function (ts) {
        if (fs.key === ts.key) return '<td class="muted" style="text-align:center">—</td>';
        var on = map[fs.key] && map[fs.key].indexOf(ts.key) !== -1;
        return '<td style="text-align:center"><input type="checkbox" class="wf-edge" data-from="' +
          esc(fs.key) + '" data-to="' + esc(ts.key) + '"' + (on ? ' checked' : '') + '></td>';
      }).join('') + '</tr>';
    }).join('');
    view.innerHTML =
      '<div class="page-head projects-header"><h1>' + esc(t('workflow.title')) + '</h1>' +
        (state.v22 ? ('<div class="projects-header__actions"><button class="btn" id="wf-new">' + esc(t('ui.new.workflow.239')) + '</button>') +
          ('<button class="btn btn-primary" id="wf-tracker-new">' + esc(t('ui.new.tracker.240')) + '</button></div>') : '') + '</div>' +
      ('<div class="field"><label for="wf-select">' + esc(t('ui.workflow')) + '</label><select id="wf-select">') +
        selectOptions(Object.fromEntries(workflows.map(function (workflow) { return [workflow.key, workflow.name]; })), wfKey) +
      '</select></div>' +
      (state.v22 ? ('<div class="card"><h2>' + esc(t('ui.trackers')) + '</h2><div class="workflow-trackers">') +
        state.trackers.map(function (tracker) {
          var binding = workflows.find(function (workflow) { return workflow.key === tracker.workflow_key; });
          return '<button class="btn btn-sm" data-wf-tracker="' + esc(tracker.key) + '">' +
            esc(trackerName(tracker.key)) + '<span class="muted">' + esc(binding ? binding.name : t('ui.project.default')) +
            '</span></button>';
        }).join('') + '</div></div>' : '') +
      '<div class="card"><div class="page-head"><h2>' + esc(t('workflow.states')) + '</h2>' +
        '<button class="btn btn-primary btn-sm" id="wf-state-new">+ ' + esc(t('workflow.newState')) + '</button></div>' +
      '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
        '<th>' + esc(t('workflow.key')) + '</th><th>' + esc(t('workflow.labelEn')) + '</th>' +
        '<th>' + esc(t('workflow.labelZh')) + '</th><th>' + esc(t('workflow.isTerminal')) + '</th>' +
        '<th>' + esc(t('workflow.color')) + '</th><th>' + esc(t('common.actions')) + '</th>' +
      '</tr></thead><tbody>' + states.map(function (s, index) {
        return '<tr data-wf-state="' + esc(s.key) + '"><td>' +
          (state.v22 ? '<span class="wf-drag" draggable="true" data-wf-drag="' + esc(s.key) + ('" title="' + esc(t('ui.drag.to.reorder')) + '">⠿</span> ') : '') +
          '<b>' + esc(s.key) + '</b></td><td>' + esc(s.name_en || '—') + '</td>' +
          '<td>' + esc(s.name_zh || '—') + '</td>' +
          '<td>' + (s.kind === 'end' ? '✓' : '—') + '</td>' +
          '<td><input type="color" disabled value="' + esc(s.color_bg || '#f1f5f9') + ('" aria-label="' + esc(t('ui.state.color')) + '"></td>') +
          '<td><div class="workflow-trackers">' + (state.v22
            ? '<button class="btn btn-sm" data-wf-up="' + index + '" aria-label="Move ' + esc(s.name_en) + ' up"' +
              (index === 0 ? ' disabled' : '') + '>↑</button>' +
              '<button class="btn btn-sm" data-wf-down="' + index + '" aria-label="Move ' + esc(s.name_en) + ' down"' +
              (index === states.length - 1 ? ' disabled' : '') + '>↓</button>'
            : '') +
          '<button class="btn btn-sm" data-wfedit="' + esc(s.key) + '">' + esc(t('common.edit')) + '</button>' +
          (s.key !== 'open' ? '<button class="btn btn-sm btn-danger" data-wfdel="' + esc(s.key) + '">' +
            esc(t('common.delete')) + '</button>' : '') + '</div></td></tr>';
      }).join('') + '</tbody></table></div></div>' +
      '<div class="card"><h2>' + esc(t('workflow.matrix')) + '</h2>' +
      '<div style="overflow-x:auto"><table class="tbl"><thead><tr><th>' + esc(t('workflow.fromTo')) + '</th>' +
        states.map(function (s) { return '<th style="text-align:center">' + esc(s.key) + '</th>'; }).join('') +
      '</tr></thead><tbody>' + matHtml + '</tbody></table></div>' +
      '<div style="margin-top:10px"><button class="btn btn-primary" id="wf-save">' +
        esc(t('workflow.saveMatrix')) + '</button></div></div>';
    document.getElementById('wf-select').onchange = function () { viewWorkflow._wf = this.value; viewWorkflow(view); };
    if (state.v22) {
      document.getElementById('wf-new').onclick = function () { openWorkflowCreate(view); };
      document.getElementById('wf-tracker-new').onclick = function () { openWorkflowTracker(view, null, wfKey); };
      view.querySelectorAll('[data-wf-tracker]').forEach(function (button) {
        button.onclick = function () { openWorkflowTracker(view, trackerByKey(button.dataset.wfTracker), wfKey); };
      });
      var reordering = false;
      async function moveState(from, to) {
        if (from === to || reordering || from < 0 || to < 0 || to >= states.length) return;
        reordering = true;
        var keys = states.map(function (item) { return item.key; });
        keys.splice(to, 0, keys.splice(from, 1)[0]);
        try {
          var result = await sb.rpc('save_ticket_workflow_order', { p_workflow: wfKey, p_states: keys });
          if (result.error) throw result.error;
          await loadReferenceData();
          if (view.isConnected) viewWorkflow(view);
        } catch (error) { apiError(error); }
        reordering = false;
      }
      view.querySelectorAll('[data-wf-up], [data-wf-down]').forEach(function (button) {
        button.onclick = function () {
          var up = button.hasAttribute('data-wf-up');
          var index = Number(up ? button.dataset.wfUp : button.dataset.wfDown);
          moveState(index, index + (up ? -1 : 1));
        };
      });
      view.querySelectorAll('[data-wf-drag]').forEach(function (handle) {
        handle.ondragstart = function (event) {
          event.dataTransfer.setData('text/plain', handle.dataset.wfDrag);
          event.dataTransfer.effectAllowed = 'move';
        };
      });
      view.querySelectorAll('[data-wf-state]').forEach(function (row, index) {
        row.ondragover = function (event) { event.preventDefault(); };
        row.ondrop = function (event) {
          event.preventDefault();
          var from = states.findIndex(function (item) { return item.key === event.dataTransfer.getData('text/plain'); });
          if (from < 0) return;
          var rect = row.getBoundingClientRect();
          var target = index + (event.clientY >= rect.top + rect.height / 2 ? 1 : 0);
          moveState(from, target > from ? target - 1 : target);
        };
      });
    }
    document.getElementById('wf-state-new').onclick = function () {
      openWfStateModal(wfKey, null, function () { loadReferenceData().then(function () { viewWorkflow(view); }); });
    };
    view.querySelectorAll('[data-wfedit]').forEach(function (b) {
      b.onclick = function () {
        var s = wfStateList(wfKey).filter(function (x) { return x.key === b.getAttribute('data-wfedit'); })[0];
        openWfStateModal(wfKey, s, function () { loadReferenceData().then(function () { viewWorkflow(view); }); });
      };
    });
    view.querySelectorAll('[data-wfdel]').forEach(function (b) {
      b.onclick = async function () {
        if (!window.confirm(t('workflow.confirmDeleteState'))) return;
        var r = await sb.from('workflow_states').delete().eq('workflow_key', wfKey).eq('key', b.getAttribute('data-wfdel'));
        if (r.error) { apiError(r.error); return; }
        toast(t('workflow.stateDeleted'), 'ok');
        await loadReferenceData(); viewWorkflow(view);
      };
    });
    document.getElementById('wf-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var edges = [];
        view.querySelectorAll('.wf-edge:checked').forEach(function (el) {
          edges.push({ workflow_key: wfKey, from_key: el.getAttribute('data-from'), to_key: el.getAttribute('data-to') });
        });
        if (state.v22) {
          var result = await sb.rpc('save_ticket_workflow_edges', { p_workflow: wfKey, p_edges: edges });
          if (result.error) throw result.error;
        } else {
          var del = await sb.from('workflow_transitions').delete().eq('workflow_key', wfKey);
          if (del.error) throw del.error;
          if (edges.length) {
            var ins = await sb.from('workflow_transitions').insert(edges);
            if (ins.error) throw ins.error;
          }
        }
        toast(t('workflow.matrixSaved'), 'ok');
        await loadReferenceData(); viewWorkflow(view);
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  function openWfStateModal(wfKey, st, done) {
    st = st || {};
    function fld(id, label, val) {
      return '<div class="field"><label>' + esc(label) + '</label>' +
        '<input type="text" id="' + id + '" value="' + esc(val || '') + '"></div>';
    }
    var body = fld('wfs-key', t('workflow.key'), st.key) +
      fld('wfs-len', t('workflow.labelEn'), st.name_en) +
      fld('wfs-lzh', t('workflow.labelZh'), st.name_zh) +
      '<div class="field"><label>' + esc(t('workflow.color')) + '</label>' +
        '<input type="color" id="wfs-color" value="' + esc(st.color_bg || '#64748b') + '"></div>' +
      '<div class="field"><label>' + esc(t('workflow.sortOrder')) + '</label>' +
        '<input type="number" id="wfs-sort" value="' + esc(st.sort != null ? st.sort : Math.max(0, ...wfStateList(wfKey).map(function (item) { return item.sort; })) + 10) + '"></div>';
    var close = openModal(t('workflow.newState'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    if (st.key) document.getElementById('wfs-key').disabled = true;
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var row = {
          workflow_key: wfKey,
          key: document.getElementById('wfs-key').value.trim(),
          name_en: document.getElementById('wfs-len').value.trim(),
          name_zh: document.getElementById('wfs-lzh').value.trim(),
          color_bg: document.getElementById('wfs-color').value,
          kind: st.kind || (document.getElementById('wfs-key').value.trim() === 'closed' ? 'end' : 'normal'),
          sort: Number(document.getElementById('wfs-sort').value) || 0
        };
        if (!/^[a-z][a-z0-9_]*$/.test(row.key) || !row.name_en) {
          throw new Error(t('ui.enter.a.state.name.and.a.key.such.as.awaiting.parts'));
        }
        row.name_zh = row.name_zh || row.name_en;
        var r = st.key
          ? await sb.from('workflow_states').update(row).eq('workflow_key', wfKey).eq('key', st.key)
          : await sb.from('workflow_states').insert(row);
        if (r.error) throw r.error;
        toast(t('common.saved'), 'ok'); close(); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  /* v7.14: custom-field management — 9 types, bound per tracker. */
  async function viewCustomFields(view) {
    if (!state.v7) {
      view.innerHTML = ('<div class="page"><div class="inline-err">' + esc(t('ui.migration.v7.required')) + '</div></div>');
      return;
    }
    var trk = viewCustomFields._trk || 'support';
    var list = state.customFields.filter(function (f) {
      return f.trackers && f.trackers.indexOf(trk) !== -1;
    }).sort(function (a, b) { return (a.sort_order || 0) - (b.sort_order || 0); });
    var typeName = function (tp) { return t('cf.type.' + tp); };
    view.innerHTML =
      '<div class="page-head"><h1>' + esc(t('cf.title')) + '</h1>' +
      '<button class="btn btn-primary" id="cf-new">+ ' + esc(t('cf.new')) + '</button></div>' +
      '<p class="muted">' + esc(t('cf.sub')) + '</p>' +
      '<div class="tabs">' + state.trackers.map(function (tr) {
        return '<button data-trk="' + esc(tr.key) + '"' + (trk === tr.key ? ' class="active"' : '') + '>' +
          esc(trackerName(tr.key)) + '</button>';
      }).join('') + '</div>' +
      '<div class="card"><div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
        '<th>' + esc(t('cf.key')) + '</th><th>' + esc(t('cf.labelEn')) + '</th>' +
        '<th>' + esc(t('cf.type')) + '</th><th>' + esc(t('cf.required')) + '</th>' +
        '<th>' + esc(t('cf.visibleStatuses')) + '</th><th>' + esc(t('common.active')) + '</th>' +
        '<th>' + esc(t('common.actions')) + '</th>' +
      '</tr></thead><tbody>' + (list.map(function (f) {
        var label = customFieldLabel(f);
        return '<tr><td><b>' + esc(f.key) + '</b></td><td>' + esc(label) + '</td>' +
          '<td>' + esc(typeName(f.type)) + '</td>' +
          '<td>' + (f.required ? '✓' : '—') + '</td>' +
          '<td class="muted">' + esc((f.show_in_states || []).join(', ') || '—') + '</td>' +
          '<td>' + (f.is_active === false ? '—' : '✓') + '</td>' +
          '<td><button class="btn btn-sm" data-cfedit="' + f.id + '">' + esc(t('common.edit')) + '</button> ' +
          '<button class="btn btn-sm btn-danger" data-cfdel="' + f.id + '">' + esc(t('common.delete')) + '</button></td></tr>';
      }).join('') || '<tr><td colspan="7"><div class="empty">—</div></td></tr>') +
      '</tbody></table></div></div>';
    view.querySelectorAll('[data-trk]').forEach(function (b) {
      b.onclick = function () { viewCustomFields._trk = b.getAttribute('data-trk'); viewCustomFields(view); };
    });
    document.getElementById('cf-new').onclick = function () {
      openCustomFieldModal(trk, null, function () { loadReferenceData().then(function () { viewCustomFields(view); }); });
    };
    view.querySelectorAll('[data-cfedit]').forEach(function (b) {
      b.onclick = function () {
        var f = state.customFields.filter(function (x) { return x.id === b.getAttribute('data-cfedit'); })[0];
        openCustomFieldModal(trk, f, function () { loadReferenceData().then(function () { viewCustomFields(view); }); });
      };
    });
    view.querySelectorAll('[data-cfdel]').forEach(function (b) {
      b.onclick = async function () {
        if (!window.confirm(t('cf.confirmDelete'))) return;
        var r = await sb.from('custom_fields').delete().eq('id', b.getAttribute('data-cfdel'));
        if (r.error) { apiError(r.error); return; }
        toast(t('cf.deleted'), 'ok');
        await loadReferenceData(); viewCustomFields(view);
      };
    });
  }

  function openCustomFieldModal(trk, field, done) {
    field = field || {};
    var trks = field.trackers && field.trackers.length ? field.trackers : [trk];
    var body =
      '<div class="field"><label>' + esc(t('cf.key')) + '</label>' +
        '<input type="text" id="cfi-key" value="' + esc(field.key || '') + '" placeholder="x_longi_field"' +
        (field.key ? ' disabled' : '') + '></div>' +
      '<div class="field"><label>' + esc(t('cf.type')) + '</label>' +
        '<select id="cfi-type">' + L.CF_TYPES.map(function (tp) {
          return '<option value="' + tp + '"' + (field.type === tp ? ' selected' : '') + '>' +
            esc(t('cf.type.' + tp)) + '</option>';
        }).join('') + '</select></div>' +
      '<div class="field"><label>' + esc(t('cf.labelEn')) + '</label>' +
        '<input type="text" id="cfi-len" value="' + esc(field.label_en || '') + '"></div>' +
      '<div class="field"><label>' + esc(t('cf.labelZh')) + '</label>' +
        '<input type="text" id="cfi-lzh" value="' + esc(field.label_zh || '') + '"></div>' +
      (state.v27Labels ? L.LANGUAGES.filter(function (locale) {
        return locale !== 'en' && locale !== 'zh';
      }).map(function (locale) {
        return '<div class="field"><label for="cfi-label-' + locale + '">' +
          esc(t('cf.localizedLabel', { language: LANGUAGE_NAMES[locale] })) + '</label>' +
          '<input id="cfi-label-' + locale + '" data-field-locale="' + locale + '" maxlength="200" value="' +
          esc((field.translations || {})[locale] || '') + '"></div>';
      }).join('') : '') +
      '<div class="field"><label>' + esc(t('cf.options')) + '</label>' +
        '<input type="text" id="cfi-opts" value="' +
        esc(Array.isArray(field.options) ? field.options.join(', ') : '') + '"></div>' +
      '<div class="field"><label>' + esc(t('cf.trackers')) + '</label>' +
        state.trackers.map(function (tr) {
          return '<label style="display:block;font-weight:normal"><input type="checkbox" class="cfi-trk" value="' +
            esc(tr.key) + '"' + (trks.indexOf(tr.key) !== -1 ? ' checked' : '') + '> ' + esc(trackerName(tr.key)) + '</label>';
        }).join('') + '</div>' +
      '<div class="field"><label>' + esc(t('cf.visibleStatuses')) + '</label>' +
        '<input type="text" id="cfi-states" value="' + esc((field.show_in_states || []).join(', ')) + '"></div>' +
      /* v8 (#21): required only in specific states (empty = all states). */
      (state.v8cf
        ? '<div class="field"><label>' + esc(t('cf.requiredStatuses')) + '</label>' +
          '<input type="text" id="cfi-reqstates" value="' + esc((field.required_states || []).join(', ')) + '">' +
          '<div class="hint">' + esc(t('cf.requiredStatusesHint')) + '</div></div>' +
          /* v8 (#23): dependency — this field renders only when the
             source field satisfies the condition (same tracker). */
          '<div class="field"><label>' + esc(t('cf.dependsOn')) + '</label>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
          '<select id="cfi-dep-field" style="flex:2;min-width:140px"><option value="">' + esc(t('common.none')) + '</option>' +
          state.customFields.filter(function (x) { return x.key !== field.key; }).map(function (x) {
            var lb = customFieldLabel(x);
            return '<option value="' + esc(x.key) + '"' +
              (field.depends_on && field.depends_on.field === x.key ? ' selected' : '') + '>' +
              esc(lb || x.key) + '</option>';
          }).join('') + '</select>' +
          '<select id="cfi-dep-op" style="flex:1;min-width:110px">' + L.DEP_OPS.map(function (op) {
            return '<option value="' + op + '"' +
              (field.depends_on && field.depends_on.op === op ? ' selected' : '') + '>' +
              esc(t('cf.dep.op.' + op)) + '</option>';
          }).join('') + '</select>' +
          '<input type="text" id="cfi-dep-value" style="flex:1;min-width:100px" placeholder="' +
            esc(t('cf.dep.valuePh')) + '" value="' +
            esc(field.depends_on && field.depends_on.value != null ? field.depends_on.value : '') + '">' +
          '</div><div class="hint">' + esc(t('cf.dependsOnHint')) + '</div></div>'
        : '') +
      '<div class="field"><label style="font-weight:normal"><input type="checkbox" id="cfi-req"' +
        (field.required ? ' checked' : '') + '> ' + esc(t('cf.required')) + '</label> ' +
        '<label style="font-weight:normal"><input type="checkbox" id="cfi-active"' +
        (field.is_active !== false ? ' checked' : '') + '> ' + esc(t('common.active')) + '</label></div>';
    var close = openModal(t('cf.new'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var selTrks = Array.prototype.map.call(document.querySelectorAll('.cfi-trk:checked'),
          function (el) { return el.value; });
        var row = {
          type: document.getElementById('cfi-type').value,
          label_en: document.getElementById('cfi-len').value.trim() || null,
          label_zh: document.getElementById('cfi-lzh').value.trim() || null,
          options: document.getElementById('cfi-opts').value.split(',')
            .map(function (s) { return s.trim(); }).filter(Boolean),
          trackers: selTrks.length ? selTrks : ['support'],
          show_in_states: document.getElementById('cfi-states').value.split(',')
            .map(function (s) { return s.trim(); }).filter(Boolean),
          required: document.getElementById('cfi-req').checked,
          is_active: document.getElementById('cfi-active').checked
        };
        if (state.v27Labels) {
          row.translations = {};
          document.querySelectorAll('[data-field-locale]').forEach(function (input) {
            var label = input.value.trim();
            if (label) row.translations[input.dataset.fieldLocale] = label;
          });
        }
        /* v8: dependency + per-state required (migration_v8 columns). */
        if (state.v8cf) {
          row.required_states = document.getElementById('cfi-reqstates').value.split(',')
            .map(function (s) { return s.trim(); }).filter(Boolean);
          var depField = document.getElementById('cfi-dep-field').value;
          row.depends_on = depField
            ? { field: depField,
                op: document.getElementById('cfi-dep-op').value,
                value: document.getElementById('cfi-dep-value').value }
            : null;
        }
        var errs = L.validateCustomFieldDef(Object.assign({ key: field.key || 'tmp' }, row));
        if (errs.length) { toast(t(errs[0].code), 'error'); btn.disabled = false; return; }
        /* v7.3: custom_fields.label_en/label_zh are both NOT NULL in the
           DB, while the form/validator only require at least one — mirror
           the filled side into the empty one so the write cannot trip the
           not-null constraint. Both-empty was already rejected above. */
        if (!row.label_en) row.label_en = row.label_zh;
        if (!row.label_zh) row.label_zh = row.label_en;
        if (field.key) row.key = field.key;
        else row.key = document.getElementById('cfi-key').value.trim();
        if (!row.key) { toast(t('new.fillRequired'), 'error'); btn.disabled = false; return; }
        var r = field.id
          ? await sb.from('custom_fields').update(row).eq('id', field.id)
          : await sb.from('custom_fields').insert(row);
        if (r.error) throw r.error;
        toast(t('common.saved'), 'ok'); close(); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  function openContactModal(contact, done, directory) {
    contact = contact || {};
    function fld(id, label, val, ph) {
      return '<div class="field"><label>' + esc(label) + '</label>' +
        '<input type="text" id="' + id + '" value="' + esc(val || '') + '"' +
        (ph ? ' placeholder="' + esc(ph) + '"' : '') + '></div>';
    }
    var linked = {};
    state.contactProjects.forEach(function (r) {
      if (r.contact_id === contact.id) linked[r.site_id] = r;
    });
    var tree = L.buildSiteTree(state.sites.slice());
    function projChecks(list, depth) {
      var h = '';
      list.forEach(function (s) {
        var lk = linked[s.id];
        h += '<label style="display:block;padding:3px 0 3px ' + (depth * 22) + 'px;font-weight:normal">' +
          '<input type="checkbox" class="cp-proj" value="' + s.id + '"' +
          (lk ? ' checked' : '') + '> ' + esc(s.code + ' — ' + s.name) +
          /* v6.1: per-project role (Field Service Technician, …) */
          (state.v61
            ? ' <input type="text" class="cp-role" data-site="' + s.id + '"' +
              ' placeholder="' + esc(t('contacts.siteRole')) + '"' +
              ' value="' + esc((lk && lk.role) || '') + '"' +
              ' style="width:170px;margin-left:8px">'
            : '') + '</label>';
        h += projChecks(s.children, depth + 1);
      });
      return h;
    }
    var companyPicker = '';
    if (state.v34 && !directory) {
      var opts = { '': t('common.none') };
      state.customers.forEach(function (company) { opts['customer:' + company.id] = company.company_name + ' · ' + t('sites.customer'); });
      state.subcontractors.forEach(function (company) { opts['subcontractor:' + company.id] = company.company_name + ' · ' + t('company.subcontractor'); });
      var selected = contact.customer_id ? 'customer:' + contact.customer_id :
        contact.subcontractor_id ? 'subcontractor:' + contact.subcontractor_id : '';
      companyPicker = '<div class="field"><label for="ct-company-link">' + esc(t('company.directoryLink')) +
        '</label><select id="ct-company-link">' + selectOptions(opts, selected) + '</select></div>';
    }
    var showTraining = state.v38 && (!directory || directory.kind === 'subcontractor');
    var trainingFields = showTraining ? '<fieldset class="field" id="ct-training"><legend>' +
      esc(t('company.training')) + '</legend><label><input id="ct-training-done" type="checkbox"' +
      (contact.training_completed_on ? ' checked' : '') + '> ' + esc(t('company.trainingDone')) +
      '</label><div id="ct-training-details"><div class="field"><label for="ct-training-date">' +
      esc(t('company.trainingDate')) + '</label><input id="ct-training-date" type="date" value="' +
      esc(contact.training_completed_on || '') + '"></div><div class="field"><label for="ct-training-file">' +
      esc(t('company.trainingCertificate')) + ' (PDF, JPG, PNG, WebP)</label><input id="ct-training-file" type="file" accept=".pdf,.jpg,.jpeg,.png,.webp"></div>' +
      (contact.training_certificate_id ? '<label><input id="ct-training-unlink" type="checkbox"> ' +
        esc(t('company.trainingUnlink')) + '</label>' : '') + '</div></fieldset>' : '';
    var body =
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('contacts.firstName')) + '<span class="req">*</span></label>' +
          '<input type="text" id="ct-first" value="' + esc(contact.first_name || '') + '"></div>' +
        '<div class="field"><label>' + esc(t('contacts.lastName')) + '</label>' +
          '<input type="text" id="ct-last" value="' + esc(contact.last_name || '') + '"></div>' +
      '</div>' +
      '<div class="form-row">' +
        (directory ? '<div class="field"><b>' + esc(directory.company.company_name) + '</b></div>' :
          fld('ct-company', t('contacts.company'), contact.company)) +
        '<div class="field"><label for="ct-role">' + esc(t('contacts.role')) + '</label>' +
        '<input id="ct-role" list="company-role-options" value="' + esc(contact.role || '') + '">' +
        '<datalist id="company-role-options">' +
          ['role.engineer', 'company.contractManager', 'company.assetManager', 'company.representative'].map(function (key) {
            return '<option value="' + esc(t(key)) + '"></option>';
          }).join('') + '</datalist></div>' +
      '</div>' +
      companyPicker + (state.v36 && (!directory || directory.kind === 'subcontractor') ?
        '<div class="field" id="ct-technician-field"><label><input type="checkbox" id="ct-technician"' +
        (contact.is_subcontractor_technician ? ' checked' : '') +
        '> ' + esc(t('company.technician')) + '</label></div>' : '') + trainingFields + '<div class="form-row">' +
        fld('ct-phone', t('contacts.phone'), contact.phone) +
        fld('ct-email', t('contacts.email'), contact.email) +
      '</div>' +
      '<div class="field"><label><input type="checkbox" id="ct-active"' +
        (contact.is_active !== false ? ' checked' : '') + '> ' + esc(t('contacts.active')) + '</label></div>' +
      '<div class="field"><label>' + esc(t('contacts.notes')) + '</label>' +
        '<textarea id="ct-notes" style="height:52px">' + esc(contact.notes || '') + '</textarea></div>' +
      (directory ? '' : '<div class="field"><label>' + esc(t('contacts.projects')) + '</label>' +
        '<div style="max-height:180px;overflow:auto;border:1px solid var(--border);border-radius:6px;padding:8px 10px">' +
        (projChecks(tree, 0) || '<span class="muted">—</span>') + '</div></div>');
    var close = openModal(contact.id ? t('contacts.edit') : t('contacts.new'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    var picker = document.getElementById('ct-company-link');
    var technicianField = document.getElementById('ct-technician-field');
    var training = document.getElementById('ct-training');
    var trainingDone = document.getElementById('ct-training-done');
    var trainingDate = document.getElementById('ct-training-date');
    var trainingFile = document.getElementById('ct-training-file');
    var trainingUpload = null;
    function refreshContactFields() {
      var subcontractor = directory ? directory.kind === 'subcontractor' : picker && picker.value.startsWith('subcontractor:');
      if (technicianField) technicianField.hidden = !subcontractor;
      if (training) {
        training.hidden = !subcontractor;
        document.getElementById('ct-training-details').hidden = !trainingDone.checked;
        trainingDate.required = Boolean(subcontractor && trainingDone.checked);
      }
    }
    if (picker) picker.onchange = refreshContactFields;
    if (trainingDone) trainingDone.onchange = refreshContactFields;
    refreshContactFields();
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var row = {
          first_name: document.getElementById('ct-first').value.trim(),
          last_name: document.getElementById('ct-last').value.trim() || null,
          company: directory ? directory.company.company_name : document.getElementById('ct-company').value.trim() || null,
          role: document.getElementById('ct-role').value.trim() || null,
          phone: document.getElementById('ct-phone').value.trim() || null,
          email: document.getElementById('ct-email').value.trim() || null,
          is_active: document.getElementById('ct-active').checked,
          notes: document.getElementById('ct-notes').value.trim() || null
        };
        if (state.v34) {
          var selection = directory ? [directory.kind, directory.company.id] :
            document.getElementById('ct-company-link').value.split(':');
          row.customer_id = selection[0] === 'customer' ? selection[1] : null;
          row.subcontractor_id = selection[0] === 'subcontractor' ? selection[1] : null;
          var linkedCompany = (selection[0] === 'customer' ? state.customers : state.subcontractors)
            .find(function (company) { return company.id === selection[1]; });
          if (linkedCompany) row.company = linkedCompany.company_name;
        }
        if (state.v36) {
          var technician = document.getElementById('ct-technician');
          row.is_subcontractor_technician = Boolean(row.subcontractor_id && technician && technician.checked);
        }
        var errs = L.validateContact(row);
        if (errs.length) {
          toast(t(errs[0] === 'contact.email' ? 'contacts.badEmail' : 'new.fillRequired'), 'error');
          btn.disabled = false; return;
        }
        if (state.v38) {
          var completed = row.subcontractor_id && trainingDone && trainingDone.checked;
          row.training_completed_on = completed ? trainingDate.value : null;
          var unlink = document.getElementById('ct-training-unlink');
          row.training_certificate_id = completed && row.subcontractor_id === contact.subcontractor_id &&
            !(unlink && unlink.checked) ? contact.training_certificate_id || null : null;
          if (completed) {
            if (!trainingDate.reportValidity()) { btn.disabled = false; return; }
            var file = trainingFile.files[0];
            if (file) {
              var extension = file.name.split('.').pop().toLowerCase();
              if (!['pdf', 'jpg', 'jpeg', 'png', 'webp'].includes(extension)) throw new Error(t('repository.fileInvalid'));
              if (!trainingUpload || trainingUpload.file !== file || trainingUpload.company !== row.subcontractor_id) {
                var documentId = crypto.randomUUID();
                var alias = [t('company.trainingCertificate'), row.first_name, row.last_name, row.training_completed_on]
                  .filter(Boolean).join(' · ').slice(0, 160) + ' · ' + documentId.slice(0, 8);
                var uploaded = await uploadRepositoryFile(file, alias, 'subcontractor', row.subcontractor_id, null, documentId);
                trainingUpload = { file: file, company: row.subcontractor_id, id: uploaded };
              }
              row.training_certificate_id = trainingUpload.id;
            }
          }
        }
        var saved;
        if (contact.id) {
          var ur = await sb.from('contacts').update(row).eq('id', contact.id).select('id').single();
          if (ur.error) throw ur.error;
          saved = ur.data;
        } else {
          var ir = await sb.from('contacts').insert(row).select('id').single();
          if (ir.error) throw ir.error;
          saved = ir.data;
        }
        if (directory) {
          toast(t('contacts.saved'), 'ok');
          close(); done();
          return;
        }
        var sel = Array.prototype.map.call(
          document.querySelectorAll('.cp-proj:checked'), function (el) { return el.value; });
        await sb.from('contact_projects').delete().eq('contact_id', saved.id);
        if (sel.length) {
          var prow = sel.map(function (sid) {
            var link = { contact_id: saved.id, site_id: sid };
            /* v6.1: per-project role (gated — column only exists after migration_v6_1). */
            if (state.v61) {
              var ri = document.querySelector('.cp-role[data-site="' + sid + '"]');
              var rv = ri ? ri.value.trim() : '';
              if (rv) link.role = rv;
            }
            return link;
          });
          var pr = await sb.from('contact_projects').insert(prow);
          if (pr.error) throw pr.error;
        }
        toast(t('contacts.saved'), 'ok');
        close(); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  /* v8 (#15): quick-create a contact from anywhere (ticket forms).
     Inserts into the shared contact directory, then calls done(contact). */
  function openQuickContactModal(done) {
    var body =
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('contacts.firstName')) + '<span class="req">*</span></label>' +
          '<input type="text" id="qc-first"></div>' +
        '<div class="field"><label>' + esc(t('contacts.lastName')) + '</label>' +
          '<input type="text" id="qc-last"></div>' +
      '</div>' +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('contacts.email')) + '</label>' +
          '<input type="email" id="qc-email"></div>' +
        '<div class="field"><label>' + esc(t('contacts.phone')) + '</label>' +
          '<input type="text" id="qc-phone"></div>' +
      '</div>' +
      '<div class="field"><label>' + esc(t('contacts.company')) + '</label>' +
        '<input type="text" id="qc-company"></div>';
    var close = openModal(t('contacts.new'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var first = document.getElementById('qc-first').value.trim();
        if (!first) { toast(t('new.fillRequired'), 'error'); btn.disabled = false; return; }
        var row = {
          first_name: first,
          last_name: document.getElementById('qc-last').value.trim() || null,
          email: document.getElementById('qc-email').value.trim() || null,
          phone: document.getElementById('qc-phone').value.trim() || null,
          company: document.getElementById('qc-company').value.trim() || null
        };
        var r = await sb.from('contacts').insert(row).select('*').single();
        if (r.error) throw r.error;
        await loadReferenceData();
        toast(t('common.saved'), 'ok');
        close(); if (done) done(r.data);
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  function openCustomerModal(customer, done, onClose, kind) {
    customer = customer || {};
    var subcontractor = kind === 'subcontractor';
    function fld(id, label, val, ph) {
      return '<div class="field"><label>' + esc(label) + '</label>' +
        '<input type="text" id="' + id + '" value="' + esc(val || '') + '"' +
        (ph ? ' placeholder="' + esc(ph) + '"' : '') + '></div>';
    }
    var body =
      '<div class="field"><label>' + esc(t('customers.company')) + '<span class="req">*</span></label>' +
        '<input type="text" id="cu-name" value="' + esc(customer.company_name || '') + '"></div>' +
      '<div class="form-row">' +
        fld('cu-country', t('common.country'), customer.country) +
        fld('cu-vat', t('customers.vat'), customer.vat_id) +
      '</div>' +
      (state.v34 ? fld('cu-address', t('sites.address'), customer.address) + '<div class="form-row">' +
        fld('cu-city', t('common.city'), customer.city) + fld('cu-postal', t('ui.postal.code'), customer.postal_code) +
        fld('cu-province', t('ui.province.region'), customer.province) + '</div>' : '') +
      (state.v34 ? fld('cu-note', t('customers.note'), customer.note) : '<div class="form-row">' +
        fld('cu-contact', t('customers.contactName'), customer.contact_name) +
        fld('cu-email', t('customers.contactEmail'), customer.contact_email) +
      '</div>' +
      '<div class="form-row">' +
        fld('cu-phone', t('customers.contactPhone'), customer.contact_phone) +
        fld('cu-note', t('customers.note'), customer.note) +
      '</div>');
    var close = openModal(subcontractor ? t(customer.id ? 'company.subcontractor' : 'company.newSubcontractor') :
      t(customer.id ? 'customers.edit' : 'customers.new'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>', false, onClose);
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var name = document.getElementById('cu-name').value.trim();
        if (!name) { toast(t('new.fillRequired'), 'error'); btn.disabled = false; return; }
        var row = {
          company_name: name,
          country: document.getElementById('cu-country').value.trim().toUpperCase() || null,
          vat_id: document.getElementById('cu-vat').value.trim() || null,
          note: document.getElementById('cu-note').value.trim() || null
        };
        if (!state.v34) {
          row.contact_name = document.getElementById('cu-contact').value.trim() || null;
          row.contact_email = document.getElementById('cu-email').value.trim() || null;
          row.contact_phone = document.getElementById('cu-phone').value.trim() || null;
        }
        if (state.v34) {
          row.address = document.getElementById('cu-address').value.trim() || null;
          row.city = document.getElementById('cu-city').value.trim() || null;
          row.postal_code = document.getElementById('cu-postal').value.trim() || null;
          row.province = document.getElementById('cu-province').value.trim() || null;
        }
        var table = subcontractor ? 'subcontractors' : 'customers';
        var write = customer.id ? sb.from(table).update(row).eq('id', customer.id) : sb.from(table).insert(row);
        var r = await write.select('id').single();
        if (r.error) throw r.error;
        close(); toast(t('common.saved'), 'ok'); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  function remoteOwnerSelect(site, id) {
    var groupId = state.v8owner && site.remote_owner_group_id;
    var person = groupId ? null : site.remote_owner_id;
    return '<select id="' + id + '"><option value="">' + esc(t('sites.noOwner')) + '</option>' +
      '<optgroup label="' + esc(t('sites.ownerPeople')) + '" data-owner-people>' +
      (person ? '<option value="' + esc(person) + '" selected>' + esc(displayName(person)) + '</option>' : '') +
      '</optgroup>' +
      (state.v8owner ? '<optgroup label="' + esc(t('ui.teams')) + '">' +
        state.groups.filter(function (group) {
          return group.is_active !== false || group.id === groupId;
        }).map(function (group) {
          return '<option value="g:' + esc(group.id) + '"' + (group.id === groupId ? ' selected' : '') +
            '>' + esc(group.name) + '</option>';
        }).join('') +
        (groupId && !state.groups.some(function (group) { return group.id === groupId; }) ?
          '<option value="g:' + esc(groupId) + '" selected>' + esc(groupName(groupId)) + '</option>' : '') +
        '</optgroup>' : '') + '</select>';
  }

  async function populateRemoteOwnerPeople(select) {
    var result = await sb.from('profiles').select('id,display_name,email,role').eq('is_active', true)
      .neq('role', 'customer').order('display_name');
    if (!select.isConnected || result.error) return;
    var group = select.querySelector('[data-owner-people]');
    (result.data || []).forEach(function (user) {
      var name = user.display_name || user.email;
      state.nameCache[user.id] = name;
      var existing = Array.from(group.children).find(function (option) { return option.value === user.id; });
      var option = existing || document.createElement('option');
      option.value = user.id;
      option.textContent = name + ' (' + t('role.' + user.role) + ')';
      if (!existing) group.appendChild(option);
    });
  }

  function remoteOwnerFields(value) {
    var isGroup = state.v8owner && value.startsWith('g:');
    var fields = { remote_owner_id: isGroup ? null : value || null };
    if (state.v8owner) fields.remote_owner_group_id = isGroup ? value.slice(2) : null;
    return fields;
  }

  function openSiteModal(site, done) {
    site = site || {};
    var savedSiteId = site.id;
    var contract = state.contracts[site.id] || null;
    var canManageContract = L.can('contract.manage', state.profile.role);
    var canSaveDraft = state.v15 && state.sites.some(function (project) {
      return Object.prototype.hasOwnProperty.call(project, 'service_draft');
    });
    // Cycle guard (UI): a site cannot be parented to itself or any of its
    // descendants — that would silently hide sites from the tree.
    // (DB trigger trg_sites_no_cycle enforces the same server-side.)
    var forbiddenParent = {};
    if (site.id) {
      forbiddenParent[site.id] = true;
      var grew = true;
      while (grew) {
        grew = false;
        state.sites.forEach(function (x) {
          if (x.parent_site_id && forbiddenParent[x.parent_site_id] && !forbiddenParent[x.id]) {
            forbiddenParent[x.id] = true;
            grew = true;
          }
        });
      }
    }
    var body =
      (state.v15 ? ('<div class="field"><label for="s-zone">' + esc(t('ui.zone')) + '</label><select id="s-zone" required>') +
        zoneOptions((site.service_draft || {})['s-zone'] ?? site.zone_id, t('ui.select.zone')) + '</select></div>' : '') +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('sites.code')) + '<span class="req">*</span></label>' +
          '<input type="text" id="s-code" required placeholder="' + esc(t('sites.codePh')) +
          '" value="' + esc(site.code || '') + '"></div>' +
        '<div class="field"><label>' + esc(t('sites.name')) + '<span class="req">*</span></label>' +
          '<input type="text" id="s-name" required value="' + esc(site.name || '') + '"></div>' +
      '</div>' +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('common.country')) + '</label>' +
          '<input type="text" id="s-country" maxlength="2" value="' + esc(site.country || '') +
          '" style="text-transform:uppercase"></div>' +
        '<div class="field"><label>' + esc(t('common.city')) + '</label>' +
          '<input type="text" id="s-city" value="' + esc(site.city || '') + '"></div>' +
      '</div>' +
      '<div class="field"><label>' + esc(t('sites.address')) + '</label>' +
        '<input type="text" id="s-addr" value="' + esc(site.address || '') + '"></div>' +
      '<div class="field"><label>' + esc(t('sites.description')) + '</label>' +
        '<textarea id="s-desc" style="height:52px">' + esc(site.description || '') + '</textarea></div>' +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('sites.latitude')) + '</label>' +
          '<input type="number" step="any" id="s-lat" value="' + esc(site.latitude == null ? '' : site.latitude) + '"></div>' +
        '<div class="field"><label>' + esc(t('sites.longitude')) + '</label>' +
          '<input type="number" step="any" id="s-lng" value="' + esc(site.longitude == null ? '' : site.longitude) + '"></div>' +
      '</div>' +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('sites.status')) + '</label>' +
          '<select id="s-status">' +
          ['active', 'paused', 'closed'].map(function (k) {
            return '<option value="' + k + '"' + ((site.status || 'active') === k ? ' selected' : '') + '>' +
              esc(t('sites.status.' + k)) + '</option>';
          }).join('') + '</select></div>' +
        '<div class="field"><label>' + esc(t('sites.segment')) + '</label>' +
          '<select id="s-segment">' +
          state.segments.map(function (sg) {
            return '<option value="' + esc(sg.key) + '"' + ((site.segment || 'ci') === sg.key ? ' selected' : '') + '>' +
              esc(segmentLabel(sg.key)) + '</option>';
          }).join('') + '</select></div>' +
      '</div>' +
      '<div class="field"><label>' + esc(t('sites.workflowMode')) + '</label>' +
        '<select id="s-wfmode">' +
        '<option value="default"' + ((site.workflow_mode || 'default') === 'default' ? ' selected' : '') + '>' +
          esc(t('sites.workflowDefault')) + '</option>' +
        '<option value="inherit"' + (site.workflow_mode === 'inherit' ? ' selected' : '') + '>' +
          esc(t('sites.workflowInherit')) + '</option></select></div>' +
      /* v6.1: default support group — new tickets for this site are
         auto-routed to it (Massimo's dispatch rule). */
      (state.v61
        ? '<div class="field"><label>' + esc(t(state.v43 ? 'groups.dedicatedTeam' : 'sites.defaultGroup')) + '</label>' +
          '<select id="s-group"><option value="">' + esc(t('common.none')) + '</option>' +
          state.groups.filter(function (g) {
            return g.is_active !== false && (!g.coverage_only || g.id === site.default_group_id);
          }).map(function (g) {
            return '<option value="' + g.id + '"' + (site.default_group_id === g.id ? ' selected' : '') + '>' +
              esc(g.name) + '</option>';
          }).join('') + '</select></div>'
        : '') +
      (state.v15 ? '' : '<div class="field"><label>' + esc(t('sites.parentSite')) + '</label>' +
        '<select id="s-parent"><option value="">' + esc(t('sites.noParent')) + '</option>' +
        state.sites.filter(function (x) { return !forbiddenParent[x.id]; }).map(function (x) {
          return '<option value="' + x.id + '"' + (site.parent_site_id === x.id ? ' selected' : '') + '>' +
            esc(x.code + ' — ' + x.name) + '</option>';
        }).join('') + '</select></div>') +
      '<div class="field"><label for="s-owner">' + esc(t('sites.remoteOwner')) + '</label>' +
        remoteOwnerSelect(site, 's-owner') + '</div>' +
      (state.v3
        ? '<div class="field"><label>' + esc(t('sites.customer')) + '</label>' +
          '<div style="display:flex;gap:6px"><select id="s-customer" style="flex:1"><option value="">' + esc(t('common.none')) + '</option>' +
          state.customers.map(function (c) {
            return '<option value="' + c.id + '"' + (site.customer_id === c.id ? ' selected' : '') + '>' +
              esc(c.company_name) + '</option>';
          }).join('') + '</select>' +
          /* v8 (#12): create the customer right here — the register used
             to be discoverable only at the bottom of the Projects page. */
          (!state.v34 ? '<button type="button" class="btn btn-sm" id="s-customer-new">+ ' + esc(t('customers.new')) + '</button>' : '') + '</div></div>'
        : '');
    if (masterEnabled()) {
      body += masterField('LTSA payment status', 's-payment-status', masterSelect('s-payment-status', MASTER_ENUMS.payment_status, site.payment_status)) +
        '<label><input id="s-quotation-project" type="checkbox"' + (site.quotation_project ? ' checked' : '') + '> Commercial quotation project</label>';
    }
    if (state.v34) {
      body += '<div class="field"><label for="s-subcontractor">' + esc(t('company.subcontractor')) +
        '</label><select id="s-subcontractor"><option value="">' + esc(t('common.none')) + '</option>' +
        state.subcontractors.map(function (company) {
          return '<option value="' + esc(company.id) + '"' + (company.id === site.subcontractor_id ? ' selected' : '') +
            '>' + esc(company.company_name) + '</option>';
        }).join('') + '</select></div>';
    }
    if (state.v36) {
      body += '<div class="field" id="s-subcontractor-contract-field"><label for="s-subcontractor-contract">' +
        esc(t('company.subcontractorAgreement')) + '</label><input id="s-subcontractor-contract" value="' +
        esc(site.subcontractor_contract_reference || '') + '"></div>';
    }
    if (state.v19) {
      body += ('<h3>' + esc(t('ui.spare.parts.warehouses')) + '</h3>') + warehouseReferenceField('s', site.warehouse_ref_id);
      if (state.v20) {
        var dedicatedOwners = site.dedicated_warehouse_owners || [site.dedicated_warehouse_owner];
        body += ('<fieldset class="field"><legend>' + esc(t('ui.dedicated.on.site.warehouses')) + '</legend>') +
          '<label><input id="s-warehouse-longi" type="checkbox"' +
          (dedicatedOwners.includes('longi') ? ' checked' : '') + '> LONGi</label> ' +
          '<label><input id="s-warehouse-customer" type="checkbox"' +
          (dedicatedOwners.includes('customer') ? ' checked' : '') + ('> ' + esc(t('ui.customer')) + '</label></fieldset>');
      } else {
        body += ('<div class="field"><label for="s-dedicated-warehouse">' + esc(t('ui.dedicated.on.site.warehouse')) + '</label>') +
          '<select id="s-dedicated-warehouse">' + selectOptions({ '': 'None', get customer() { return t('ui.customer'); }, longi: 'LONGi' },
            site.dedicated_warehouse_owner || '') + '</select></div>';
      }
    }
    if (state.v15) body += plantServiceForm(site);
    if (canManageContract) {
      body += '<fieldset id="project-contract-fields" class="field"><legend>' +
        esc(t('sites.contractInfo')) + '</legend>' + projectContractFields(contract || {}) +
        (contract ? '<button type="button" class="btn btn-sm btn-danger" id="project-contract-delete">' +
          esc(t('sites.contractDelete')) + '</button>' : '') + '</fieldset>';
    }
    var close = openModal(site.id ? t('sites.edit') : t('sites.new'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      (state.v15 && (site.id || canSaveDraft)
        ? '<button class="btn" id="s-save-progress">' +
          esc(t(canSaveDraft ? 'ui.save.draft' : 'plant.saveBasic')) + '</button>' : '') +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>', state.v15);
    var modal = document.getElementById('s-code').closest('.modal');
    var serviceInputs = Array.from(modal.querySelectorAll('input[id^="plant-"], select[id^="plant-"]'));
    serviceInputs.forEach(function (input) {
      var draft = site.service_draft || {};
      var value = draft[input.id];
      if (value == null && /^plant-band-\d-hours$/.test(input.id)) {
        var previousMinutes = draft[input.id.replace(/-hours$/, '-minutes')];
        if (previousMinutes) value = String(Number(previousMinutes) / 60);
      }
      if (input.type === 'checkbox' && typeof value === 'boolean') input.checked = value;
      if (input.type !== 'checkbox' && typeof value === 'string') input.value = value;
    });
    if (state.v15) bindPlantServiceForm();
    if (state.v36) {
      var subcontractorSelect = document.getElementById('s-subcontractor');
      subcontractorSelect.onchange = function () {
        document.getElementById('s-subcontractor-contract-field').hidden = !subcontractorSelect.value;
      };
      subcontractorSelect.onchange();
    }
    var contractFields = document.getElementById('project-contract-fields');
    var contractChanged = false;
    var support = document.getElementById('plant-support');
    function showContractFields() {
      if (!contractFields) return;
      var visible = !support || support.value === 'ltsa';
      contractFields.hidden = !visible;
      contractFields.disabled = !visible;
    }
    if (support) support.addEventListener('change', showContractFields);
    showContractFields();
    if (contractFields) contractFields.addEventListener('change', function () { contractChanged = true; });
    var removeContract = document.getElementById('project-contract-delete');
    if (removeContract) removeContract.onclick = function () {
      deleteContract(site, function () { close(); done(); });
    };
    document.getElementById('m-cancel').onclick = close;
    /* v8 (#12): quick-create a customer from the site form. */
    var custNewBtn = document.getElementById('s-customer-new');
    if (custNewBtn) custNewBtn.onclick = function () {
      var before = {};
      state.customers.forEach(function (c) { before[c.id] = true; });
      var projectDialog = document.getElementById('m-back');
      openCustomerModal(null, async function () {
        await loadReferenceData();
        var sel = document.getElementById('s-customer');
        if (!sel) return;
        var cur = sel.value;
        sel.innerHTML = '<option value="">' + esc(t('common.none')) + '</option>' +
          state.customers.map(function (c) {
            return '<option value="' + c.id + '">' + esc(c.company_name) + '</option>';
          }).join('');
        var fresh = state.customers.filter(function (c) { return !before[c.id]; })[0];
        sel.value = fresh ? fresh.id : cur;
      }, function () { document.getElementById('modal-root').appendChild(projectDialog); });
    };
    populateRemoteOwnerPeople(document.getElementById('s-owner')).catch(apiError);
    var finalSave = document.getElementById('m-save');
    var progressSave = document.getElementById('s-save-progress');
    if (progressSave) progressSave.onclick = function () { saveProject(true); };
    finalSave.onclick = function () { saveProject(false); };
    async function saveProject(inProgress) {
      if (finalSave.disabled || (progressSave && progressSave.disabled)) return;
      var timeZone = document.getElementById('plant-timezone');
      if (timeZone) {
        timeZone.setCustomValidity('');
        var zoneName = timeZone.value.trim();
        if (timeZone.required && zoneName) {
          try {
            new Intl.DateTimeFormat('en', { timeZone: zoneName });
            if (/^[+-]/.test(zoneName)) throw new RangeError();
          } catch (e) {
            timeZone.setCustomValidity(t('ui.plant.time.zone') + ': Europe/Rome');
          }
        }
      }
      ['onsite', 'resolution'].forEach(function (term) {
        var deadline = document.getElementById('plant-' + term + '-value');
        if (deadline) {
          deadline.setCustomValidity(!deadline.disabled && deadline.value !== '' && Number(deadline.value) <= 0
            ? t('ui.time') + ' > 0' : '');
        }
      });
      var invalid = Array.from(modal.querySelectorAll('input, select')).find(function (field) {
        if (inProgress && (field.id === 's-zone' || field.id.startsWith('plant-'))) {
          if (!(canSaveDraft && field.id === 'plant-pct')) return false;
        }
        return field.willValidate && !field.validity.valid;
      });
      if (invalid) {
        invalid.reportValidity();
        return;
      }
      finalSave.disabled = true;
      if (progressSave) progressSave.disabled = true;
      try {
        var code = document.getElementById('s-code').value.trim();
        var name = document.getElementById('s-name').value.trim();
        if (!code || !name) { throw new Error(t('new.fillRequired')); }
        function numOrNull(id) {
          var v = document.getElementById(id).value.trim();
          return v === '' || isNaN(Number(v)) ? null : Number(v);
        }
        var ownerVal = document.getElementById('s-owner').value || '';
        var fields = {
          code: code,
          name: name,
          country: (document.getElementById('s-country').value.trim() || null),
          city: document.getElementById('s-city').value.trim() || null,
          address: document.getElementById('s-addr').value.trim() || null,
          description: document.getElementById('s-desc').value.trim() || null,
          status: document.getElementById('s-status').value,
          latitude: numOrNull('s-lat'),
          longitude: numOrNull('s-lng'),
          workflow_mode: document.getElementById('s-wfmode').value,
          segment: document.getElementById('s-segment').value
        };
        Object.assign(fields, remoteOwnerFields(ownerVal));
        if (masterEnabled()) {
          fields.payment_status = document.getElementById('s-payment-status').value || null;
          fields.quotation_project = document.getElementById('s-quotation-project').checked;
        }
        if (state.v3) {
          var custSel = document.getElementById('s-customer');
          fields.customer_id = custSel ? (custSel.value || null) : (site.customer_id || null);
        }
        /* v6.1: default support group (gated — column only exists after migration_v6_1). */
        if (state.v61) {
          var grpSel = document.getElementById('s-group');
          fields.default_group_id = grpSel ? (grpSel.value || null) : (site.default_group_id || null);
        }
        if (state.v34) fields.subcontractor_id = document.getElementById('s-subcontractor').value || null;
        if (state.v36) fields.subcontractor_contract_reference = fields.subcontractor_id
          ? document.getElementById('s-subcontractor-contract').value.trim() || null : null;
        if (!state.v15) fields.parent_site_id = document.getElementById('s-parent').value || null;
        if (state.v15) {
          if (inProgress && canSaveDraft) {
            fields.service_draft = Object.fromEntries(serviceInputs.map(function (input) {
              return [input.id, input.type === 'checkbox' ? input.checked : input.value];
            }));
            fields.service_draft['s-zone'] = document.getElementById('s-zone').value;
          }
          if (!inProgress) {
            fields.zone_id = document.getElementById('s-zone').value || null;
            if (!fields.zone_id) throw new Error(t('ui.select.a.zone.for.this.project'));
            fields.parent_site_id = null;
            Object.assign(fields, readPlantService(site));
            if (canSaveDraft) fields.service_draft = null;
          }
          if (state.v19) {
            fields.warehouse_ref_id = document.getElementById('s-warehouse-ref').value || null;
            if (state.v20) {
              fields.dedicated_warehouse_owners = ['longi', 'customer'].filter(function (owner) {
                return document.getElementById('s-warehouse-' + owner).checked;
              });
            } else {
              fields.dedicated_warehouse_owner = document.getElementById('s-dedicated-warehouse').value || null;
            }
          }
        }
        if (fields.country) fields.country = fields.country.toUpperCase();
        var saveContract = !inProgress && contractChanged && contractFields && !contractFields.disabled;
        var validFrom = saveContract && document.getElementById('c-from');
        var validTo = saveContract && document.getElementById('c-to');
        if (validFrom && validFrom.value && validTo.value && validTo.value < validFrom.value) {
          validTo.focus();
          throw new Error(t('plant.contractDatesInvalid'));
        }
        var siteWrite = savedSiteId ? sb.from('sites').update(fields).eq('id', savedSiteId)
          : sb.from('sites').insert(fields);
        var r = await siteWrite.select('id').single();
        if (r.error) throw r.error;
        savedSiteId = r.data.id;
        if (saveContract) {
          contract = await saveProjectContract(savedSiteId, contract || {});
          if (!state.v15) await recomputeContractTickets(savedSiteId, contract);
        }
        toast(t('sites.saved'), 'ok');
        await loadReferenceData();
        if (!inProgress || (canSaveDraft && !contractChanged)) { close(); done(); }
      } catch (e) { apiError(e); }
      finally {
        finalSave.disabled = false;
        if (progressSave) progressSave.disabled = false;
      }
    }
  }

  async function deleteSite(site, done) {
    if (!window.confirm(t('sites.deleteConfirm', { code: site.code }))) return;
    try {
      var c = await sb.from('tickets').select('id', { count: 'exact', head: true })
        .eq('site_id', site.id);
      if (!c.error && c.count > 0) {
        toast(t('sites.inUse', { n: c.count }), 'error');
        return;
      }
      var r = await sb.from('sites').delete().eq('id', site.id);
      if (r.error) throw r.error;
      toast(t('sites.deleted'), 'ok');
      await loadReferenceData();
      done();
    } catch (e) { apiError(e); }
  }

  /* ============================ v2: spare parts ============================ */
  /* v3 I3: explicit empty state when the user lacks part.view —
     never a blank page; deep link to #/sites. */
  function viewPartsNoAccess(view) {
    view.innerHTML =
      '<div class="page-head"><h1>' + esc(t('nav.parts')) + '</h1></div>' +
      '<div class="card"><div class="empty">' + esc(t('parts.noAccess')) + '</div>' +
      '<div style="margin-top:12px"><button class="btn btn-primary" id="noaccess-sites">' +
        esc(t('parts.noAccessBtn')) + '</button></div></div>';
    document.getElementById('noaccess-sites').onclick = function () { nav('#/sites'); };
  }
  async function inventoryRows(table, order, columns) {
    var rows = [];
    var pageSize = 500;
    for (var start = 0; ; start += pageSize) {
      var query = sb.from(table).select(columns || '*');
      order.forEach(function (key) { query = query.order(key); });
      var result = await query.range(start, start + pageSize - 1);
      if (result.error) throw result.error;
      var page = result.data || [];
      rows = rows.concat(page);
      if (page.length < pageSize) return rows;
    }
  }

  function warehouseReferenceField(prefix, value) {
    var options = { '': t('ui.use.the.warehouse.configured.for.this.zone.or.its.parent') };
    state.warehouseReferences.forEach(function (warehouse) {
      if (warehouse.inventory_owner !== 'customer') options[warehouse.id] = warehouse.name;
    });
    return '<div class="field"><label for="' + prefix + ('-warehouse-ref">' + esc(t('ui.reference.warehouse')) + '</label>') +
      '<select id="' + prefix + '-warehouse-ref">' + selectOptions(options, value || '') + '</select></div>';
  }

  async function viewWarehouses(view) {
    if (!state.v19) {
      view.innerHTML = '<div class="inline-err">' + esc(t('common.migrationRequired', { v: 'v19' })) + '</div>';
      return;
    }
    var data = await Promise.all([
      inventoryRows('warehouses', ['code', 'id']),
      inventoryRows('stock_levels', ['warehouse_id', 'part_id']),
      inventoryRows('spare_parts', ['code', 'id'], 'id,code,name,unit')
    ]);
    var warehouses = data[0];
    var stock = data[1];
    var parts = new Map(data[2].map(function (part) { return [part.id, part]; }));
    var sites = new Map(state.sites.map(function (site) { return [site.id, site]; }));
    var zones = new Map(state.zones.map(function (zone) { return [zone.id, zone]; }));
    var stockByWarehouse = new Map();
    stock.forEach(function (row) {
      if (!stockByWarehouse.has(row.warehouse_id)) stockByWarehouse.set(row.warehouse_id, []);
      stockByWarehouse.get(row.warehouse_id).push(row);
    });
    var canManage = L.can('part.manage', state.profile.role);
    var ownerLabels = { longi: 'LONGi', get customer() { return t('ui.customer'); }, unspecified: 'Unspecified' };
    var requestedPlant = new URLSearchParams(window.location.hash.split('?')[1] || '').get('plant');
    var format = new Intl.NumberFormat(currentLocale(), { maximumFractionDigits: 6 });

    function location(warehouse) {
      var site = sites.get(warehouse.site_id);
      var zone = zones.get((site && site.zone_id) || warehouse.zone_id);
      return [zonePath(zone), site && site.name].filter(Boolean).join(' / ') || warehouse.address || '—';
    }

    function inZone(warehouse, zoneId) {
      if (!zoneId) return true;
      var site = sites.get(warehouse.site_id);
      var zone = zones.get((site && site.zone_id) || warehouse.zone_id);
      var visited = new Set();
      while (zone && !visited.has(zone.id)) {
        if (zone.id === zoneId) return true;
        visited.add(zone.id);
        zone = zones.get(zone.parent_id);
      }
      return false;
    }

    function physicalStock(warehouse) {
      return (stockByWarehouse.get(warehouse.id) || []).map(function (row) {
        var part = parts.get(row.part_id) || {};
        return '<li>' + esc([part.code, part.name].filter(Boolean).join(' · ') || row.part_id) +
          ' · ' + esc(format.format(L.availableStock(row.qty, row.reserved_qty))) + ' ' + esc(part.unit || '') + (' ' + esc(t('ui.available')) + '</li>');
      }).join('');
    }

    var plantOptions = { '': t('ui.all.plants.in.the.selected.zone') };
    state.sites.filter(function (site) { return !site.is_inbox; }).forEach(function (site) {
      var zone = zonePath(zones.get(site.zone_id));
      plantOptions[site.id] = (zone ? zone + ' / ' : '') + site.name;
    });

    view.innerHTML = ('<div class="page-head projects-header"><h1>' + esc(t('ui.warehouses')) + '</h1>') +
      '<a class="btn" href="#/parts">' + esc(t('nav.parts')) + '</a></div>' +
      ('<div class="card"><div class="field"><label for="warehouse-zone">' + esc(t('ui.zone')) + '</label>') +
        '<select id="warehouse-zone">' + zoneOptions(state.warehouseZone, t('ui.all.zones')) + '</select></div>' +
        ('<div class="field"><label for="warehouse-plant">' + esc(t('ui.plant.total.warehouse')) + '</label>') +
        '<select id="warehouse-plant">' + selectOptions(plantOptions, requestedPlant || state.warehousePlant || '') + '</select></div>' +
        '<h2 id="warehouse-summary-title"></h2>' +
        '<p class="muted" id="warehouse-summary-help"></p>' +
        ('<div style="overflow-x:auto"><table class="tbl"><thead><tr><th>' + esc(t('ui.part')) + '</th><th>' + esc(t('ui.on.hand')) + '</th><th>' + esc(t('ui.reserved')) + '</th>') +
        ('<th>' + esc(t('ui.available.260')) + '</th><th id="warehouse-owner-column">' + esc(t('ui.by.owner')) + '</th><th>' + esc(t('ui.physical.locations')) + '</th></tr></thead><tbody id="warehouse-totals"></tbody></table></div></div>') +
      ('<div class="card"><h2>' + esc(t('ui.physical.warehouses')) + '</h2>') +
        ('<div style="overflow-x:auto"><table class="tbl"><thead><tr><th>' + esc(t('ui.warehouse')) + '</th><th>' + esc(t('ui.location')) + '</th><th>' + esc(t('ui.inventory.owner')) + '</th>') +
        ('<th>' + esc(t('ui.warehouse.manager')) + '</th><th>' + esc(t('ui.stock')) + '</th>') + '<th>' + esc(t('common.actions')) + '</th>' +
        '</tr></thead><tbody id="warehouse-locations"></tbody></table></div></div>';
    var zoneSelect = document.getElementById('warehouse-zone');
    var plantSelect = document.getElementById('warehouse-plant');
    function refresh() {
      state.warehouseZone = zoneSelect.value;
      state.warehousePlant = plantSelect.value;
      zoneSelect.disabled = !!plantSelect.value;
      var selectedPlant = sites.get(plantSelect.value);
      var plantMode = !!selectedPlant;
      document.getElementById('warehouse-summary-title').textContent = plantMode
        ? selectedPlant.name + ' ' + t('ui.total.warehouse') : t('ui.longi.stock.by.part');
      document.getElementById('warehouse-summary-help').textContent = plantMode
        ? t('ui.includes.stock.physically.stored.at.this.plant.grouped.by.inventory.owner')
        : t('ui.available.stock.excludes.reserved.quantities.the.zone.total.includes.longi.warehouses');
      document.getElementById('warehouse-owner-column').hidden = !plantMode;
      var zoneWarehouses = warehouses.filter(function (warehouse) {
        return plantMode ? warehouse.site_id === selectedPlant.id && warehouse.type !== 'off_site'
          : inZone(warehouse, zoneSelect.value);
      });
      var totals = new Map();
      zoneWarehouses.forEach(function (warehouse) {
        if (!plantMode && warehouse.inventory_owner !== 'longi') return;
        var owner = warehouse.inventory_owner || 'unspecified';
        (stockByWarehouse.get(warehouse.id) || []).forEach(function (row) {
          if (!totals.has(row.part_id)) totals.set(row.part_id, { onHand: 0, reserved: 0, available: 0, byOwner: {}, locations: [] });
          var total = totals.get(row.part_id);
          var available = L.availableStock(row.qty, row.reserved_qty);
          total.onHand += Number(row.qty) || 0;
          total.reserved += Number(row.reserved_qty) || 0;
          total.available += available;
          total.byOwner[owner] = (total.byOwner[owner] || 0) + available;
          total.locations.push('<li><strong>' + esc(warehouse.name) + '</strong> · ' +
            (plantMode ? esc(ownerLabels[owner]) : esc(location(warehouse))) +
            ' · ' + esc(format.format(available)) + (' ' + esc(t('ui.available')) + '</li>'));
        });
      });
      document.getElementById('warehouse-totals').innerHTML = Array.from(totals, function (entry) {
        var part = parts.get(entry[0]) || {};
        var total = entry[1];
        return '<tr><td>' + esc([part.code, part.name].filter(Boolean).join(' · ') || entry[0]) + '</td>' +
          [total.onHand, total.reserved, total.available].map(function (count) {
            return '<td>' + esc(format.format(count)) + ' ' + esc(part.unit || '') + '</td>';
          }).join('') +
          (plantMode ? '<td><ul>' + Object.keys(ownerLabels).filter(function (owner) {
            return Object.hasOwn(total.byOwner, owner);
          }).map(function (owner) {
            return '<li>' + esc(ownerLabels[owner]) + ' · ' + esc(format.format(total.byOwner[owner])) +
              ' ' + esc(part.unit || '') + '</li>';
          }).join('') + '</ul></td>' : '') + '<td><ul>' + total.locations.join('') + '</ul></td></tr>';
      }).join('') || '<tr><td colspan="' + (plantMode ? 6 : 5) + '"><div class="empty">' +
        (plantMode ? t('ui.no.stock.at.this.plant') : t('ui.no.longi.stock.in.this.zone')) + '</div></td></tr>';
      var table = document.getElementById('warehouse-locations');
      table.innerHTML = zoneWarehouses.map(function (warehouse) {
        var items = physicalStock(warehouse);
        var owner = ownerLabels[warehouse.inventory_owner || 'unspecified'];
        return '<tr><td><strong>' + esc(warehouse.name) + '</strong><br><span class="muted">' +
          esc(warehouse.code) + '</span></td><td>' + esc(location(warehouse)) +
          '</td><td>' + esc(owner) + '</td><td>' + esc((warehouseLogistics(warehouse).contacts || [])
            .map(warehouseContactName).filter(Boolean).join(', ') || '—') + '</td><td>' + (items
            ? ('<details><summary>' + esc(t('ui.view.stock')) + '</summary><ul>') + items + '</ul></details>'
            : esc(t('parts.noStock'))) + '</td>' +
          '<td><button class="btn btn-sm" data-warehouse-copy="' + esc(warehouse.id) + ('">' + esc(t('ui.copy.details')) + '</button> ') +
          (canManage ? '<button class="btn btn-sm" data-warehouse-edit="' + esc(warehouse.id) + '">' +
            esc(t('common.edit')) + '</button>' : '') + '</td></tr>';
      }).join('') || ('<tr><td colspan="6"><div class="empty">' + esc(t('ui.no.warehouses.in.this.zone')) + '</div></td></tr>');
      table.querySelectorAll('[data-warehouse-copy]').forEach(function (button) {
        button.onclick = function () {
          copyWarehouseDetails(warehouses.find(function (item) { return item.id === button.dataset.warehouseCopy; }));
        };
      });
      table.querySelectorAll('[data-warehouse-edit]').forEach(function (button) {
        button.onclick = function () {
          var warehouse = warehouses.find(function (item) { return item.id === button.dataset.warehouseEdit; });
          openWarehouseModal(sites.get(warehouse.site_id), warehouse, warehouses, render);
        };
      });
    }
    zoneSelect.onchange = refresh;
    plantSelect.onchange = function () {
      var next = '#/warehouses' + (plantSelect.value ? '?plant=' + encodeURIComponent(plantSelect.value) : '');
      state.warehousePlant = '';
      if (window.location.hash === next) refresh();
      else nav(next);
    };
    refresh();
  }

  async function viewParts(view) {
    var canManage = L.can('part.manage', state.profile.role);
    var pr = await sb.from('spare_parts').select('*').order('code');
    if (pr.error) {
      view.innerHTML = '<div class="inline-err">' + esc(pr.error.message) + '</div>';
      return;
    }
    var parts = pr.data || [];
    var wr = await sb.from('warehouses').select('*').order('code');
    var warehouses = wr.error ? [] : (wr.data || []);
    if (wr.error) apiError(wr.error);
    var slr = await sb.from('stock_levels').select('*');
    var stock = slr.error ? [] : (slr.data || []);
    if (slr.error) apiError(slr.error);
    var txr = await sb.from('part_transactions').select('*')
      .order('created_at', { ascending: false }).limit(100);
    var txs = txr.error ? [] : (txr.data || []);
    if (txr.error) apiError(txr.error);
    /* v11 (M9-03): transfers — newest first; silent when the backend
       has not run migration_v11 (state.v11 probe in loadReferenceData). */
    var transfers = [];
    if (state.v11) {
      var tfr = await sb.from('transfers').select('*')
        .order('created_at', { ascending: false }).limit(100);
      transfers = tfr.error ? [] : (tfr.data || []);
      if (tfr.error) apiError(tfr.error);
      var tIds = [];
      transfers.forEach(function (x) {
        [x.requested_by, x.approved_by, x.dispatched_by, x.received_by].forEach(function (u) {
          if (u && tIds.indexOf(u) === -1) tIds.push(u);
        });
      });
      await resolveNames(tIds);
    }

    var partMap = {}; parts.forEach(function (p) { partMap[p.id] = p; });
    var whMap = {}; warehouses.forEach(function (w) { whMap[w.id] = w; });
    var siteMap = {}; state.sites.forEach(function (s) { siteMap[s.id] = s; });
    await resolveNames(txs.map(function (x) { return x.actor_id; }));
    var ticketNos = {};
    var tids = [];
    txs.forEach(function (x) { if (x.ticket_id && tids.indexOf(x.ticket_id) === -1) tids.push(x.ticket_id); });
    if (tids.length) {
      try {
        var tr = await sb.from('tickets').select('id,ticket_no').in('id', tids);
        (tr.data || []).forEach(function (x) { ticketNos[x.id] = x.ticket_no; });
      } catch (e) {}
    }

    /* catalog */
    var catRows = parts.map(function (p) {
      return '<tr><td class="tnum">' + esc(p.code) + '</td>' +
        '<td><b>' + esc(p.name) + '</b></td>' +
        '<td class="muted">' + esc(p.category || '—') + '</td>' +
        '<td class="muted">' + esc(p.unit || '—') + '</td>' +
        '<td>' + badge((p.owner || 'longi') === 'customer' ? 'contract' : 'sla-ok',
            t('parts.owner.' + (p.owner || 'longi'))) + '</td>' +
        '<td>' + (canManage
            ? '<button class="btn btn-sm" data-partedit="' + p.id + '">' + esc(t('common.edit')) + '</button> ' +
              '<button class="btn btn-sm btn-danger" data-partdel="' + p.id + '">' + esc(t('common.delete')) + '</button>'
            : '<span class="muted">—</span>') + '</td></tr>';
    }).join('');

    /* warehouse tree + stock */
    var whChildren = {};
    warehouses.forEach(function (w) {
      var k = w.parent_warehouse_id || '__root';
      (whChildren[k] = whChildren[k] || []).push(w);
    });
    function stockRowsFor(whId) {
      return stock.filter(function (s) { return s.warehouse_id === whId; }).map(function (s) {
        var p = partMap[s.part_id] || {};
        var qty = Number(s.qty), min = s.min_qty == null ? null : Number(s.min_qty);
        /* v6.4: TechCRM 3-state stock badge (OK/low/critical).
           v12 (M9-06): the badge follows available stock (on hand −
           reserved); a non-zero hold is shown next to the on-hand qty. */
        var resv = state.v12 ? (Number(s.reserved_qty) || 0) : 0;
        var avail = state.v12 ? L.availableStock(s.qty, s.reserved_qty) : qty;
        var st = L.stockStatus(avail, min);
        var stCls = st === 'critical' ? 'sla-breached' : st === 'low' ? 'sla-warning' : 'sla-ok';
        var cls = st === 'ok' ? '' : (st === 'critical' ? 'low-stock-red' : 'low-stock-amber');
        /* v11 (M9-03): per-stock transfer entry — admin anywhere, PM only
           for this warehouse's project (scope checked in logic.js). */
        var canTfr = state.v11 && L.canCreateTransfer(state.profile, (whMap[whId] || {}).site_id);
        return '<tr class="' + cls + '"><td></td>' +
          '<td><b>' + esc(p.code || '—') + '</b> ' + esc(p.name || '') + '</td>' +
          '<td class="tnum">' + esc(String(s.qty)) + ' ' + esc(p.unit || '') +
          (resv > 0 ? ' <span class="muted">(' +
            esc(t('parts.stock.reserved').replace('{n}', String(resv))) + ')</span>' : '') + '</td>' +
          '<td class="muted">' + esc(min == null ? '—' : String(s.min_qty)) + '</td>' +
          '<td>' + badge(stCls, t('parts.stock.' + st)) + '</td>' +
          '<td>' + (canTfr
            ? '<button class="btn btn-sm" data-transfer="' + whId + '::' + s.part_id + '">' +
              esc(t('transfer.button')) + '</button>'
            : '') + '</td></tr>';
      }).join('');
    }
    var whHtml = '';
    (function walk(k, depth) {
      (whChildren[k] || []).forEach(function (w) {
        var site = siteMap[w.site_id];
        whHtml += '<tr><td style="padding-left:' + (12 + depth * 26) + 'px"><b>' + esc(w.code) + '</b> — ' +
          esc(w.name) + '<br><span class="muted" style="font-size:12px">' +
          esc(site ? site.code + ' — ' + site.name : t('parts.noSite')) + '</span></td>' +
          '<td></td><td></td><td></td><td></td>' +
          '<td>' + (canManage
            ? '<button class="btn btn-sm" data-whedit="' + w.id + '">' + esc(t('common.edit')) + '</button> ' +
              '<button class="btn btn-sm btn-danger" data-whdel="' + w.id + '">' + esc(t('common.delete')) + '</button>'
            : '<span class="muted">—</span>') + '</td></tr>';
        var sRows = stockRowsFor(w.id);
        whHtml += sRows ||
          '<tr><td></td><td colspan="4"><span class="muted">' + esc(t('parts.noStock')) + '</span></td><td></td></tr>';
        walk(w.id, depth + 1);
      });
    })('__root', 0);

    /* ledger */
    var ledgerRows = txs.map(function (x) {
      var p = partMap[x.part_id] || {};
      var w = whMap[x.warehouse_id] || {};
      var isIssue = Number(x.qty_delta) < 0;
      /* v11 (M9-03): transfer ledger rows (transfer_id set) get their own
         badge — transfer out / transfer in — instead of issue / return. */
      var isTfr = !!x.transfer_id;
      var txKey = isTfr ? (isIssue ? 'parts.tx.transferOut' : 'parts.tx.transferIn')
                        : (isIssue ? 'parts.tx.issue' : 'parts.tx.return');
      var tno = ticketNos[x.ticket_id];
      return '<tr><td class="muted">' + esc(fmtDate(x.created_at)) + '</td>' +
        '<td>' + badge(isIssue ? 'pri-high' : 'sla-ok', t(txKey)) + '</td>' +
        '<td><b>' + esc(p.code || '—') + '</b> ' + esc(p.name || '') + '</td>' +
        '<td class="tnum">' + esc(String(Math.abs(Number(x.qty_delta)))) + ' ' + esc(p.unit || '') + '</td>' +
        '<td class="muted">' + esc(w.code || '—') + '</td>' +
        '<td>' + (isTfr
            ? '<span class="tnum">' + esc(String(x.transfer_id).slice(0, 8)) + '</span>'
            : (tno != null
              ? '<a href="#/ticket/' + x.ticket_id + '">' + esc(L.formatTicketNo(tno)) + '</a>'
              : '<span class="muted">—</span>')) + '</td>' +
        '<td class="muted">' + esc(displayName(x.actor_id)) + '</td>' +
        '<td class="muted">' + esc(x.note || '—') + '</td></tr>';
    }).join('');

    /* v11 (M9-03): transfer list — newest first, row click opens detail.
       Action buttons follow the transfer's status and the viewer's role. */
    var transferRows = transfers.map(function (x) {
      var p = partMap[x.part_id] || {};
      var fw = whMap[x.from_warehouse_id] || {};
      var tw = whMap[x.to_warehouse_id] || {};
      var stCls = x.status === 'pending' ? 'sla-warning'
        : x.status === 'approved' ? 'contract'
        : x.status === 'dispatched' ? 'pri-high'
        : x.status === 'received' ? 'sla-ok' : 'sla-breached';
      var acts = '';
      if (x.status === 'pending' && L.canApproveTransfer(state.profile))
        acts += '<button class="btn btn-sm" data-tf-approve="' + x.id + '">' + esc(t('transfer.approve')) + '</button> ' +
          '<button class="btn btn-sm btn-danger" data-tf-reject="' + x.id + '">' + esc(t('transfer.reject')) + '</button>';
      else if (x.status === 'approved' && L.canDispatchTransfer(state.profile, fw.site_id))
        acts += '<button class="btn btn-sm" data-tf-dispatch="' + x.id + '">' + esc(t('transfer.dispatch')) + '</button>';
      else if (x.status === 'dispatched' && L.canReceiveTransfer(state.profile, tw.site_id))
        acts += '<button class="btn btn-sm" data-tf-receive="' + x.id + '">' + esc(t('transfer.receive')) + '</button>';
      /* v13: cancel — the requester (or an admin) may cancel a pending
         or approved transfer. Independent of the approve/dispatch/
         receive buttons above: a PM requester sees Cancel here even
         though they cannot approve their own transfer. */
      if (state.v13 && (x.status === 'pending' || x.status === 'approved') && L.canCancelTransfer(state.profile, x))
        acts += (acts ? ' ' : '') + '<button class="btn btn-sm btn-danger" data-tf-cancel="' + x.id + '">' + esc(t('transfer.cancel')) + '</button>';
      return '<tr data-tf-row="' + x.id + '"><td class="tnum">' + esc(String(x.id).slice(0, 8)) + '</td>' +
        '<td class="muted">' + esc(fmtDate(x.created_at)) + '</td>' +
        '<td><b>' + esc(p.code || '—') + '</b> ' + esc(p.name || '') + '</td>' +
        '<td class="tnum">' + esc(String(x.qty)) + ' ' + esc(p.unit || '') + '</td>' +
        '<td class="muted">' + esc(fw.code || '—') + '</td>' +
        '<td class="muted">' + esc(tw.code || '—') + '</td>' +
        '<td>' + badge(stCls, t('transfer.status.' + x.status)) + '</td>' +
        '<td class="muted">' + esc(displayName(x.requested_by)) + '</td>' +
        '<td>' + (acts || '<span class="muted">—</span>') + '</td></tr>';
    }).join('');

    view.innerHTML =
      '<div class="page-head"><h1>' + esc(t('parts.title')) + '</h1>' +
      (canManage
        ? '<div style="display:flex;gap:8px">' +
          '<button class="btn" id="part-import">⇪ ' + esc(t('parts.import')) + '</button>' +
          '<button class="btn btn-primary" id="part-new">+ ' + esc(t('parts.newPart')) + '</button></div>'
        : '') +
      '</div>' +
      '<div class="card"><h2>' + esc(t('parts.stockStatus')) + '</h2>' +
        '<input type="text" id="part-xsearch" class="input" style="max-width:420px;margin-bottom:10px" placeholder="' +
        esc(t('parts.searchAllPh')) + '">' +
        '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
        '<th>' + esc(t('parts.name')) + '</th><th>' + esc(t('parts.warehouse')) + '</th>' +
        '<th>' + esc(t('parts.qty')) + '</th><th>' + esc(t('parts.stock')) + '</th>' +
        '<th>' + esc(t('parts.owner')) + '</th></tr></thead>' +
        '<tbody id="part-xresults"><tr><td colspan="5"><div class="empty muted">' +
        esc(t('parts.searchAllPh')) + '</div></td></tr></tbody></table></div></div>' +
      '<div class="card"><h2>' + esc(t('parts.catalog')) + '</h2>' +
        '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
        '<th>' + esc(t('parts.code')) + '</th><th>' + esc(t('parts.name')) + '</th>' +
        '<th>' + esc(t('parts.category')) + '</th><th>' + esc(t('parts.unit')) + '</th>' +
        '<th>' + esc(t('parts.owner')) + '</th>' +
        '<th>' + esc(t('common.actions')) + '</th></tr></thead><tbody>' + catRows + '</tbody></table></div></div>' +
      '<div class="card"><h2>' + esc(t('parts.warehouses')) + '</h2>' +
        '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
        '<th>' + esc(t('parts.warehouse')) + '</th><th>' + esc(t('parts.name')) + '</th>' +
        '<th>' + esc(t('parts.qty')) + '</th><th>' + esc(t('parts.minQty')) + '</th>' +
        '<th>' + esc(t('parts.stock')) + '</th><th>' + esc(t('common.actions')) + '</th>' +
        '</tr></thead><tbody>' + (whHtml || '<tr><td colspan="6"><div class="empty">—</div></td></tr>') +
        '</tbody></table></div></div>' +
      '<div class="card"><h2>' + esc(t('parts.ledger')) + '</h2>' +
        '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
        '<th>' + esc(t('common.createdAt')) + '</th><th>' + esc(t('parts.tx.type')) + '</th>' +
        '<th>' + esc(t('parts.name')) + '</th><th>' + esc(t('parts.qty')) + '</th>' +
        '<th>' + esc(t('parts.warehouse')) + '</th><th>' + esc(t('parts.tx.ticket')) + '</th>' +
        '<th>' + esc(t('parts.tx.actor')) + '</th><th>' + esc(t('parts.tx.note')) + '</th>' +
        '</tr></thead><tbody>' + (ledgerRows || '<tr><td colspan="8"><div class="empty">—</div></td></tr>') +
        '</tbody></table></div></div>' +
      /* v11 (M9-03): transfer list — hidden entirely until migration_v11. */
      (state.v11 ? '<div class="card"><h2>' + esc(t('transfer.title')) + '</h2>' +
        '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
        '<th>' + esc(t('transfer.no')) + '</th><th>' + esc(t('common.createdAt')) + '</th><th>' + esc(t('transfer.part')) + '</th>' +
        '<th>' + esc(t('transfer.qty')) + '</th><th>' + esc(t('transfer.from')) + '</th>' +
        '<th>' + esc(t('transfer.to')) + '</th><th>' + esc(t('common.status')) + '</th>' +
        '<th>' + esc(t('transfer.requestedBy')) + '</th><th>' + esc(t('common.actions')) + '</th>' +
        '</tr></thead><tbody>' + (transferRows || '<tr><td colspan="9"><div class="empty">' +
        esc(t('transfer.noTransfers')) + '</div></td></tr>') +
        '</tbody></table></div></div>' : '');

    /* v6.4: cross-warehouse part search — which warehouse holds this part. */
    (function () {
      var inp = document.getElementById('part-xsearch');
      var out = document.getElementById('part-xresults');
      if (!inp || !out) return;
      inp.oninput = function () {
        var q = inp.value.trim().toLowerCase();
        if (q.length < 2) {
          out.innerHTML = '<tr><td colspan="5"><div class="empty muted">' +
            esc(t('parts.searchAllPh')) + '</div></td></tr>';
          return;
        }
        var rows = [];
        stock.forEach(function (s) {
          var p = partMap[s.part_id] || {};
          var w = whMap[s.warehouse_id] || {};
          var hay = ((p.code || '') + ' ' + (p.name || '')).toLowerCase();
          if (hay.indexOf(q) === -1) return;
          /* v12 (M9-06): badge follows available stock; show the hold. */
          var resv = state.v12 ? (Number(s.reserved_qty) || 0) : 0;
          var st = L.stockStatus(state.v12 ? L.availableStock(s.qty, s.reserved_qty) : s.qty, s.min_qty);
          rows.push('<tr><td><b>' + esc(p.code || '—') + '</b> ' + esc(p.name || '') + '</td>' +
            '<td class="muted">' + esc(w.code ? w.code + ' — ' + w.name : '—') + '</td>' +
            '<td class="tnum">' + esc(String(s.qty)) + ' ' + esc(p.unit || '') +
            (resv > 0 ? ' <span class="muted">(' +
              esc(t('parts.stock.reserved').replace('{n}', String(resv))) + ')</span>' : '') + '</td>' +
            '<td>' + badge(st === 'critical' ? 'sla-breached' : st === 'low' ? 'sla-warning' : 'sla-ok',
              t('parts.stock.' + st)) + '</td>' +
            '<td>' + esc(t('parts.owner.' + (p.owner || 'longi'))) + '</td></tr>');
        });
        out.innerHTML = rows.length ? rows.join('')
          : '<tr><td colspan="5"><div class="empty">' + esc(t('common.noResults')) + '</div></td></tr>';
      };
    })();

    if (canManage) {
      document.getElementById('part-new').onclick = function () {
        openPartModal(null, function () { render(); });
      };
      document.getElementById('part-import').onclick = function () {
        openPartsImportModal(warehouses, function () { render(); });
      };
    }
    view.querySelectorAll('[data-partedit]').forEach(function (b) {
      b.onclick = function () {
        var p = parts.find(function (x) { return x.id === b.getAttribute('data-partedit'); });
        openPartModal(p, function () { render(); });
      };
    });
    view.querySelectorAll('[data-partdel]').forEach(function (b) {
      b.onclick = function () {
        var p = parts.find(function (x) { return x.id === b.getAttribute('data-partdel'); });
        deletePart(p, function () { render(); });
      };
    });
    view.querySelectorAll('[data-whedit]').forEach(function (b) {
      b.onclick = function () {
        var w = warehouses.find(function (x) { return x.id === b.getAttribute('data-whedit'); });
        openWarehouseModal(null, w, warehouses, function () { render(); });
      };
    });
    view.querySelectorAll('[data-whdel]').forEach(function (b) {
      b.onclick = function () {
        var w = warehouses.find(function (x) { return x.id === b.getAttribute('data-whdel'); });
        deleteWarehouse(w, function () { render(); });
      };
    });
    /* v11 (M9-03): transfer actions. Row click opens the detail dialog;
       the action buttons do the in-place step (approve / dispatch dialog
       / receipt confirm); reject opens the detail dialog, where the
       reason is entered. */
    view.querySelectorAll('[data-transfer]').forEach(function (b) {
      b.onclick = function () {
        var kv = b.getAttribute('data-transfer').split('::');
        var w = warehouses.find(function (x) { return x.id === kv[0]; });
        var p = parts.find(function (x) { return x.id === kv[1]; });
        var s = stock.find(function (x) { return x.warehouse_id === kv[0] && x.part_id === kv[1]; });
        if (w && p) openTransferCreateDialog(w, p, s, warehouses, siteMap, function () { render(); });
      };
    });
    view.querySelectorAll('[data-tf-row]').forEach(function (r) {
      r.onclick = function (e) {
        if (e.target.closest('button')) return;
        var id = r.getAttribute('data-tf-row');
        var tr = transfers.find(function (x) { return x.id === id; });
        if (tr) openTransferDetailDialog(tr, partMap, whMap, function () { render(); });
      };
    });
    view.querySelectorAll('[data-tf-approve]').forEach(function (b) {
      b.onclick = async function () {
        try {
          var r = await sb.rpc('approve_transfer', { p_transfer_id: b.getAttribute('data-tf-approve') });
          if (r.error) throw r.error;
          toast(t('transfer.approved'), 'ok'); render();
        } catch (e) { apiError(e); }
      };
    });
    view.querySelectorAll('[data-tf-reject]').forEach(function (b) {
      b.onclick = function () {
        var tr = transfers.find(function (x) { return x.id === b.getAttribute('data-tf-reject'); });
        if (tr) openTransferDetailDialog(tr, partMap, whMap, function () { render(); });
      };
    });
    view.querySelectorAll('[data-tf-dispatch]').forEach(function (b) {
      b.onclick = function () {
        var tr = transfers.find(function (x) { return x.id === b.getAttribute('data-tf-dispatch'); });
        if (tr) openTransferDispatchDialog(tr, partMap, whMap, function () { render(); });
      };
    });
    view.querySelectorAll('[data-tf-receive]').forEach(function (b) {
      b.onclick = function () {
        /* v9.2.1: window.confirm blocks the JS thread and hangs in
           automated browsers (same as v9.1 #6) — use the in-app modal. */
        var closeCf = openModal(t('transfer.receive'), t('transfer.receiveConfirm'),
          '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
          '<button class="btn btn-primary" id="m-ok">' + esc(t('common.confirm')) + '</button>');
        document.getElementById('m-cancel').onclick = closeCf;
        document.getElementById('m-ok').onclick = async function () {
          try {
            var r = await sb.rpc('receive_transfer', { p_transfer_id: b.getAttribute('data-tf-receive') });
            if (r.error) throw r.error;
            closeCf(); toast(t('transfer.received'), 'ok'); render();
          } catch (e) { closeCf(); apiError(e); }
        };
      };
    });
    /* v13: cancel a pending/approved transfer (requester or admin).
       In-app confirm modal, same pattern as receive above. */
    view.querySelectorAll('[data-tf-cancel]').forEach(function (b) {
      b.onclick = function () {
        var closeCf = openModal(t('transfer.cancel'), t('transfer.cancelConfirm'),
          '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
          '<button class="btn btn-danger" id="m-ok">' + esc(t('transfer.cancel')) + '</button>');
        document.getElementById('m-cancel').onclick = closeCf;
        document.getElementById('m-ok').onclick = async function () {
          try {
            var r = await sb.rpc('cancel_transfer', { p_transfer_id: b.getAttribute('data-tf-cancel') });
            if (r.error) throw r.error;
            closeCf(); toast(t('transfer.cancelled'), 'ok'); render();
          } catch (e) { closeCf(); apiError(e); }
        };
      };
    });
  }

  /* ================= v11 (M9-03): cross-warehouse transfers ================= */
  /* uploadTransferPhoto(transferId, file) → storage path. Mirrors
     uploadPhoto() but writes to the transfer-photos bucket and keeps no
     ticket_attachments row — the path lives on the transfers row. */
  async function uploadTransferPhoto(transferId, file) {
    var path = L.transferPhotoPath(transferId, file.name);
    var up = await sb.storage.from('transfer-photos').upload(path, file, {
      contentType: file.type || 'application/octet-stream', upsert: true
    });
    if (up.error) throw up.error;
    return path;
  }

  /* transferPhotoUrls(paths) → [{path, url}] signed URLs for the detail
     dialog gallery. Mirrors the renderGallery signed-URL loop. */
  async function transferPhotoUrls(paths) {
    var out = [];
    for (var i = 0; i < (paths || []).length; i++) {
      var url = null;
      try {
        var s = await sb.storage.from('transfer-photos').createSignedUrl(paths[i], 3600);
        if (!s.error) url = s.data.signedUrl;
      } catch (e) {}
      out.push({ path: paths[i], url: url });
    }
    return out;
  }

  /* transferWhLabel(w, siteMap) → "WH-EU-01 — Central (IT-MDC-01)" or
     "WH-EU-01 — Central (无项目（中央仓）)" for a central warehouse. */
  function transferWhLabel(w, siteMap) {
    if (!w) return '—';
    var site = siteMap && siteMap[w.site_id];
    return w.code + ' — ' + w.name + ' (' + (site ? site.code : t('parts.noSite')) + ')';
  }

  function openTransferCreateDialog(fromWh, part, stockRow, warehouses, siteMap, done) {
    var onHand = stockRow ? Number(stockRow.qty) : null;
    /* v9.2.4: validate against AVAILABLE stock (on hand − reserved), not
       on-hand. With the v12 reserve model a transfer created for
       reserved stock passes the create check and then fails at approval
       with the (now translated) insufficient-stock error. The low-stock
       warning below still uses on-hand — it is about physical stock vs
       the safety level. */
    var avail = (state.v12 && stockRow) ? L.availableStock(stockRow.qty, stockRow.reserved_qty) : onHand;
    var minQty = stockRow && stockRow.min_qty != null ? Number(stockRow.min_qty) : null;
    var targets = warehouses.filter(function (w) { return w.id !== fromWh.id; });
    var body =
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('transfer.part')) + '</label>' +
          '<input type="text" value="' + esc(part.code + ' — ' + part.name) + '" disabled></div>' +
        '<div class="field"><label>' + esc(t('transfer.from')) + '</label>' +
          '<input type="text" value="' + esc(transferWhLabel(fromWh, siteMap)) + '" disabled></div>' +
      '</div>' +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('transfer.to')) + '<span class="req">*</span></label>' +
          '<select id="tf-to">' + targets.map(function (w) {
            return '<option value="' + w.id + '">' + esc(transferWhLabel(w, siteMap)) + '</option>';
          }).join('') + '</select></div>' +
        '<div class="field"><label>' + esc(t('transfer.qty')) + '<span class="req">*</span></label>' +
          '<input type="number" id="tf-qty" value="1" min="1" step="1">' +
          '<div class="muted" style="font-size:12px;margin-top:4px">' +
            esc(t('parts.stockAvailable').replace('{n}', String(avail == null ? '—' : avail)) + ' ' + (part.unit || '')) +
          '</div></div>' +
      '</div>' +
      '<div class="field"><label>' + esc(t('transfer.note')) + '</label>' +
        '<input type="text" id="tf-note" placeholder="' + esc(t('transfer.notePh')) + '"></div>' +
      '<div id="tf-warn" class="inline-err" style="display:none"></div>';
    var close = openModal(t('transfer.button'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    var qtyEl = document.getElementById('tf-qty');
    var warnEl = document.getElementById('tf-warn');
    qtyEl.oninput = function () {
      var q = Number(qtyEl.value);
      if (q > 0 && L.transferWarnsLowStock(q, onHand, minQty)) {
        warnEl.textContent = t('transfer.lowStockWarn')
          .replace('{a}', String(onHand)).replace('{m}', String(minQty));
        warnEl.style.display = '';
      } else warnEl.style.display = 'none';
    };
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var toId = document.getElementById('tf-to').value;
        var qty = Number(qtyEl.value);
        var err = L.transferQtyCheck(qty, avail);
        if (err === 'invalid') { toast(t('transfer.qtyInvalid'), 'error'); btn.disabled = false; return; }
        if (err === 'over') { toast(t('transfer.overStock').replace('{n}', String(avail)), 'error'); btn.disabled = false; return; }
        if (!toId) { toast(t('new.fillRequired'), 'error'); btn.disabled = false; return; }
        var r = await sb.rpc('create_transfer', {
          p_part_id: part.id, p_qty: qty, p_from_warehouse_id: fromWh.id,
          p_to_warehouse_id: toId, p_note: document.getElementById('tf-note').value.trim() || null
        });
        if (r.error) throw r.error;
        close(); toast(t('transfer.created'), 'ok'); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  async function openTransferDetailDialog(tr, partMap, whMap, done) {
    var p = partMap[tr.part_id] || {};
    var fw = whMap[tr.from_warehouse_id] || {};
    var tw = whMap[tr.to_warehouse_id] || {};
    var stCls = tr.status === 'pending' ? 'sla-warning'
      : tr.status === 'approved' ? 'contract'
      : tr.status === 'dispatched' ? 'pri-high'
      : tr.status === 'received' ? 'sla-ok' : 'sla-breached';
    function row(k, v) {
      return '<tr><td class="muted" style="width:130px">' + esc(k) + '</td><td>' + v + '</td></tr>';
    }
    function who(id, at) {
      return id ? esc(displayName(id)) + (at ? ' · ' + esc(fmtDate(at)) : '') : '—';
    }
    var body =
      '<table class="tbl"><tbody>' +
      row(t('transfer.no'), '<span class="tnum">' + esc(String(tr.id).slice(0, 8)) + '</span>') +
      row(t('transfer.part'), '<b>' + esc(p.code || '—') + '</b> ' + esc(p.name || '')) +
      row(t('transfer.qty'), esc(String(tr.qty)) + ' ' + esc(p.unit || '')) +
      row(t('transfer.from'), esc(fw.code || '—') + ' — ' + esc(fw.name || '')) +
      row(t('transfer.to'), esc(tw.code || '—') + ' — ' + esc(tw.name || '')) +
      row(t('common.status'), badge(stCls, t('transfer.status.' + tr.status))) +
      row(t('transfer.requestedBy'), who(tr.requested_by, tr.created_at)) +
      row(t('transfer.approvedBy'), who(tr.approved_by, tr.approved_at)) +
      row(t('transfer.dispatchedBy'), who(tr.dispatched_by, tr.dispatched_at)) +
      row(t('transfer.receivedBy'), who(tr.received_by, tr.received_at)) +
      (tr.cancelled_by ? row(t('transfer.cancelledBy'), who(tr.cancelled_by, tr.cancelled_at)) : '') +
      (tr.delivery_method ? row(t('transfer.deliveryMethod'), esc(t('transfer.delivery.' + tr.delivery_method))) : '') +
      (tr.tracking_no ? row(t('transfer.trackingNo'), esc(tr.tracking_no)) : '') +
      (tr.note ? row(t('transfer.note'), esc(tr.note)) : '') +
      (tr.reject_reason ? row(t('transfer.rejectReason'), esc(tr.reject_reason)) : '') +
      '</tbody></table>' +
      '<h3 style="margin-top:14px">' + esc(t('transfer.photos')) + '</h3>' +
      '<div id="tf-photos"><div class="empty">' + esc(t('common.loading')) + '</div></div>' +
      (tr.status === 'pending' && L.canApproveTransfer(state.profile)
        ? '<div class="field" style="margin-top:14px"><label>' + esc(t('transfer.rejectReason')) + '</label>' +
          '<input type="text" id="tf-reason" placeholder="' + esc(t('transfer.rejectReasonPh')) + '"></div>'
        : '');
    var foot = '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>';
    if (tr.status === 'pending' && L.canApproveTransfer(state.profile))
      foot += '<button class="btn btn-danger" id="tf-reject-btn">' + esc(t('transfer.reject')) + '</button>' +
        '<button class="btn btn-primary" id="tf-approve-btn">' + esc(t('transfer.approve')) + '</button>';
    if (tr.status === 'approved' && L.canDispatchTransfer(state.profile, fw.site_id))
      foot += '<button class="btn btn-primary" id="tf-dispatch-btn">' + esc(t('transfer.dispatch')) + '</button>';
    if (tr.status === 'dispatched' && L.canReceiveTransfer(state.profile, tw.site_id))
      foot += '<button class="btn btn-primary" id="tf-receive-btn">' + esc(t('transfer.receive')) + '</button>';
    /* v13: cancel — requester or admin, pending or approved. */
    if (state.v13 && (tr.status === 'pending' || tr.status === 'approved') && L.canCancelTransfer(state.profile, tr))
      foot += '<button class="btn btn-danger" id="tf-cancel-btn">' + esc(t('transfer.cancel')) + '</button>';
    var close = openModal(t('transfer.detail'), body, foot);
    document.getElementById('m-cancel').onclick = close;
    var ab = document.getElementById('tf-approve-btn');
    if (ab) ab.onclick = async function () {
      ab.disabled = true;
      try {
        var r = await sb.rpc('approve_transfer', { p_transfer_id: tr.id });
        if (r.error) throw r.error;
        close(); toast(t('transfer.approved'), 'ok'); done();
      } catch (e) { apiError(e); ab.disabled = false; }
    };
    var rb = document.getElementById('tf-reject-btn');
    if (rb) rb.onclick = function () {
      /* Read the reason before the confirm modal replaces this dialog. */
      var reason = document.getElementById('tf-reason').value.trim();
      if (!reason) { toast(t('new.fillRequired'), 'error'); return; }
      /* v9.2.1: window.confirm blocks the JS thread and hangs in
         automated browsers (same as v9.1 #6) — use the in-app modal. */
      var closeCf = openModal(t('transfer.reject'), t('transfer.rejectConfirm'),
        '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
        '<button class="btn btn-danger" id="m-ok">' + esc(t('transfer.reject')) + '</button>');
      document.getElementById('m-cancel').onclick = closeCf;
      document.getElementById('m-ok').onclick = async function () {
        try {
          /* reject_transfer takes the reason as p_note (migration_v11). */
          var r = await sb.rpc('reject_transfer', { p_transfer_id: tr.id, p_note: reason });
          if (r.error) throw r.error;
          closeCf(); toast(t('transfer.rejected'), 'ok'); done();
        } catch (e) { closeCf(); apiError(e); }
      };
    };
    var db = document.getElementById('tf-dispatch-btn');
    if (db) db.onclick = function () {
      close(); openTransferDispatchDialog(tr, partMap, whMap, done);
    };
    var cb = document.getElementById('tf-receive-btn');
    if (cb) cb.onclick = function () {
      /* v9.2.1: window.confirm blocks the JS thread and hangs in
         automated browsers (same as v9.1 #6) — use the in-app modal. */
      var closeCf = openModal(t('transfer.receive'), t('transfer.receiveConfirm'),
        '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
        '<button class="btn btn-primary" id="m-ok">' + esc(t('common.confirm')) + '</button>');
      document.getElementById('m-cancel').onclick = closeCf;
      document.getElementById('m-ok').onclick = async function () {
        try {
          var r = await sb.rpc('receive_transfer', { p_transfer_id: tr.id });
          if (r.error) throw r.error;
          closeCf(); toast(t('transfer.received'), 'ok'); done();
        } catch (e) { closeCf(); apiError(e); }
      };
    };
    /* v13: cancel from the detail dialog (requester or admin). */
    var xb = document.getElementById('tf-cancel-btn');
    if (xb) xb.onclick = function () {
      var closeCf = openModal(t('transfer.cancel'), t('transfer.cancelConfirm'),
        '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
        '<button class="btn btn-danger" id="m-ok">' + esc(t('transfer.cancel')) + '</button>');
      document.getElementById('m-cancel').onclick = closeCf;
      document.getElementById('m-ok').onclick = async function () {
        try {
          var r = await sb.rpc('cancel_transfer', { p_transfer_id: tr.id });
          if (r.error) throw r.error;
          closeCf(); close(); toast(t('transfer.cancelled'), 'ok'); done();
        } catch (e) { closeCf(); apiError(e); }
      };
    };
    /* Proof photos load after the modal opens (same pattern as the
       ticket photo gallery) so the dialog never blocks on signed URLs. */
    var photos = await transferPhotoUrls(tr.photo_paths || []);
    var phEl = document.getElementById('tf-photos');
    if (phEl) phEl.innerHTML = photos.length
      ? '<div class="gallery">' + photos.map(function (it) {
          return it.url
            ? '<div class="photo"><a href="' + esc(it.url) + '" target="_blank" rel="noopener"><img src="' +
              esc(it.url) + '" alt=""></a></div>'
            : '<div class="photo"><div class="empty">—</div></div>';
        }).join('') + '</div>'
      : '<div class="empty">' + esc(t('transfer.noPhotos')) + '</div>';
  }

  function openTransferDispatchDialog(tr, partMap, whMap, done) {
    var p = partMap[tr.part_id] || {};
    var fw = whMap[tr.from_warehouse_id] || {};
    var tw = whMap[tr.to_warehouse_id] || {};
    var body =
      '<p class="muted">' + esc((p.code || '') + ' — ' + (p.name || '') + ' × ' + String(tr.qty) +
        ' · ' + (fw.code || '') + ' → ' + (tw.code || '')) + '</p>' +
      '<div class="field"><label>' + esc(t('transfer.deliveryMethod')) + '<span class="req">*</span></label>' +
        '<label style="display:block;margin:4px 0"><input type="radio" name="tf-method" value="courier" checked> ' +
          esc(t('transfer.delivery.courier')) + '</label>' +
        '<label style="display:block;margin:4px 0"><input type="radio" name="tf-method" value="self_carry"> ' +
          esc(t('transfer.delivery.self_carry')) + '</label></div>' +
      '<div class="field" id="tf-tracking-wrap"><label>' + esc(t('transfer.trackingNo')) + '<span class="req">*</span></label>' +
        '<input type="text" id="tf-tracking" placeholder="' + esc(t('transfer.trackingNoPh')) + '"></div>' +
      '<div class="field"><label>' + esc(t('transfer.photos')) + '<span class="req">*</span></label>' +
        '<input type="file" id="tf-photos-in" accept="image/*" multiple>' +
        '<div class="muted" style="font-size:12px;margin-top:4px">' + esc(t('transfer.photosHint')) + '</div>' +
        '<div id="tf-preview" style="margin-top:8px"></div></div>';
    var close = openModal(t('transfer.dispatch'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('transfer.dispatch')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    var files = [];
    var input = document.getElementById('tf-photos-in');
    input.onchange = function () {
      files = Array.prototype.slice.call(input.files || []);
      document.getElementById('tf-preview').innerHTML = files.length
        ? files.map(function (f) { return '<div class="muted">• ' + esc(f.name) + '</div>'; }).join('')
        : '';
    };
    document.querySelectorAll('input[name="tf-method"]').forEach(function (r) {
      r.onchange = function () {
        var m = (document.querySelector('input[name="tf-method"]:checked') || {}).value;
        document.getElementById('tf-tracking-wrap').style.display = m === 'courier' ? '' : 'none';
      };
    });
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var method = (document.querySelector('input[name="tf-method"]:checked') || {}).value;
        var tracking = document.getElementById('tf-tracking').value.trim();
        var err = L.transferDispatchCheck(method, tracking, files.length);
        if (err === 'method') { toast(t('new.fillRequired'), 'error'); btn.disabled = false; return; }
        if (err === 'tracking') { toast(t('transfer.trackingRequired'), 'error'); btn.disabled = false; return; }
        if (err === 'photo') { toast(t('transfer.photosRequired'), 'error'); btn.disabled = false; return; }
        /* Upload the proof photos first, then dispatch — the RPC stores
           the paths on the transfer row. Roll back uploads on failure. */
        var paths = [];
        try {
          for (var i = 0; i < files.length; i++) {
            var f = await prepareUploadFile(files[i]);
            paths.push(await uploadTransferPhoto(tr.id, f));
          }
          var r = await sb.rpc('dispatch_transfer', {
            p_transfer_id: tr.id, p_delivery_method: method,
            p_tracking_no: method === 'courier' ? tracking : null,
            p_photo_paths: paths
          });
          if (r.error) throw r.error;
        } catch (e) {
          if (paths.length) { try { await sb.storage.from('transfer-photos').remove(paths); } catch (e2) {} }
          throw e;
        }
        close(); toast(t('transfer.dispatched'), 'ok'); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  function openPartModal(part, done) {
    part = part || {};
    var body =
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('parts.code')) + '<span class="req">*</span></label>' +
          '<input type="text" id="p-code" value="' + esc(part.code || '') + '"></div>' +
        '<div class="field"><label>' + esc(t('parts.name')) + '<span class="req">*</span></label>' +
          '<input type="text" id="p-name" value="' + esc(part.name || '') + '"></div>' +
      '</div>' +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('parts.category')) + '</label>' +
          '<input type="text" id="p-cat" value="' + esc(part.category || '') + '"></div>' +
        '<div class="field"><label>' + esc(t('parts.unit')) + '<span class="req">*</span></label>' +
          '<input type="text" id="p-unit" value="' + esc(part.unit || '') + '"></div>' +
      '</div>' +
      '<div class="field"><label>' + esc(t('parts.owner')) + '</label>' +
        '<select id="p-owner">' +
        ['longi', 'customer'].map(function (k) {
          return '<option value="' + k + '"' + ((part.owner || 'longi') === k ? ' selected' : '') + '>' +
            esc(t('parts.owner.' + k)) + '</option>';
        }).join('') + '</select></div>';
    var close = openModal(part.id ? t('parts.editPart') : t('parts.newPart'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var code = document.getElementById('p-code').value.trim();
        var name = document.getElementById('p-name').value.trim();
        var unit = document.getElementById('p-unit').value.trim();
        /* v7.1 fix: spare_parts.unit is NOT NULL in the DB — block the
           save up front instead of surfacing the raw Postgres error. */
        if (!code || !name || !unit) { toast(t('new.fillRequired'), 'error'); btn.disabled = false; return; }
        var fields = { code: code, name: name,
                       category: document.getElementById('p-cat').value.trim() || null,
                       unit: unit,
                       owner: document.getElementById('p-owner').value };
        var r = part.id
          ? await sb.from('spare_parts').update(fields).eq('id', part.id)
          : await sb.from('spare_parts').insert(fields);
        if (r.error) throw r.error;
        close(); toast(t('parts.saved'), 'ok'); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  async function deletePart(part, done) {
    if (!window.confirm(t('parts.deleteConfirm', { code: part.code }))) return;
    try {
      var r = await sb.from('spare_parts').delete().eq('id', part.id);
      if (r.error) throw r.error;
      toast(t('parts.deleted'), 'ok'); done();
    } catch (e) { apiError(e); }
  }

  async function deletePart(part, done) {
    if (!window.confirm(t('parts.deleteConfirm', { code: part.code }))) return;
    try {
      var r = await sb.from('spare_parts').delete().eq('id', part.id);
      if (r.error) throw r.error;
      toast(t('parts.deleted'), 'ok'); done();
    } catch (e) { apiError(e); }
  }

  /* v3 F1: spare-parts bulk import — paste or upload CSV/TSV ->
     column mapping -> preview -> upsert by part code.
     (Works on v2 tables; does not need migration_v3.) */
  var IMPORT_FIELDS = [
    { key: 'code', req: true }, { key: 'name', req: true },
    { key: 'warehouse_code', req: true }, { key: 'qty', req: true },
    { key: 'category', req: false }, { key: 'unit', req: true }, { key: 'min_qty', req: false },
    /* v6.1: Massimo inventory columns */
    { key: 'owner', req: false }, { key: 'location', req: false },
    { key: 'target_stock', req: false }, { key: 'part_number', req: false },
    { key: 'criticality', req: false }, { key: 'supplier', req: false }
  ];
  /* v6.5: multi-entity import. Each entity: fields (key/req/label/aliases),
     template row, and a run(rec) writer. 'parts' keeps the legacy flow. */
  var IMPORT_ENTITIES = {
    parts: { fields: IMPORT_FIELDS, aliases: {
      /* v6.1: 'id' / 'descriptionen' / 'stockonhand' / 'minstock' match
         Massimo's sheet (ID, Description EN, Stock on hand, Min. stock). */
      code: ['code', 'partcode', 'partno', 'sku', 'itemcode', 'id'],
      name: ['name', 'partname', 'description', 'desc', 'itemname', 'descriptionen'],
      warehouse_code: ['warehousecode', 'warehouse', 'whcode', 'wh', 'location'],
      qty: ['qty', 'quantity', 'stock', 'amount', 'count', 'stockonhand'],
      category: ['category', 'cat', 'type', 'group', 'component'],
      unit: ['unit', 'uom'],
      min_qty: ['minqty', 'min', 'minimum', 'safetystock', 'reorder', 'minstock'],
      owner: ['owner', 'ownership'],
      location: ['locationpalletshelfbin', 'bin', 'shelf', 'pallet'],
      target_stock: ['targetstock'],
      part_number: ['partnumber', 'pn', 'longipn', 'longipotispn', 'potispn'],
      criticality: ['criticality'],
      supplier: ['supplier', 'primarysupplier'] },
      template: 'code,name,warehouse_code,qty,category,unit,min_qty,owner\nBAT-001,Battery module,WH-EU-01,10, ESS,pcs,2,longi' },
    sites: { fields: [
      { key: 'code', req: true, get label() { return t('ui.project.code'); } }, { key: 'name', req: true, get label() { return t('ui.project.name'); } },
      { key: 'country', req: false, get label() { return t('ui.country.2.letter'); } }, { key: 'city', req: false, label: 'City' },
      { key: 'address', req: false, label: 'Address' },
      { key: 'latitude', req: false, label: 'Latitude' }, { key: 'longitude', req: false, label: 'Longitude' },
      { key: 'parent_code', req: false, get label() { return t('ui.parent.site.code'); } },
      { key: 'remote_owner_email', req: false, get label() { return t('ui.remote.owner.email'); } },
      { key: 'description', req: false, label: 'Description' } ], aliases: {
      code: ['code', 'sitecode'], name: ['name', 'sitename'],
      /* v6.1: Massimo's bilingual header normalizes to 'countryiso'. */
      country: ['country', 'countryiso'], city: ['city'], address: ['address'],
      latitude: ['latitude', 'lat'], longitude: ['longitude', 'lng', 'lon'],
      parent_code: ['parentcode', 'parentsitecode', 'parent'],
      remote_owner_email: ['remoteowneremail', 'owneremail', 'owner'],
      description: ['description', 'desc'] },
      template: 'code,name,country,city,latitude,longitude,parent_code,remote_owner_email\nIT-MDC-01,Montalto di Castro,IT,Montalto di Castro,42.35,11.61,IT,,massimo@longi.com' },
    warehouses: { fields: [
      { key: 'code', req: true, get label() { return t('ui.warehouse.code'); } }, { key: 'name', req: true, get label() { return t('ui.warehouse.name'); } },
      { key: 'parent_code', req: false, get label() { return t('ui.parent.warehouse.code'); } },
      { key: 'type', req: false, get label() { return t('ui.type.on.site.off.site'); } },
      { key: 'address', req: false, label: 'Address' },
      { key: 'contact_name', req: false, get label() { return t('ui.contact.name'); } },
      { key: 'contact_phone', req: false, get label() { return t('ui.contact.phone'); } },
      { key: 'contact_email', req: false, get label() { return t('ui.contact.email'); } },
      /* v6.1: prefix match — Massimo's header is the long
         "Delivery notes (opening hours, delivery instructions…)". */
      { key: 'delivery_notes', req: false, get label() { return t('ui.delivery.notes'); }, prefix: true } ], aliases: {
      code: ['code', 'warehousecode'], name: ['name', 'warehousename'],
      parent_code: ['parentcode', 'parentwarehousecode', 'parent'],
      type: ['type', 'warehousetype'], address: ['address'],
      /* v6.1: 'contactperson' / 'mobilephone' / 'email' match Massimo's
         sheet (Contact person, Mobile phone, E-mail). */
      contact_name: ['contactname', 'contactperson'],
      contact_phone: ['contactphone', 'mobilephone', 'mobile'],
      contact_email: ['contactemail', 'email', 'mail'],
      delivery_notes: ['deliverynotes', 'delivery'] },
      template: 'code,name,parent_code,type,address,contact_name,contact_phone\nWH-EU-01,EU central warehouse,,off_site, Rotterdam NL,Jan Jansen,+31101234567' },
    contacts: { fields: [
      { key: 'first_name', req: true, get label() { return t('ui.first.name'); } }, { key: 'last_name', req: false, get label() { return t('ui.last.name'); } },
      { key: 'company', req: false, label: 'Company' }, { key: 'role', req: false, label: 'Role' },
      { key: 'phone', req: false, label: 'Phone' }, { key: 'email', req: false, label: 'Email' },
      /* v6.1: Key People "Group" column → contacts.group_name */
      { key: 'group_name', req: false, label: 'Group' } ], aliases: {
      first_name: ['firstname', 'name', 'givenname'], last_name: ['lastname', 'surname', 'familyname'],
      company: ['company', 'organisation', 'organization'], role: ['role', 'title', 'position'],
      phone: ['phone', 'mobile', 'tel'], email: ['email', 'mail'],
      group_name: ['groupname', 'group'] },
      template: 'first_name,last_name,company,role,phone,email\nMario,Rossi,Rapsody,Field technician,+393331234567,mario.rossi@rapsody.it' },
    contracts: { fields: [
      { key: 'site_code', req: true, get label() { return t('ui.project.code'); } },
      { key: 'response_hours', req: false, get label() { return t('ui.response.hours'); } },
      { key: 'onsite_hours', req: false, get label() { return t('ui.on.site.hours'); } },
      { key: 'resolve_hours', req: false, get label() { return t('ui.resolve.hours'); } },
      { key: 'availability_pct', req: false, get label() { return t('ui.availability.296'); } },
      { key: 'valid_from', req: false, get label() { return t('ui.valid.from.yyyy.mm.dd'); } },
      { key: 'valid_to', req: false, get label() { return t('ui.valid.to.yyyy.mm.dd'); } },
      { key: 'coverage', req: false, label: 'Coverage' },
      { key: 'phone_enabled', req: false, get label() { return t('ui.phone.enabled.true.false'); } },
      { key: 'onsite_enabled', req: false, get label() { return t('ui.on.site.enabled.true.false'); } },
      { key: 'support_24_7', req: false, get label() { return t('ui.24.7.true.false'); } },
      { key: 'penalty_response', req: false, get label() { return t('ui.penalty.response'); } },
      { key: 'penalty_onsite', req: false, get label() { return t('ui.penalty.on.site'); } },
      { key: 'penalty_resolve', req: false, get label() { return t('ui.penalty.resolve'); } } ], aliases: {
      site_code: ['sitecode', 'site', 'code'],
      response_hours: ['responsehours', 'response'], onsite_hours: ['onsitehours', 'onsite'],
      resolve_hours: ['resolvehours', 'resolve'], availability_pct: ['availabilitypct', 'availability'],
      valid_from: ['validfrom', 'from'], valid_to: ['validto', 'to'],
      coverage: ['coverage'], phone_enabled: ['phoneenabled', 'phone'],
      onsite_enabled: ['onsiteenabled', 'onsite'], support_24_7: ['support247', '247'],
      penalty_response: ['penaltyresponse'], penalty_onsite: ['penaltyonsite'],
      penalty_resolve: ['penaltyresolve'] },
      template: 'site_code,response_hours,resolve_hours,availability_pct,valid_from,valid_to,onsite_enabled,support_24_7\nIT-MDC-01,3,5,98,2026-01-01,2028-12-31,true,true' },
    engineers: { fields: [
      { key: 'first_name', req: true, get label() { return t('ui.first.name'); } }, { key: 'last_name', req: false, get label() { return t('ui.last.name'); } },
      { key: 'company', req: false, label: 'Company' }, { key: 'role', req: false, label: 'Role' },
      { key: 'phone', req: false, label: 'Phone' }, { key: 'email', req: false, label: 'Email' },
      /* v6.1: Massimo Engineers sheet columns */
      { key: 'country', req: false, get label() { return t('ui.country.2.letter'); } },
      { key: 'skills', req: false, label: 'Skills' },
      { key: 'cert_level', req: false, get label() { return t('ui.cert.level'); } },
      { key: 'project_scope', req: false, get label() { return t('ui.project.scope.site.names'); } },
      { key: 'language', req: false, label: 'Language' } ], aliases: {
      first_name: ['firstname', 'name', 'givenname'], last_name: ['lastname', 'surname', 'familyname'],
      company: ['company', 'organisation', 'organization'], role: ['role', 'title', 'position'],
      phone: ['phone', 'mobile', 'tel'], email: ['email', 'mail'],
      country: ['country', 'countryiso'], skills: ['skills', 'skill'],
      cert_level: ['certlevel', 'certification', 'cert'],
      project_scope: ['projectscope', 'scope'],
      language: ['language', 'languages', 'lang'] },
      template: 'first_name,last_name,company,role,phone,email\nHassan,Benali,LONGi EU,Field technician,+393331234567,hassan.benali@longi.com' }
  };
  function parseDelimited(text) {
    var lines = String(text || '').replace(/\r\n?/g, '\n').split('\n')
      .filter(function (l) { return l.trim() !== ''; });
    if (!lines.length) return { headers: [], rows: [] };
    var first = lines[0];
    var delim = '\t';
    var counts = [',', ';', '\t'].map(function (d) { return first.split(d).length; });
    if (counts[0] > counts[2] && counts[0] >= counts[1]) delim = ',';
    else if (counts[1] > counts[2] && counts[1] > counts[0]) delim = ';';
    function splitLine(l) {
      var out = [], cur = '', inQ = false;
      for (var i = 0; i < l.length; i++) {
        var c = l[i];
        if (inQ) {
          if (c === '"') {
            if (l[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
          } else cur += c;
        } else if (c === '"') inQ = true;
        else if (c === delim) { out.push(cur); cur = ''; }
        else cur += c;
      }
      out.push(cur);
      return out.map(function (x) { return x.trim(); });
    }
    var headers = splitLine(lines[0]);
    var rows = lines.slice(1).map(splitLine);
    return { headers: headers, rows: rows };
  }
  function guessMapping(headers, fields, aliases) {
    var map = {};
    var norm = headers.map(function (h) { return h.toLowerCase().replace(/[^a-z0-9]/g, ''); });
    (fields || IMPORT_FIELDS).forEach(function (f) {
      var keys = ((aliases || {})[f.key]) || [f.key];
      for (var i = 0; i < norm.length; i++) {
        if (keys.indexOf(norm[i]) !== -1) { map[f.key] = headers[i]; break; }
      }
      /* v6.1: prefix fallback for flagged fields — exact match first,
         so generic headers keep existing behavior. */
      if (map[f.key] == null && f.prefix) {
        for (var j = 0; j < norm.length; j++) {
          var hit = false;
          for (var k = 0; k < keys.length; k++) {
            if (norm[j].indexOf(keys[k]) === 0 && norm[j].length > keys[k].length) { hit = true; break; }
          }
          if (hit) { map[f.key] = headers[j]; break; }
        }
      }
      if (map[f.key] == null) map[f.key] = '';
    });
    return map;
  }
  function openPartsImportModal(warehouses, done) {
    var whByCode = {};
    warehouses.forEach(function (w) { whByCode[(w.code || '').toUpperCase()] = w; });
    var parsed = null, mapping = {};
    var impEntity = 'parts';
    function impFields() { return IMPORT_ENTITIES[impEntity].fields; }
    function impLabel(f) {
      return f.label || t('parts.imp.f.' + f.key);
    }
    var body =
      '<div id="pi-step1">' +
        '<div class="field"><label>' + esc(t('parts.imp.entity')) + '</label>' +
          '<select id="pi-entity">' +
          ['parts', 'sites', 'warehouses', 'contacts', 'contracts', 'engineers'].map(function (k) {
            return '<option value="' + k + '">' + esc(t('parts.imp.entity.' + k)) + '</option>';
          }).join('') + '</select></div>' +
        '<div class="field"><button class="btn btn-sm" id="pi-template">⇩ ' +
          esc(t('parts.imp.template')) + '</button> ' +
          '<span class="muted" id="pi-engnote" style="display:none">' +
          esc(t('parts.imp.engineerNote')) + '</span></div>' +
        '<div class="field"><label>' + esc(t('parts.imp.paste')) + '</label>' +
          '<textarea id="pi-text" rows="6" placeholder="' +
            esc(t('parts.imp.pastePh')) + '"></textarea></div>' +
        '<div class="field"><label>' + esc(t('parts.imp.upload')) + '</label>' +
          '<input type="file" id="pi-file" accept=".csv,.tsv,.txt,.xlsx,.xls"></div>' +
        '<button class="btn btn-primary" id="pi-parse">' + esc(t('parts.imp.parse')) + '</button>' +
      '</div>' +
      '<div id="pi-step2" style="display:none">' +
        '<div class="field"><label>' + esc(t('parts.imp.mapping')) + '</label>' +
          '<div id="pi-map"></div></div>' +
        '<div class="field"><label>' + esc(t('parts.imp.qtyMode')) + '</label>' +
          '<label style="font-weight:400"><input type="radio" name="pi-mode" value="set" checked style="width:auto"> ' +
            esc(t('parts.imp.modeSet')) + '</label><br>' +
          '<label style="font-weight:400"><input type="radio" name="pi-mode" value="add" style="width:auto"> ' +
            esc(t('parts.imp.modeAdd')) + '</label></div>' +
        '<div style="display:flex;gap:8px">' +
          '<button class="btn" id="pi-back1">← ' + esc(t('common.back')) + '</button>' +
          '<button class="btn btn-primary" id="pi-preview">' + esc(t('parts.imp.preview')) + '</button></div>' +
      '</div>' +
      '<div id="pi-step3" style="display:none">' +
        '<div id="pi-summary" style="margin-bottom:10px"></div>' +
        '<div style="overflow-x:auto;max-height:320px;overflow-y:auto"><table class="tbl"><thead><tr>' +
          '<th>#</th><th>' + esc(t('parts.imp.status')) + '</th></tr></thead>' +
          '<tbody id="pi-rows"></tbody></table></div>' +
        '<div style="display:flex;gap:8px;margin-top:12px">' +
          '<button class="btn" id="pi-back2">← ' + esc(t('common.back')) + '</button>' +
          '<button class="btn btn-primary" id="pi-run">' + esc(t('parts.imp.run')) + '</button></div>' +
        '<div id="pi-progress" style="margin-top:10px"></div>' +
      '</div>';
    var close = openModal(t('parts.import'), body, '', true);
    function show(step) {
      [1, 2, 3].forEach(function (n) {
        document.getElementById('pi-step' + n).style.display = n === step ? 'block' : 'none';
      });
    }
    function validateRows() {
      var rows = [];
      var fields = impFields();
      parsed.rows.forEach(function (cells, idx) {
        var rec = {};
        fields.forEach(function (f) {
          var hi = parsed.headers.indexOf(mapping[f.key]);
          rec[f.key] = hi === -1 ? '' : (cells[hi] || '').trim();
        });
        /* v6.1: Key People / Engineers sheets carry a single "Name"
           column — split into first/last for display + writers. */
        if ((impEntity === 'contacts' || impEntity === 'engineers') &&
            rec.first_name && !rec.last_name) {
          var sp = L.splitFullName(rec.first_name);
          rec.first_name = sp.first; rec.last_name = sp.last;
        }
        /* v6.1: Massimo writes "TBD" for unknown emails (3 of 10
           engineers) — a placeholder is "no email", not a row error. */
        if ((impEntity === 'contacts' || impEntity === 'engineers') && rec.email &&
            (L.isNaLike(rec.email) || (rec.email || '').toUpperCase() === 'TBD')) rec.email = '';
        var errs = [];
        fields.forEach(function (f) {
          if (f.req && !rec[f.key]) errs.push(impLabel(f));
        });
        /* entity-specific checks */
        if (impEntity === 'parts') {
          if (rec.warehouse_code && !L.findWarehouse(rec.warehouse_code, warehouses))
            errs.push(t('parts.imp.badWh'));
          if (rec.qty === '' || isNaN(Number(rec.qty))) errs.push(impLabel({ key: 'qty', label: 'qty' }));
          if (rec.min_qty && isNaN(Number(rec.min_qty))) errs.push(impLabel({ key: 'min_qty', label: 'min_qty' }));
          if (rec.target_stock && isNaN(Number(rec.target_stock))) errs.push(impLabel({ key: 'target_stock', label: 'target_stock' }));
          if (rec.owner && !L.normalizeOwner(rec.owner))
            errs.push('owner');
        } else if (impEntity === 'sites') {
          if (rec.latitude && L.parseCoordinate(rec.latitude) == null) errs.push('latitude');
          if (rec.longitude && L.parseCoordinate(rec.longitude) == null) errs.push('longitude');
          if (rec.country && rec.country.length !== 2) errs.push('country');
        } else if (impEntity === 'warehouses') {
          if (rec.type && !L.normalizeWarehouseType(rec.type)) errs.push('type');
        } else if (impEntity === 'contacts' || impEntity === 'engineers') {
          if (rec.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rec.email)) errs.push('email');
        } else if (impEntity === 'contracts') {
          ['response_hours', 'onsite_hours', 'resolve_hours', 'availability_pct'].forEach(function (k) {
            if (rec[k] && isNaN(Number(rec[k]))) errs.push(k);
          });
          ['phone_enabled', 'onsite_enabled', 'support_24_7'].forEach(function (k) {
            if (rec[k] && ['true', 'false', '1', '0', 'yes', 'no'].indexOf(rec[k].toLowerCase()) === -1) errs.push(k);
          });
        }
        rows.push({ rec: rec, errs: errs, line: idx + 2 });
      });
      return rows;
    }
    document.getElementById('pi-file').onchange = function () {
      var f = this.files && this.files[0];
      if (!f) return;
      var setText = function (txt) { document.getElementById('pi-text').value = txt; };
      /* v7.1 fix: Excel workbooks must go through SheetJS — reading them
         as text yields binary garbage. Convert the sheet that matches the
         selected import entity (fallback: first sheet) to CSV and feed
         the existing paste/parse pipeline. */
      if (/\.(xlsx|xls)$/i.test(f.name || '')) {
        if (typeof XLSX === 'undefined') { toast(t('parts.imp.xlsxUnavailable'), 'error'); return; }
        var xrd = new FileReader();
        xrd.onload = function () {
          try {
            var wb = XLSX.read(new Uint8Array(xrd.result), { type: 'array' });
            var names = wb.SheetNames || [];
            if (!names.length) { toast(t('parts.imp.xlsxUnavailable'), 'error'); return; }
            var pick = names.filter(function (n) { return n === impEntity; })[0] ||
              names.filter(function (n) { return n.toLowerCase() === impEntity; })[0] ||
              names[0];
            setText(XLSX.utils.sheet_to_csv(wb.Sheets[pick]));
          } catch (e) { toast(t('parts.imp.xlsxUnavailable'), 'error'); }
        };
        xrd.readAsArrayBuffer(f);
        return;
      }
      var rd = new FileReader();
      rd.onload = function () { setText(rd.result); };
      rd.readAsText(f);
    };
    function currentEntity() { return IMPORT_ENTITIES[impEntity]; }
    document.getElementById('pi-entity').onchange = function () {
      impEntity = this.value;
      document.getElementById('pi-engnote').style.display =
        impEntity === 'engineers' ? 'inline' : 'none';
      /* v6.5: qty set/add mode only makes sense for spare parts. */
      var qm = document.querySelector('input[name="pi-mode"]');
      if (qm) qm.closest('.field').style.display = impEntity === 'parts' ? 'block' : 'none';
    };
    document.getElementById('pi-template').onclick = function () {
      var blob = new Blob([currentEntity().template], { type: 'text/csv;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'import-template-' + impEntity + '.csv';
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
    };
    document.getElementById('pi-parse').onclick = function () {
      parsed = parseDelimited(document.getElementById('pi-text').value);
      if (!parsed.headers.length) { toast(t('parts.imp.empty'), 'error'); return; }
      mapping = guessMapping(parsed.headers, impFields(), currentEntity().aliases);
      document.getElementById('pi-map').innerHTML = impFields().map(function (f) {
        return '<div class="form-row" style="margin-bottom:6px;align-items:center">' +
          '<div style="width:150px;font-weight:600">' + esc(impLabel(f)) +
            (f.req ? '<span class="req">*</span>' : '') + '</div>' +
          '<select id="pi-map-' + f.key + '" style="flex:1">' +
            '<option value="">' + esc(t('common.none')) + '</option>' +
            parsed.headers.map(function (h) {
              return '<option value="' + esc(h) + '"' +
                (mapping[f.key] === h ? ' selected' : '') + '>' + esc(h) + '</option>';
            }).join('') + '</select></div>';
      }).join('');
      show(2);
    };
    document.getElementById('pi-back1').onclick = function () { show(1); };
    document.getElementById('pi-back2').onclick = function () { show(2); };
    document.getElementById('pi-preview').onclick = function () {
      impFields().forEach(function (f) {
        mapping[f.key] = document.getElementById('pi-map-' + f.key).value;
      });
      var missing = impFields().filter(function (f) { return f.req && !mapping[f.key]; });
      if (missing.length) {
        toast(t('parts.imp.mapMissing', { f: missing.map(function (x) { return impLabel(x); }).join(', ') }), 'error');
        return;
      }
      var rows = validateRows();
      var ok = rows.filter(function (r) { return !r.errs.length; }).length;
      document.getElementById('pi-summary').innerHTML =
        '<div class="muted">' + esc(t('parts.imp.summary')
          .replace('{ok}', String(ok)).replace('{bad}', String(rows.length - ok))) + '</div>';
      /* rebuild the header for the selected entity */
      var tbl = document.getElementById('pi-rows').closest('table');
      tbl.querySelector('thead').innerHTML = '<tr><th>#</th>' +
        impFields().map(function (f) {
          return '<th>' + esc(impLabel(f)) + (f.req ? '<span class="req">*</span>' : '') + '</th>';
        }).join('') + '<th>' + esc(t('parts.imp.status')) + '</th></tr>';
      document.getElementById('pi-rows').innerHTML = rows.map(function (r, i) {
        return '<tr class="' + (r.errs.length ? 'low-stock-red' : '') + '"><td class="muted">' + r.line + '</td>' +
          impFields().map(function (f) {
            return '<td>' + esc(r.rec[f.key]) + '</td>';
          }).join('') +
          '<td>' + (r.errs.length
            ? '<span class="pill-unassigned">' + esc(r.errs.join(', ')) + '</span>'
            : '<span style="color:var(--ok)">✓</span>') + '</td></tr>';
      }).join('');
      document.getElementById('pi-run').disabled = ok === 0;
      show(3);
    };
    document.getElementById('pi-run').onclick = async function () {
      var btn = this; btn.disabled = true;
      var rows = validateRows().filter(function (r) { return !r.errs.length; });
      var modeEl = document.querySelector('input[name="pi-mode"]:checked');
      var mode = modeEl ? modeEl.value : 'set';
      var prog = document.getElementById('pi-progress');
      var okN = 0, failN = 0, fails = [];
      function toBool(v) {
        if (v === '' || v == null) return null;
        return ['true', '1', 'yes'].indexOf(String(v).toLowerCase()) !== -1;
      }
      /* pre-resolve lookups for non-parts entities */
      var siteByCode = {}, profByEmail = {};
      if (impEntity === 'sites' || impEntity === 'contracts') {
        state.sites.forEach(function (s) { siteByCode[(s.code || '').toUpperCase()] = s; });
      }
      if (impEntity === 'sites') {
        try {
          var pr = await sb.from('profiles').select('id,email');
          (pr.data || []).forEach(function (u) { if (u.email) profByEmail[u.email.toLowerCase()] = u.id; });
        } catch (e) {}
      }
      for (var i = 0; i < rows.length; i++) {
        var rec = rows[i].rec;
        prog.innerHTML = '<div class="muted">' + esc(t('parts.imp.progress')
          .replace('{i}', String(i + 1)).replace('{n}', String(rows.length))) + '</div>';
        try {
          if (impEntity === 'parts') {
            /* v6.1: extra inventory columns (migration_v6_1; gated so old
               backends without the columns keep working). */
            var partRow = {
              code: rec.code, name: rec.name,
              category: rec.category || null, unit: rec.unit || null,
              owner: L.normalizeOwner(rec.owner) || 'longi'
            };
            if (state.v61) {
              if (rec.location) partRow.location = rec.location;
              if (rec.target_stock !== '' && !isNaN(Number(rec.target_stock)))
                partRow.target_stock = Number(rec.target_stock);
              if (rec.part_number) partRow.part_number = rec.part_number;
              if (rec.criticality) partRow.criticality = rec.criticality;
              if (rec.supplier) partRow.supplier = rec.supplier;
            }
            var up = await sb.from('spare_parts').upsert(partRow, { onConflict: 'code' }).select('id').single();
            if (up.error) throw up.error;
            /* v6.1: warehouse may be given by code OR by name
               (Massimo's sheet writes names). */
            var wh = L.findWarehouse(rec.warehouse_code, warehouses);
            if (!wh) throw new Error(t('parts.imp.badWh') + ': ' + rec.warehouse_code);
            var cur = await sb.from('stock_levels').select('qty')
              .eq('warehouse_id', wh.id).eq('part_id', up.data.id).maybeSingle();
            if (cur.error) throw cur.error;
            var qty = mode === 'add'
              ? Number((cur.data && cur.data.qty) || 0) + Number(rec.qty)
              : Number(rec.qty);
            var srow = { warehouse_id: wh.id, part_id: up.data.id, qty: qty };
            if (rec.min_qty !== '') srow.min_qty = Number(rec.min_qty);
            var su = await sb.from('stock_levels').upsert(srow, { onConflict: 'warehouse_id,part_id' });
            if (su.error) throw su.error;
            await sb.from('part_transactions').insert({
              warehouse_id: wh.id, part_id: up.data.id,
              qty_delta: mode === 'add' ? Number(rec.qty) : (qty - Number((cur.data && cur.data.qty) || 0)),
              tx_type: mode === 'add' ? 'in' : 'adjust',
              actor_id: state.profile.id, note: 'bulk import'
            });
          } else if (impEntity === 'sites') {
            var sfields = {
              code: rec.code, name: rec.name,
              country: (rec.country || '').toUpperCase() || null,
              city: rec.city || null, address: rec.address || null,
              /* v6.1: DMS coordinates from Massimo's sheet. */
              latitude: L.parseCoordinate(rec.latitude),
              longitude: L.parseCoordinate(rec.longitude),
              description: rec.description || null
            };
            if (rec.parent_code && !L.isNaLike(rec.parent_code)) {
              var ps = siteByCode[(rec.parent_code || '').toUpperCase()];
              if (!ps) throw new Error('parent site not found: ' + rec.parent_code);
              sfields.parent_site_id = ps.id;
            }
            if (rec.remote_owner_email) {
              /* v6.1: MULTIPLE mailboxes (newline/comma separated, prose
                 around them is ignored). The full list is stored
                 comma-separated; the first mailbox still resolves the
                 legacy remote_owner_id profile link. */
              var mailList = L.extractEmails(rec.remote_owner_email);
              if (mailList.length) {
                if (state.v61) sfields.remote_owner_email = mailList.join(',');
                var oid = profByEmail[mailList[0]];
                if (oid) sfields.remote_owner_id = oid;
              }
            }
            /* v7.2: .single() — without it data is an ARRAY and the
               siteByCode registration below read .code off it (undefined
               → toUpperCase crash AFTER the row was already upserted,
               so imported sites were reported as failed). */
            var sr2 = await sb.from('sites').upsert(sfields, { onConflict: 'code' }).select('id,code').single();
            if (sr2.error) throw sr2.error;
            siteByCode[sr2.data.code.toUpperCase()] = sr2.data;
          } else if (impEntity === 'warehouses') {
            var wfields = {
              code: rec.code, name: rec.name,
              /* v6.1: "On-site"/"Off-site" → on_site/off_site. */
              type: L.normalizeWarehouseType(rec.type),
              address: rec.address || null,
              contact_name: rec.contact_name || null,
              contact_phone: rec.contact_phone || null,
              contact_email: rec.contact_email || null,
              delivery_notes: rec.delivery_notes || null
            };
            if (rec.parent_code) {
              var pw = whByCode[(rec.parent_code || '').toUpperCase()];
              if (!pw) throw new Error('parent warehouse not found: ' + rec.parent_code);
              wfields.parent_warehouse_id = pw.id;
            }
            /* v7.2: .single() — same array-data crash as the sites branch. */
            var wr2 = await sb.from('warehouses').upsert(wfields, { onConflict: 'code' }).select('id,code').single();
            if (wr2.error) throw wr2.error;
            whByCode[wr2.data.code.toUpperCase()] = wr2.data;
          } else if (impEntity === 'contacts' || impEntity === 'engineers') {
            var cfields = {
              first_name: rec.first_name, last_name: rec.last_name || null,
              company: rec.company || null,
              role: rec.role || (impEntity === 'engineers' ? 'engineer' : null),
              phone: rec.phone || null, email: rec.email || null
            };
            /* v6.1: Key People "Group" column (gated by migration_v6_1). */
            if (state.v61 && rec.group_name) cfields.group_name = rec.group_name;
            /* v6.1: engineers' Project Scope = site NAMES (fallback codes). */
            var scopeIds = (impEntity === 'engineers' && rec.project_scope)
              ? L.resolveSiteScope(rec.project_scope, state.sites) : [];
            if (impEntity === 'engineers' && cfields.email) {
              /* If a login profile already exists for this email, enrich
                 the profile master data instead of duplicating a contact. */
              var pex = await sb.from('profiles').select('id').eq('email', cfields.email).maybeSingle();
              if (pex.error) throw pex.error;
              if (pex.data) {
                var pfields = {};
                if (rec.country) pfields.country = rec.country.toUpperCase();
                if (rec.skills) pfields.skills = rec.skills;
                var cl = String(rec.cert_level || '').toLowerCase();
                if (cl === 'associate' || cl === 'professional') pfields.cert_level = cl;
                if (rec.language) pfields.language = normalizeLanguage(rec.language);
                if (scopeIds.length) pfields.project_scope = scopeIds;
                var pur = await sb.from('profiles').update(pfields).eq('id', pex.data.id);
                if (pur.error) throw pur.error;
                okN++; continue;
              }
            }
            if (cfields.email) {
              var ex = await sb.from('contacts').select('id').eq('email', cfields.email).maybeSingle();
              if (ex.error) throw ex.error;
              if (ex.data) { okN++; continue; } // skip duplicates by email
            }
            var cr2 = await sb.from('contacts').insert(cfields).select('id').single();
            if (cr2.error) throw cr2.error;
            if (scopeIds.length) {
              var links = scopeIds.map(function (sid) {
                return { contact_id: cr2.data.id, site_id: sid };
              });
              var lir = await sb.from('contact_projects').insert(links);
              if (lir.error) throw lir.error;
            }
          } else if (impEntity === 'contracts') {
            var st = siteByCode[(rec.site_code || '').toUpperCase()];
            if (!st) throw new Error('site not found: ' + rec.site_code);
            /* v6.1: coverage "24/7" also implies the support_24_7 flag. */
            var s247 = toBool(rec.support_24_7);
            if (L.coverageIs247(rec.coverage)) s247 = true;
            var cfr = {
              site_id: st.id,
              response_hours: rec.response_hours === '' ? null : Number(rec.response_hours),
              onsite_hours: rec.onsite_hours === '' ? null : Number(rec.onsite_hours),
              resolve_hours: rec.resolve_hours === '' ? null : Number(rec.resolve_hours),
              /* v6.1: 0.98-style fractions → 98 (percent). */
              availability_pct: L.normalizeAvailability(rec.availability_pct),
              valid_from: rec.valid_from || null, valid_to: rec.valid_to || null,
              coverage: rec.coverage || null,
              phone_enabled: toBool(rec.phone_enabled),
              onsite_enabled: toBool(rec.onsite_enabled),
              support_24_7: s247,
              penalty_response: rec.penalty_response || null,
              penalty_onsite: rec.penalty_onsite || null,
              penalty_resolve: rec.penalty_resolve || null
            };
            var ur2 = await sb.from('ltsa_contracts').upsert(cfr, { onConflict: 'site_id' });
            if (ur2.error) throw ur2.error;
          }
          okN++;
        } catch (e) { failN++; fails.push('L' + rows[i].line + ': ' + (e.message || 'error')); }
      }
      prog.innerHTML = '<div class="' + (failN ? 'inline-err' : 'ok-line') + '">' +
        esc(t('parts.imp.done').replace('{ok}', String(okN)).replace('{bad}', String(failN))) +
        (fails.length ? '<br>' + esc(fails.slice(0, 5).join('; ')) : '') + '</div>';
      if (okN) done();
    };
  }

  var WAREHOUSE_ADDRESS_FIELDS = {
    country: 'Country', city: 'City', get street() { return t('ui.street.or.square'); }, get postcode() { return t('ui.postal.code'); }, get province() { return t('ui.province.region'); }
  };
  var WAREHOUSE_CONTACT_FIELDS = {
    get first_name() { return t('ui.first.name'); }, get last_name() { return t('ui.last.name'); }, email: 'Email', get mobile() { return t('ui.mobile.phone'); }
  };

  function warehouseLogistics(warehouse) {
    if (warehouse.logistics) return warehouse.logistics;
    return {
      address: { street: warehouse.address || '' },
      contacts: warehouse.contact_name || warehouse.contact_email || warehouse.contact_phone
        ? [{ first_name: warehouse.contact_name, email: warehouse.contact_email, mobile: warehouse.contact_phone }]
        : []
    };
  }

  function warehouseAddressLine(address) {
    return [address.street, [address.postcode, address.city].filter(Boolean).join(' '),
      address.province, address.country].filter(Boolean).join(', ');
  }

  function warehouseContactName(contact) {
    return [contact.first_name, contact.last_name].filter(Boolean).join(' ');
  }

  var WAREHOUSE_OPENING_PERIODS = { get morning() { return t('ui.morning'); }, get afternoon() { return t('ui.afternoon'); } };

  function warehouseLogisticsForm(warehouse) {
    var details = warehouseLogistics(warehouse);
    function input(key, label, value, type, scope) {
      return '<label class="field"><span>' + esc(label) + '</span><input type="' + type +
        '" data-warehouse-' + scope + '="' + key + '" value="' + esc(value || '') + '"></label>';
    }
    function contactFields(contact) {
      return ('<fieldset class="warehouse-logistics__contact"><legend>' + esc(t('ui.warehouse.contact')) + '</legend>') +
        '<div class="form-row">' + Object.keys(WAREHOUSE_CONTACT_FIELDS).map(function (key) {
          var type = key === 'email' ? 'email' : key === 'mobile' ? 'tel' : 'text';
          return input(key, WAREHOUSE_CONTACT_FIELDS[key], contact[key], type, 'contact');
        }).join('') + ('</div><button type="button" class="btn btn-sm" data-remove-warehouse-contact>' + esc(t('ui.remove.contact')) + '</button></fieldset>');
    }
    return ('<fieldset class="warehouse-logistics"><legend>' + esc(t('ui.warehouse.address')) + '</legend><div class="form-row">') +
      Object.keys(WAREHOUSE_ADDRESS_FIELDS).map(function (key) {
        return input(key, WAREHOUSE_ADDRESS_FIELDS[key], (details.address || {})[key], 'text', 'address');
      }).join('') + '</div></fieldset>' +
      ('<fieldset class="warehouse-logistics"><legend>' + esc(t('ui.opening.hours')) + '</legend>') +
      Object.keys(WAREHOUSE_OPENING_PERIODS).map(function (period) {
        var times = (details.opening_hours || {})[period] || {};
        var label = WAREHOUSE_OPENING_PERIODS[period];
        return '<div class="form-row">' +
          input(period + '_from', t('ui.periodOpening', { period: label }), times.from, 'time', 'hours') +
          input(period + '_to', t('ui.periodClosing', { period: label }), times.to, 'time', 'hours') + '</div>';
      }).join('') + '<div class="form-row">' +
      input('shipping_hours', t('ui.opening.hours.notes'), details.shipping_hours, 'text', 'hours') +
      input('receiving_hours', t('ui.receiving.hours.if.different'), details.receiving_hours, 'text', 'hours') +
      ('</div></fieldset><fieldset class="warehouse-logistics"><legend>' + esc(t('ui.forklift')) + '</legend><div class="form-row">') +
      ('<label class="field"><span>' + esc(t('ui.forklift.available')) + '</span><select data-warehouse-forklift="availability">') +
      selectOptions({ '': t('ui.not.specified'), yes: t('ui.yes'), no: t('ui.no') },
        details.forklift_available === true ? 'yes' : details.forklift_available === false ? 'no' : '') +
      '</select></label>' +
      '<label class="field" data-warehouse-capacity' + (details.forklift_available === true ? '' : ' hidden') + '>' +
      ('<span>' + esc(t('ui.rated.capacity.tonnes')) + '</span><input type="number" step="any" min="0" data-warehouse-forklift="capacity"') +
      ' value="' + esc(details.forklift_capacity_tonnes || '') + '"' +
      (details.forklift_available === true ? '' : ' disabled') + '></label>' +
      '</div></fieldset><div id="warehouse-contact-list">' +
      ((details.contacts || []).length ? details.contacts : [{}]).map(contactFields).join('') +
      '</div><template id="warehouse-contact-template">' + contactFields({}) + '</template>' +
      ('<button type="button" class="btn btn-sm" data-add-warehouse-contact>' + esc(t('ui.add.contact')) + '</button>');
  }

  function bindWarehouseLogisticsForm(container) {
    container.onchange = function (event) {
      if (!event.target.matches('[data-warehouse-forklift="availability"]')) return;
      var enabled = event.target.value === 'yes';
      var capacity = container.querySelector('[data-warehouse-capacity]');
      capacity.hidden = !enabled;
      capacity.querySelector('input').disabled = !enabled;
    };
    container.onclick = function (event) {
      if (event.target.closest('[data-add-warehouse-contact]')) {
        var template = container.querySelector('#warehouse-contact-template');
        var list = container.querySelector('#warehouse-contact-list');
        list.append(template.content.cloneNode(true));
        list.lastElementChild.querySelector('input').focus();
      } else if (event.target.closest('[data-remove-warehouse-contact]')) {
        event.target.closest('.warehouse-logistics__contact').remove();
      }
    };
  }

  function readWarehouseLogistics(container, requireContact) {
    function read(scope, attribute) {
      var fields = {};
      scope.querySelectorAll('[data-warehouse-' + attribute + ']').forEach(function (field) {
        if (!field.reportValidity()) throw new Error(t('ui.check.the.warehouse.details'));
        fields[field.dataset['warehouse' + attribute[0].toUpperCase() + attribute.slice(1)]] = field.value.trim();
      });
      return fields;
    }
    var contacts = Array.from(container.querySelectorAll('.warehouse-logistics__contact'), function (row) {
      return read(row, 'contact');
    }).filter(function (row) { return Object.values(row).some(Boolean); });
    if ((requireContact && !contacts.length) || contacts.some(function (contact) { return !warehouseContactName(contact); })) {
      throw new Error(t('ui.enter.a.name.for.each.warehouse.contact'));
    }
    var hours = read(container, 'hours');
    var opening = {};
    Object.keys(WAREHOUSE_OPENING_PERIODS).forEach(function (period) {
      var from = hours[period + '_from'];
      var to = hours[period + '_to'];
      if (!from && !to) return;
      if (!from || !to || from >= to) {
        throw new Error(t('ui.enter.both.opening.and.closing.times.in.order.for.the') + ' ' + period + ' period.');
      }
      opening[period] = { from: from, to: to };
    });
    if (opening.morning && opening.afternoon && opening.morning.to > opening.afternoon.from) {
      throw new Error(t('ui.morning.and.afternoon.opening.hours.must.be.in.order.and.cannot.overlap'));
    }
    var availability = container.querySelector('[data-warehouse-forklift="availability"]').value;
    var capacity = container.querySelector('[data-warehouse-forklift="capacity"]').valueAsNumber;
    if (availability === 'yes' && (!Number.isFinite(capacity) || capacity <= 0)) {
      throw new Error(t('ui.enter.a.forklift.capacity.greater.than.zero.in.tonnes'));
    }

    var address = read(container, 'address');
    var primary = contacts[0] || {};
    return {
      logistics: {
        address: address, contacts: contacts, opening_hours: opening,
        shipping_hours: hours.shipping_hours, receiving_hours: hours.receiving_hours,
        forklift_available: availability ? availability === 'yes' : null,
        forklift_capacity_tonnes: availability === 'yes' ? capacity : null
      },
      address: warehouseAddressLine(address) || null,
      contact_name: warehouseContactName(primary) || null,
      contact_email: primary.email || null,
      contact_phone: primary.mobile || null
    };
  }

  async function copyWarehouseDetails(warehouse) {
    var details = warehouseLogistics(warehouse);
    var address = warehouseAddressLine(details.address || {});
    var contacts = (details.contacts || []).map(function (contact) {
      return [warehouseContactName(contact), contact.email, contact.mobile].filter(Boolean).join(' · ');
    }).filter(Boolean);
    var periods = Object.keys(WAREHOUSE_OPENING_PERIODS).map(function (period) {
      var times = (details.opening_hours || {})[period];
      return times && times.from && times.to ? WAREHOUSE_OPENING_PERIODS[period] + ' ' + times.from + '–' + times.to : '';
    }).filter(Boolean);
    var forklift = details.forklift_available === true
      ? 'Yes' + (details.forklift_capacity_tonnes ? ' · ' + details.forklift_capacity_tonnes + ' t' : '')
      : details.forklift_available === false ? 'No' : '';
    var content = [
      [warehouse.name, warehouse.code].filter(Boolean).join(' · '),
      address && 'Address: ' + address,
      periods.length && t('ui.opening.hours.327') + ' ' + periods.join(' / '),
      details.shipping_hours && t('ui.opening.hours.notes.328') + ' ' + details.shipping_hours,
      details.receiving_hours && t('ui.receiving.hours') + ' ' + details.receiving_hours,
      forklift && t('ui.forklift.available.330') + ' ' + forklift,
      contacts.length && 'Contacts:\n' + contacts.join('\n')
    ].filter(Boolean).join('\n');
    try {
      await navigator.clipboard.writeText(content);
      toast(t('ui.warehouse.details.copied'), 'ok');
    } catch (e) {
      var close = openModal(t('ui.copy.warehouse.details'),
        '<textarea id="warehouse-copy-text" class="input" rows="8" readonly>' + esc(content) + '</textarea>',
        '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>');
      var area = document.getElementById('warehouse-copy-text');
      area.focus();
      area.select();
      document.getElementById('m-cancel').onclick = close;
    }
  }

  function openSiteWarehouseSetup(site, warehouses, done) {
    var owners = { '': t('ui.select.owner'), longi: 'LONGi', get customer() { return t('ui.customer'); } };
    var close = openModal(t('parts.newWarehouse'),
      ('<div class="field"><label for="w-owner">' + esc(t('ui.inventory.owner')) + '</label><select id="w-owner">') +
        selectOptions(owners, '') + '</select></div>' +
      (state.v21 ? '' : ('<div class="field"><label for="w-cname">' + esc(t('ui.warehouse.manager')) + '</label>') +
        '<input type="text" id="w-cname" required autocomplete="off"></div>') +
      '<dl class="kv"><dt>' + esc(t('parts.name')) + '</dt><dd id="w-auto-name"></dd>' +
        '<dt>' + esc(t('parts.code')) + '</dt><dd id="w-auto-code"></dd></dl>' +
      '<p class="muted" id="w-existing-note" hidden></p>' +
        (state.v21 ? '<div id="warehouse-logistics-fields" hidden></div>' : ''),
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save" disabled>' + esc(t('common.save')) + '</button>');
    var ownerSelect = document.getElementById('w-owner');
    var logisticsFields = document.getElementById('warehouse-logistics-fields');
    if (logisticsFields) bindWarehouseLogisticsForm(logisticsFields);
    var managerInput = document.getElementById('w-cname');
    var saveButton = document.getElementById('m-save');
    var note = document.getElementById('w-existing-note');
    var codeOutput = document.getElementById('w-auto-code');
    var nameOutput = document.getElementById('w-auto-name');
    var existing;
    function refreshWarehouseDetails() {
      var owner = ownerSelect.value;
      existing = warehouses.find(function (warehouse) {
        return warehouse.created_from_project && warehouse.site_id === site.id && warehouse.inventory_owner === owner;
      });
      if (logisticsFields) {
        logisticsFields.hidden = !owner;
        logisticsFields.innerHTML = owner ? warehouseLogisticsForm(existing || { address: site.address }) : '';
      } else {
        managerInput.disabled = !owner;
        managerInput.value = existing ? existing.contact_name || '' : '';
      }
      codeOutput.textContent = existing ? existing.code : owner ? site.code + '-WH-' + owner.toUpperCase() : '—';
      nameOutput.textContent = existing ? existing.name : owner ? site.name + ' ' + owners[owner] + ' Warehouse' : '—';
      note.hidden = !existing;
      note.textContent = existing ? t('ui.this.warehouse.already.exists.save.to.update.its.details') : '';
      saveButton.disabled = !owner || (!logisticsFields && !managerInput.value.trim());
    }
    ownerSelect.onchange = refreshWarehouseDetails;
    if (managerInput) managerInput.oninput = function () { saveButton.disabled = !ownerSelect.value || !managerInput.value.trim(); };
    document.getElementById('m-cancel').onclick = close;
    refreshWarehouseDetails();
    saveButton.onclick = async function () {
      var owner = ownerSelect.value;
      if (!owner || (!logisticsFields && !managerInput.value.trim())) return;
      saveButton.disabled = true;
      ownerSelect.disabled = true;
      if (managerInput) managerInput.disabled = true;
      try {
        var details = logisticsFields ? readWarehouseLogistics(logisticsFields, true) : { contact_name: managerInput.value.trim() };
        var result = existing
          ? await sb.from('warehouses').update(details).eq('id', existing.id).select('id').single()
          : await sb.from('warehouses').insert(Object.assign({
              code: codeOutput.textContent, name: nameOutput.textContent, site_id: site.id, type: 'on_site',
              inventory_owner: owner, created_from_project: true
            }, details));
        if (result.error) throw result.error;
        close();
        toast(t('parts.warehouseSaved'), 'ok');
        done();
      } catch (error) {
        apiError(error);
        saveButton.disabled = false;
        ownerSelect.disabled = false;
        if (managerInput) managerInput.disabled = false;
      }
    };
  }

  function openWarehouseModal(site, warehouse, allWarehouses, done) {
    if (state.v19 && site && !warehouse) {
      openSiteWarehouseSetup(site, allWarehouses || [], done);
      return;
    }
    warehouse = warehouse || {};
    allWarehouses = allWarehouses || [];
    var body =
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('parts.code')) + '<span class="req">*</span></label>' +
          '<input type="text" id="w-code" value="' + esc(warehouse.code || '') + '"></div>' +
        '<div class="field"><label>' + esc(t('parts.name')) + '<span class="req">*</span></label>' +
          '<input type="text" id="w-name" value="' + esc(warehouse.name || '') + '"></div>' +
      '</div>' +
      (site
        ? '<div class="field"><label>' + esc(t('parts.site')) + '</label>' +
          '<input type="text" value="' + esc(site.code + ' — ' + site.name) + '" disabled></div>'
        : '') +
      (state.v19 && !warehouse.created_from_project
        ? ('<div class="field"><label for="w-owner">' + esc(t('ui.inventory.owner')) + '</label><select id="w-owner">') +
          selectOptions({ '': 'Unspecified', longi: 'LONGi', get customer() { return t('ui.customer'); } }, warehouse.inventory_owner || '') + '</select></div>' +
          (!site && !warehouse.site_id ? ('<div class="field"><label for="w-zone">' + esc(t('ui.physical.zone')) + '</label><select id="w-zone">') +
            zoneOptions(warehouse.zone_id, t('ui.no.zone')) + '</select></div>' : '')
        : '') +
      '<div class="field"><label>' + esc(t('parts.parentWarehouse')) + '</label>' +
        '<select id="w-parent"><option value="">' + esc(t('common.none')) + '</option>' +
        allWarehouses.filter(function (w) { return w.id !== warehouse.id; }).map(function (w) {
          return '<option value="' + w.id + '"' + (warehouse.parent_warehouse_id === w.id ? ' selected' : '') + '>' +
            esc(w.code + ' — ' + w.name) + '</option>';
        }).join('') + '</select></div>' +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('parts.whType')) + '</label>' +
          '<select id="w-type"><option value="">' + esc(t('common.none')) + '</option>' +
          ['on_site', 'off_site'].map(function (k) {
            return '<option value="' + k + '"' + (warehouse.type === k ? ' selected' : '') + '>' +
              esc(t('parts.whType.' + k)) + '</option>';
          }).join('') + '</select></div>' +
      '</div>' +
      (state.v21 ? '<div id="warehouse-logistics-fields">' + warehouseLogisticsForm(warehouse) + '</div>' :
      '<div class="field"><label>' + esc(t('parts.whAddress')) + '</label>' +
        '<input type="text" id="w-addr" value="' + esc(warehouse.address || '') + '"></div>' +
      '<div class="form-row">' +
        '<div class="field"><label>' + esc(t('parts.contactName')) + '</label>' +
          '<input type="text" id="w-cname" value="' + esc(warehouse.contact_name || '') + '"></div>' +
        '<div class="field"><label>' + esc(t('parts.contactPhone')) + '</label>' +
          '<input type="text" id="w-cphone" value="' + esc(warehouse.contact_phone || '') + '"></div>' +
      '</div>' +
      '<div class="field"><label>' + esc(t('parts.contactEmail')) + '</label>' +
        '<input type="text" id="w-cemail" value="' + esc(warehouse.contact_email || '') + '"></div>' ) +
      '<div class="field"><label>' + esc(t('parts.deliveryNotes')) + '</label>' +
        '<textarea id="w-dnotes" style="height:52px">' + esc(warehouse.delivery_notes || '') + '</textarea></div>';
    var close = openModal(warehouse.id ? t('parts.editWarehouse') : t('parts.newWarehouse'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    var logisticsFields = document.getElementById('warehouse-logistics-fields');
    if (logisticsFields) bindWarehouseLogisticsForm(logisticsFields);
    document.getElementById('m-cancel').onclick = close;
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var code = document.getElementById('w-code').value.trim();
        var name = document.getElementById('w-name').value.trim();
        if (!code || !name) { toast(t('new.fillRequired'), 'error'); btn.disabled = false; return; }
        var fields = { code: code, name: name,
                       parent_warehouse_id: document.getElementById('w-parent').value || null,
                       type: document.getElementById('w-type').value || null,
                       delivery_notes: document.getElementById('w-dnotes').value.trim() || null };
        Object.assign(fields, logisticsFields ? readWarehouseLogistics(logisticsFields, false) : {
          address: document.getElementById('w-addr').value.trim() || null,
          contact_name: document.getElementById('w-cname').value.trim() || null,
          contact_phone: document.getElementById('w-cphone').value.trim() || null,
          contact_email: document.getElementById('w-cemail').value.trim() || null
        });
        if (site) fields.site_id = site.id;
        var owner = document.getElementById('w-owner');
        var zone = document.getElementById('w-zone');
        if (owner) fields.inventory_owner = owner.value || null;
        if (zone) fields.zone_id = zone.value || null;
        var r = warehouse.id
          ? await sb.from('warehouses').update(fields).eq('id', warehouse.id).select('id').single()
          : await sb.from('warehouses').insert(fields);
        if (r.error) throw r.error;
        close(); toast(t('parts.warehouseSaved'), 'ok'); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  async function deleteWarehouse(wh, done) {
    var sCount = 0, cCount = 0;
    try {
      var s = await sb.from('stock_levels').select('warehouse_id', { count: 'exact', head: true })
        .eq('warehouse_id', wh.id);
      if (!s.error) sCount = s.count || 0;
      var c = await sb.from('warehouses').select('id', { count: 'exact', head: true })
        .eq('parent_warehouse_id', wh.id);
      if (!c.error) cCount = c.count || 0;
    } catch (e) {}
    var blocked = sCount > 0 || cCount > 0;
    var body = '<p>' + esc(t('parts.warehouseDeleteConfirm', { code: wh.code })) + '</p>' +
      (blocked ? '<div class="inline-err">' + esc(t('parts.stock') + ': ' + sCount +
        ' · ' + t('parts.warehouses') + ': ' + cCount) + '</div>' : '');
    var close = openModal(t('parts.warehouse') + ' — ' + wh.code, body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      (blocked ? '' : '<button class="btn btn-danger" id="m-del">' + esc(t('common.delete')) + '</button>'));
    document.getElementById('m-cancel').onclick = close;
    var del = document.getElementById('m-del');
    if (del) del.onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var r = await sb.from('warehouses').delete().eq('id', wh.id);
        if (r.error) throw r.error;
        close(); toast(t('parts.warehouseDeleted'), 'ok'); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  /* ------------- ticket detail: spare parts block + issue/return ------------- */
  async function renderPartsBlock(ticket) {
    var el = document.getElementById('parts-block');
    if (!el) return;
    var role = state.profile.role;
    var canIssue = L.can('part.view', role); // everyone except customer
    var canReturn = role === 'engineer' || role === 'tech_manager' || role === 'dispatcher' || role === 'admin';
    el.innerHTML = '<div class="card"><h2>' + ticketHelp('parts', 'detail.parts') + '</h2>' +
      '<div class="empty">' + esc(t('common.loading')) + '</div></div>';
    var res = await sb.from('part_transactions').select('*')
      .eq('ticket_id', ticket.id).order('created_at', { ascending: false });
    if (res.error) {
      el.innerHTML = '<div class="card"><h2>' + ticketHelp('parts', 'detail.parts') + '</h2>' +
        '<div class="inline-err">' + esc(res.error.message) + '</div></div>';
      return;
    }
    var txs = res.data || [];
    var partMap = {}, whMap = {};
    var pids = [], wids = [];
    txs.forEach(function (x) {
      if (x.part_id && pids.indexOf(x.part_id) === -1) pids.push(x.part_id);
      if (x.warehouse_id && wids.indexOf(x.warehouse_id) === -1) wids.push(x.warehouse_id);
    });
    try {
      if (pids.length) {
        var pr = await sb.from('spare_parts').select('id,code,name,unit').in('id', pids);
        (pr.data || []).forEach(function (p) { partMap[p.id] = p; });
      }
      if (wids.length) {
        var wr = await sb.from('warehouses').select('id,code,name').in('id', wids);
        (wr.data || []).forEach(function (w) { whMap[w.id] = w; });
      }
    } catch (e) {}
    var rows = txs.map(function (x) {
      var p = partMap[x.part_id] || {};
      var w = whMap[x.warehouse_id] || {};
      var isIssue = Number(x.qty_delta) < 0;
      /* v12 (M9-06): an issue row shows its reservation state (held /
         deducted / released / returned); legacy rows have none. */
      var resvLabel = (state.v12 && isIssue && x.reservation_status)
        ? ' <span class="muted">' + esc(t('parts.reservation.' + x.reservation_status)) + '</span>' : '';
      return '<tr><td class="muted">' + esc(fmtDate(x.created_at)) + '</td>' +
        '<td><b>' + esc(p.code || '—') + '</b> ' + esc(p.name || '') + '</td>' +
        '<td>' + badge(isIssue ? 'pri-high' : 'sla-ok',
          t(isIssue ? 'parts.tx.issue' : 'parts.tx.return')) + resvLabel + '</td>' +
        '<td class="tnum">' + esc(String(Math.abs(Number(x.qty_delta)))) + ' ' + esc(p.unit || '') + '</td>' +
        '<td class="muted">' + esc(w.code || '—') + '</td>' +
        '<td class="muted">' + esc(x.note || '—') + '</td>' +
        (canReturn && isIssue && x.reservation_status !== 'returned'
          ? '<td><button class="btn btn-sm" data-return="' + x.id + '">' +
              esc(t('detail.parts.return')) + '</button></td>'
          : '<td></td>') +
      '</tr>';
    }).join('');
    el.innerHTML = '<div class="card"><h2>' + ticketHelp('parts', 'detail.parts') + '</h2>' +
      (txs.length
        ? '<div style="overflow-x:auto"><table class="tbl"><thead><tr>' +
          '<th>' + esc(t('common.createdAt')) + '</th>' +
          '<th>' + esc(t('parts.name')) + '</th>' +
          '<th>' + esc(t('parts.tx.type')) + '</th>' +
          '<th>' + esc(t('parts.qty')) + '</th>' +
          '<th>' + esc(t('parts.warehouse')) + '</th>' +
          '<th>' + esc(t('parts.tx.note')) + '</th><th></th>' +
          '</tr></thead><tbody>' + rows + '</tbody></table></div>'
        : '<div class="empty">' + esc(t('detail.parts.none')) + '</div>') +
      (canIssue ? '<div class="form-actions"><button class="btn btn-sm btn-primary" id="issue-part-btn">+ ' +
        esc(t('detail.parts.issue')) + '</button></div>' : '') +
    '</div>';
    if (canIssue) {
      document.getElementById('issue-part-btn').onclick = function () {
        openIssuePartDialog(ticket, function () { render(); });
      };
    }
    el.querySelectorAll('[data-return]').forEach(function (b) {
      b.onclick = function () {
        /* v9.2.2: window.confirm blocks the JS thread and hangs in
           automated browsers (same as v9.1 #6, v9.2.1) — use the in-app modal. */
        var closeCf = openModal(t('detail.parts.return'), t('parts.returnConfirm'),
          '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
          '<button class="btn btn-primary" id="m-ok">' + esc(t('common.confirm')) + '</button>');
        document.getElementById('m-cancel').onclick = closeCf;
        document.getElementById('m-ok').onclick = async function () {
          try {
            var r = await sb.rpc('return_spare_part', { p_transaction_id: b.getAttribute('data-return') });
            if (r.error) throw r.error;
            closeCf(); toast(t('parts.returned'), 'ok'); render();
          } catch (e) { closeCf(); apiError(e); }
        };
      };
    });
  }

  async function openIssuePartDialog(ticket, done) {
    var warehouses = [];
    if (ticket.site_id) {
      try {
        var query = sb.from('warehouses').select('id,code,name').order('code');
        if (state.v19) {
          var allowed = await sb.rpc('site_issue_warehouse_ids', { p_site_id: ticket.site_id });
          if (allowed.error) throw allowed.error;
          if ((allowed.data || []).length) query = query.in('id', allowed.data);
          else query = null;
        } else {
          query = query.eq('site_id', ticket.site_id);
        }
        if (query) {
          var wr = await query;
          if (wr.error) throw wr.error;
          warehouses = wr.data || [];
        }
      } catch (error) { apiError(error); return; }
    }
    var pr = await sb.from('spare_parts').select('id,code,name,unit').order('code');
    if (pr.error) { apiError(pr.error); return; }
    var parts = pr.data || [];
    var body =
      (warehouses.length
        ? '<div class="field"><label>' + esc(t('parts.warehouse')) + '</label>' +
          '<select id="ip-wh">' + warehouses.map(function (w) {
            return '<option value="' + w.id + '">' + esc(w.code + ' — ' + w.name) + '</option>';
          }).join('') + '</select></div>'
        : '<div class="inline-err">' + esc(t('parts.noWarehouseLinked')) + '</div>') +
      '<div class="field"><label>' + esc(t('detail.parts')) + ' (' + esc(t('parts.name')) +
        ')<span class="req">*</span></label>' +
        '<select id="ip-part"><option value="">' + esc(t('common.select')) + '</option>' +
        parts.map(function (p) {
          return '<option value="' + p.id + '">' + esc(p.code + ' — ' + p.name) +
            (p.unit ? ' (' + esc(p.unit) + ')' : '') + '</option>';
        }).join('') + '</select></div>' +
      '<div class="field"><label>' + esc(t('parts.qty')) + '<span class="req">*</span></label>' +
        '<input type="number" id="ip-qty" min="1" step="1" value="1">' +
        '<div class="muted" id="ip-stock" style="margin-top:4px"></div></div>';
    var close = openModal(t('parts.issueTitle'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      (warehouses.length
        ? '<button class="btn btn-primary" id="m-save">' + esc(t('parts.issueTitle')) + '</button>'
        : ''));
    document.getElementById('m-cancel').onclick = close;
    /* v9.1 (#11, R4): live stock for the selected warehouse+part. A part
       with no stock row in this warehouse counts as 0 on hand; when the
       stock lookup itself fails, the guard is skipped (never block on
       unknown stock). */
    var stockMap = {}, stockLoaded = false;
    function availFor(pid) {
      if (!stockLoaded) return null;
      return stockMap[pid] == null ? 0 : stockMap[pid];
    }
    function refreshStockHint() {
      var hint = document.getElementById('ip-stock');
      if (!hint) return;
      var pid = (document.getElementById('ip-part') || {}).value || '';
      var av = pid ? availFor(pid) : null;
      hint.textContent = av == null ? '' : t('parts.stockAvailable').replace('{n}', String(av));
    }
    async function loadStock() {
      var whId = (document.getElementById('ip-wh') || {}).value || null;
      stockMap = {}; stockLoaded = false;
      if (!whId) { refreshStockHint(); return; }
      try {
        /* v12 (M9-06): available = on hand − reserved; on an un-migrated
           backend the reserved column does not exist, so fall back to
           on-hand qty (the pre-v12 meaning of the hint). */
        var cols = state.v12 ? 'part_id,qty,reserved_qty' : 'part_id,qty';
        var sr = await sb.from('stock_levels').select(cols).eq('warehouse_id', whId);
        if (!sr.error) {
          (sr.data || []).forEach(function (r) {
            stockMap[r.part_id] = state.v12
              ? L.availableStock(r.qty, r.reserved_qty)
              : (Number(r.qty) || 0);
          });
          stockLoaded = true;
        }
      } catch (e) {}
      refreshStockHint();
    }
    var ipWh = document.getElementById('ip-wh');
    if (ipWh) ipWh.onchange = loadStock;
    var ipPart = document.getElementById('ip-part');
    if (ipPart) ipPart.onchange = refreshStockHint;
    loadStock();
    var saveBtn = document.getElementById('m-save');
    if (saveBtn) saveBtn.onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var partId = document.getElementById('ip-part').value;
        var qty = Number(document.getElementById('ip-qty').value);
        if (!partId || !(qty > 0)) { toast(t('new.fillRequired'), 'error'); btn.disabled = false; return; }
        /* v9.1 (#11, R4): never issue more than the warehouse holds. */
        var avNow = availFor(partId);
        if (L.validateIssueQty(qty, avNow) === 'over') {
          toast(t('parts.issue.overStock').replace('{n}', String(avNow)), 'error');
          btn.disabled = false; return;
        }
        var whId = (document.getElementById('ip-wh') || {}).value || null;
        var r = await sb.rpc('issue_spare_part', {
          p_ticket_id: ticket.id, p_part_id: partId, p_qty: qty,
          p_warehouse_id: whId
        });
        if (r.error) throw r.error;
        /* v12 (M9-06): every issue auto-derives one approval sub-ticket
           (decision §6: one per issue, post-issue approval, dispatcher
           approves, Utility template). The issue itself already
           succeeded — a derivation failure must not roll it back. */
        var txnId = r.data || null;
        var partRow = parts.filter(function (p) { return p.id === partId; })[0] || {};
        var whRow = warehouses.filter(function (w) { return w.id === whId; })[0] || {};
        close();
        if (state.v12 && txnId) {
          var apNo = null, apErr = null;
          try { apNo = await deriveApprovalSubTicket(ticket, txnId, partRow, qty, whRow); }
          catch (e) { apErr = e; }
          if (apErr) toast(t('parts.approval.createFailed'), 'error');
          else if (apNo) toast(t('parts.approval.created', { no: apNo }), 'ok');
          else toast(t('parts.issued'), 'ok');
        } else {
          toast(t('parts.issued'), 'ok');
        }
        done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  /* v12 (M9-06): derive one approval sub-ticket for a parts issue.
     One per issue (dedup on source_transaction_id, enforced by a
     partial unique index too). Utility template, tracker 'spare',
     approver = first active dispatcher (best-effort; unassigned when
     none). Returns the formatted ticket number. Throws when creation
     fails (the caller reports it; the issue itself already succeeded). */
  async function deriveApprovalSubTicket(ticket, txnId, partRow, qty, whRow) {
    var dup = await sb.from('tickets').select('id,ticket_no')
      .eq('source_transaction_id', txnId).maybeSingle();
    if (!dup.error && dup.data) return L.formatTicketNo(dup.data.ticket_no);
    var partLabel = (partRow.code || '—') + (partRow.name ? ' — ' + partRow.name : '');
    var insData = {
      title: t('parts.approval.title', {
        code: partRow.code || '', qty: qty, parent: ticket.title || ''
      }),
      description: t('parts.approval.body', {
        part: partLabel,
        qty: String(qty) + (partRow.unit ? ' ' + partRow.unit : ''),
        wh: (whRow.code || '—') + (whRow.name ? ' — ' + whRow.name : ''),
        by: state.profile.display_name || state.profile.email || '',
        at: fmtDate(new Date()),
        txn: txnId
      }),
      status: 'open',
      priority: 'medium',
      source: 'internal_discovery',
      site_id: ticket.site_id || null,
      tracker: 'spare',
      workflow_key: 'utility',
      parent_ticket_id: ticket.id,
      source_transaction_id: txnId,
      created_by: state.profile.id
    };
    /* Approver: first active dispatcher (decision §6.3). Best-effort:
       the sub-ticket is still created when no dispatcher is found. */
    try {
      var dp = await sb.from('profiles').select('id').eq('role', 'dispatcher')
        .eq('is_active', true).order('created_at').limit(1).maybeSingle();
      if (!dp.error && dp.data) insData.assigned_to = dp.data.id;
    } catch (e) { /* unassigned — a dispatcher picks it up from the queue */ }
    var ins = await sb.from('tickets').insert(insData).select('id,ticket_no').single();
    if (ins.error) {
      /* Race: another derivation already created it — return that one. */
      var again = await sb.from('tickets').select('id,ticket_no')
        .eq('source_transaction_id', txnId).maybeSingle();
      if (!again.error && again.data) return L.formatTicketNo(again.data.ticket_no);
      throw ins.error;
    }
    /* v9.2.4: notify the assignee (dispatcher) — the sub-ticket is a real
       ticket and its approver needs to know it exists. Same ticket_created
       event as a manually created ticket. Best-effort: a mail failure
       must not fail the derivation (notifyTicketEvent swallows its own
       errors, and this call is wrapped too). The race path above does
       not notify — the winning derivation already did. */
    try {
      var full = await sb.from('tickets').select('*').eq('id', ins.data.id).single();
      if (!full.error && full.data) notifyTicketEvent('ticket_created', full.data, null);
    } catch (e) { /* notification is best-effort */ }
    return L.formatTicketNo(ins.data.ticket_no);
  }

  /* ============================ v2: site detail ============================ */
  var CONTRACT_TICKET_STATUSES = ['open', 'assigned', 'in_progress', 'pending', 'pending_customer'];

  /**
   * recomputeContractTickets(siteId, contract) — contract save: open tickets
   * become is_ltsa + urgent + contract SLA (base created_at; onsite null when
   * disabled). contract null (delete): is_ltsa=false, priority high, SLA from
   * the 'high' policy. resolved_at/closed_at are never touched.
   */
  async function recomputeContractTickets(siteId, contract) {
    var project = state.sites.find(function (site) { return site.id === siteId; });
    if (state.v15 && project && project.support_type) return;
    try {
      var res = await sb.from('tickets').select('id,created_at')
        .eq('site_id', siteId).in('status', CONTRACT_TICKET_STATUSES);
      if (res.error) throw res.error;
      var list = res.data || [];
      for (var i = 0; i < list.length; i++) {
        var patch;
        if (contract) {
          var ac = L.applyContract(list[i].created_at, contract);
          patch = { is_ltsa: true, priority: 'urgent',
                    sla_response_at: ac.sla_response_at,
                    sla_onsite_at: ac.sla_onsite_at,
                    sla_resolve_at: ac.sla_resolve_at };
        } else {
          var dl = L.computeSlaDeadlines(list[i].created_at, 'high', state.slaPolicies);
          patch = { is_ltsa: false, priority: 'high',
                    sla_response_at: dl.response && dl.response.toISOString(),
                    sla_onsite_at: dl.onsite && dl.onsite.toISOString(),
                    sla_resolve_at: dl.resolve && dl.resolve.toISOString() };
        }
        var up = await sb.from('tickets').update(patch).eq('id', list[i].id);
        if (up.error) throw up.error;
      }
    } catch (e) { apiError(e); }
  }

  function bindProjectLayout(view, panels, saved) {
    var toolbar = view.querySelector('#project-layout-toolbar');
    var grid = view.querySelector('#project-layout-grid');
    var previous = new Map((Array.isArray(saved) ? saved : []).filter(function (item) {
      return item && typeof item.key === 'string';
    }).map(function (item) { return [item.key, item]; }));
    var isAdmin = state.profile.role === 'admin';
    var moving = null;
    var editing = false;

    var desktopLayout = window.matchMedia('(min-width: 721px)');
    var activeWindow = null;

    function updateLayoutHeight() {
      if (!grid.classList.contains('project-layout-positioned') || !desktopLayout.matches) {
        grid.style.minHeight = '';
        return;
      }
      var bottom = Array.from(grid.children).reduce(function (extent, panel) {
        return Math.max(extent, panel.offsetTop + panel.offsetHeight);
      }, 0);
      grid.style.minHeight = (bottom + (editing ? 144 : 0)) + 'px';
    }

    var layoutObserver = new ResizeObserver(function () {
      if (!grid.isConnected) { layoutObserver.disconnect(); return; }
      if (editing || Array.from(previous.values()).some(function (entry) { return Number.isFinite(entry.y); })) enablePositioning();
      updateLayoutHeight();
    });

    function enablePositioning() {
      if (!desktopLayout.matches || grid.classList.contains('project-layout-positioned')) return;
      var children = Array.from(grid.children);
      var positions = children.map(function (panel) {
        var geometry = previous.get(panel.dataset.panel) || {};
        return { x: Number.isFinite(geometry.x) ? geometry.x : 100 * panel.offsetLeft / grid.clientWidth,
          y: Number.isFinite(geometry.y) ? geometry.y : panel.offsetTop, saved: Number.isFinite(geometry.y) };
      });
      var nextRow = children.reduce(function (bottom, panel, i) {
        return positions[i].saved ? Math.max(bottom, positions[i].y + panel.offsetHeight) : bottom;
      }, 0);
      grid.classList.add('project-layout-positioned');
      children.forEach(function (panel, i) {
        var point = positions[i];
        if (!point.saved && nextRow) {
          point.x = 0;
          point.y = nextRow;
          nextRow += panel.offsetHeight;
        }
        panel.style.left = Math.max(0, Math.min(point.x, 100 - 100 * panel.offsetWidth / grid.clientWidth)) + '%';
        panel.style.top = Math.max(0, point.y) + 'px';
        layoutObserver.observe(panel);
      });
      updateLayoutHeight();
    }

    function bringForward(panel) {
      if (activeWindow) activeWindow.classList.remove('project-layout-active');
      activeWindow = panel;
      panel.classList.add('project-layout-active');
    }

    grid.onpointerdown = function (event) {
      var grip = event.target.closest('[data-layout-resize], [data-layout-move]');
      if (!editing || !grip || event.button !== 0 || !event.isPrimary) return;
      var movingWindow = grip.hasAttribute('data-layout-move');
      if (movingWindow && !desktopLayout.matches) return;
      var panel = grip.closest('.project-layout-panel');
      var direction = grip.dataset.layoutResize || '';
      var horizontal = direction.includes('e') ? 1 : direction.includes('w') ? -1 : 0;
      var vertical = direction.includes('s') ? 1 : direction.includes('n') ? -1 : 0;
      var gridWidth = grid.clientWidth;
      var width = panel.offsetWidth;
      var height = panel.offsetHeight;
      var startX = event.clientX;
      var startY = event.clientY;
      var desktop = desktopLayout.matches;
      var left = panel.offsetLeft;
      var top = panel.offsetTop;
      var pointerId = event.pointerId;
      bringForward(panel);
      event.preventDefault();
      grip.setPointerCapture(pointerId);
      grid.classList.add('project-layout-resizing');

      grip.onpointermove = function (move) {
        if (move.pointerId !== pointerId) return;
        var deltaX = move.clientX - startX;
        var deltaY = move.clientY - startY;
        if (movingWindow && gridWidth) {
          var x = Math.max(0, Math.min(left + deltaX, gridWidth - width));
          panel.style.left = (100 * x / gridWidth) + '%';
          panel.style.top = Math.max(0, top + deltaY) + 'px';
        } else {
          if (horizontal && desktop && gridWidth) {
            var maxWidth = horizontal < 0 ? left + width : gridWidth - left;
            var nextWidth = Math.min(maxWidth, Math.max(gridWidth * 0.2, width + horizontal * deltaX));
            panel.style.width = (100 * nextWidth / gridWidth) + '%';
            if (horizontal < 0) panel.style.left = (100 * (left + width - nextWidth) / gridWidth) + '%';
          }
          if (vertical) {
            var maxHeight = vertical < 0 ? Math.min(2400, top + height) : 2400;
            var nextHeight = Math.min(maxHeight, Math.max(100, height + vertical * deltaY));
            panel.style.height = nextHeight + 'px';
            if (vertical < 0) panel.style.top = Math.max(0, top + height - nextHeight) + 'px';
          }
        }
        updateLayoutHeight();
      };
      grip.onlostpointercapture = function () {
        grip.onpointermove = null;
        grid.classList.remove('project-layout-resizing');
      };
    };

    function start() {
      editing = true;
      buildGrid();
      grid.classList.add('project-layout-editing');
      grid.hidden = false;
      enablePositioning();
      updateLayoutHeight();
      view.querySelector('#project-default-layout').hidden = true;
      toolbar.querySelector('[data-layout-edit]').hidden = true;
      toolbar.querySelector('[data-layout-actions]').hidden = false;
      Array.from(grid.children).forEach(function (panel) {
        var handle = panel.querySelector('[data-layout-move]');
        handle.ondragstart = function (event) {
          if (desktopLayout.matches) { event.preventDefault(); return; }
          moving = panel;
          event.dataTransfer.setData('text/plain', panel.dataset.panel);
        };
        handle.ondragend = function () { moving = null; };
        panel.ondragover = function (event) { if (moving) event.preventDefault(); };
        panel.ondrop = function (event) {
          if (!moving || moving === panel) return;
          event.preventDefault();
          if (moving.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING) panel.after(moving);
          else panel.before(moving);
          moving = null;
        };
        panel.querySelector('[data-layout-earlier]').onclick = function () {
          if (panel.previousElementSibling) panel.previousElementSibling.before(panel);
        };
        panel.querySelector('[data-layout-later]').onclick = function () {
          if (panel.nextElementSibling) panel.nextElementSibling.after(panel);
        };
      });
    }

    async function persist(reset) {
      if (!editing) return;
      var buttons = Array.from(toolbar.querySelectorAll('button'));
      buttons.forEach(function (button) { button.disabled = true; });
      try {
        var desktop = desktopLayout.matches;
        var seen = new Set();
        var ordered = Array.from(grid.children).map(function (panel) {
          var key = panel.dataset.panel;
          var baseline = previous.get(key) || {};
          var width = desktop && panel.style.width ? 100 * panel.offsetWidth / grid.clientWidth :
            (Number(baseline.width) || Number(panel.dataset.defaultWidth));
          var height = panel.style.height ? panel.offsetHeight : Number(baseline.height) || 0;
          seen.add(key);
          var geometry = { key: key, width: Math.min(100, Math.max(20, width)), height: Math.min(2400, height) };
          if (desktop && grid.classList.contains('project-layout-positioned')) {
            geometry.x = parseFloat(panel.style.left) || 0;
            geometry.y = parseFloat(panel.style.top) || 0;
          } else if (Number.isFinite(baseline.x) && Number.isFinite(baseline.y)) {
            geometry.x = baseline.x;
            geometry.y = baseline.y;
          }
          return geometry;
        });
        previous.forEach(function (entry, key) { if (!seen.has(key)) ordered.push(entry); });
        if (desktop) ordered.sort(function (a, b) { return (a.y || 0) - (b.y || 0) || (a.x || 0) - (b.x || 0); });
        var result = reset ? await sb.from('project_overview_layout').delete().eq('id', 1) :
          await sb.from('project_overview_layout').upsert({ id: 1, panels: ordered });
        if (result.error) throw result.error;
        toast(t('common.saved'), 'ok');
        if (view.isConnected) await render();
      } catch (error) {
        apiError(error);
        buttons.forEach(function (button) { button.disabled = false; });
      }
    }

    var keys = Array.from(previous.keys());
    var orderedPanels = panels.filter(function (panel) { return Boolean(panel[2]); });
    orderedPanels.sort(function (a, b) {
      var indexA = keys.includes(a[0]) ? keys.indexOf(a[0]) : keys.length;
      var indexB = keys.includes(b[0]) ? keys.indexOf(b[0]) : keys.length;
      return indexA - indexB;
    });
    if (!saved && !isAdmin) return;
    if (saved) {
      grid.hidden = false;
      view.querySelector('#project-default-layout').hidden = true;
    }
    var original = view.querySelector('#project-default-layout');
    function buildGrid() {
      if (grid.children.length) return;
      // Move the existing nodes so their IDs and event handlers stay unique.
      orderedPanels.forEach(function (entry) {
        var content = original.querySelector('[data-project-source="' + entry[0] + '"]');
        var shell = document.createElement('section');
        shell.className = 'project-layout-panel';
        shell.dataset.panel = entry[0];
        shell.dataset.defaultWidth = entry[1];
        var geometry = previous.get(entry[0]) || {};
        shell.style.setProperty('--panel-width', Math.max(20, Math.min(100, Number(geometry.width) || entry[1])) + '%');
        if (Number(geometry.height) > 0) shell.style.setProperty('--panel-height', Math.min(2400, Number(geometry.height)) + 'px');
        if (isAdmin) {
          var heading = content.querySelector('h2, h3');
          var label = heading ? heading.textContent : '';
          shell.insertAdjacentHTML('beforeend', '<div class="project-layout-controls">' +
            '<button class="btn btn-sm" draggable="true" data-layout-move aria-label="' + esc(t('layout.move') + ' ' + label) + '">⠿ ' + esc(label) + '</button>' +
            '<button class="btn btn-sm" data-layout-earlier aria-label="' + esc(label + ' ↑') + '">↑</button>' +
            '<button class="btn btn-sm" data-layout-later aria-label="' + esc(label + ' ↓') + '">↓</button></div>' +
            ['n', 'e', 's', 'w', 'ne', 'se', 'sw', 'nw'].map(function (direction) {
              return '<span class="project-layout-grip" data-layout-resize="' + direction + '" aria-hidden="true"></span>';
            }).join(''));
        }
        shell.appendChild(content);
        grid.appendChild(shell);
      });
      grid.hidden = false;
      original.hidden = true;
    }
    if (saved) {
      buildGrid();
      if (Array.from(previous.values()).some(function (entry) { return Number.isFinite(entry.y); })) enablePositioning();
    }
    layoutObserver.observe(grid);
    if (!isAdmin) return;
    toolbar.querySelector('[data-layout-edit]').onclick = start;
    toolbar.querySelector('[data-layout-cancel]').onclick = function () { render(); };
    toolbar.querySelector('[data-layout-save]').onclick = function () { persist(false); };
    toolbar.querySelector('[data-layout-reset]').onclick = function () { persist(true); };
  }

  async function ltsaContactSummary(site, contract) {
    var team = state.groups.find(function (group) {
      return group.id === site.default_group_id && group.is_active !== false && !group.coverage_only;
    });
    var members = team ? state.groupMembers.filter(function (member) { return member.group_id === team.id; }) : [];
    var internal = new Map(members.filter(function (member) { return member.member_type === 'profile'; })
      .map(function (member) { return [member.member_id, member.role]; }));
    var loadError = false;
    if (state.v24) {
      var assignments = await sb.from('ltsa_profile_assignments').select('profile_id').eq('site_id', site.id);
      loadError = Boolean(assignments.error);
      (assignments.data || []).forEach(function (assignment) {
        if (!internal.has(assignment.profile_id)) internal.set(assignment.profile_id, null);
      });
    }
    var staff = [];
    if (internal.size) {
      var profiles = await sb.from('profiles')
        .select('id,display_name,email,phone,role' + (state.v26 ? ',staff_function' : ''))
        .in('id', Array.from(internal.keys())).neq('role', 'customer').eq('is_active', true).order('display_name');
      loadError = loadError || Boolean(profiles.error);
      staff = (profiles.data || []).map(function (profile) {
        return {
          first_name: profile.display_name || profile.email,
          role: staffFunction(internal.get(profile.id) || profile.staff_function || profile.role),
          email: profile.email,
          phone: profile.phone
        };
      });
    }
    var linked = new Set((state.contractContacts || {})[contract.id] || []);
    members.forEach(function (member) {
      if (member.member_type === 'contact') linked.add(member.member_id);
    });
    var people = state.contacts.filter(function (person) {
      return person.is_active !== false && (linked.has(person.id) ||
        (site.customer_id && person.customer_id === site.customer_id) ||
        (site.subcontractor_id && person.subcontractor_id === site.subcontractor_id));
    }).map(function (person) {
      var companies = person.subcontractor_id ? state.subcontractors : state.customers;
      var companyId = person.subcontractor_id || person.customer_id;
      var company = (companies || []).find(function (entry) { return entry.id === companyId; });
      var organization = company ? company.company_name : person.company;
      return Object.assign({}, person, {
        role: [person.role || t('contract.roleNotSpecified'), organization].filter(Boolean).join(' · ')
      });
    });
    return '<div class="ltsa-contact-summary"><h3>' + esc(t('contract.contacts')) + '</h3>' +
      [
        ['contract.longiTeam', staff, loadError],
        ['company.subcontractors', people.filter(function (person) { return person.subcontractor_id; })],
        ['contacts.title', people.filter(function (person) { return !person.subcontractor_id; })]
      ].map(function (category) {
        return '<h4>' + esc(t(category[0])) + '</h4>' +
          (category[2] ? '<p class="muted">' + esc(t('contract.teamLoadError')) + '</p>' : '') +
          (category[1].length || !category[2] ? companyContactList(category[1], false) : '');
      }).join('') + '</div>';
  }

  async function viewSiteDetail(view, id) {
    var site = state.sites.find(function (s) { return s.id === id; });
    if (!site) {
      view.innerHTML = '<div class="inline-err">' + esc(t('common.error')) + '</div>';
      return;
    }
    var contract = (state.contracts || {})[id] || null;
    var canContract = L.can('contract.manage', state.profile.role);
    var canSite = L.can('site.manage', state.profile.role);
    var canPartManage = L.can('part.manage', state.profile.role);
    if (state.v15 && site.is_inbox) {
      await viewInbox(view, site);
      return;
    }
    var parent = site.parent_site_id && state.sites.find(function (s) { return s.id === site.parent_site_id; });
    var children = state.sites.filter(function (s) { return s.parent_site_id === id; });

    /* v9 (#25): detail tabs. Subtree roll-up counts are exact head
       counts per site; the tickets tab pages through the subtree;
       the calendar tab shows this project's roster for 14 days
       (shifts already carry site_id / covered_site_ids). */
    var tab = (siteTabState.id === id) ? siteTabState.tab : 'overview';
    var subtreeIds = L.subtreeSiteIds(state.sites, id);
    var rollup = null;
    if (children.length) {
      rollup = { open: 0, total: 0, perSite: [] };
      for (var ri = 0; ri < subtreeIds.length; ri++) {
        var rsid = subtreeIds[ri];
        var ocq = await baseTicketQuery('id', { count: 'exact', head: true })
          .eq('site_id', rsid).not('status', 'in', '(resolved,closed)');
        var tcq = await baseTicketQuery('id', { count: 'exact', head: true }).eq('site_id', rsid);
        var ro = ocq.error ? 0 : (ocq.count || 0);
        var rt = tcq.error ? 0 : (tcq.count || 0);
        rollup.open += ro; rollup.total += rt;
        rollup.perSite.push({ siteId: rsid, open: ro, total: rt });
      }
    }
    var subtreeTickets = [];
    var ticketPager;
    var ticketListError;
    if (tab === 'tickets') {
      var page = siteTabState.ticketPage || 0;
      function fetchProjectTicketPage(offset) {
        return baseTicketQuery('*', { count: 'exact' }).in('site_id', subtreeIds)
          .order('updated_at', { ascending: false }).order('id')
          .range(offset, offset + LIST_PAGE_SIZE - 1);
      }
      var result = await fetchProjectTicketPage(page * LIST_PAGE_SIZE);
      if (!result.error && result.status !== 416) {
        ticketPager = L.paginate(result.count, page, LIST_PAGE_SIZE);
      } else if (result.status === 416) {
        var count = await baseTicketQuery('id', { count: 'exact', head: true }).in('site_id', subtreeIds);
        if (!count.error) ticketPager = L.paginate(count.count, page, LIST_PAGE_SIZE);
      }
      if (ticketPager && ticketPager.page !== page) {
        siteTabState.ticketPage = ticketPager.page;
        result = await fetchProjectTicketPage(ticketPager.offset);
      }
      ticketListError = result.error;
      subtreeTickets = result.data || [];
    }
    var calShifts = [];
    if (tab === 'calendar') {
      var calFromD = new Date();
      var calToD = new Date(); calToD.setDate(calToD.getDate() + 13);
      var csr = await sb.from('shifts').select('*')
        .gte('day', ymd(calFromD)).lte('day', ymd(calToD))
        .or('site_id.eq.' + id + ',covered_site_ids.cs.{' + id + '}');
      if (!csr.error) calShifts = csr.data || [];
      await resolveNames(calShifts.map(function (s) { return s.engineer_id; }));
    }

    var wr = await sb.from('warehouses').select('*').eq('site_id', id).order('code');
    var warehouses = wr.error ? [] : (wr.data || []);
    if (wr.error) apiError(wr.error);
    var openCount = 0;
    try {
      var cc = await baseTicketQuery('id', { count: 'exact', head: true })
        .eq('site_id', id).not('status', 'in', '(resolved,closed)');
      if (!cc.error) openCount = cc.count || 0;
    } catch (e) {}
    /* v7.12: yearly planned-maintenance plan for this site — 12 tickets
       (tracker=maintenance, planned_date per month) + progress + print. */
    /* v9.1 (#7, R4): year is selectable (state.maintYear persists across
       renders); default is the current year. */
    var maintYear = state.maintYear || (new Date()).getFullYear();
    var maintTickets = [];
    async function loadMaintTickets() {
      if (!state.v7) return;
      try {
        var r = await baseTicketQuery('id,ticket_no,title,status,planned_date')
          .eq('site_id', id).eq('tracker', 'maintenance')
          .gte('planned_date', maintYear + '-01-01').lt('planned_date', (maintYear + 1) + '-01-01')
          .order('planned_date');
        if (!r.error) maintTickets = r.data || [];
      } catch (e) {}
    }
    function maintCard() {
      if (!state.v7) return '';
      var plan = L.monthlyPlanDates(maintYear);
      var prog = L.maintenanceProgress(maintTickets, maintYear);
      var rows = plan.map(function (md, i) {
        var tk = maintTickets.filter(function (x) {
          return x.planned_date && x.planned_date.indexOf(md) === 0;
        })[0];
        return '<tr><td>' + esc(md) + '</td><td>' +
          (tk
            ? '<a href="#/ticket/' + tk.id + '" class="tnum">' + esc(L.formatTicketNo(tk.ticket_no)) + '</a> ' +
              statusBadge(tk.status)
            : '<span class="muted">—</span>') +
          '</td></tr>';
      }).join('');
      var pct = Math.round(100 * prog.done / 12);
      var allDone = maintTickets.length >= 12;
      var cy = (new Date()).getFullYear();
      var yearOpts = [cy - 1, cy, cy + 1, cy + 2].map(function (y) {
        return '<option value="' + y + '"' + (y === maintYear ? ' selected' : '') + '>' + y + '</option>';
      }).join('');
      return '<div class="card"><h2>' + esc(t('maint.planTitle')) + '</h2>' +
        '<div style="display:flex;gap:8px;align-items:center;margin-bottom:8px"><label class="muted">' +
          esc(t('maint.year')) + '</label><select id="maint-year" style="max-width:110px">' + yearOpts + '</select>' +
          (allDone ? '<span class="muted">' + esc(t('maint.alreadyGenerated')) + '</span>' : '') + '</div>' +
        '<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px"><div class="loadbar" style="flex:1">' +
          '<div style="width:' + pct + '%"></div></div><b>' + prog.done + '/12</b></div>' +
        '<div style="overflow-x:auto;max-height:280px;overflow-y:auto"><table class="tbl"><thead><tr>' +
          '<th>' + esc(t('maint.month')) + '</th><th>' + esc(t('list.columns.ticket')) + '</th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
        (L.can('ticket.create', state.profile.role)
          ? '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">' +
            '<button class="btn btn-sm btn-primary" id="maint-gen"' + (allDone ? ' disabled' : '') + '>' + esc(t('maint.generate')) + '</button>' +
            '<button class="btn btn-sm" id="maint-print">' + esc(t('maint.printYear')) + '</button></div>'
          : '') +
      '</div>';
    }
    await resolveNames([site.remote_owner_id].concat(collectIds(subtreeTickets)));
    if (state.v7) await loadMaintTickets();

    var ident =
      '<div class="card"><h2>' + esc(t('sites.identity')) + '</h2><dl class="kv">' +
      '<dt>' + esc(t('sites.code')) + '</dt><dd><b>' + esc(site.code) + '</b></dd>' +
      '<dt>' + esc(t('sites.name')) + '</dt><dd>' + esc(site.name) + '</dd>' +
      '<dt>' + esc(t('common.country')) + ' / ' + esc(t('common.city')) + '</dt><dd>' +
        esc([site.city, site.country].filter(Boolean).join(', ') || '—') + '</dd>' +
      '<dt>' + esc(t('sites.address')) + '</dt><dd>' + esc(site.address || '—') + '</dd>' +
      '<dt>' + esc(t('sites.parentSite')) + '</dt><dd>' +
        (parent ? '<a href="#/site/' + parent.id + '">' + esc(parent.code + ' — ' + parent.name) + '</a>'
                : esc(t('sites.noParent'))) + '</dd>' +
      '<dt>' + esc(t('sites.remoteOwner')) + '</dt><dd>' +
        esc(site.remote_owner_group_id ? ('👥 ' + groupName(site.remote_owner_group_id)) : displayName(site.remote_owner_id)) + '</dd>' +
      /* v6.1: remote owner email list + default support group (dispatch) */
      (state.v61 && site.remote_owner_email
        ? '<dt>' + esc(t('sites.remoteOwnerEmail')) + '</dt><dd>' + esc(site.remote_owner_email) + '</dd>' : '') +
      (state.v61
        ? '<dt>' + esc(t(state.v43 ? 'groups.dedicatedTeam' : 'sites.defaultGroup')) + '</dt><dd>' +
          esc(site.default_group_id ? groupName(site.default_group_id) : '—') + '</dd>' : '') +
      '</dl>' +
      (canContract
        ? '<div style="margin-top:12px"><div class="field"><label for="owner-sel">' + esc(t('sites.setOwner')) + '</label>' +
          remoteOwnerSelect(site, 'owner-sel') + '</div>' +
          '<button class="btn btn-sm btn-primary" id="owner-save">' + esc(t('common.save')) + '</button></div>'
        : '') +
      (canSite ? '<div class="form-actions"><button class="btn btn-sm" id="site-edit">' + esc(t('sites.edit')) +
        '</button>' +
        (L.can('site.delete', state.profile.role)
          ? ' <button class="btn btn-sm btn-danger" id="site-del">' + esc(t('common.delete')) + '</button>' : '') +
        '</div>' : '') +
      '</div>';

    var csum = contract
      ? '<dl class="kv">' +
        '<dt>' + esc(t('contract.status')) + '</dt><dd>' + contractBadgeFor(contract) + '</dd>' +
        '<dt>' + esc(t('contract.phoneEnabled')) + '</dt><dd>' +
          esc(contract.phone_enabled ? t('common.yes') : t('common.no')) + '</dd>' +
        '<dt>' + esc(t('contract.onsiteEnabled')) + '</dt><dd>' +
          esc(contract.onsite_enabled ? t('common.yes') : t('common.no')) + '</dd>' +
        (site.support_type ? '' : '<dt>' + esc(t('contract.responseHours')) + '</dt><dd>' +
          esc(contract.response_hours == null ? '—' : contract.response_hours) + '</dd>' +
        '<dt>' + esc(t('contract.onsiteHours')) + '</dt><dd>' +
          esc(contract.onsite_hours == null ? '—' : contract.onsite_hours) + '</dd>' +
        '<dt>' + esc(t('contract.resolveHours')) + '</dt><dd>' +
          esc(contract.resolve_hours == null ? '—' : contract.resolve_hours) + '</dd>' +
        '<dt>' + esc(t('contract.availability')) + '</dt><dd>' +
          esc(contract.availability_pct == null ? '—' : contract.availability_pct + '%') + '</dd>') +
        '<dt>' + esc(t('contract.coverage')) + '</dt><dd>' + esc(contract.coverage || '—') + '</dd>' +
        '<dt>' + esc(t('contract.validFrom')) + ' – ' + esc(t('contract.validTo')) + '</dt><dd>' +
          esc(contract.valid_from || '—') + ' – ' + esc(contract.valid_to || '—') + '</dd>' +
        '<dt>' + esc(t('contract.penaltyResponse')) + '</dt><dd>' + esc(contract.penalty_response || t('contract.penaltyNotSpecified')) + '</dd>' +
        '<dt>' + esc(t('contract.penaltyOnsite')) + '</dt><dd>' + esc(contract.penalty_onsite || t('contract.penaltyNotSpecified')) + '</dd>' +
        '<dt>' + esc(t('contract.penaltyResolve')) + '</dt><dd>' + esc(contract.penalty_resolve || t('contract.penaltyNotSpecified')) + '</dd>' +
        '</dl>'
      : '<div class="empty">' + esc(t('sites.contract.none')) + '</div>';
    var contractContactsHtml = contract && tab === 'overview' && state.profile.role !== 'customer'
      ? await ltsaContactSummary(site, contract) : '';
    var ccard =
      '<div class="card"><h2>' + esc(t('sites.contractInfo')) + '</h2>' + csum +
      contractContactsHtml +
      '</div>';

    var whRows = warehouses.map(function (w) {
      var pw = w.parent_warehouse_id && warehouses.find(function (x) { return x.id === w.parent_warehouse_id; });
      return '<div class="tree-node">' +
        '<span class="tcode">' + esc(w.code) + '</span><span class="tname">' + esc(w.name) + '</span>' +
        (pw ? '<span class="muted" style="font-size:12px">← ' + esc(pw.code) + '</span>' : '') +
        '<span class="grow"></span>' +
        (L.can('part.view', state.profile.role) ? '<button class="btn btn-sm" data-site-warehouse-copy="' +
          esc(w.id) + ('">' + esc(t('ui.copy.details')) + '</button>') : '') +
        (canPartManage ? '<button class="btn btn-sm" data-whedit="' + w.id + '">' + esc(t('common.edit')) + '</button> ' +
          '<button class="btn btn-sm btn-danger" data-whdel="' + w.id + '">' + esc(t('common.delete')) + '</button>' : '') +
      '</div>';
    }).join('');
    var whcard =
      '<div class="card"><h2>' + esc(t('sites.warehouses')) + '</h2>' +
        (state.v19 && L.can('part.view', state.profile.role) ? '<a class="btn btn-sm" href="#/warehouses?plant=' +
          encodeURIComponent(site.id) + ('">' + esc(t('ui.open.plant.total.warehouse')) + '</a>') : '') +
      (whRows || '<div class="empty">—</div>') +
      (canPartManage ? '<div class="form-actions"><button class="btn btn-sm btn-primary" id="wh-new">+ ' +
        esc(t('parts.newWarehouse')) + '</button> ' +
        '<button class="btn btn-sm" id="wh-link">' + esc(t('parts.linkWarehouse')) + '</button></div>' : '') +
      '</div>';

    var chcard = '<div class="card"><h2>' + esc(t('sites.childSites')) + '</h2>' +
      (children.length
        ? children.map(function (c) {
            return '<div class="tree-node clickable" data-child="' + c.id + '"><span class="tcode">' +
              esc(c.code) + '</span><span class="tname">' + esc(c.name) + '</span><span class="grow"></span>' +
              contractBadgeFor((state.contracts || {})[c.id]) + '</div>';
          }).join('')
        : '<div class="empty">—</div>') + '</div>';

    function teamCard() {
      if (!state.v6 || state.profile.role === 'customer') return '';
      return projectSupportTeamCard(site, siteUsers);
    }

    /* v8 (#6/#8): project members & linked groups. Members are derived
       from profiles.project_scope; all-scope staff (empty scope) are
       summarized, not listed. Editing is admin-only (user.manage) and
       writes project_scope — the single source of truth. */
    var siteUsers = [];
    try {
      var sur = await sb.from('profiles')
        .select('id,display_name,email,role,project_scope' + (state.v26 ? ',staff_function' : '')).eq('is_active', true);
      if (!sur.error) siteUsers = sur.data || [];
    } catch (e) { siteUsers = []; }
    function membersCard() {
      var gids = {};
      if (site.default_group_id) gids[site.default_group_id] = true;
      (state.groupSites || []).forEach(function (gs) { if (gs.site_id === id) gids[gs.group_id] = true; });
      var gnames = Object.keys(gids).map(function (gid) { return groupName(gid); }).filter(Boolean);
      var explicit = siteUsers.filter(function (u) {
        return Array.isArray(u.project_scope) && u.project_scope.indexOf(id) !== -1;
      });
      var allScopeCount = siteUsers.filter(function (u) {
        return u.role !== 'customer' && (!Array.isArray(u.project_scope) || !u.project_scope.length);
      }).length;
      var canEditMembers = L.can('user.manage', state.profile.role);
      var rows = explicit.map(function (u) {
        return '<tr><td><b>' + esc(u.display_name || u.email) + '</b></td>' +
          '<td><span class="role-tag">' + esc(t('role.' + u.role)) + '</span></td>' +
          '<td class="muted">' + esc(u.email || '') + '</td>' +
          (canEditMembers
            ? '<td><button class="btn btn-sm btn-danger" data-member-remove="' + u.id + '">' +
              esc(t('common.remove')) + '</button></td>'
            : '') + '</tr>';
      }).join('');
      var candidates = siteUsers.filter(function (u) {
        return explicit.indexOf(u) === -1 &&
          (!Array.isArray(u.project_scope) || u.project_scope.length);
      });
      return '<div class="card"><h2>' + esc(t('sites.members')) + '</h2>' +
        '<div class="muted" style="margin-bottom:6px">' + esc(t('sites.linkedGroups')) + ': ' +
          esc(gnames.length ? gnames.join(', ') : '—') + '</div>' +
        (allScopeCount
          ? '<div class="muted" style="margin-bottom:6px">' +
            esc(t('sites.allScopeStaff', { n: allScopeCount })) + '</div>' : '') +
        (rows
          ? '<table class="tbl"><tbody>' + rows + '</tbody></table>'
          : '<div class="empty">' + esc(t('sites.noMembers')) + '</div>') +
        (canEditMembers && candidates.length
          ? '<div style="display:flex;gap:6px;margin-top:10px"><select id="member-add-sel" style="flex:1">' +
            candidates.map(function (u) {
              return '<option value="' + u.id + '">' + esc((u.display_name || u.email) + ' (' + u.email + ')') + '</option>';
            }).join('') + '</select>' +
            '<button class="btn btn-sm btn-primary" id="member-add-btn">+ ' + esc(t('sites.addMember')) + '</button></div>'
          : '') +
      '</div>';
    }

    /* v9 (#25): tab card builders. */
    function rollupCard() {
      if (!rollup) return '';
      var rows = rollup.perSite.map(function (r) {
        var s = state.sites.filter(function (x) { return x.id === r.siteId; })[0];
        if (!s) return '';
        return '<tr class="clickable" data-child="' + s.id + '"><td class="tnum">' + esc(s.code) + '</td>' +
          '<td>' + esc(s.name) + '</td><td>' + r.open + '</td><td>' + r.total + '</td></tr>';
      }).join('');
      return '<div class="card"><h2>' + esc(t('sites.rollup')) + '</h2>' +
        '<div class="muted" style="margin-bottom:6px">' +
          esc(t('sites.rollupSub', { open: rollup.open, total: rollup.total })) + '</div>' +
        '<table class="tbl"><thead><tr><th>' + esc(t('sites.code')) + '</th><th>' +
          esc(t('sites.name')) + '</th><th>' + esc(t('sites.openTickets')) + '</th><th>' +
          esc(t('list.columns.ticket')) + '</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
    }
    function subtreeTicketsCard() {
      var list = ticketListError ? '<div class="inline-err">' + esc(ticketListError.message) + '</div>' :
        ticketTable(subtreeTickets, null, false, true);
      var pager = ticketPager && !ticketListError && ticketPager.pages > 1 ?
        '<div class="form-actions"><button class="btn btn-sm" data-project-ticket-page="' +
          (ticketPager.page - 1) + '"' + (ticketPager.hasPrev ? '' : ' disabled') + '>' + esc(t('list.pagePrev')) +
          '</button> <span class="muted">' + esc(t('list.pageOf', { p: ticketPager.page + 1, n: ticketPager.pages })) +
          '</span> <button class="btn btn-sm" data-project-ticket-page="' + (ticketPager.page + 1) + '"' +
          (ticketPager.hasNext ? '' : ' disabled') + '>' + esc(t('list.pageNext')) + '</button></div>' : '';
      return '<div class="card"><h2>' + esc(t('sites.tabTickets')) + '</h2>' + list + pager + '</div>';
    }
    function calendarCard() {
      var byDay = {};
      calShifts.forEach(function (s) { (byDay[s.day] = byDay[s.day] || []).push(s); });
      var days = Object.keys(byDay).sort();
      var html = days.map(function (d) {
        var rows = byDay[d].map(function (s) {
          var kind = s.site_id === id ? t('sites.calOnSite') : t('sites.calCover');
          return '<div class="related-row"><b>' + esc(displayName(s.engineer_id)) + '</b> ' +
            '<span class="muted">' + esc(s.status || '') +
            (s.day_part && s.day_part !== 'full' ? ' · ' + esc(s.day_part) : '') +
            ' · ' + esc(kind) + '</span>' +
            (s.note ? '<span class="muted"> — ' + esc(s.note) + '</span>' : '') + '</div>';
        }).join('');
        return '<h3 class="section-title" style="margin-top:12px">' + esc(d) + '</h3>' + rows;
      }).join('');
      return '<div class="card"><h2>' + esc(t('sites.calendar')) + '</h2>' +
        (html || '<div class="empty">' + esc(t('sites.calendarNone')) + '</div>') + '</div>';
    }
    function trackersCard() {
      if (!state.v9pt) return '';
      var canEdit = L.can('tracker.manage', state.profile.role);
      var allowed = state.projectTrackers[id] || null;
      var rows = state.trackers.map(function (tr) {
        var on = !allowed || allowed.indexOf(tr.key) !== -1;
        return '<label class="checkbox" style="display:block;margin:4px 0">' +
          '<input type="checkbox" data-ptracker="' + esc(tr.key) + '"' + (on ? ' checked' : '') +
          (canEdit ? '' : ' disabled') + '> ' + esc(trackerName(tr.key)) +
          ' <span class="muted">(' + esc(tr.key) + ')</span></label>';
      }).join('');
      return '<div class="card"><h2>' + esc(t('sites.trackers')) + '</h2>' +
        '<p class="muted">' + esc(t('sites.trackersSub')) + '</p>' + rows +
        (canEdit ? '<div class="form-actions"><button class="btn btn-sm btn-primary" id="ptrackers-save">' +
          esc(t('common.save')) + '</button></div>' : '') + '</div>';
    }

    var siteTabBtns = [['overview', 'sites.tabOverview'], ['tickets', 'sites.tabTickets'],
      ['calendar', 'sites.tabCalendar'], ['settings', 'sites.tabSettings']]
      .map(function (tb) {
        return '<button data-stab="' + tb[0] + '"' + (tab === tb[0] ? ' class="active"' : '') + '>' +
          esc(t(tb[1])) + '</button>';
      }).join('');
    var layout = null;
    var layoutAvailable = false;
    var panels = [];
    function panelMarkup(panel) {
      return panel[2] ? '<div data-project-source="' + panel[0] + '">' + panel[2] + '</div>' : '';
    }
    var overview = tab === 'overview';
    var tabBody = '';
    if (overview) {
      var layoutResult = await sb.from('project_overview_layout').select('panels').eq('id', 1).maybeSingle();
      layoutAvailable = !layoutResult.error;
      layout = layoutAvailable && layoutResult.data ? layoutResult.data.panels : null;
      var companyCards = projectCompaniesCard(site, true);
      panels = [
        ['services', 100, (site.support_type === 'ltsa' || contract) ? plantServiceCard(site) : ''],
        ['identity', 50, ident], ['customer', 50, companyCards[0]], ['subcontractor', 50, companyCards[1]],
        ['contract', 50, ccard], ['warehouses', 50, whcard],
        ['team', 50, teamCard()], ['maintenance', 50, maintCard()],
        ['children', 50, chcard], ['rollup', 50, rollupCard()]
      ];
      tabBody = (layoutAvailable && state.profile.role === 'admin' ?
        '<div class="project-layout-toolbar" id="project-layout-toolbar">' +
        '<button class="btn" data-layout-edit>' + esc(t('layout.edit')) + '</button>' +
        '<div data-layout-actions hidden><button class="btn btn-primary" data-layout-save>' + esc(t('layout.save')) +
        '</button> <button class="btn" data-layout-cancel>' + esc(t('common.cancel')) +
        '</button> <button class="btn" data-layout-reset>' + esc(t('layout.reset')) + '</button></div></div>' : '') +
        '<div id="project-default-layout">' + panelMarkup(panels[0]) + '<div class="grid-2"><div>' +
        panels.slice(1, 5).map(panelMarkup).join('') + '</div><div>' +
        panels.slice(5).map(panelMarkup).join('') + '</div></div></div>' +
        '<div id="project-layout-grid" class="project-layout-grid" hidden></div>';
    } else if (tab === 'tickets') tabBody = subtreeTicketsCard();
    else if (tab === 'calendar') tabBody = calendarCard();
    else tabBody = '<div class="grid-2"><div>' + projectDefaultWatchersCard(site, siteUsers, canSite) +
      membersCard() + '</div><div>' + trackersCard() + '</div></div>';
    view.innerHTML =
      '<button class="btn btn-sm" id="back-btn" style="margin-bottom:12px">← ' + esc(t('sites.backToSites')) + '</button>' +
      '<div class="detail-head"><span class="tnum">' + esc(site.code) + '</span>' +
        contractBadgeFor(contract) +
        '<span class="badge status-open">' + openCount + ' ' + esc(t('sites.openTickets')) + '</span></div>' +
      '<h1 class="detail-title">' + esc(site.name) + '</h1>' +
      (L.can('ticket.create', state.profile.role) && (!site.status || site.status === 'active') ?
        '<p><a class="btn btn-primary" href="#/new?project=' + encodeURIComponent(site.id) + '">' +
        esc(t('nav.newTicket')) + '</a></p>' : '') +
      (state.v37 && state.profile.role !== 'customer' ? '<p><a class="btn" href="' + repositoryLink('site', site.id) +
        '">' + esc(t('repository.documents')) + '</a></p>' : '') +
      '<div class="tabs" id="site-tabs" style="margin-bottom:14px">' + siteTabBtns + '</div>' +
      tabBody;
    if (layoutAvailable) bindProjectLayout(view, panels, layout);
    if (tab === 'settings') bindProjectDefaultWatchers(view, site);
    view.querySelectorAll('[data-stab]').forEach(function (b) {
      b.onclick = function () {
        siteTabState = { id: id, tab: b.getAttribute('data-stab'), ticketPage: 0 };
        render();
      };
    });
    view.querySelectorAll('[data-project-ticket-page]').forEach(function (button) {
      button.onclick = function () {
        siteTabState.ticketPage = Number(button.getAttribute('data-project-ticket-page'));
        render();
      };
    });
    document.getElementById('back-btn').onclick = function () { nav('#/sites'); };
    if (state.v15 && !site.is_inbox && L.can('site.manage', state.profile.role)) {
      var moveButton = document.createElement('button');
      moveButton.className = 'btn btn-sm';
      moveButton.textContent = t('ui.move.to.zone');
      document.getElementById('back-btn').after(moveButton);
      moveButton.onclick = function () { openMoveToZone(site, render); };
    }

    /* v8 (#8): member add/remove writes profiles.project_scope. */
    var memberAddBtn = document.getElementById('member-add-btn');
    if (memberAddBtn) memberAddBtn.onclick = async function () {
      var uid = document.getElementById('member-add-sel').value;
      var u = siteUsers.filter(function (x) { return x.id === uid; })[0];
      if (!u) return;
      var scope = (Array.isArray(u.project_scope) ? u.project_scope : []).concat([id]);
      var r = await sb.from('profiles').update({ project_scope: scope }).eq('id', uid);
      if (r.error) { apiError(r.error); return; }
      toast(t('common.saved'), 'ok'); render();
    };
    view.querySelectorAll('[data-member-remove]').forEach(function (b) {
      b.onclick = async function () {
        var uid = b.getAttribute('data-member-remove');
        var u = siteUsers.filter(function (x) { return x.id === uid; })[0];
        if (!u) return;
        var scope = (u.project_scope || []).filter(function (s) { return s !== id; });
        var r = await sb.from('profiles').update({ project_scope: scope }).eq('id', uid);
        if (r.error) { apiError(r.error); return; }
        toast(t('common.saved'), 'ok'); render();
      };
    });
    bindTableNav(view);
    /* v9 (#25): project tracker set save (Settings tab). Storing no
       rows means "unrestricted"; storing a subset restricts the
       new-ticket dropdown for this project. */
    var ptSave = document.getElementById('ptrackers-save');
    if (ptSave) ptSave.onclick = async function () {
      ptSave.disabled = true;
      try {
        var checked = Array.prototype.map.call(
          view.querySelectorAll('[data-ptracker]:checked'),
          function (c) { return c.getAttribute('data-ptracker'); });
        if (!checked.length) { toast(t('sites.trackersMin'), 'error'); ptSave.disabled = false; return; }
        var del = await sb.from('project_trackers').delete().eq('site_id', id);
        if (del.error) throw del.error;
        if (checked.length < state.trackers.length) {
          var ins = await sb.from('project_trackers').insert(checked.map(function (k) {
            return { site_id: id, tracker_key: k };
          }));
          if (ins.error) throw ins.error;
        }
        await loadReferenceData();
        toast(t('common.saved'), 'ok'); render();
      } catch (e) { apiError(e); ptSave.disabled = false; }
    };
    /* v7.12: generate the yearly plan (12 maintenance tickets) + print. */
    /* v9.1 (#7, R4): year switch re-loads that year's plan. */
    var mySel = document.getElementById('maint-year');
    if (mySel) mySel.onchange = function () {
      state.maintYear = Number(this.value) || (new Date()).getFullYear();
      render();
    };
    var mgBtn = document.getElementById('maint-gen');
    if (mgBtn) mgBtn.onclick = async function () {
      mgBtn.disabled = true;
      try {
        var plan = L.monthlyPlanDates(maintYear);
        var existing = {};
        maintTickets.forEach(function (x) {
          if (x.planned_date) existing[x.planned_date.slice(0, 10)] = true;
        });
        var clField = (state.customFields || []).filter(function (f) {
          return f.key === 'maint_checklist';
        })[0];
        var cv = clField ? { maint_checklist: [] } : {};
        var created = 0;
        for (var mi = 0; mi < plan.length; mi++) {
          if (existing[plan[mi]]) continue;
          /* Planned (scheduled) tickets carry no reactive SLA clocks. */
          var c9 = (state.contracts || {})[site.id];
          var ins = await sb.from('tickets').insert({
            title: t('tracker.maintenance') + ' — ' + site.code + ' ' + plan[mi].slice(0, 7),
            description: '', status: 'open', priority: 'medium', source: 'internal_discovery',
            tracker: 'maintenance',
            workflow_key: L.resolveWorkflowKey(trackerByKey('maintenance'), site.segment, state.segments),
            site_id: site.id, planned_date: plan[mi], custom_values: cv,
            created_by: state.profile.id, is_ltsa: !!(c9 && L.isContractActive(c9))
          });
          if (ins.error) throw ins.error;
          created++;
        }
        if (!created) toast(t('maint.alreadyGenerated'), 'error');
        else toast(t('maint.generatedCount').replace('{n}', String(created)), 'ok');
        render();
      } catch (e) { apiError(e); mgBtn.disabled = false; }
    };
    var mpBtn = document.getElementById('maint-print');
    if (mpBtn) mpBtn.onclick = function () {
      var pr = document.getElementById('print-report');
      if (!pr) {
        pr = document.createElement('div'); pr.id = 'print-report';
        document.body.appendChild(pr);
      }
      var plan = L.monthlyPlanDates(maintYear);
      var prog = L.maintenanceProgress(maintTickets, maintYear);
      pr.innerHTML = '<h1>' + esc(t('maint.planTitle')) + ' — ' +
        esc(site.code + ' ' + site.name) + ' (' + maintYear + ')</h1>' +
        '<div class="pr-meta">' + esc(t('maint.progress')) + ': ' + prog.done + '/12</div>' +
        '<table><thead><tr><th>' + esc(t('maint.month')) + '</th><th>' +
          esc(t('list.columns.ticket')) + '</th><th>' + esc(t('common.status')) + '</th></tr></thead><tbody>' +
        plan.map(function (md) {
          var tk = maintTickets.filter(function (x) {
            return x.planned_date && x.planned_date.indexOf(md) === 0;
          })[0];
          return '<tr><td>' + esc(md) + '</td><td>' +
            esc(tk ? L.formatTicketNo(tk.ticket_no) : '—') + '</td><td>' +
            esc(tk ? t('status.' + tk.status) : '—') + '</td></tr>';
        }).join('') + '</tbody></table>';
      window.print();
    };
    view.querySelectorAll('[data-child]').forEach(function (el) {
      el.onclick = function () { nav('#/site/' + el.getAttribute('data-child')); };
    });

    var ownerSelect = view.querySelector('#owner-sel');
    var ownerSave = view.querySelector('#owner-save');
    if (ownerSelect && ownerSave) {
      populateRemoteOwnerPeople(ownerSelect).catch(apiError);
      ownerSave.onclick = async function () {
        ownerSave.disabled = true;
        try {
          var result = await sb.from('sites').update(remoteOwnerFields(ownerSelect.value)).eq('id', site.id);
          if (result.error) throw result.error;
          toast(t('sites.ownerSaved'), 'ok');
          await loadReferenceData();
          await render();
        } catch (error) {
          apiError(error);
          ownerSave.disabled = false;
        }
      };
    }
    view.querySelectorAll('[data-site-warehouse-copy]').forEach(function (button) {
      button.onclick = function () {
        copyWarehouseDetails(warehouses.find(function (warehouse) { return warehouse.id === button.dataset.siteWarehouseCopy; }));
      };
    });
    if (canPartManage) {
      var whNew = document.getElementById('wh-new');
      if (whNew) whNew.onclick = function () {
        openWarehouseModal(site, null, warehouses, function () { render(); });
      };
      /* v9.1 (#8, R4): link an existing warehouse (e.g. a central warehouse)
         to this project — the issue dialog lists this project's warehouses,
         so linking is what makes issuing work for the project. */
      var whLink = document.getElementById('wh-link');
      if (whLink) whLink.onclick = async function () {
        var all = [];
        try {
          var ar = await sb.from('warehouses').select('*').order('code');
          if (!ar.error) all = ar.data || [];
        } catch (e) {}
        var mine = {};
        warehouses.forEach(function (w) { mine[w.id] = true; });
        var cands = all.filter(function (w) { return !mine[w.id] && !w.zone_id && !w.created_from_project; });
        if (!cands.length) { toast(t('parts.noWarehouseToLink'), 'error'); return; }
        var siteName = function (sid) {
          if (!sid) return t('parts.noSite');
          var s = state.sites.filter(function (x) { return x.id === sid; })[0];
          return s ? s.code : sid;
        };
        var close = openModal(t('parts.linkWarehouse'),
          '<div class="field"><label>' + esc(t('parts.linkWarehouseSelect')) + '</label>' +
          '<select id="wl-sel">' + cands.map(function (w) {
            return '<option value="' + w.id + '">' + esc(w.code + ' — ' + w.name) +
              ' (' + esc(siteName(w.site_id)) + ')</option>';
          }).join('') + '</select></div>' +
          '<div class="hint">' + esc(t('parts.linkWarehouseHint')) + '</div>',
          '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
          '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
        document.getElementById('m-cancel').onclick = close;
        document.getElementById('m-save').onclick = async function () {
          var btn = this; btn.disabled = true;
          try {
            var wid = document.getElementById('wl-sel').value;
            var r = await sb.from('warehouses').update({ site_id: site.id }).eq('id', wid);
            if (r.error) throw r.error;
            close(); toast(t('parts.warehouseLinked'), 'ok'); render();
          } catch (e) { apiError(e); btn.disabled = false; }
        };
      };
      view.querySelectorAll('[data-whedit]').forEach(function (b) {
        b.onclick = function () {
          var w = warehouses.find(function (x) { return x.id === b.getAttribute('data-whedit'); });
          openWarehouseModal(site, w, warehouses, function () { render(); });
        };
      });
      view.querySelectorAll('[data-whdel]').forEach(function (b) {
        b.onclick = function () {
          var w = warehouses.find(function (x) { return x.id === b.getAttribute('data-whdel'); });
          deleteWarehouse(w, function () { render(); });
        };
      });
    }
    if (canSite) {
      var seBtn = document.getElementById('site-edit');
      if (seBtn) seBtn.onclick = function () {
        openSiteModal(site, function () { render(); });
      };
      var sdel = document.getElementById('site-del');
      if (sdel) sdel.onclick = function () { deleteSite(site, function () { nav('#/sites'); }); };
    }
  }

  function projectContractFields(contract) {
    function num(id, v, label) {
      return '<div class="field"><label>' + esc(label) + '</label>' +
        '<input type="number" id="' + id + '" min="0" step="any" value="' +
        (v == null ? '' : esc(String(v))) + '"></div>';
    }
    function txt(id, v, label, date) {
      return '<div class="field"><label>' + esc(label) + '</label>' +
        '<input type="' + (date ? 'date' : 'text') + '" id="' + id + '" value="' + esc(v || '') + '"></div>';
    }
    return (state.v24 ? txt('c-ref', contract.contract_reference, t('ui.contract.reference')) +
        txt('c-party', contract.contract_counterparty, t('ui.contracting.customer')) : '') +
      '<div class="form-row">' +
        '<div class="field"><label><input type="checkbox" id="c-phone"' +
          (contract.phone_enabled ? ' checked' : '') + ' style="width:auto;margin-right:6px">' +
          esc(t('contract.phoneEnabled')) + '</label></div>' +
        '<div class="field"><label><input type="checkbox" id="c-onsite"' +
          (contract.onsite_enabled ? ' checked' : '') + ' style="width:auto;margin-right:6px">' +
          esc(t('contract.onsiteEnabled')) + '</label></div>' +
        '<div class="field"><label><input type="checkbox" id="c-247"' +
          (contract.support_24_7 ? ' checked' : '') + ' style="width:auto;margin-right:6px">' +
          esc(t('contract.support247')) + '</label></div>' +
      '</div>' +
      (state.v6 && !state.v34
        ? '<div class="field"><label>' + esc(t('contract.contacts')) + '</label>' +
          '<div style="max-height:150px;overflow:auto;border:1px solid var(--border);border-radius:6px;padding:8px 10px">' +
          state.contacts.map(function (c) {
            var nm = ((c.first_name || '') + ' ' + (c.last_name || '')).trim() || c.email || c.id;
            var linked = state.contractContacts[contract.id] || [];
            return '<label style="display:block;padding:2px 0;font-weight:normal">' +
              '<input type="checkbox" class="cc-contact" value="' + c.id + '"' +
              (linked.indexOf(c.id) !== -1 ? ' checked' : '') + '> ' +
              esc(nm + (c.company ? ' (' + c.company + ')' : '')) + '</label>';
          }).join('') + '</div></div>'
        : '') +
      (!state.v15 ? ('<div class="form-row">' +
        num('c-resp', contract.response_hours, t('contract.responseHours')) +
        num('c-onsite-h', contract.onsite_hours, t('contract.onsiteHours')) +
      '</div>' +
      '<div class="form-row">' +
        num('c-resolve', contract.resolve_hours, t('contract.resolveHours')) +
        num('c-avail', contract.availability_pct, t('contract.availability')) +
      '</div>') : '') +
      '<div class="form-row">' +
        txt('c-from', contract.valid_from, t('contract.validFrom'), true) +
        txt('c-to', contract.valid_to, t('contract.validTo'), true) +
      '</div>' +
      txt('c-coverage', contract.coverage, t('contract.coverage')) +
      txt('c-pen-r', contract.penalty_response, t('contract.penaltyResponse')) +
      txt('c-pen-o', contract.penalty_onsite, t('contract.penaltyOnsite')) +
      txt('c-pen-s', contract.penalty_resolve, t('contract.penaltyResolve'));
  }

  async function saveProjectContract(siteId, contract) {
    function nv(id) {
      var v = document.getElementById(id).value.trim();
      return v === '' ? null : Number(v);
    }
    function tv(id) {
      var v = document.getElementById(id).value.trim();
      return v || null;
    }
    var row = {
      site_id: siteId,
      phone_enabled: document.getElementById('c-phone').checked,
      onsite_enabled: document.getElementById('c-onsite').checked,
      support_24_7: document.getElementById('c-247').checked,
      response_hours: state.v15 ? (contract.response_hours ?? null) : nv('c-resp'),
      onsite_hours: state.v15 ? (contract.onsite_hours ?? null) : nv('c-onsite-h'),
      resolve_hours: state.v15 ? (contract.resolve_hours ?? null) : nv('c-resolve'),
      penalty_response: tv('c-pen-r'),
      penalty_onsite: tv('c-pen-o'),
      penalty_resolve: tv('c-pen-s'),
      availability_pct: state.v15 ? (contract.availability_pct ?? null) : nv('c-avail'),
      coverage: tv('c-coverage'),
      valid_from: tv('c-from'),
      valid_to: tv('c-to')
    };
    if (state.v24) {
      row.contract_reference = tv('c-ref');
      row.contract_counterparty = tv('c-party');
    }
    var r = await sb.from('ltsa_contracts').upsert(row, { onConflict: 'site_id' }).select('*').single();
    if (r.error) throw r.error;
    var saved = r.data;
    state.contracts[siteId] = saved;
    /* v6: sync contract <-> contact links (multi contacts per contract). */
    if (state.v6 && !state.v34 && saved.id) {
      var selC = Array.prototype.map.call(
        document.querySelectorAll('.cc-contact:checked'), function (el) { return el.value; });
      var previous = state.contractContacts[saved.id] || [];
      var added = selC.filter(function (id) { return !previous.includes(id); });
      var removed = previous.filter(function (id) { return !selC.includes(id); });
      if (added.length) {
        var lr = await sb.from('ltsa_contract_contacts').upsert(
          added.map(function (cid) { return { contract_id: saved.id, contact_id: cid }; }),
          { onConflict: 'contract_id,contact_id', ignoreDuplicates: true });
        if (lr.error) throw lr.error;
      }
      if (removed.length) {
        var unlink = await sb.from('ltsa_contract_contacts').delete().eq('contract_id', saved.id).in('contact_id', removed);
        if (unlink.error) throw unlink.error;
      }
      state.contractContacts[saved.id] = selC;
    }
    return saved;
  }

  async function deleteContract(site, done) {
    if (!window.confirm(t('sites.contractDeleteConfirm', { site: site.code }))) return;
    try {
      var r = await sb.from('ltsa_contracts').delete().eq('site_id', site.id);
      if (r.error) throw r.error;
      delete state.contracts[site.id];
      await recomputeContractTickets(site.id, null);
      toast(t('sites.contractDeleted'), 'ok'); done();
    } catch (e) { apiError(e); }
  }

  /* ====================== v2: planning & calendar ====================== */
  var planUi = { weeks: 2, offset: 0, q: '', cert: '', site: '' };
  /* v9 (#25): project detail tabs — overview / tickets (subtree) /
     calendar (project roster) / settings (members + trackers). */
  var siteTabState = { id: null, tab: 'overview' };
  var calUi = { y: null, m: null };
  /* v4: prefill stashed by the planning workbench ("create field ticket");
     consumed once by viewNewTicket on creation. */
  var newTicketPrefill = null;

  function ymd(d) {
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function mondayOf(d) {
    var x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
    return x;
  }

  /* v4: "today band" — 4 KPI cards above the planning grid, aligned to the
     demo's Today band: remote-available (& remote_capable) / in-field /
     absent-or-holiday / on-duty, each listing names. */
  async function planTodayBand(engineers, todayKey) {
    var tShifts = {};
    try {
      var tr = await sb.from('shifts').select('*').eq('day', todayKey);
      (tr.error ? [] : (tr.data || [])).forEach(function (s) { tShifts[s.engineer_id] = s; });
    } catch (e) {}
    var holMap = {};
    if (state.v3) {
      try {
        var hr = await sb.from('holidays').select('country_code,name').eq('day', todayKey);
        (hr.error ? [] : (hr.data || [])).forEach(function (h) {
          holMap[(h.country_code || '').toUpperCase()] = h.name;
        });
      } catch (e) {}
    }
    var tNos = {};
    var tTids = [];
    Object.keys(tShifts).forEach(function (k) {
      var tid = tShifts[k].ticket_id;
      if (tid && tTids.indexOf(tid) === -1) tTids.push(tid);
    });
    if (tTids.length) {
      try {
        var nr = await sb.from('tickets').select('id,ticket_no').in('id', tTids);
        (nr.error ? [] : (nr.data || [])).forEach(function (x) { tNos[x.id] = x.ticket_no; });
      } catch (e) {}
    }
    var groups = { remote: [], field: [], absent: [], duty: [] };
    var ABSENT_KEYS = ['ferie', 'malattia', 'formazione', 'trasferta', 'festivo'];
    engineers.forEach(function (e) {
      var sh = tShifts[e.id];
      var stKey = L.resolveDayState({
        shiftStatus: sh && sh.status,
        dayPart: sh && sh.day_part,
        hasFieldTicket: !!(sh && (sh.status === 'field' || sh.ticket_id || sh.site_id)),
        holidayName: state.v3 ? (holMap[((e.country_code || e.country) || '').toUpperCase()] || null) : null,
        dateStr: todayKey
      });
      var nm = e.display_name || e.email;
      if (stKey === 'remoto' && e.remote_capable !== false) groups.remote.push(nm);
      else if (stKey === 'campo') {
        groups.field.push({ name: nm, id: sh && sh.ticket_id,
                            no: sh && sh.ticket_id ? tNos[sh.ticket_id] : null });
      } else if (ABSENT_KEYS.indexOf(stKey) !== -1) {
        groups.absent.push(nm + ' (' + statusLabel(stKey) + ')');
      }
      if (state.v3 && sh && sh.duty_type && dutyKeyValid(sh.duty_type)) {
        groups.duty.push({ name: nm, duty: sh.duty_type });
      }
    });
    function card(label, color, items, itemHtml) {
      return '<div class="card today-card"><div class="micro-label">' + esc(label) + '</div>' +
        '<div class="tc-num" style="color:' + color + '">' + items.length + '</div>' +
        '<div class="tc-names">' +
          (items.length ? items.map(itemHtml).join('<br>') : esc(t('plan.today.none'))) +
        '</div></div>';
    }
    return '<div class="today-band">' +
      card(t('plan.today.remote'), '#15803d', groups.remote, function (n) { return esc(n); }) +
      card(t('plan.today.field'), '#b91c1c', groups.field, function (f) {
        return esc(f.name) + (f.no
          ? ' → <a class="tnum" href="#/ticket/' + f.id + '">' + esc(L.formatTicketNo(f.no)) + '</a>' : '');
      }) +
      card(t('plan.today.absent'), '#92400e', groups.absent, function (n) { return esc(n); }) +
      card(t('plan.today.duty'), '#1d4ed8', groups.duty, function (x) {
        var d = dutyDef(x.duty);
        return '<span class="duty-ic" style="color:' + d.text_color + '">' +
          icon(d.icon || 'phone', 11) + '</span>' + esc(x.name);
      }) +
    '</div>';
  }

  /* v4: planning legend — auto-rendered from the loaded definitions, so a
     newly added status/duty shows up with zero code change. */
  function planningLegend() {
    return '<div class="plan-legend"><span class="micro-label">' + esc(t('plan.wb.legend')) + '</span>' +
      statusDefs().map(function (d) {
        return '<span class="legend-item"><span class="legend-sw" style="background:' +
          d.bg_color + '"></span>' + esc(statusLabel(d.key)) + '</span>';
      }).join('') + '<span class="legend-sep">|</span>' +
      dutyDefs().map(function (d) {
        return '<span class="legend-item"><span class="legend-sw" style="background:' +
          d.bg_color + '"></span>' + esc(dutyLabel(d.key)) + '</span>';
      }).join('') + '</div>';
  }

  async function viewPlanning(view) {
    var canWrite = L.can('plan.manage', state.profile.role);
    var er = await sb.from('profiles').select('*').in('role', ['engineer', 'tech_manager']).eq('is_active', true)
      .order('display_name');
    if (er.error) {
      view.innerHTML = '<div class="inline-err">' + esc(er.error.message) + '</div>';
      return;
    }
    var engineers = er.data || [];
    var start = mondayOf(new Date());
    start.setDate(start.getDate() + planUi.offset * 7 * planUi.weeks);
    var nDays = planUi.weeks * 7;
    var days = [];
    for (var i = 0; i < nDays; i++) { var d = new Date(start); d.setDate(d.getDate() + i); days.push(d); }
    var from = ymd(days[0]), to = ymd(days[nDays - 1]);
    var sr = await sb.from('shifts').select('*').gte('day', from).lte('day', to);
    if (sr.error) apiError(sr.error);
    var shiftMap = {};
    (sr.error ? [] : (sr.data || [])).forEach(function (s) {
      shiftMap[s.engineer_id + '|' + s.day] = s;
    });
    // v3 F5: holidays for the visible range (matched per engineer by country).
    var holidayMap = {};
    if (state.v3) {
      try {
        var hr = await sb.from('holidays').select('country_code,day,name')
          .gte('day', from).lte('day', to);
        (hr.error ? [] : (hr.data || [])).forEach(function (h) {
          holidayMap[(h.country_code || '').toUpperCase() + '|' + h.day] = h.name;
        });
      } catch (e) {}
    }
    // v3 I2: ticket numbers for shifts that carry a ticket_id.
    var shiftTicketNos = {};
    if (state.v3) {
      var sTids = [];
      Object.keys(shiftMap).forEach(function (k) {
        var tid = shiftMap[k].ticket_id;
        if (tid && sTids.indexOf(tid) === -1) sTids.push(tid);
      });
      if (sTids.length) {
        try {
          var tr2 = await sb.from('tickets').select('id,ticket_no').in('id', sTids);
          (tr2.error ? [] : (tr2.data || [])).forEach(function (x) {
            shiftTicketNos[x.id] = x.ticket_no;
          });
        } catch (e) {}
      }
    }
    /* v4: ticket onsite ranges also mark field days (demo precedence #1).
       Booking always writes shift rows too; this covers ranges set directly
       on the ticket (e.g. before the booking flow existed). */
    var fieldTicketMap = {}, fieldTicketId = {}, fieldTicketSite = {};
    try {
      var oqr = await baseTicketQuery('id,ticket_no,assigned_to,site_id,onsite_from,onsite_to')
        .not('onsite_from', 'is', null).not('onsite_to', 'is', null)
        .lte('onsite_from', to).gte('onsite_to', from)
        .not('status', 'in', '(resolved,closed,pending_customer)').limit(500);
      (oqr.error ? [] : (oqr.data || [])).forEach(function (x) {
        if (!x.assigned_to) return;
        eachDay(x.onsite_from, x.onsite_to).forEach(function (dd) {
          if (dd >= from && dd <= to) {
            fieldTicketMap[x.assigned_to + '|' + dd] = x.ticket_no;
            fieldTicketId[x.assigned_to + '|' + dd] = x.id;
            fieldTicketSite[x.assigned_to + '|' + dd] = x.site_id;
          }
        });
      });
    } catch (e) {}

    var q = planUi.q.trim().toLowerCase();
    var list = engineers.filter(function (e) {
      if (q && ((e.display_name || '') + ' ' + (e.email || '')).toLowerCase().indexOf(q) === -1) return false;
      if (planUi.cert && (e.cert_level || '') !== planUi.cert) return false;
      return true;
    });
    list.forEach(function (e) { state.nameCache[e.id] = e.display_name || e.email; });

    var cols = '200px repeat(' + nDays + ', minmax(70px, 1fr))';
    var loc = currentLocale();
    var todayKey = ymd(new Date());
    var headCells = days.map(function (d) {
      /* v4: today's column header — blue tint (was red). */
      var isToday = ymd(d) === todayKey;
      return '<div class="plan-cell plan-head' + (isToday ? ' plan-today' : '') + '">' +
        esc(d.toLocaleDateString(loc, { weekday: 'short', day: 'numeric', month: 'numeric' })) + '</div>';
    }).join('');
    var rowsHtml = list.map(function (e) {
      var cc = ((e.country_code || e.country) || '').toUpperCase();
      var cellStrs = days.map(function (d) {
        var key = ymd(d);
        var sh = shiftMap[e.id + '|' + key];
        var holName = state.v3 ? (holidayMap[cc + '|' + key] || null) : null;
        var ftKey = e.id + '|' + key;
        var ftNo = fieldTicketMap[ftKey] || null;
        /* v4: day-state resolution (pure logic, table-driven display). */
        var stKey = L.resolveDayState({
          shiftStatus: sh && sh.status,
          dayPart: sh && sh.day_part,
          hasFieldTicket: !!(sh && (sh.status === 'field' || sh.ticket_id || sh.site_id)) || !!ftNo,
          holidayName: holName,
          dateStr: key
        });
        var def = statusDef(stKey);
        var dp = sh && sh.day_part;
        var inner = '<div><b>' + esc(statusLabel(stKey)) + '</b></div>';
        if (dp && dp !== 'full' && stKey !== 'campo' && stKey !== 'remoto') {
          inner += '<div class="muted" style="font-size:10px">' + esc(dayPartLabel(dp)) + '</div>';
        }
        if (holName) {
          inner += '<div class="cal-hol" title="' + esc(holName) + '">' + icon('star', 11) +
            '<span>' + esc(holName.length > 16 ? holName.slice(0, 15) + '…' : holName) + '</span></div>';
        }
        if (stKey === 'campo' && sh && sh.site_id) {
          inner += '<div class="muted">' + esc(siteShort(sh.site_id)) + '</div>';
        } else if (sh && sh.note) {
          inner += '<div class="muted note-ic" title="' + esc(sh.note) + '">' + icon('pencil', 11) + '</div>';
        }
        // v3 I2: ticket number — shift-linked ticket first, then onsite-range ticket.
        var tNo = (state.v3 && sh && sh.ticket_id && shiftTicketNos[sh.ticket_id]) || ftNo || null;
        var tId = (state.v3 && sh && sh.ticket_id) || fieldTicketId[ftKey] || null;
        if (tNo) {
          inner += '<div>' + (tId
            ? '<a href="#/ticket/' + tId + '" class="tnum" style="font-size:11px">' +
              esc(L.formatTicketNo(tNo)) + '</a>'
            : '<span class="tnum" style="font-size:11px">' + esc(L.formatTicketNo(tNo)) + '</span>') + '</div>';
        }
        // v3 F4: duty-type badge, colors from the duty definitions.
        if (state.v3 && sh && sh.duty_type && dutyKeyValid(sh.duty_type)) {
          inner += '<div>' + dutyBadgeHtml(sh.duty_type) + '</div>';
        }
        var isToday = key === todayKey;
        var cellCls = 'plan-cell cell-' + stKey + (canWrite ? ' clickable' : '') +
          (isToday ? ' plan-today' : '');
        /* v9.1 (#18, R4): project filter — a cell fades when it belongs
           to another project: its shift's site, or (no shift row) the
           site of the field ticket shown in the cell. */
        if (L.planCellDimmed({ hasShift: !!sh, shiftSiteId: sh && sh.site_id,
              coveredSiteIds: sh && sh.covered_site_ids,
              fieldSiteId: fieldTicketSite[ftKey] || null,
              selectedSiteId: planUi.site })) {
          cellCls += ' plan-offsite';
        }
        /* Merge key for the visual run-merge: same resolved state + day-part,
           and no extra markers (holiday/ticket/note/duty) that would make
           the cells visually different. */
        var hasExtras = !!(holName || tNo || (sh && sh.note) || (sh && sh.duty_type));
        var mergeKey = stKey + '|' + (dp || 'full') + '|' + (hasExtras ? 'x' : '');
        return {
          html: '<div class="' + cellCls + '" data-eng="' + e.id + '" data-day="' + key + '"' +
            ' style="background:' + def.bg_color + ';color:' + def.text_color + '">' + inner + '</div>',
          mergeKey: mergeKey
        };
      });
      /* v4: render consecutive same-state days as a merged visual span.
         NOTE — data stays one row per engineer+day (UNIQUE engineer_id+day);
         only the grid hides the dividers. Safer than merging DB rows. */
      for (var ci = 1; ci < cellStrs.length; ci++) {
        if (cellStrs[ci].mergeKey === cellStrs[ci - 1].mergeKey) {
          cellStrs[ci - 1].html = cellStrs[ci - 1].html
            .replace('class="plan-cell ', 'class="plan-cell run-prev ');
        }
      }
      var cells = cellStrs.map(function (c) { return c.html; }).join('');
      var noRemote = state.v4 && e.remote_capable === false
        ? ' <span class="muted" style="font-size:10px">· ' + esc(t('assign.noRemoteCapable')) + '</span>' : '';
      return '<div class="plan-row" style="grid-template-columns:' + cols + '">' +
        '<div class="plan-cell plan-eng"><span>' + esc(e.display_name || e.email) + noRemote + '</span>' +
        '<span>' + certBadge(e.cert_level) + '</span></div>' + cells + '</div>';
    }).join('');

    var bandHtml = await planTodayBand(engineers, todayKey);

    view.innerHTML =
      '<div class="page-head"><h1>' + esc(t('plan.title')) + '</h1></div>' +
      bandHtml +
      '<div class="card"><div class="filters">' +
        '<div class="f search"><label>' + esc(t('common.search')) + '</label>' +
          '<input type="text" id="plan-q" placeholder="' + esc(t('plan.searchPh')) +
          '" value="' + esc(planUi.q) + '"></div>' +
        '<div class="f"><label>' + esc(t('users.certLevel')) + '</label>' +
          '<select id="plan-cert"><option value="">' + esc(t('plan.allCerts')) + '</option>' +
          '<option value="associate"' + (planUi.cert === 'associate' ? ' selected' : '') + '>' +
            esc(t('plan.cert.associate')) + '</option>' +
          '<option value="professional"' + (planUi.cert === 'professional' ? ' selected' : '') + '>' +
            esc(t('plan.cert.professional')) + '</option></select></div>' +
        /* v9 (#25): filter the roster by project */
        '<div class="f"><label>' + esc(t('sites.name')) + '</label>' +
          '<select id="plan-site"><option value="">' + esc(t('common.all')) + '</option>' +
          state.sites.map(function (s) {
            return '<option value="' + s.id + '"' + (planUi.site === s.id ? ' selected' : '') + '>' +
              esc(s.code + ' — ' + s.name) + '</option>';
          }).join('') + '</select></div>' +
        ('<div class="f"><label>&nbsp;</label><div style="display:flex;gap:6px;align-items:center">') +
          [1, 2, 4].map(function (w) {
            return '<button class="btn btn-sm' + (planUi.weeks === w ? ' btn-primary' : '') + '" data-weeks="' + w + '">' +
              esc(t('plan.weeks' + w)) + '</button>';
          }).join('') +
          '<button class="btn btn-sm" id="plan-prev">‹</button>' +
          '<button class="btn btn-sm" id="plan-next">›</button>' +
        '</div></div>' +
      '</div>' +
      '<div class="hint" style="margin-bottom:12px">' + esc(t('plan.wb.tip')) + '</div>' +
      '<div class="plan-grid">' +
        '<div class="plan-row" style="grid-template-columns:' + cols + '">' +
          '<div class="plan-cell plan-head">' + esc(t('plan.engineer')) + '</div>' + headCells +
        '</div>' +
        (rowsHtml || '<div class="empty">' + esc(t('list.noResults')) + '</div>') +
      '</div>' + planningLegend() + '</div>';

    view.querySelectorAll('[data-weeks]').forEach(function (b) {
      b.onclick = function () { planUi.weeks = Number(b.getAttribute('data-weeks')); render(); };
    });
    document.getElementById('plan-prev').onclick = function () { planUi.offset--; render(); };
    document.getElementById('plan-next').onclick = function () { planUi.offset++; render(); };
    var deb = null;
    document.getElementById('plan-q').oninput = function () {
      var v = this.value;
      clearTimeout(deb);
      deb = setTimeout(function () {
        planUi.q = v;
        if (view.isConnected && !document.querySelector('#modal-root .modal')) render();
      }, 400);
    };
    document.getElementById('plan-cert').onchange = function () { planUi.cert = this.value; render(); };
    var planSiteSel = document.getElementById('plan-site');
    if (planSiteSel) planSiteSel.onchange = function () { planUi.site = this.value; render(); };
    if (canWrite) {
      view.querySelectorAll('.plan-cell[data-eng]').forEach(function (el) {
        el.onclick = function () {
          var eng = engineers.find(function (x) { return x.id === el.getAttribute('data-eng'); });
          var day = el.getAttribute('data-day');
          openShiftModal(eng, day, shiftMap[eng.id + '|' + day] || null, function () { render(); });
        };
      });
    }
  }

  /* v4: cell workbench dispatcher — full workbench on a v4 backend,
     legacy status modal on older backends (their DB CHECK rejects the
     new status values). */
  function openShiftModal(engineer, day, existing, done) {
    if (!state.v4) { openShiftModalLegacy(engineer, day, existing, done); return; }
    openShiftWorkbench(engineer, day, existing || {}, done);
  }

  /* v4: day workbench — restore-remote / field / absence entry with
     day-parts / duty toggle / covered sites / open-ticket picker. */
  function openShiftWorkbench(engineer, day, existing, done) {
    var ABSENCE_STATUSES = ['vacation', 'sick', 'training', 'travel'];
    var initAbsence = ABSENCE_STATUSES.indexOf(existing.status) !== -1 ? existing.status
      : (existing.status === 'leave' ? 'vacation' : 'vacation');
    var initMode = (existing.status === 'field' || existing.status === 'assigned') ? 'field'
      : ((ABSENCE_STATUSES.indexOf(existing.status) !== -1 || existing.status === 'leave')
          ? 'absence' : 'remote');
    var sel = {
      mode: initMode,                 // 'remote' | 'field' | 'absence'
      absence: initAbsence,            // DB status value for absence mode
      dayPart: existing.day_part || 'full',
      duty: existing.duty_type || null,
      siteId: existing.site_id || null,     // preserved across panel re-renders
      ticketId: existing.ticket_id || null  // preserved across panel re-renders
    };
    var covSites = existing.covered_site_ids || [];
    var loc = currentLocale();
    var dayLabel = new Date(day + 'T12:00:00')
      .toLocaleDateString(loc, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    var curKey = L.resolveDayState({
      shiftStatus: existing.status,
      hasFieldTicket: !!(existing.status === 'field' || existing.ticket_id || existing.site_id),
      dateStr: day
    });

    function stateBtn(mode, absence, label, swBg, swFg) {
      var active = sel.mode === mode && (mode !== 'absence' || sel.absence === absence);
      return '<button type="button" class="wb-btn' + (active ? ' active' : '') + '"' +
        ' data-mode="' + mode + '"' + (absence ? ' data-absence="' + absence + '"' : '') +
        (active ? ' style="color:' + swFg + ';border-color:' + swFg + '"' : '') + '>' +
        '<span class="wb-sw" style="background:' + swBg + '"></span>' + esc(label) + '</button>';
    }
    function stateButtons() {
      var rem = statusDef('remoto'), fld = statusDef('campo');
      var h = stateBtn('remote', null, t('plan.wb.remote'), rem.bg_color, rem.text_color) +
              stateBtn('field', null, t('plan.wb.field'), fld.bg_color, fld.text_color);
      h += ABSENCE_STATUSES.map(function (s) {
        var d = statusDef(absenceDefKey(s));
        return stateBtn('absence', s, t('plan.wb.absence.' + s), d.bg_color, d.text_color);
      }).join('');
      return h;
    }
    function dutyButtons() {
      return dutyDefs().map(function (d) {
        var active = sel.duty === d.key;
        return '<button type="button" class="wb-btn' + (active ? ' active' : '') + '" data-duty="' + d.key + '"' +
          (active ? ' style="color:' + d.text_color + ';border-color:' + d.text_color +
            ';background:' + d.bg_color + '"' : '') + '>' +
          icon(d.icon || 'phone', 13) + esc(dutyLabel(d.key)) + '</button>';
      }).join('');
    }
    function panelHtml() {
      if (sel.mode === 'remote') {
        return '<div class="hint">' + esc(t('plan.wb.restoreHint')) + '</div>' +
          '<div style="margin-top:10px"><button type="button" class="btn btn-danger" id="wb-restore">' +
          esc(t('plan.wb.restore')) + '</button></div>';
      }
      if (sel.mode === 'field') {
        return '<div class="hint" style="margin-bottom:10px">' + esc(t('plan.wb.fieldHint')) + '</div>' +
          '<div class="field"><label>' + esc(t('plan.site')) + '</label>' +
          '<select id="wb-site"><option value="">' + esc(t('common.none')) + '</option>' +
          state.sites.map(function (s) {
            return '<option value="' + s.id + '"' + (sel.siteId === s.id ? ' selected' : '') + '>' +
              esc(s.code + ' — ' + s.name) + '</option>';
          }).join('') + '</select></div>' +
          (state.v3
            ? '<div class="field"><label>' + esc(t('plan.assignTicket')) + '</label>' +
              '<select id="wb-ticket"><option value="">' + esc(t('common.none')) + '</option></select>' +
              '<div class="hint">' + esc(t('plan.assignTicketHint')) + '</div></div>'
            : '') +
          '<div><button type="button" class="btn btn-sm" id="wb-newticket">' +
          esc(t('plan.wb.createFieldTicket')) + '</button> ' +
          '<span class="hint">' + esc(t('plan.wb.createFieldTicketHint')) + '</span></div>';
      }
      /* absence mode: type comes from the buttons above; day-part selector
         is shown for absence statuses only. */
      var d = statusDef(absenceDefKey(sel.absence));
      return '<div class="field"><label>' + esc(t('plan.dayPartLabel')) + '</label>' +
        '<div class="daypart-radios">' +
        ['full', 'am', 'pm'].map(function (p) {
          return '<label><input type="radio" name="wb-dp" value="' + p + '"' +
            (sel.dayPart === p ? ' checked' : '') + '> ' + esc(dayPartLabel(p)) + '</label>';
        }).join('') + '</div></div>' +
        '<div class="hint">' + esc(statusLabel(absenceDefKey(sel.absence))) + '</div>';
    }

    var body =
      '<div class="wb-sec"><div class="wb-cur"><b>' + esc(engineer.display_name || engineer.email) + '</b> ' +
        certBadge(engineer.cert_level) + '<span class="muted">' + esc(dayLabel) + '</span> ' +
        statusBadge(curKey) + '</div></div>' +
      '<div class="wb-sec"><div class="micro-label" style="margin-bottom:8px">' +
        esc(t('plan.wb.dayState')) + '</div><div class="wb-btns" id="wb-states">' + stateButtons() + '</div></div>' +
      '<div class="wb-sec" id="wb-panel">' + panelHtml() + '</div>' +
      '<div class="wb-sec"><div class="micro-label" style="margin-bottom:8px">' +
        esc(t('plan.wb.dutyToday')) + '</div><div class="wb-btns" id="wb-duties">' + dutyButtons() + '</div>' +
        '<div class="hint" style="margin-top:6px">' + esc(t('plan.wb.dutyOff')) + '</div></div>' +
      (state.v3
        ? '<div class="wb-sec"><div class="micro-label" style="margin-bottom:8px">' +
          esc(t('plan.coveredSites')) + '</div>' +
          '<div class="check-list">' + state.sites.map(function (s) {
            return '<label><input type="checkbox" data-cov="' + s.id + '"' +
              (covSites.indexOf(s.id) !== -1 ? ' checked' : '') + ' style="width:auto"> ' +
              esc(s.code) + '</label>';
          }).join('') + '</div></div>'
        : '') +
      '<div class="wb-sec"><div class="field" style="margin-bottom:0"><label>' + esc(t('plan.note')) + '</label>' +
        '<input type="text" id="wb-note" value="' + esc(existing.note || '') + '"></div></div>';

    var close = openModal(t('plan.wb.title'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>', true);
    document.getElementById('m-cancel').onclick = close;

    /* Selection state that must survive panel re-renders (initialized above). */
    function updateSaveBtn() {
      document.getElementById('m-save').style.display = sel.mode === 'remote' ? 'none' : '';
    }
    /* Capture the field panel's live picks before it is re-rendered. */
    function capturePanel() {
      var s = document.getElementById('wb-site');
      if (s) sel.siteId = s.value || null;
      var tk = document.getElementById('wb-ticket');
      if (tk) sel.ticketId = tk.value || null;
    }
    function renderStates() {
      document.getElementById('wb-states').innerHTML = stateButtons();
      document.querySelectorAll('#wb-states .wb-btn').forEach(function (b) {
        b.onclick = function () {
          capturePanel();
          sel.mode = b.getAttribute('data-mode');
          if (b.getAttribute('data-absence')) sel.absence = b.getAttribute('data-absence');
          renderStates(); renderPanel(); updateSaveBtn();
        };
      });
    }
    function renderDuties() {
      /* Duty toggle re-renders ONLY the duty buttons — the field panel
         (site/ticket picks) is left untouched. */
      document.getElementById('wb-duties').innerHTML = dutyButtons();
      document.querySelectorAll('#wb-duties .wb-btn').forEach(function (b) {
        b.onclick = function () {
          var k = b.getAttribute('data-duty');
          sel.duty = (sel.duty === k) ? null : k;   // toggle on/off for the day
          renderDuties();
        };
      });
    }
    function renderPanel() {
      document.getElementById('wb-panel').innerHTML = panelHtml();
      var dpRadios = document.querySelectorAll('input[name="wb-dp"]');
      Array.prototype.forEach.call(dpRadios, function (r) {
        r.onchange = function () { sel.dayPart = r.value; };
      });
      var siteSel = document.getElementById('wb-site');
      if (siteSel) {
        siteSel.value = sel.siteId || '';
        siteSel.onchange = function () { sel.siteId = siteSel.value || null; };
      }
      var rb = document.getElementById('wb-restore');
      if (rb) rb.onclick = async function () {
        if (!existing.id) { close(); done(); return; }
        try {
          var r = await sb.from('shifts').delete().eq('id', existing.id);
          if (r.error) throw r.error;
          close(); toast(t('plan.cleared'), 'ok'); done();
        } catch (e) { apiError(e); }
      };
      var nt = document.getElementById('wb-newticket');
      if (nt) nt.onclick = function () {
        capturePanel();
        newTicketPrefill = {
          engineerId: engineer.id,
          engineerName: engineer.display_name || engineer.email,
          day: day,
          siteId: sel.siteId
        };
        close(); nav('#/new');
      };
      loadOpenTickets();
    }
    /* v3 I1: open-ticket picker (unassigned, not terminal). The shift's
       current ticket is included even though it's now assigned. */
    function loadOpenTickets() {
      var selEl = document.getElementById('wb-ticket');
      if (!selEl) return;
      var curTid = sel.ticketId || null;
      baseTicketQuery('id,ticket_no,title,site_id,assigned_to')
        .is('assigned_to', null)
        .not('status', 'in', '(resolved,closed,pending_customer)')
        .order('created_at', { ascending: true }).limit(100)
        .then(function (r) {
          if (r.error || !document.getElementById('wb-ticket')) return;
          var list = r.data || [];
          function renderOpts(extra) {
            var s = document.getElementById('wb-ticket');
            if (!s) return;
            var all = (extra ? [extra] : []).concat(list.filter(function (x) {
              return !extra || x.id !== extra.id;
            }));
            s.innerHTML = '<option value="">' + esc(t('common.none')) + '</option>' +
              all.map(function (x) {
                return '<option value="' + x.id + '"' +
                  (curTid === x.id ? ' selected' : '') +
                  ' data-site="' + (x.site_id || '') + '">' +
                  esc(L.formatTicketNo(x.ticket_no) + ' — ' + x.title) + '</option>';
              }).join('');
            s.onchange = function () {
              sel.ticketId = s.value || null;
              var o = s.options[s.selectedIndex];
              var siteId = o && o.getAttribute('data-site');
              var siteSel = document.getElementById('wb-site');
              if (siteId && siteSel) { siteSel.value = siteId; sel.siteId = siteId; }
            };
          }
          if (curTid) {
            sb.from('tickets').select('id,ticket_no,title,site_id').eq('id', curTid).single()
              .then(function (cr) { renderOpts(cr.error ? null : cr.data); });
          } else renderOpts(null);
        });
    }
    renderStates(); renderDuties(); renderPanel(); updateSaveBtn();

    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      capturePanel();
      try {
        var ticketId = sel.mode === 'field' ? sel.ticketId : null;
        var row = {
          engineer_id: engineer.id,
          day: day,
          status: sel.mode === 'absence' ? sel.absence : (ticketId ? 'assigned' : 'field'),
          day_part: sel.mode === 'absence' ? sel.dayPart : 'full',
          site_id: sel.mode === 'field' ? sel.siteId : null,
          note: document.getElementById('wb-note').value.trim() || null,
          /* App-side validation: duty_type is free text in the DB now;
             only values from the loaded definitions are written. */
          duty_type: dutyKeyValid(sel.duty) ? sel.duty : null,
          covered_site_ids: state.v3 ? Array.prototype.map.call(
            document.querySelectorAll('[data-cov]:checked'), function (c) {
              return c.getAttribute('data-cov');
            }) : [],
          ticket_id: ticketId
        };
        var r = await sb.from('shifts').upsert(row, { onConflict: 'engineer_id,day' });
        if (r.error) throw r.error;
        // v3 I1: assigning a ticket from planning sets the ticket's owner
        // and stamps that day as the field-visit date.
        if (ticketId) {
          var tr = await sb.from('tickets').update({
            assigned_to: engineer.id,
            onsite_from: day,
            onsite_to: day
          }).eq('id', ticketId);
          if (tr.error) throw tr.error;
        }
        close(); toast(t('plan.saved'), 'ok'); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  /* v3 legacy cell modal (statuses available/assigned/leave only) — used on
     backends without migration_v4, whose DB CHECK rejects the new values. */
  function openShiftModalLegacy(engineer, day, existing, done) {
    existing = existing || {};
    var dutyTypes = ['remote_call', 'phone_oncall', 'field_oncall'];
    var covSites = existing.covered_site_ids || [];
    var body =
      '<div class="field"><label>' + esc(t('plan.engineer')) + '</label>' +
        '<div><b>' + esc(engineer.display_name || engineer.email) + '</b> ' + certBadge(engineer.cert_level) +
        '<div class="muted">' + esc(day) + '</div></div></div>' +
      '<div class="field"><label>' + esc(t('plan.statusLabel')) + '</label>' +
        '<select id="sh-status">' +
        ['available', 'assigned', 'leave'].map(function (s) {
          return '<option value="' + s + '"' + (existing.status === s ? ' selected' : '') + '>' +
            esc(t('plan.' + s)) + '</option>';
        }).join('') + '</select></div>' +
      '<div class="field" id="sh-site-wrap"><label>' + esc(t('plan.site')) + '</label>' +
        '<select id="sh-site"><option value="">' + esc(t('common.none')) + '</option>' +
        state.sites.map(function (s) {
          return '<option value="' + s.id + '"' + (existing.site_id === s.id ? ' selected' : '') + '>' +
            esc(s.code + ' — ' + s.name) + '</option>';
        }).join('') + '</select></div>' +
      /* v3 I1: assign an open ticket from the planning cell */
      (state.v3
        ? '<div class="field" id="sh-ticket-wrap"><label>' + esc(t('plan.assignTicket')) + '</label>' +
          '<select id="sh-ticket"><option value="">' + esc(t('common.none')) + '</option></select>' +
          '<div class="hint">' + esc(t('plan.assignTicketHint')) + '</div></div>'
        : '') +
      /* v3 F4: duty type + covered sites */
      (state.v3
        ? '<div class="field"><label>' + esc(t('plan.dutyType')) + '</label>' +
          '<select id="sh-duty"><option value="">' + esc(t('common.none')) + '</option>' +
          dutyTypes.map(function (d) {
            return '<option value="' + d + '"' + (existing.duty_type === d ? ' selected' : '') + '>' +
              esc(t('plan.duty.' + d)) + '</option>';
          }).join('') + '</select></div>' +
          '<div class="field"><label>' + esc(t('plan.coveredSites')) + '</label>' +
            '<div class="check-list">' + state.sites.map(function (s) {
              return '<label><input type="checkbox" data-cov="' + s.id + '"' +
                (covSites.indexOf(s.id) !== -1 ? ' checked' : '') + ' style="width:auto"> ' +
                esc(s.code) + '</label>';
            }).join('') + '</div></div>'
        : '') +
      '<div class="field"><label>' + esc(t('plan.note')) + '</label>' +
        '<input type="text" id="sh-note" value="' + esc(existing.note || '') + '"></div>';
    var close = openModal(t('plan.setStatus'), body,
      '<button class="btn" id="m-cancel">' + esc(t('common.cancel')) + '</button>' +
      (existing.id ? '<button class="btn btn-danger" id="m-clear">' + esc(t('plan.clear')) + '</button>' : '') +
      '<button class="btn btn-primary" id="m-save">' + esc(t('common.save')) + '</button>');
    document.getElementById('m-cancel').onclick = close;
    function toggleSite() {
      var assigned = document.getElementById('sh-status').value === 'assigned';
      document.getElementById('sh-site-wrap').style.display = assigned ? 'block' : 'none';
      var tw = document.getElementById('sh-ticket-wrap');
      if (tw) tw.style.display = assigned ? 'block' : 'none';
    }
    document.getElementById('sh-status').onchange = toggleSite;
    toggleSite();
    // v3 I1: open-ticket picker (unassigned, not terminal).
    // The shift's current ticket is included even though it's now assigned.
    (function loadOpenTickets() {
      var sel = document.getElementById('sh-ticket');
      if (!sel) return;
      var curTid = existing.ticket_id || null;
      baseTicketQuery('id,ticket_no,title,site_id,assigned_to')
        .is('assigned_to', null)
        .not('status', 'in', '(resolved,closed,pending_customer)')
        .order('created_at', { ascending: true }).limit(100)
        .then(function (r) {
          if (r.error || !document.getElementById('sh-ticket')) return;
          var list = r.data || [];
          function renderOpts(extra) {
            var s = document.getElementById('sh-ticket');
            if (!s) return;
            var all = (extra ? [extra] : []).concat(list.filter(function (x) {
              return !extra || x.id !== extra.id;
            }));
            s.innerHTML = '<option value="">' + esc(t('common.none')) + '</option>' +
              all.map(function (x) {
                return '<option value="' + x.id + '"' +
                  (curTid === x.id ? ' selected' : '') +
                  ' data-site="' + (x.site_id || '') + '">' +
                  esc(L.formatTicketNo(x.ticket_no) + ' — ' + x.title) + '</option>';
              }).join('');
            s.onchange = function () {
              var o = s.options[s.selectedIndex];
              var siteId = o && o.getAttribute('data-site');
              var siteSel = document.getElementById('sh-site');
              if (siteId && siteSel) siteSel.value = siteId;
            };
          }
          if (curTid) {
            sb.from('tickets').select('id,ticket_no,title,site_id').eq('id', curTid).single()
              .then(function (cr) { renderOpts(cr.error ? null : cr.data); });
          } else renderOpts(null);
        });
    })();
    var clearBtn = document.getElementById('m-clear');
    if (clearBtn) clearBtn.onclick = async function () {
      try {
        var r = await sb.from('shifts').delete().eq('id', existing.id);
        if (r.error) throw r.error;
        close(); toast(t('plan.cleared'), 'ok'); done();
      } catch (e) { apiError(e); }
    };
    document.getElementById('m-save').onclick = async function () {
      var btn = this; btn.disabled = true;
      try {
        var status = document.getElementById('sh-status').value;
        var ticketSel = document.getElementById('sh-ticket');
        var ticketId = status === 'assigned' && ticketSel ? (ticketSel.value || null) : null;
        var row = {
          engineer_id: engineer.id,
          day: day,
          status: status,
          site_id: status === 'assigned' ? (document.getElementById('sh-site').value || null) : null,
          note: document.getElementById('sh-note').value.trim() || null
        };
        if (state.v3) {
          var dutySel = document.getElementById('sh-duty');
          row.duty_type = dutySel ? (dutySel.value || null) : null;
          row.covered_site_ids = Array.prototype.map.call(
            document.querySelectorAll('[data-cov]:checked'), function (c) {
              return c.getAttribute('data-cov');
            });
          row.ticket_id = ticketId;
        }
        var r = await sb.from('shifts').upsert(row, { onConflict: 'engineer_id,day' });
        if (r.error) throw r.error;
        // v3 I1: assigning a ticket from planning sets the ticket's owner
        // and stamps that day as the field-visit date.
        if (state.v3 && ticketId) {
          var tr = await sb.from('tickets').update({
            assigned_to: engineer.id,
            onsite_from: day,
            onsite_to: day
          }).eq('id', ticketId);
          if (tr.error) throw tr.error;
        }
        close(); toast(t('plan.saved'), 'ok'); done();
      } catch (e) { apiError(e); btn.disabled = false; }
    };
  }

  async function viewCalendar(view) {
    var now = new Date();
    if (calUi.y == null) { calUi.y = now.getFullYear(); calUi.m = now.getMonth(); }
    var first = new Date(calUi.y, calUi.m, 1);
    var gridStart = mondayOf(first);
    var days = [];
    for (var i = 0; i < 42; i++) { var d = new Date(gridStart); d.setDate(d.getDate() + i); days.push(d); }
    var from = ymd(days[0]);
    var endPlus = new Date(days[41]); endPlus.setDate(endPlus.getDate() + 1);
    var sr = await sb.from('shifts').select('*').gte('day', from).lt('day', ymd(endPlus));
    var shifts = sr.error ? [] : (sr.data || []);
    if (sr.error) apiError(sr.error);
    var engIds = [];
    shifts.forEach(function (s) { if (engIds.indexOf(s.engineer_id) === -1) engIds.push(s.engineer_id); });
    await resolveNames(engIds);
    /* v4: engineer countries for per-engineer holiday resolution in the
       calendar chips (same resolveDayState + colors as planning). */
    var engCountry = {};
    if (state.v3 && engIds.length) {
      try {
        var pr = await sb.from('profiles').select('id,country_code,country').in('id', engIds);
        (pr.error ? [] : (pr.data || [])).forEach(function (p) {
          engCountry[p.id] = ((p.country_code || p.country) || '').toUpperCase();
        });
      } catch (e) {}
    }
    var calHolMap = {};
    if (state.v3) {
      try {
        var chr = await sb.from('holidays').select('country_code,day,name')
          .gte('day', from).lt('day', ymd(endPlus));
        (chr.error ? [] : (chr.data || [])).forEach(function (h) {
          calHolMap[(h.country_code || '').toUpperCase() + '|' + h.day] = h.name;
        });
      } catch (e) {}
    }
    var t0 = new Date(from + 'T00:00:00');
    var tr = await baseTicketQuery('id,ticket_no,title,planned_check_at,is_ltsa')
      .not('planned_check_at', 'is', null)
      .gte('planned_check_at', t0.toISOString())
      .lt('planned_check_at', endPlus.toISOString()).limit(500);
    var ctickets = tr.error ? [] : (tr.data || []);
    if (tr.error) apiError(tr.error);
    var byDay = {};
    shifts.forEach(function (s) {
      var b = (byDay[s.day] = byDay[s.day] || { shifts: [], tickets: [] });
      b.shifts.push(s);
    });
    ctickets.forEach(function (x) {
      var k = ymd(new Date(x.planned_check_at));
      var b = (byDay[k] = byDay[k] || { shifts: [], tickets: [] });
      b.tickets.push(x);
    });
    var loc = currentLocale();
    var title = first.toLocaleDateString(loc, { year: 'numeric', month: 'long' });
    var dows = [];
    for (var w = 0; w < 7; w++) {
      var dd = new Date(gridStart); dd.setDate(dd.getDate() + w);
      dows.push('<div class="cal-dow">' +
        esc(dd.toLocaleDateString(loc, { weekday: 'short' })) + '</div>');
    }
    var todayK = ymd(new Date());
    var cells = days.map(function (d) {
      var k = ymd(d);
      var b = byDay[k] || { shifts: [], tickets: [] };
      /* v4: calendar chips use the same resolveDayState + definition colors
         as the planning grid (per-engineer holiday by their own country). */
      var chips = b.shifts.map(function (s) {
        var hol = state.v3 ? (calHolMap[(engCountry[s.engineer_id] || '') + '|' + k] || null) : null;
        var stKey = L.resolveDayState({
          shiftStatus: s.status,
          dayPart: s.day_part,
          hasFieldTicket: !!(s.status === 'field' || s.ticket_id || s.site_id),
          holidayName: hol,
          dateStr: k
        });
        var cd = statusDef(stKey);
        return '<span class="cal-chip shift-' + stKey + '"' +
          ' style="background:' + cd.bg_color + ';color:' + cd.text_color + '" title="' +
          esc(displayName(s.engineer_id)) + ' — ' + esc(statusLabel(stKey)) +
          (hol ? ' · ' + esc(hol) : '') + '">' +
          esc(displayName(s.engineer_id)) + ' · ' + esc(statusLabel(stKey)) + '</span>';
      }).join('');
      var tchips = b.tickets.map(function (x) {
        return '<span class="cal-chip ticket' + (x.is_ltsa ? ' is-ltsa' : '') + '" data-id="' + x.id +
          '" title="' + esc(x.title || '') + '">' + esc(L.formatTicketNo(x.ticket_no)) + ' ' +
          esc((x.title || '').slice(0, 18)) + '</span>';
      }).join('');
      var cls = 'cal-day' + (d.getMonth() !== calUi.m ? ' other' : '') + (k === todayK ? ' today' : '');
      return '<div class="' + cls + '"><div class="cal-num">' + d.getDate() + '</div>' +
        chips + tchips + '</div>';
    }).join('');
    view.innerHTML =
      '<div class="page-head"><h1>' + esc(t('cal.title')) + '</h1>' +
      '<div style="display:flex;gap:6px;align-items:center">' +
        '<button class="btn btn-sm" id="cal-prev">‹</button>' +
        '<b>' + esc(title) + '</b>' +
        '<button class="btn btn-sm" id="cal-next">›</button>' +
        '<button class="btn btn-sm" id="cal-today">' + esc(t('cal.today')) + '</button>' +
      '</div></div>' +
      '<div class="card"><div class="cal-grid">' + dows.join('') + cells + '</div></div>';
    document.getElementById('cal-prev').onclick = function () {
      calUi.m--; if (calUi.m < 0) { calUi.m = 11; calUi.y--; } render();
    };
    document.getElementById('cal-next').onclick = function () {
      calUi.m++; if (calUi.m > 11) { calUi.m = 0; calUi.y++; } render();
    };
    document.getElementById('cal-today').onclick = function () {
      calUi.y = null; calUi.m = null; render();
    };
    view.querySelectorAll('.cal-chip.ticket').forEach(function (el) {
      el.onclick = function () { nav('#/ticket/' + el.getAttribute('data-id')); };
    });
  }

  /* -------------------------------- boot -------------------------------- */
  async function boot() {
    applyLanguage('en');
    if (KEY_MISSING || CDN_MISSING) { render(); return; }
    // Password-recovery landing: Supabase redirects here with #type=recovery.
    var isRecovery = window.location.hash.indexOf('type=recovery') !== -1;
    sb.auth.onAuthStateChange(function (event) {
      if (event === 'SIGNED_OUT' && state.profile) {
        state.user = null; state.profile = null; state.nameCache = {};
        applyLanguage('en');
        nav('#/login');
      }
    });
    try {
      var s = await sb.auth.getSession();
      if (s.data && s.data.session && s.data.session.user) {
        if (isRecovery) { viewSetPassword(); return; }
        await afterSignIn(s.data.session.user, { fromBoot: true });
        return; // afterSignIn restores the current route (v8 #1)
      }
    } catch (e) { /* fall through to login */ }
    render();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
