/* ============================================================================
 * logic.test.js — independent verification suite for frontend/logic.js
 * (BESS ticketing platform v1). Written by the TESTER subagent, 2026-10-07.
 *
 * Run:  node logic.test.js        (also: node --check logic.js)
 * No dependencies. logic.js must stay DOM-free so this file can require it.
 * ========================================================================== */
'use strict';
const L = require('./logic.js');
const fs = require('fs');
const vm = require('vm');

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond) {
  if (cond) { pass++; }
  else { fail++; failures.push(name); console.log('FAIL:', name); }
}
function eq(name, a, b) {
  ok(name, JSON.stringify(a) === JSON.stringify(b));
}
function arrEq(name, a, b) {
  const x = (a || []).slice().sort(), y = (b || []).slice().sort();
  ok(name, JSON.stringify(x) === JSON.stringify(y));
}

const ROLES = ['admin', 'dispatcher', 'pm', 'engineer', 'customer'];

/* ------------------------------------------------------------------ */
/* 1. can() — permission matrix for ALL 5 roles (contract §§1,5,8)       */
/* ------------------------------------------------------------------ */
const EXPECT_CAN = {
  'ticket.create':         { admin:1, dispatcher:1, pm:1, engineer:1, customer:1 },
  'ticket.assign':         { admin:1, dispatcher:1, pm:0, engineer:1, customer:0 },  // v8 #13: engineers reassign
  'ticket.edit.core':      { admin:1, dispatcher:1, pm:0, engineer:0, customer:0 },
  'ticket.edit.own':       { admin:0, dispatcher:0, pm:0, engineer:0, customer:1 },
  'ticket.fieldreport':    { admin:1, dispatcher:1, pm:0, engineer:1, customer:0 },
  'ticket.transition':     { admin:1, dispatcher:1, pm:1, engineer:1, customer:0 },
  'comment.internal.post': { admin:1, dispatcher:1, pm:1, engineer:1, customer:0 },
  'photo.upload':          { admin:1, dispatcher:1, pm:1, engineer:1, customer:1 },
  'site.manage':           { admin:1, dispatcher:1, pm:1, engineer:0, customer:0 },
  'site.delete':           { admin:1, dispatcher:0, pm:0, engineer:0, customer:0 },
  'user.manage':           { admin:1, dispatcher:0, pm:0, engineer:0, customer:0 },
  /* v2 additions */
  'part.view':             { admin:1, dispatcher:1, pm:1, engineer:1, customer:0 },
  'part.manage':           { admin:1, dispatcher:1, pm:0, engineer:0, customer:0 },
  'plan.view':             { admin:1, dispatcher:1, pm:1, engineer:1, customer:0 }, /* v5: customers excluded */
  'plan.manage':           { admin:1, dispatcher:1, pm:0, engineer:0, customer:0 },
  'contract.manage':       { admin:1, dispatcher:1, pm:0, engineer:0, customer:0 },
  /* v6.1 additions */
  'group.manage':          { admin:1, dispatcher:1, pm:1, engineer:0, customer:0 },
};
Object.keys(EXPECT_CAN).forEach(perm => {
  ROLES.forEach(role => {
    ok(`can('${perm}','${role}') === ${!!EXPECT_CAN[perm][role]}`,
       L.can(perm, role) === !!EXPECT_CAN[perm][role]);
  });
});
ok('can() unknown permission → false', L.can('ticket.nuke', 'admin') === false);
ok('can() unknown role → false', L.can('ticket.create', 'superadmin') === false);
ok('can() undefined role → false', L.can('ticket.create', undefined) === false);
ok('can() null role → false', L.can('ticket.create', null) === false);
// Legacy role names from the old demo must NOT grant anything
ok('can() legacy role "agent" → false', L.can('ticket.create', 'agent') === false);
ok('can() legacy role "user" → false', L.can('ticket.create', 'user') === false);

/* ------------------------------------------------------------------ */
/* 2. allowedTransitions — contract §5, every status × role × ctx       */
/* ------------------------------------------------------------------ */
function T(status, role, ctx) { return L.allowedTransitions(status, role, ctx || {}); }

arrEq('open: admin',            T('open','admin'),            ['assigned','closed']);
arrEq('open: dispatcher',       T('open','dispatcher'),       ['assigned','closed']);
arrEq('open: pm',               T('open','pm'),               []);
arrEq('open: engineer assignee',T('open','engineer',{isAssignee:true}), []);
arrEq('open: customer creator', T('open','customer',{isCreator:true}), []);
arrEq('assigned: admin',        T('assigned','admin'),        ['in_progress','open']);
arrEq('assigned: dispatcher',   T('assigned','dispatcher'),   ['in_progress','open']);
arrEq('assigned: eng assignee', T('assigned','engineer',{isAssignee:true}), ['in_progress']);
arrEq('assigned: eng NOT assignee', T('assigned','engineer',{isAssignee:false}), []);
arrEq('assigned: eng no ctx',   T('assigned','engineer'),     []);
arrEq('assigned: pm',           T('assigned','pm'),           []);
arrEq('assigned: customer',     T('assigned','customer'),     []);
arrEq('in_progress: admin',     T('in_progress','admin'),     ['resolved','assigned']);
arrEq('in_progress: eng assignee', T('in_progress','engineer',{isAssignee:true}), ['resolved']);
arrEq('in_progress: eng not assignee', T('in_progress','engineer',{isAssignee:false}), []);
arrEq('in_progress: dispatcher',T('in_progress','dispatcher'),['resolved','assigned']);
arrEq('in_progress: pm',        T('in_progress','pm'),        []);
arrEq('in_progress: customer',  T('in_progress','customer'),  []);
arrEq('resolved: admin, customer ticket → no direct close',
      T('resolved','admin',{source:'customer_feedback'}), ['pending_customer','in_progress']);
arrEq('resolved: admin, internal ticket → direct close allowed',
      T('resolved','admin',{source:'internal_discovery'}), ['pending_customer','in_progress','closed']);
arrEq('resolved: admin, pm-logged ticket → direct close allowed',
      T('resolved','admin',{source:'pm_logged'}), ['pending_customer','in_progress','closed']);
arrEq('resolved: admin, no source → restrictive (no direct close)',
      T('resolved','admin'), ['pending_customer','in_progress']);
arrEq('resolved: dispatcher, internal ticket → direct close allowed',
      T('resolved','dispatcher',{source:'internal_discovery'}), ['pending_customer','in_progress','closed']);
arrEq('resolved: dispatcher, customer ticket → no direct close',
      T('resolved','dispatcher',{source:'customer_feedback'}), ['pending_customer','in_progress']);
arrEq('resolved: pm in scope, internal ticket → direct close',
      T('resolved','pm',{inScope:true,source:'internal_discovery'}), ['closed']);
arrEq('resolved: pm in scope, customer ticket → must confirm',
      T('resolved','pm',{inScope:true,source:'customer_feedback'}), []);
arrEq('resolved: pm NOT in scope', T('resolved','pm',{inScope:false}), []);
arrEq('resolved: pm no ctx',    T('resolved','pm'),           []);
arrEq('resolved: engineer assignee → request confirmation',
      T('resolved','engineer',{isAssignee:true}), ['pending_customer']);
arrEq('resolved: engineer assignee, internal → still no direct close',
      T('resolved','engineer',{isAssignee:true,source:'internal_discovery'}), ['pending_customer']);
arrEq('resolved: engineer NOT assignee', T('resolved','engineer',{isAssignee:false}), []);
arrEq('resolved: customer',     T('resolved','customer'),     []);
/* v2: pending_customer */
arrEq('pending_customer: admin',     T('pending_customer','admin'),     ['closed','in_progress']);
arrEq('pending_customer: dispatcher',T('pending_customer','dispatcher'),['closed','in_progress']);
arrEq('pending_customer: pm in scope → closed',
      T('pending_customer','pm',{inScope:true}), ['closed']);
arrEq('pending_customer: pm NOT in scope',
      T('pending_customer','pm',{inScope:false}), []);
arrEq('pending_customer: engineer assignee → rework',
      T('pending_customer','engineer',{isAssignee:true}), ['in_progress']);
arrEq('pending_customer: engineer NOT assignee',
      T('pending_customer','engineer',{isAssignee:false}), []);
arrEq('pending_customer: customer creator → confirm close',
      T('pending_customer','customer',{isCreator:true}), ['closed']);
arrEq('pending_customer: customer NOT creator',
      T('pending_customer','customer',{isCreator:false}), []);
arrEq('closed: admin → reopen',   T('closed','admin'),          ['open']);
arrEq('closed: dispatcher → reopen', T('closed','dispatcher'),     ['open']);
arrEq('closed: pm → reopen',     T('closed','pm'),             ['open']);
arrEq('closed: engineer → none', T('closed','engineer'),       []);
arrEq('closed: customer → none', T('closed','customer'),       []);
arrEq('closed: engineer assignee still cannot reopen',
      T('closed','engineer',{isAssignee:true}), []);
arrEq('closed: customer creator still cannot reopen',
      T('closed','customer',{isCreator:true}), []);
arrEq('pending: admin (unused status)', T('pending','admin'), []);
ok('unknown status → []', JSON.stringify(T('bogus','admin')) === '[]');
ok('unknown role → []', JSON.stringify(T('open','superadmin')) === '[]');
// engineer can never unassign or reopen
ok('engineer cannot assigned->open even as assignee',
   T('assigned','engineer',{isAssignee:true}).indexOf('open') === -1);
ok('engineer cannot in_progress->assigned even as assignee',
   T('in_progress','engineer',{isAssignee:true}).indexOf('assigned') === -1);
ok('engineer cannot resolved->in_progress even as assignee',
   T('resolved','engineer',{isAssignee:true}).indexOf('in_progress') === -1);
ok('engineer cannot close pending_customer even as assignee',
   T('pending_customer','engineer',{isAssignee:true}).indexOf('closed') === -1);
// customer can never close own ticket even while open — but CAN confirm pending_customer
ok('customer cannot open->closed', T('open','customer',{isCreator:true}).indexOf('closed') === -1);
ok('customer CAN pending_customer->closed on own ticket',
   T('pending_customer','customer',{isCreator:true}).indexOf('closed') !== -1);

/* ------------------------------------------------------------------ */
/* 3. SLA — computation, states, escalation (contract §6)               */
/* ------------------------------------------------------------------ */
const created = '2026-10-01T00:00:00Z';
const dl = L.computeSlaDeadlines(created, 'urgent', L.DEFAULT_SLA_POLICIES);
eq('urgent response deadline = +1h',  new Date(dl.response).toISOString(), '2026-10-01T01:00:00.000Z');
eq('urgent onsite deadline = +24h',   new Date(dl.onsite).toISOString(),   '2026-10-02T00:00:00.000Z');
eq('urgent resolve deadline = +72h',  new Date(dl.resolve).toISOString(),  '2026-10-04T00:00:00.000Z');
const dlArr = L.computeSlaDeadlines(created, 'high',
  [{priority:'high', response_hours:4, onsite_hours:48, resolve_hours:120}]);
eq('array-form policies accepted', new Date(dlArr.response).toISOString(), '2026-10-01T04:00:00.000Z');
const dlUnknown = L.computeSlaDeadlines(created, 'nope', {});
eq('unknown priority falls back to medium policy', new Date(dlUnknown.response).toISOString(), '2026-10-01T08:00:00.000Z');
const dlBad = L.computeSlaDeadlines('not-a-date', 'high', L.DEFAULT_SLA_POLICIES);
ok('bad createdAt → null deadlines', dlBad.response === null && dlBad.resolve === null);
const norm = L.normalizePolicies([{priority:'low', response_hours:'24', onsite_hours:120, resolve_hours:336},
                                  {priority:'bogus', response_hours:1, onsite_hours:1, resolve_hours:1}]);
ok('normalizePolicies drops unknown priority, coerces strings', !!norm.low && !norm.bogus);
ok('normalizePolicies(null) → {}', JSON.stringify(L.normalizePolicies(null)) === '{}');

// slaState boundaries
const H = 3600 * 1000;
let s = L.slaState('2026-10-02T00:00:00Z', null, '2026-10-01T00:00:00Z');
eq('24h remaining → ok', s.state, 'ok');
s = L.slaState('2026-10-01T01:30:00Z', null, '2026-10-01T00:00:00Z');
eq('1.5h remaining → warning', s.state, 'warning');
s = L.slaState('2026-10-01T02:00:00Z', null, '2026-10-01T00:00:00Z');
eq('exactly 2h remaining → ok (warning is strictly <2h)', s.state, 'ok');
s = L.slaState('2026-10-01T00:00:00Z', null, '2026-10-01T01:00:00Z');
eq('past deadline, running → breached', s.state, 'breached');
ok('breached remainingMs negative', s.remainingMs < 0);
s = L.slaState('2026-10-02T00:00:00Z', '2026-10-01T12:00:00Z', '2026-10-05T00:00:00Z');
eq('stopped before deadline → ok', s.state, 'ok');
s = L.slaState('2026-10-02T00:00:00Z', '2026-10-03T00:00:00Z', '2026-10-05T00:00:00Z');
eq('stopped after deadline → breached', s.state, 'breached');
s = L.slaState(null, null, '2026-10-01T00:00:00Z');
eq('no deadline → ok, null remaining', s.state, 'ok');
ok('no deadline → remainingMs null', s.remainingMs === null);

// ticketSla stoppers per contract: responded_at / visited_at / resolved_at
const t0 = { status:'open', sla_response_at:'2026-10-01T01:00:00Z', sla_onsite_at:'2026-10-02T00:00:00Z',
             sla_resolve_at:'2026-10-04T00:00:00Z', responded_at:'2026-10-01T00:30:00Z',
             visited_at:null, resolved_at:null };
const cs = L.ticketSla(t0, '2026-10-05T00:00:00Z');
eq('response stopped early → ok', cs.response.state, 'ok');
eq('onsite running past deadline → breached', cs.onsite.state, 'breached');
eq('resolution running past deadline → breached', cs.resolution.state, 'breached');

// isSlaBreached — escalation paths incl. documented deviation (c): skips terminal
ok('breach on running clock → true', L.isSlaBreached(t0, '2026-10-05T00:00:00Z') === true);
const tClosed = Object.assign({}, t0, { status:'closed' });
ok('DEVIATION (c): closed ticket never escalates even with breached clocks',
   L.isSlaBreached(tClosed, '2026-10-05T00:00:00Z') === false);
const tResolved = Object.assign({}, t0, { status:'resolved' });
ok('DEVIATION (c): resolved ticket never escalates', L.isSlaBreached(tResolved, '2026-10-05T00:00:00Z') === false);
const tFresh = { status:'open', sla_response_at:'2026-10-02T00:00:00Z', sla_onsite_at:'2026-10-05:00:00Z'.replace(':00:00Z', 'T00:00:00Z'),
                 sla_resolve_at:'2026-10-10T00:00:00Z' };
ok('no breach yet → false', L.isSlaBreached(tFresh, '2026-10-01T00:00:00Z') === false);
ok('null ticket → false', L.isSlaBreached(null, '2026-10-01T00:00:00Z') === false);
const tLateResp = { status:'open', sla_response_at:'2026-10-01T01:00:00Z', responded_at:'2026-10-01T05:00:00Z' };
ok('stopped-late response clock counts as breached (documents behavior)',
   L.isSlaBreached(tLateResp, '2026-10-02T00:00:00Z') === true);

// slaAlertLevel — v3 F8: breached | warning(<2h) | none, never terminal
eq('slaAlertLevel: breached running clock', L.slaAlertLevel(t0, '2026-10-05T00:00:00Z'), 'breached');
eq('slaAlertLevel: closed → none even with breached clocks', L.slaAlertLevel(tClosed, '2026-10-05T00:00:00Z'), 'none');
eq('slaAlertLevel: resolved → none', L.slaAlertLevel(tResolved, '2026-10-05T00:00:00Z'), 'none');
eq('slaAlertLevel: null → none', L.slaAlertLevel(null, '2026-10-05T00:00:00Z'), 'none');
const tWarn = { status:'open', sla_response_at:'2026-10-01T01:30:00Z',
                sla_onsite_at:'2026-10-10T00:00:00Z', sla_resolve_at:'2026-10-20T00:00:00Z' };
eq('slaAlertLevel: 1.5h remaining → warning', L.slaAlertLevel(tWarn, '2026-10-01T00:00:00Z'), 'warning');
const tWarnEdge = { status:'open', sla_response_at:'2026-10-01T02:00:00Z',
                    sla_onsite_at:'2026-10-10T00:00:00Z', sla_resolve_at:'2026-10-20T00:00:00Z' };
eq('slaAlertLevel: exactly 2h remaining → none (warning is strictly <2h)',
   L.slaAlertLevel(tWarnEdge, '2026-10-01T00:00:00Z'), 'none');
eq('slaAlertLevel: stopped-late clock → breached',
   L.slaAlertLevel(tLateResp, '2026-10-02T00:00:00Z'), 'breached');
eq('slaAlertLevel: healthy ticket → none',
   L.slaAlertLevel(tFresh, '2026-10-01T00:00:00Z'), 'none');

/* ------------------------------------------------------------------ */
/* 4. Visibility — contract §8, edge cases                              */
/* ------------------------------------------------------------------ */
const U = (id, role, scope) => ({ id, role, project_scope: scope || [] });
const TK = (created_by, assigned_to, site_id) => ({ created_by, assigned_to, site_id });

const admin = U('a','admin'), disp = U('d','dispatcher'),
      pmAll = U('p1','pm',[]), pmScope = U('p2','pm',['siteA']),
      eng = U('e','engineer'), cust1 = U('c1','customer'), cust2 = U('c2','customer');

const t1 = TK('c1', null, 'siteA');   // customer1's open ticket at siteA
const t2 = TK('c2', null, 'siteB');
const t3 = TK('c1', 'e', 'siteA');    // assigned to engineer
const t4 = TK('p2', null, 'siteB');   // created by scoped pm, at siteB (out of own scope)
const tNoSite = TK('c1', null, null);

ok('admin sees all', L.canViewTicket(t2, admin) === true);
ok('dispatcher sees all', L.canViewTicket(t2, disp) === true);
ok('customer sees own', L.canViewTicket(t1, cust1) === true);
ok('customer cannot see others', L.canViewTicket(t2, cust1) === false);
ok('customer sees own assigned ticket', L.canViewTicket(t3, cust1) === true);
ok('engineer sees assigned', L.canViewTicket(t3, eng) === true);
ok('engineer sees all tickets incl. others\' unassigned (v9.4.2)',
   L.canViewTicket(t1, eng) === true && L.canViewTicket(t2, eng) === true);
ok('tech_manager sees all tickets (v9.4.2)',
   L.canViewTicket(t2, U('tm','tech_manager')) === true);
ok('engineer sees own-created ticket (created_by=self rule)',
   L.canViewTicket(TK('e', null, 'siteB'), eng) === true);
ok('pm empty scope sees all', L.canViewTicket(t2, pmAll) === true);
ok('pm scoped sees ticket at in-scope site', L.canViewTicket(t1, pmScope) === true);
ok('pm scoped sees out-of-scope site too (v9.4.3)', L.canViewTicket(t2, pmScope) === true);
ok('pm scoped sees own-created ticket even out of scope (creator rule)',
   L.canViewTicket(t4, pmScope) === true);
ok('pm scoped: null-site ticket visible (v9.4.3)',
   L.canViewTicket(tNoSite, pmScope) === true);
ok('pm scoped: null-site ticket visible to creator', L.canViewTicket(tNoSite, cust1) === true);
ok('null ticket → false', L.canViewTicket(null, admin) === false);
ok('null user → false', L.canViewTicket(t1, null) === false);
ok('user without id → false', L.canViewTicket(t1, { role:'admin' }) === false);
ok('unknown role → false', L.canViewTicket(t2, U('x','superadmin')) === false);

eq('visibilityReason admin → role', L.visibilityReason(t2, admin), 'role');
eq('visibilityReason creator → creator', L.visibilityReason(t1, cust1), 'creator');
eq('visibilityReason assignee → assignee', L.visibilityReason(t3, eng), 'assignee');
eq('visibilityReason engineer other ticket → role', L.visibilityReason(t2, eng), 'role');
eq('visibilityReason pm → role', L.visibilityReason(t1, pmScope), 'role');
ok('visibilityReason denied → null', L.visibilityReason(t2, cust1) === null);

// canUploadPhoto — contract §7: view + (creator|assignee|dispatcher|admin)
ok('creator can upload', L.canUploadPhoto(t1, cust1) === true);
ok('assignee can upload', L.canUploadPhoto(t3, eng) === true);
ok('dispatcher can upload to any visible', L.canUploadPhoto(t1, disp) === true);
ok('admin can upload to any visible', L.canUploadPhoto(t1, admin) === true);
ok('pm cannot upload to in-scope ticket they neither created nor assigned',
   L.canUploadPhoto(t1, pmScope) === false);
ok('pm CAN upload to own-created ticket', L.canUploadPhoto(t4, pmScope) === true);
ok('customer cannot upload to invisible ticket', L.canUploadPhoto(t2, cust1) === false);
ok('engineer cannot upload to unassigned invisible ticket', L.canUploadPhoto(t1, eng) === false);

// canPostInternal — every non-customer role
ROLES.forEach(r => ok(`canPostInternal(${r}) === ${r !== 'customer'}`,
   L.canPostInternal(U('x', r)) === (r !== 'customer')));
ok('canPostInternal(null) → false', L.canPostInternal(null) === false);

// transitionCtx
const ctx = L.transitionCtx(t3, eng);
eq('transitionCtx engineer assignee', ctx, { isAssignee:true, isCreator:false, inScope:false, source:null });
const ctx2 = L.transitionCtx(t1, pmScope);
eq('transitionCtx pm in scope', ctx2, { isAssignee:false, isCreator:false, inScope:true, source:null });
const ctx3 = L.transitionCtx(t2, pmScope);
eq('transitionCtx pm out of scope', ctx3, { isAssignee:false, isCreator:false, inScope:false, source:null });
const ctx4 = L.transitionCtx(t4, pmScope);
eq('transitionCtx pm creator out-of-scope site → inScope false (scope is site-based)',
   ctx4, { isAssignee:false, isCreator:true, inScope:false, source:null });

/* ------------------------------------------------------------------ */
/* 5. Display helpers                                                   */
/* ------------------------------------------------------------------ */
eq('formatTicketNo(42)', L.formatTicketNo(42), 'T-0042');
eq('formatTicketNo(1)', L.formatTicketNo(1), 'T-0001');
eq('formatTicketNo("abc")', L.formatTicketNo('abc'), 'T-????');
eq('sanitizeFileName strips unsafe chars', L.sanitizeFileName('a/b\\c:d photo (1).png'), 'a_b_c_d_photo_1_.png');
ok('sanitizeFileName caps length at 120', L.sanitizeFileName('x'.repeat(200)).length === 120);
const pp = L.photoPath('tid-123', 'My Photo.png', 'fixed-uuid');
eq('photoPath convention <ticket>/<uuid>-<sanitized>', pp, 'tid-123/fixed-uuid-My_Photo.png');
ok('photoPath default uid present', L.photoPath('t','f.png').indexOf('t/') === 0);

/* ------------------------------------------------------------------ */
/* v5: role-differentiated required fields, media limits, image sizing  */
(function () {
  arrEq('requiredNewTicketFields(customer)',
    L.requiredNewTicketFields('customer'), ['nt-title', 'nt-desc', 'nt-site']);
  arrEq('requiredNewTicketFields(dispatcher)',
    L.requiredNewTicketFields('dispatcher'), ['nt-title', 'nt-desc', 'nt-serial', 'nt-fw', 'nt-err', 'nt-actions']);
  arrEq('requiredNewTicketFields(admin) = staff set',
    L.requiredNewTicketFields('admin'), L.requiredNewTicketFields('engineer'));
  ok('customer set excludes technical fields',
    L.requiredNewTicketFields('customer').indexOf('nt-fw') === -1);

  var MB = 1024 * 1024;
  var mk = function (name, size, type) { return { name: name, size: size, type: type }; };
  eq('checkMediaLimits: all clear',
    L.checkMediaLimits([mk('a.jpg', 500000, 'image/jpeg'), mk('b.mp4', 50 * MB, 'video/mp4')], 0, 0), []);
  eq('checkMediaLimits: oversize video rejected',
    L.checkMediaLimits([mk('big.mp4', 101 * MB, 'video/mp4')], 0, 0),
    [{ file: 'big.mp4', key: 'videoSize' }]);
  ok('checkMediaLimits: exactly 100MB video passes',
    L.checkMediaLimits([mk('ok.mp4', 100 * MB, 'video/mp4')], 0, 0).length === 0);
  eq('checkMediaLimits: 4th video rejected (3 max)',
    L.checkMediaLimits([mk('v.mp4', 10 * MB, 'video/mp4')], 3, 3),
    [{ file: 'v.mp4', key: 'videoCount' }]);
  eq('checkMediaLimits: 11th file rejected (10 max)',
    L.checkMediaLimits([mk('a.jpg', 1000, 'image/jpeg')], 0, 10),
    [{ file: 'a.jpg', key: 'fileCount' }]);
  eq('checkMediaLimits: rejected file does not consume quota',
    L.checkMediaLimits(
      [mk('big.mp4', 200 * MB, 'video/mp4'), mk('a.jpg', 1000, 'image/jpeg'),
       mk('b.jpg', 1000, 'image/jpeg'), mk('c.jpg', 1000, 'image/jpeg')],
      0, 6),
    [{ file: 'big.mp4', key: 'videoSize' }]);
  eq('checkMediaLimits: missing type treated as non-video',
    L.checkMediaLimits([mk('x', 200 * MB, '')], 0, 0), []);

  eq('computeTargetSize: small image → null', L.computeTargetSize(800, 600, 1600), null);
  eq('computeTargetSize: exactly max → null', L.computeTargetSize(1600, 1200, 1600), null);
  eq('computeTargetSize: landscape scaled', L.computeTargetSize(3200, 2400, 1600), { w: 1600, h: 1200 });
  eq('computeTargetSize: portrait scaled', L.computeTargetSize(1200, 3200, 1600), { w: 600, h: 1600 });
  eq('computeTargetSize: zero dims → null', L.computeTargetSize(0, 0, 1600), null);
})();

/* ------------------------------------------------------------------ */
/* 6. v2: isContractActive / applyContract / dayState                   */
/* ------------------------------------------------------------------ */
const C1 = { valid_from: '2026-01-01', valid_to: '2026-12-31',
             response_hours: 2, onsite_enabled: true, onsite_hours: 24, resolve_hours: 48 };
ok('contract active inside window', L.isContractActive(C1, '2026-10-07') === true);
ok('contract inactive before valid_from', L.isContractActive(C1, '2025-12-31') === false);
ok('contract inactive after valid_to', L.isContractActive(C1, '2027-01-01') === false);
ok('contract active on boundary days',
   L.isContractActive(C1, '2026-01-01') === true && L.isContractActive(C1, '2026-12-31') === true);
ok('open-ended contract (null dates) is active',
   L.isContractActive({ valid_from: null, valid_to: null }, '2026-10-07') === true);
ok('null contract → false', L.isContractActive(null, '2026-10-07') === false);
ok('contract active with only valid_from in the past',
   L.isContractActive({ valid_from: '2020-01-01', valid_to: null }, '2026-10-07') === true);
ok('contract inactive with only valid_to in the past',
   L.isContractActive({ valid_from: null, valid_to: '2020-01-01' }, '2026-10-07') === false);
ok('isContractActive defaults today to now (no throw)', typeof L.isContractActive(C1) === 'boolean');

const ac = L.applyContract('2026-10-01T00:00:00Z', C1);
eq('applyContract forces urgent + is_ltsa', { is_ltsa: ac.is_ltsa, priority: ac.priority },
   { is_ltsa: true, priority: 'urgent' });
eq('applyContract response = created + 2h', ac.sla_response_at, '2026-10-01T02:00:00.000Z');
eq('applyContract onsite = created + 24h (enabled)', ac.sla_onsite_at, '2026-10-02T00:00:00.000Z');
eq('applyContract resolve = created + 48h', ac.sla_resolve_at, '2026-10-03T00:00:00.000Z');
const acNoOnsite = L.applyContract('2026-10-01T00:00:00Z',
  Object.assign({}, C1, { onsite_enabled: false }));
ok('applyContract onsite null when onsite not enabled', acNoOnsite.sla_onsite_at === null);
ok('applyContract still urgent without onsite', acNoOnsite.priority === 'urgent');
const acBad = L.applyContract('not-a-date', C1);
ok('applyContract bad createdAt → null deadlines, still urgent',
   acBad.sla_response_at === null && acBad.priority === 'urgent' && acBad.is_ltsa === true);
const acNoC = L.applyContract('2026-10-01T00:00:00Z', null);
ok('applyContract null contract → null deadlines', acNoC.sla_resolve_at === null);
const acMissingHours = L.applyContract('2026-10-01T00:00:00Z', { onsite_enabled: true });
ok('applyContract missing hours → null deadlines (no NaN)',
   acMissingHours.sla_response_at === null && acMissingHours.sla_resolve_at === null);

eq('dayState stored status wins (available)', L.dayState('available', '2026-10-10'), 'available');
eq('dayState stored status wins (assigned)', L.dayState('assigned', '2026-10-07'), 'assigned');
eq('dayState stored status wins (leave)', L.dayState('leave', '2026-10-07'), 'leave');
eq('dayState Saturday → weekend', L.dayState(null, '2026-10-10'), 'weekend');   // 2026-10-10 is Saturday
eq('dayState Sunday → weekend', L.dayState(undefined, '2026-10-11'), 'weekend'); // 2026-10-11 is Sunday
eq('dayState Wednesday → remote', L.dayState(null, '2026-10-07'), 'remote');    // 2026-10-07 is Wednesday
eq('dayState unknown status string → falls back to date rule',
   L.dayState('bogus', '2026-10-07'), 'remote');
eq('dayState null date → remote', L.dayState(null, null), 'remote');
eq('dayState Date object works', L.dayState(null, new Date(2026, 9, 10)), 'weekend');

/* ------------------------------------------------------------------ */
/* 6b. v4: resolveDayState — precedence, weekend, legacy mapping         */
/* ------------------------------------------------------------------ */
(function resolveDayStateTests() {
  const R = L.resolveDayState;
  // 1) field activity wins over everything
  eq('resolveDayState: field status → campo',
    R({ shiftStatus: 'field', holidayName: 'X', dateStr: '2026-10-07' }), 'campo');
  eq('resolveDayState: field beats vacation',
    R({ shiftStatus: 'field', dateStr: '2026-10-07' }), 'campo');
  eq('resolveDayState: legacy assigned → campo',
    R({ shiftStatus: 'assigned', dateStr: '2026-10-07' }), 'campo');
  eq('resolveDayState: hasFieldTicket → campo',
    R({ shiftStatus: 'vacation', hasFieldTicket: true, dateStr: '2026-10-07' }), 'campo');
  // 2) absence mapping (incl. legacy leave)
  eq('resolveDayState: vacation → ferie', R({ shiftStatus: 'vacation', dateStr: '2026-10-07' }), 'ferie');
  eq('resolveDayState: sick → malattia', R({ shiftStatus: 'sick', dateStr: '2026-10-07' }), 'malattia');
  eq('resolveDayState: training → formazione', R({ shiftStatus: 'training', dateStr: '2026-10-07' }), 'formazione');
  eq('resolveDayState: travel → trasferta', R({ shiftStatus: 'travel', dateStr: '2026-10-07' }), 'trasferta');
  eq('resolveDayState: legacy leave → ferie', R({ shiftStatus: 'leave', dateStr: '2026-10-07' }), 'ferie');
  // absence beats holiday and weekend
  eq('resolveDayState: absence beats holiday',
    R({ shiftStatus: 'sick', holidayName: 'Natale', dateStr: '2026-12-25' }), 'malattia');
  eq('resolveDayState: vacation on Saturday → ferie (absence beats weekend)',
    R({ shiftStatus: 'vacation', dateStr: '2026-10-10' }), 'ferie');
  // 3) holiday
  eq('resolveDayState: holiday → festivo',
    R({ holidayName: 'Ferragosto', dateStr: '2026-08-15' }), 'festivo');
  // 4) weekend detection
  eq('resolveDayState: Saturday → weekend', R({ dateStr: '2026-10-10' }), 'weekend'); // Sat
  eq('resolveDayState: Sunday → weekend', R({ dateStr: '2026-10-11' }), 'weekend');   // Sun
  eq('resolveDayState: weekday → remoto', R({ dateStr: '2026-10-07' }), 'remoto');    // Wed
  // 5) default remoto incl. legacy mappings and no-row
  eq('resolveDayState: no row → remoto', R({ dateStr: '2026-10-07' }), 'remoto');
  eq('resolveDayState: legacy available → remoto',
    R({ shiftStatus: 'available', dateStr: '2026-10-07' }), 'remoto');
  eq('resolveDayState: legacy remote → remoto',
    R({ shiftStatus: 'remote', dateStr: '2026-10-07' }), 'remoto');
  eq('resolveDayState: unknown status → remoto',
    R({ shiftStatus: 'bogus', dateStr: '2026-10-07' }), 'remoto');
  eq('resolveDayState: null date → remoto', R({}), 'remoto');
})();

/* ------------------------------------------------------------------ */
/* 6c. v4: regions + rankEngineers                                       */
/* ------------------------------------------------------------------ */
(function regionTests() {
  eq('regionOfCountry DE → DACH', L.regionOfCountry('DE'), 'DACH');
  eq('regionOfCountry lowercase at → DACH', L.regionOfCountry('at'), 'DACH');
  eq('regionOfCountry IT → South EU', L.regionOfCountry('IT'), 'South EU');
  eq('regionOfCountry GR → South EU', L.regionOfCountry('GR'), 'South EU');
  eq('regionOfCountry RO → East EU', L.regionOfCountry('RO'), 'East EU');
  eq('regionOfCountry SE → North EU', L.regionOfCountry('SE'), 'North EU');
  eq('regionOfCountry FR → West EU', L.regionOfCountry('FR'), 'West EU');
  eq('regionOfCountry XX → null', L.regionOfCountry('XX'), null);
  eq('regionOfCountry empty → null', L.regionOfCountry(''), null);
  eq('REGION_SET has 5 entries', L.REGION_SET.length, 5);

  eq('engineerRegions: explicit regions win',
    L.engineerRegions({ regions: ['DACH'], country: 'IT' }), ['DACH']);
  eq('engineerRegions: falls back to country_code',
    L.engineerRegions({ country_code: 'es' }), ['South EU']);
  eq('engineerRegions: falls back to legacy country',
    L.engineerRegions({ country: 'PL' }), ['East EU']);
  eq('engineerRegions: unknown → []', L.engineerRegions({}), []);

  const engs = [
    { id: 'a', display_name: 'Zed', country: 'DE' },                       // DACH
    { id: 'b', display_name: 'Amy', country: 'IT' },                       // South EU
    { id: 'c', display_name: 'Bo', regions: ['South EU', 'DACH'] },        // explicit, matches
    { id: 'd', display_name: 'Cy', country: 'XX' },                        // no region
  ];
  const ranked = L.rankEngineers(engs, 'ES'); // site in South EU
  eq('rankEngineers: region matches first, then name',
    ranked.map(r => r.eng.id), ['b', 'c', 'd', 'a']);
  ok('rankEngineers: match flags', ranked[0].regionMatch && ranked[1].regionMatch &&
    !ranked[2].regionMatch && !ranked[3].regionMatch);
  const rankedNoSite = L.rankEngineers(engs, '');
  eq('rankEngineers: no site country → pure name order',
    rankedNoSite.map(r => r.eng.id), ['b', 'c', 'd', 'a']);
})();

/* ------------------------------------------------------------------ */
/* 7. Every supported locale covers English UI keys and placeholders.  */
/* ------------------------------------------------------------------ */
(function i18nParity() {
  const sandbox = {};
  ['i18n.js', 'i18n-locales.js'].forEach(file => {
    vm.runInNewContext(fs.readFileSync(__dirname + '/' + file, 'utf8'), sandbox);
  });
  const catalogs = sandbox.I18N;
  const enKeys = Object.keys(catalogs.en);
  const placeholders = value => Array.from(value.matchAll(/\{([A-Za-z0-9_]+)\}/g), match => match[1]).sort();
  arrEq('i18n supports the seven account languages', Object.keys(catalogs), L.LANGUAGES);
  L.LANGUAGES.forEach(locale => {
    const catalog = catalogs[locale];
    const missing = enKeys.filter(key => !catalog[key] || !catalog[key].trim());
    const mismatched = enKeys.filter(key => catalog[key] &&
      JSON.stringify(placeholders(catalog[key])) !== JSON.stringify(placeholders(catalogs.en[key])));
    eq('i18n '+locale+' has no missing labels', missing, []);
    eq('i18n '+locale+' preserves placeholders', mismatched, []);
  });
})();

/* ------------------------------------------------------------------ */
/* 8. v6/v7 — stockStatus, buildSiteTree, validateContact, trackers,     */
/*    workflow-from-DB, custom fields, close-gate, monthly plans         */
/* ------------------------------------------------------------------ */
(function v6v7() {
  // stockStatus (TechCRM thresholds)
  eq('stockStatus ok', L.stockStatus(10, 5), 'ok');
  eq('stockStatus ok at min', L.stockStatus(5, 5), 'ok');
  eq('stockStatus low', L.stockStatus(3, 5), 'low');
  eq('stockStatus critical', L.stockStatus(1, 5), 'critical');
  eq('stockStatus zero', L.stockStatus(0, 5), 'critical');
  eq('stockStatus no min', L.stockStatus(0, null), 'ok');
  eq('stockStatus min 0', L.stockStatus(0, 0), 'ok');

  // buildSiteTree
  const sites = [
    { id: 's1', code: 'EU', parent_site_id: null },
    { id: 's2', code: 'IT', parent_site_id: 's1' },
    { id: 's3', code: 'MDC', parent_site_id: 's2' },
    { id: 's4', code: 'ORPH', parent_site_id: 'nope' },
    { id: 's5', code: 'SELF', parent_site_id: 's5' }
  ];
  const tree = L.buildSiteTree(sites);
  eq('buildSiteTree roots', tree.map(s => s.code), ['EU', 'ORPH', 'SELF']);
  eq('buildSiteTree nested', tree[0].children[0].children[0].code, 'MDC');

  // validateContact
  eq('validateContact ok', L.validateContact({ first_name: 'Mario', email: 'm@x.it' }), []);
  ok('validateContact missing name', L.validateContact({ email: 'm@x.it' }).length === 1);
  ok('validateContact bad email', L.validateContact({ first_name: 'A', email: 'nope' }).length === 1);

  // TRACKERS
  eq('TRACKER_KEYS', L.TRACKER_KEYS, ['support', 'maintenance', 'spare', 'quality']);
  ok('TRACKERS prefixes', L.TRACKERS.support.prefix === 'SUP' && L.TRACKERS.maintenance.prefix === 'MAN');

  // WORKFLOW_TEMPLATES + buildTransitions
  ok('ci template has no hq_approval',
    !L.WORKFLOW_TEMPLATES.ci.states.some(s => s.key === 'hq_approval'));
  ok('utility template has hq_approval',
    L.WORKFLOW_TEMPLATES.utility.states.some(s => s.key === 'hq_approval'));
  const rows = [
    { workflow_key: 'ci', from_key: 'open', to_key: 'assigned' },
    { workflow_key: 'ci', from_key: 'open', to_key: 'closed' }
  ];
  eq('buildTransitions', L.buildTransitions(rows), { open: ['assigned', 'closed'] });

  // transitionRuleAllowed mirrors old allowedTransitions behavior
  const ctx = { isAssignee: true, source: 'internal_discovery' };
  eq('rule open->assigned dispatcher', L.transitionRuleAllowed('open', 'assigned', 'dispatcher', {}), true);
  eq('rule open->assigned engineer', L.transitionRuleAllowed('open', 'assigned', 'engineer', {}), false);
  eq('rule in_progress->hq_approval engineer assignee',
    L.transitionRuleAllowed('in_progress', 'hq_approval', 'engineer', ctx), true);
  // parity: every legacy TRANSITIONS edge passes the same rule
  const legacy = { open: ['assigned', 'closed'], assigned: ['in_progress', 'open'],
    in_progress: ['resolved', 'assigned'], resolved: ['pending_customer', 'in_progress', 'closed'],
    pending_customer: ['closed', 'in_progress'], closed: ['open'] };
  let parityOk = true;
  ['admin', 'dispatcher', 'pm', 'engineer', 'customer'].forEach(role => {
    Object.keys(legacy).forEach(st => {
      const a = L.allowedTransitions(st, role, ctx).sort();
      const b = L.allowedTransitionsWf(legacy, st, role, ctx).sort();
      if (JSON.stringify(a) !== JSON.stringify(b)) parityOk = false;
    });
  });
  ok('allowedTransitionsWf parity with legacy', parityOk);

  // custom fields
  const fields = [
    { key: 'f1', type: 'text', required: true, is_active: true },
    { key: 'f2', type: 'number', required: false, is_active: true },
    { key: 'f3', type: 'dropdown', options: ['a', 'b'], is_active: true },
    { key: 'f4', type: 'checklist', is_active: true },
    { key: 'f5', type: 'text', is_active: false }
  ];
  eq('validateCustomValues required', L.validateCustomValues(fields, {}), ['f1:required']);
  eq('validateCustomValues ok', L.validateCustomValues(fields, { f1: 'x', f2: '3', f3: 'a', f4: ['x'] }), []);
  eq('validateCustomValues invalid', L.validateCustomValues(fields, { f1: 'x', f2: 'NaN!', f3: 'z', f4: 'no' }),
    ['f2:invalid', 'f3:invalid', 'f4:invalid']);
  ok('fieldVisibleIn empty=all', L.fieldVisibleIn({ show_in_states: [] }, 'open'));
  ok('fieldVisibleIn restricted', L.fieldVisibleIn({ show_in_states: ['open'] }, 'open')
    && !L.fieldVisibleIn({ show_in_states: ['open'] }, 'closed'));

  // validateCustomFieldDef (v7.1 fix — the function was missing entirely)
  const cfCodes = (d) => L.validateCustomFieldDef(d).map((e) => e.code);
  eq('validateCustomFieldDef valid text',
    cfCodes({ key: 'x_note', type: 'text', label_en: 'Note', label_zh: '', options: [], trackers: ['support'] }), []);
  eq('validateCustomFieldDef valid dropdown',
    cfCodes({ key: 'severity2', type: 'dropdown', label_zh: '等级', options: ['a', 'b'], trackers: ['support', 'quality'] }), []);
  eq('validateCustomFieldDef no trackers key ok',
    cfCodes({ key: 'f_x', type: 'number', label_en: 'N' }), []);
  ok('validateCustomFieldDef err shape', (() => {
    const e = L.validateCustomFieldDef({});
    return Array.isArray(e) && e.length > 0 && typeof e[0].code === 'string';
  })());
  ok('validateCustomFieldDef key required',
    cfCodes({ type: 'text', label_en: 'X' }).includes('cf.err.keyRequired'));
  ok('validateCustomFieldDef key format',
    cfCodes({ key: 'Bad Key', type: 'text', label_en: 'X' }).includes('cf.err.keyFormat'));
  ok('validateCustomFieldDef key format digit start',
    cfCodes({ key: '9lives', type: 'text', label_en: 'X' }).includes('cf.err.keyFormat'));
  ok('validateCustomFieldDef bad type',
    cfCodes({ key: 'ok_key', type: 'magic', label_en: 'X' }).includes('cf.err.type'));
  ok('validateCustomFieldDef label missing',
    cfCodes({ key: 'ok_key', type: 'text', label_en: ' ', label_zh: null }).includes('cf.err.label'));
  ok('validateCustomFieldDef dropdown needs options',
    cfCodes({ key: 'ok_key', type: 'dropdown', label_en: 'X', options: [] }).includes('cf.err.options'));
  ok('validateCustomFieldDef checklist needs options',
    cfCodes({ key: 'ok_key', type: 'checklist', label_en: 'X', options: [' ', ''] }).includes('cf.err.options'));
  ok('validateCustomFieldDef text ignores options',
    !cfCodes({ key: 'ok_key', type: 'text', label_en: 'X', options: [] }).includes('cf.err.options'));
  ok('validateCustomFieldDef bad tracker',
    cfCodes({ key: 'ok_key', type: 'text', label_en: 'X', trackers: ['nope'] }).includes('cf.err.trackers'));
  ok('validateCustomFieldDef empty trackers',
    cfCodes({ key: 'ok_key', type: 'text', label_en: 'X', trackers: [] }).includes('cf.err.trackers'));

  // canCloseTicket
  eq('canCloseTicket no report', L.canCloseTicket({}, [], {}).reason, 'service_report_missing');
  eq('canCloseTicket unsigned', L.canCloseTicket({}, [{ kind: 'service_report', meta: {} }], {}).reason, 'signature_missing');
  eq('canCloseTicket signed meta', L.canCloseTicket({}, [{ kind: 'service_report', meta: { signed: true } }], {}).ok, true);
  eq('canCloseTicket signed cf', L.canCloseTicket({}, [{ kind: 'service_report', meta: {} }], { svc_signature: 'data:,' }).ok, true);

  // monthly plans
  const dates = L.monthlyPlanDates(2026);
  eq('monthlyPlanDates count', dates.length, 12);
  eq('monthlyPlanDates first/last', [dates[0], dates[11]], ['2026-01-01', '2026-12-01']);
  eq('monthlyPlanDates bad year', L.monthlyPlanDates('xx'), []);
  eq('maintenanceProgress', L.maintenanceProgress(
    [{ status: 'closed' }, { status: 'open' }, { status: 'resolved' }, { status: 'in_progress' }]),
    { total: 4, done: 2, pct: 50 });
})();

/* ------------------------------------------------------------------ */
/* 9. v6.1 — Massimo Excel import compatibility helpers               */
/* ------------------------------------------------------------------ */
(function v61() {
  // parseCoordinate
  eq('parseCoordinate decimal', L.parseCoordinate('42.35'), 42.35);
  eq('parseCoordinate negative', L.parseCoordinate('-11.61'), -11.61);
  eq('parseCoordinate comma', L.parseCoordinate('42,35'), 42.35);
  ok('parseCoordinate DMS N', Math.abs(L.parseCoordinate('42°22\'47.8"N') - 42.37994) < 0.0001);
  ok('parseCoordinate DMS E', Math.abs(L.parseCoordinate('11°33\'09.2"E') - 11.55256) < 0.0001);
  ok('parseCoordinate DMS S negative', L.parseCoordinate('10°30\'00"S') < 0);
  ok('parseCoordinate DMS W negative', L.parseCoordinate('10°30\'00"W') < 0);
  ok('parseCoordinate deg+min', Math.abs(L.parseCoordinate('42°22.79\'N') - (42 + 22.79 / 60)) < 0.0001);
  ok('parseCoordinate bad min>=60', L.parseCoordinate('42°75\'00"N') === null);
  ok('parseCoordinate junk', L.parseCoordinate('hello') === null);
  ok('parseCoordinate empty', L.parseCoordinate('') === null && L.parseCoordinate(null) === null);

  // extractEmails
  eq('extractEmails two+prose', L.extractEmails('massimomarchetti@longi.com\nbenalihassan@longi.com\n\nIMPORTANT: CREATE ANOTHER EMAIL'),
    ['massimomarchetti@longi.com', 'benalihassan@longi.com']);
  eq('extractEmails comma', L.extractEmails('a@x.com, b@y.org'), ['a@x.com', 'b@y.org']);
  eq('extractEmails dedupe+lower', L.extractEmails('A@x.com a@X.com'), ['a@x.com']);
  eq('extractEmails none', L.extractEmails('no emails here'), []);

  // isNaLike
  ok('isNaLike NA', L.isNaLike('NA') && L.isNaLike('n/a') && L.isNaLike('NA (what do you mean?)'));
  ok('isNaLike dash', L.isNaLike('-'));
  ok('isNaLike false for real', !L.isNaLike('IT-MONT-01') && !L.isNaLike('') && !L.isNaLike('Nadia'));

  // splitFullName
  eq('splitFullName two', L.splitFullName('Massimo Marchetti'), { first: 'Massimo', last: 'Marchetti' });
  eq('splitFullName three', L.splitFullName('Jan van Dam'), { first: 'Jan', last: 'van Dam' });
  eq('splitFullName single', L.splitFullName('Madonna'), { first: 'Madonna', last: '' });
  eq('splitFullName empty', L.splitFullName(''), { first: '', last: '' });

  // normalizeWarehouseType
  eq('normalizeWarehouseType variants', [L.normalizeWarehouseType('On-site'), L.normalizeWarehouseType('OFF_SITE'),
    L.normalizeWarehouseType('off-site'), L.normalizeWarehouseType('junk')],
    ['on_site', 'off_site', 'off_site', null]);

  // normalizeOwner
  eq('normalizeOwner', [L.normalizeOwner('CUSTOMER'), L.normalizeOwner('longi'), L.normalizeOwner('x')],
    ['customer', 'longi', null]);

  // normalizeAvailability
  eq('normalizeAvailability fraction', L.normalizeAvailability('0.98'), 98);
  eq('normalizeAvailability pct', L.normalizeAvailability('98'), 98);
  eq('normalizeAvailability empty', L.normalizeAvailability(''), null);
  ok('normalizeAvailability bad', L.normalizeAvailability('abc') === null);

  // coverageIs247
  ok('coverageIs247', L.coverageIs247('24/7') && L.coverageIs247(' 24 / 7 ') && !L.coverageIs247('8x5'));

  // resolveSiteScope — name first, then code
  const sites = [{ id: 's1', code: 'IT-MONT-01', name: 'Montalto di Castro' }, { id: 's2', code: 'PL-WAW-01', name: 'Warsaw' }];
  eq('resolveSiteScope by name', L.resolveSiteScope('Montalto di Castro', sites), ['s1']);
  eq('resolveSiteScope by code', L.resolveSiteScope('pl-waw-01', sites), ['s2']);
  eq('resolveSiteScope multi+dedupe', L.resolveSiteScope('Montalto di Castro, IT-MONT-01', sites), ['s1']);
  eq('resolveSiteScope unknown', L.resolveSiteScope('Nowhere', sites), []);
  /* city fallback: Massimo writes "Montalto di Castro" while the site is
     named 'Montalto " La Viola"' */
  eq('resolveSiteScope by city', L.resolveSiteScope('montalto di castro',
    [{ id: 's9', code: 'IT-MONT-01', name: 'Montalto " La Viola"', city: 'Montalto di Castro' }]), ['s9']);

  // normKey + findWarehouse
  eq('normKey dash unify', L.normKey('Montalto – REPSIT warehouse'), 'montalto - repsit warehouse');
  const whs = [{ id: 'w1', code: 'MTL-WH01', name: 'Montalto – REPSIT warehouse' }, { id: 'w2', code: 'WH-EU-01', name: 'EU central' }];
  eq('findWarehouse by code', L.findWarehouse('mtl-wh01', whs).id, 'w1');
  eq('findWarehouse by name', L.findWarehouse('Montalto – REPSIT warehouse', whs).id, 'w1');
  ok('findWarehouse miss', L.findWarehouse('nope', whs) === null);
  ok('findWarehouse empty', L.findWarehouse('', whs) === null);
})();

/* ------------------------------------------------------------------ */
/* 10. v6.2 — email notifications (item 15)                            */
/* ------------------------------------------------------------------ */
(function () {
  // EXPECT_CAN entry for the new permission
  ok('can email.manage admin', L.can('email.manage', 'admin') === true);
  ok('can email.manage dispatcher denied', L.can('email.manage', 'dispatcher') === false);
  ok('can email.manage customer denied', L.can('email.manage', 'customer') === false);

  eq('EMAIL_EVENTS list', L.EMAIL_EVENTS,
    ['ticket_created', 'ticket_assigned', 'status_changed', 'comment_added', 'sla_warning', 'sla_breach']);

  // renderEmailTemplate — HTML context escapes values
  eq('render basic', L.renderEmailTemplate('Ticket {{ticket_no}}: {{title}}',
    { ticket_no: 'T-001', title: 'Pump fault' }), 'Ticket T-001: Pump fault');
  eq('render escapes html in values', L.renderEmailTemplate('<p>{{v}}</p>', { v: '<b>&"' }),
    '<p>&lt;b&gt;&amp;&quot;</p>');
  eq('render unknown key → empty', L.renderEmailTemplate('[{{nope}}]', {}), '[]');
  eq('render null text', L.renderEmailTemplate(null, { a: 1 }), '');
  eq('render spaces in key', L.renderEmailTemplate('{{ a }}', { a: 'x' }), 'x');
  eq('render number value', L.renderEmailTemplate('{{n}}', { n: 42 }), '42');

  // renderEmailSubject — plain text, no escaping
  eq('subject no escape', L.renderEmailSubject('{{v}}', { v: '<b>&' }), '<b>&');
  eq('subject basic', L.renderEmailSubject('[{{ticket_no}}] {{title}}',
    { ticket_no: 'T-002', title: 'Hi' }), '[T-002] Hi');

  // assembleRecipients — full rule set
  var P = {
    u1: { id: 'u1', email: 'Creator@Longi.com', role: 'dispatcher', language: 'en', is_active: true },
    u2: { id: 'u2', email: 'eng@longi.com', role: 'engineer', language: 'zh', is_active: true },
    u3: { id: 'u3', email: 'cust@client.com', role: 'customer', language: 'en', is_active: true },
    u4: { id: 'u4', email: 'gone@longi.com', role: 'engineer', language: 'en', is_active: false },
    u5: { id: 'u5', email: 'owner@longi.com', role: 'pm', language: 'en', is_active: true }
  };
  var GM = [
    { group_id: 'g1', member_type: 'profile', member_id: 'u2' },
    { group_id: 'g1', member_type: 'profile', member_id: 'u3' },
    { group_id: 'g1', member_type: 'contact', member_id: 'c1' },
    { group_id: 'gX', member_type: 'profile', member_id: 'u5' }
  ];
  var CT = { c1: { id: 'c1', email: 'tech@repsit.it' } };
  var TK = { created_by: 'u1', assigned_to: 'u2', assigned_group_id: 'g1', site_id: 's1' };
  var SITE = { remote_owner_id: 'u5', remote_owner_email: 'Owner@Longi.com, extra@client.it' };

  var base = { ticket: TK, profilesById: P, groupMembers: GM, contactsById: CT,
               site: SITE, prefsByUser: {}, eventKey: 'ticket_created',
               customerNotifyEnabled: true };
  var r1 = L.assembleRecipients(base);
  // creator + assignee + group customer + group contact + remote profile
  // (dup email skipped) + remote extra email = 6 unique
  eq('recipients count', r1.length, 6);
  eq('recipients order', r1.map(function (r) { return r.kind; }),
    ['creator', 'assignee', 'group', 'group', 'remote_owner', 'remote_owner']);
  eq('recipients emails', r1.map(function (r) { return r.email; }),
    ['Creator@Longi.com', 'eng@longi.com', 'cust@client.com', 'tech@repsit.it',
     'owner@longi.com', 'extra@client.it']);
  eq('assignee lang zh', r1[1].lang, 'zh');
  eq('contact has no user_id', r1[3].user_id, null);

  // customer switch OFF → customer-role profile dropped, contacts stay
  var r2 = L.assembleRecipients(Object.assign({}, base, { customerNotifyEnabled: false }));
  eq('customer switch off drops role=customer only',
    r2.map(function (r) { return r.email; }),
    ['Creator@Longi.com', 'eng@longi.com', 'tech@repsit.it', 'owner@longi.com', 'extra@client.it']);

  // preference OFF for the assignee on this event
  var r3 = L.assembleRecipients(Object.assign({}, base,
    { prefsByUser: { u2: { ticket_created: false } } }));
  ok('pref off skips assignee', !r3.some(function (r) { return r.email === 'eng@longi.com'; }));
  eq('pref off keeps others', r3.length, 5);
  // preference for a different event does not skip
  var r3b = L.assembleRecipients(Object.assign({}, base,
    { prefsByUser: { u2: { status_changed: false } } }));
  eq('pref other event keeps assignee', r3b.length, 6);

  // actor never mails themselves
  var r4 = L.assembleRecipients(Object.assign({}, base, { actorId: 'u1' }));
  ok('actor excluded', !r4.some(function (r) { return r.user_id === 'u1'; }));
  var r4b = L.assembleRecipients(Object.assign({}, base, { actorEmail: 'extra@client.it' }));
  ok('actorEmail excluded', !r4b.some(function (r) { return r.email === 'extra@client.it'; }));

  // staffOnly → only staff profiles (no customers, contacts, remote emails)
  var r5 = L.assembleRecipients(Object.assign({}, base, { staffOnly: true }));
  eq('staffOnly set', r5.map(function (r) { return r.email; }),
    ['Creator@Longi.com', 'eng@longi.com', 'owner@longi.com']);

  // inactive profile dropped; no group → no group recipients
  var r6 = L.assembleRecipients({ ticket: { created_by: 'u4', assigned_to: null,
      assigned_group_id: null, site_id: null },
    profilesById: P, groupMembers: GM, contactsById: CT, site: null,
    prefsByUser: {}, eventKey: 'ticket_created', customerNotifyEnabled: true });
  eq('inactive creator dropped', r6.length, 0);

  // empty/garbage input is safe
  eq('assemble empty input', L.assembleRecipients({}), []);
  eq('assemble null input', L.assembleRecipients(null), []);

  // nodeOwnerIds — DESIGN_EMAIL_NOTIFICATIONS.md
  var DISP = ['d1', 'd2'], ADM = ['a1'];
  var NTK = function (status, extra) {
    return Object.assign({ status: status, created_by: 'u1', assigned_to: 'u2',
      assigned_group_id: null }, extra || {});
  };
  eq('node open -> dispatchers',
    L.nodeOwnerIds(NTK('open'), 'ticket_created', { dispatchers: DISP, admins: ADM }), DISP);
  eq('node assigned -> assignee',
    L.nodeOwnerIds(NTK('assigned'), 'ticket_assigned', { dispatchers: DISP, admins: ADM }), ['u2']);
  eq('node in_progress -> assignee',
    L.nodeOwnerIds(NTK('in_progress'), 'status_changed', { dispatchers: DISP, admins: ADM }), ['u2']);
  eq('node hq_approval -> admins',
    L.nodeOwnerIds(NTK('hq_approval'), 'status_changed', { dispatchers: DISP, admins: ADM }), ADM);
  eq('node pending -> assignee',
    L.nodeOwnerIds(NTK('pending'), 'status_changed', { dispatchers: DISP, admins: ADM }), ['u2']);
  eq('node pending_customer -> creator',
    L.nodeOwnerIds(NTK('pending_customer'), 'status_changed', { dispatchers: DISP, admins: ADM }), ['u1']);
  eq('node resolved -> creator',
    L.nodeOwnerIds(NTK('resolved'), 'status_changed', { dispatchers: DISP, admins: ADM }), ['u1']);
  eq('node closed -> nobody',
    L.nodeOwnerIds(NTK('closed'), 'status_changed', { dispatchers: DISP, admins: ADM }), []);
  eq('node group assign -> group members',
    L.nodeOwnerIds(NTK('assigned', { assigned_to: null, assigned_group_id: 'g1' }), 'ticket_assigned',
      { dispatchers: DISP, admins: ADM, groupMemberIds: ['u2', 'u5'] }), ['u2', 'u5']);
  eq('node sla adds dispatchers',
    L.nodeOwnerIds(NTK('in_progress'), 'sla_breach', { dispatchers: DISP, admins: ADM }), ['u2', 'd1', 'd2']);
  eq('node sla open -> dispatchers only (dedup)',
    L.nodeOwnerIds(NTK('open'), 'sla_warning', { dispatchers: DISP, admins: ADM }), DISP);
  eq('node empty input safe', L.nodeOwnerIds(null, 'ticket_created', null), []);
  eq('node no ctx safe', L.nodeOwnerIds(NTK('open'), 'ticket_created'), []);
  eq('node missing status defaults to open',
    L.nodeOwnerIds({ created_by: 'u1', assigned_to: null }, 'ticket_created',
      { dispatchers: DISP, admins: ADM }), DISP);

  // assembleRecipients — node-owner path (only the given ids are mailed)
  var nr = L.assembleRecipients(Object.assign({}, base, { nodeOwnerIds: ['u2'] }));
  eq('node-owner only assignee', nr.map(function (r) { return r.email; }), ['eng@longi.com']);
  eq('node-owner kind', nr[0].kind, 'node_owner');
  var nr2 = L.assembleRecipients(Object.assign({}, base,
    { nodeOwnerIds: ['u1', 'u2', 'u3'], customerNotifyEnabled: true }));
  eq('node-owner keeps customer when enabled',
    nr2.map(function (r) { return r.email; }),
    ['Creator@Longi.com', 'eng@longi.com', 'cust@client.com']);
  var nr3 = L.assembleRecipients(Object.assign({}, base,
    { nodeOwnerIds: ['u2'], actorId: 'u2' }));
  eq('node-owner actor excluded', nr3.length, 0);
  var nr4 = L.assembleRecipients(Object.assign({}, base,
    { nodeOwnerIds: ['u2'], prefsByUser: { u2: { ticket_created: false } } }));
  eq('node-owner pref off respected', nr4.length, 0);
})();

/* ---------------- v8: permissions / roles ---------------- */
(function () {
  ok('v8 role tech_manager exists', L.ROLES.indexOf('tech_manager') !== -1);
  ok('v8 engineer can assign (#13)', L.can('ticket.assign', 'engineer'));
  ok('v8 tech_manager can assign', L.can('ticket.assign', 'tech_manager'));
  ok('v8 customer cannot assign', !L.can('ticket.assign', 'customer'));
  ok('v8 dispatcher can manage workflow (#18)', L.can('workflow.manage', 'dispatcher'));
  ok('v8 pm cannot manage workflow', !L.can('workflow.manage', 'pm'));
  ok('v8 engineer can view sites (#9)', L.can('site.view', 'engineer'));
  ok('v8 customer cannot view sites', !L.can('site.view', 'customer'));
  ok('v8 engineer cannot manage sites', !L.can('site.manage', 'engineer'));
  ok('v8 tech_manager like senior engineer', L.can('ticket.transition', 'tech_manager') && L.can('part.view', 'tech_manager') && L.can('plan.view', 'tech_manager'));
  ok('v8 tech_manager cannot manage users', !L.can('user.manage', 'tech_manager'));
  ok('v8.1 tracker.manage admin+dispatcher', L.can('tracker.manage', 'admin') && L.can('tracker.manage', 'dispatcher') && !L.can('tracker.manage', 'engineer'));
  ok('v8 settings.manage dispatcher', L.can('settings.manage', 'dispatcher') && !L.can('settings.manage', 'pm'));
})();

/* ---------------- v8: dictionaries / tracker registry ---------------- */
(function () {
  eq('v8 segments default', L.segmentDict(null).map(function (s) { return s.key; }), ['ci', 'utility']);
  var seg = L.segmentDict([{ key: 'utility', name_en: 'Grid scale' }, { key: 'resi', name_en: 'Residential', workflow_key: 'ci' }]);
  eq('v8 segments merged keys', seg.map(function (s) { return s.key; }), ['ci', 'utility', 'resi']);
  eq('v8 segments override', seg[1].name_en, 'Grid scale');
  eq('v8 segments deactivate', L.segmentDict([{ key: 'ci', is_active: false }]).map(function (s) { return s.key; }), ['utility']);
  eq('v8 sources default', L.sourceDict(undefined).length, 3);
  eq('v8 sources append', L.sourceDict([{ key: 'monitoring_alert', name_en: 'Monitoring alert' }]).length, 4);
  var tr = L.trackerRegistry([{ key: 'support', workflow_key: 'utility' }, { key: 'audit', name_en: 'Audit', prefix: 'AUD' }]);
  eq('v8 trackers merged', tr.map(function (x) { return x.key; }), ['support', 'maintenance', 'spare', 'quality', 'audit']);
  eq('v8 tracker workflow binding', tr[0].workflow_key, 'utility');
  eq('v8 workflow: tracker wins', L.resolveWorkflowKey({ workflow_key: 'utility' }, 'ci', L.segmentDict(null)), 'utility');
  eq('v8 workflow: segment binding', L.resolveWorkflowKey({ workflow_key: '' }, 'utility', L.segmentDict(null)), 'utility');
  eq('v8 workflow: legacy fallback', L.resolveWorkflowKey(null, 'whatever', []), 'ci');
})();

/* ---------------- v8: field dependencies + required_states ---------------- */
(function () {
  var vals = { gate: 'Si', n: 12, tags: ['a', 'b'], blank: '' };
  ok('v8 dep eq true', L.evalDependency({ field: 'gate', op: 'eq', value: 'Si' }, vals));
  ok('v8 dep eq false', !L.evalDependency({ field: 'gate', op: 'eq', value: 'No' }, vals));
  ok('v8 dep neq', L.evalDependency({ field: 'gate', op: 'neq', value: 'No' }, vals));
  ok('v8 dep one_of scalar', L.evalDependency({ field: 'gate', op: 'one_of', value: 'No, Si' }, vals));
  ok('v8 dep one_of array', L.evalDependency({ field: 'tags', op: 'one_of', value: 'b, c' }, vals));
  ok('v8 dep filled', L.evalDependency({ field: 'gate', op: 'filled' }, vals));
  ok('v8 dep filled false on blank', !L.evalDependency({ field: 'blank', op: 'filled' }, vals));
  ok('v8 dep empty', L.evalDependency({ field: 'blank', op: 'empty' }, vals));
  ok('v8 dep gt', L.evalDependency({ field: 'n', op: 'gt', value: 10 }, vals));
  ok('v8 dep gt false', !L.evalDependency({ field: 'n', op: 'gt', value: 12 }, vals));
  ok('v8 dep invalid op passes', L.evalDependency({ field: 'n', op: 'bogus', value: 1 }, vals));
  ok('v8 dep none passes', L.evalDependency(null, vals));
  var fDep = { key: 'x', depends_on: { field: 'gate', op: 'eq', value: 'Si' } };
  ok('v8 fieldDepVisible true', L.fieldDepVisible(fDep, vals));
  ok('v8 fieldDepVisible false', !L.fieldDepVisible(fDep, { gate: 'No' }));
  ok('v8 required plain', L.fieldRequiredIn({ required: true }, 'open'));
  ok('v8 required_states hit', L.fieldRequiredIn({ required: false, required_states: ['resolved'] }, 'resolved'));
  ok('v8 required_states miss', !L.fieldRequiredIn({ required: true, required_states: ['resolved'] }, 'open'));
  // validateCustomValues: dep-hidden required field is skipped; visible one errors
  var fields = [
    { key: 'gate', type: 'text' },
    { key: 'why', type: 'text', required: true, depends_on: { field: 'gate', op: 'eq', value: 'Si' } }
  ];
  eq('v8 validate skips dep-hidden', L.validateCustomValues(fields, { gate: 'No' }, 'open'), []);
  eq('v8 validate flags dep-visible', L.validateCustomValues(fields, { gate: 'Si' }, 'open'), ['why:required']);
})();

/* ---------------- v9: project hierarchy helpers (#25) ---------------- */
(function () {
  var sites = [
    { id: 'IT', parent_site_id: null },
    { id: 'MONT', parent_site_id: 'IT' },
    { id: 'RAG', parent_site_id: 'IT' },
    { id: 'SUB', parent_site_id: 'MONT' },
    { id: 'OTHER', parent_site_id: null }
  ];
  eq('v9 subtree root incl descendants', L.subtreeSiteIds(sites, 'IT'), ['IT', 'MONT', 'RAG', 'SUB']);
  eq('v9 subtree leaf', L.subtreeSiteIds(sites, 'RAG'), ['RAG']);
  eq('v9 subtree empty root', L.subtreeSiteIds(sites, null), []);
  var trs = [
    { key: 'support', is_active: true },
    { key: 'spare', is_active: true },
    { key: 'quality', is_active: false }
  ];
  eq('v9 avail unrestricted', L.availableTrackers(trs, null).map(function (x) { return x.key; }), ['support', 'spare']);
  eq('v9 avail restricted', L.availableTrackers(trs, ['spare']).map(function (x) { return x.key; }), ['spare']);
  eq('v9 avail empty list = unrestricted', L.availableTrackers(trs, []).map(function (x) { return x.key; }), ['support', 'spare']);
})();

/* ------------------------------------------------------------------ */
/* v9.1 — R4 fixes: segment filter, photo rule, issue guard, pager,    */
/* planning dimming, custom-tracker workflow, maint year               */
/* ------------------------------------------------------------------ */
(function () {
  /* #15 siteIdsForSegment */
  var segSites = [
    { id: 'A', segment: 'utility' },
    { id: 'B', segment: 'ci' },
    { id: 'C', segment: 'utility' },
    { id: 'D', segment: null }
  ];
  arrEq('v9.1 seg sites utility', L.siteIdsForSegment(segSites, 'utility'), ['A', 'C']);
  arrEq('v9.1 seg sites ci', L.siteIdsForSegment(segSites, 'ci'), ['B']);
  eq('v9.1 seg sites none selected', L.siteIdsForSegment(segSites, ''), null);
  arrEq('v9.1 seg sites unknown segment', L.siteIdsForSegment(segSites, 'other'), []);

  /* #2 custom tracker workflow binding */
  eq('v9.1 workflow: custom tracker binding wins', L.resolveWorkflowKey({ workflow_key: 'sma' }, 'utility', L.segmentDict(null)), 'sma');
  eq('v9.1 workflow: tracker without binding falls back to segment', L.resolveWorkflowKey({ workflow_key: null }, 'utility', L.segmentDict(null)), 'utility');

  /* #3 requiresPhoto — source-based, not role-based */
  eq('v9.1 photo required for customer_feedback', L.requiresPhoto('customer_feedback'), true);
  eq('v9.1 photo not required for email', L.requiresPhoto('email'), false);
  eq('v9.1 photo not required when empty', L.requiresPhoto(''), false);

  /* #7 monthlyPlanDates takes any year */
  eq('v9.1 monthlyPlanDates other year', L.monthlyPlanDates(2027)[0], '2027-01-01');
  eq('v9.1 monthlyPlanDates 2027 last', L.monthlyPlanDates(2027)[11], '2027-12-01');

  /* #11 validateIssueQty */
  eq('v9.1 issue ok within stock', L.validateIssueQty(3, 8), null);
  eq('v9.1 issue exact stock ok', L.validateIssueQty(8, 8), null);
  eq('v9.1 issue over stock', L.validateIssueQty(9, 8), 'over');
  eq('v9.1 issue zero invalid', L.validateIssueQty(0, 8), 'invalid');
  eq('v9.1 issue negative invalid', L.validateIssueQty(-2, 8), 'invalid');
  eq('v9.1 issue unknown stock allowed', L.validateIssueQty(5, null), null);

  /* #5 paginate */
  eq('v9.1 paginate first page', L.paginate(43, 0, 20), { pages: 3, page: 0, offset: 0, hasPrev: false, hasNext: true });
  eq('v9.1 paginate last page', L.paginate(43, 2, 20), { pages: 3, page: 2, offset: 40, hasPrev: true, hasNext: false });
  eq('v9.1 paginate clamps high page', L.paginate(43, 9, 20), { pages: 3, page: 2, offset: 40, hasPrev: true, hasNext: false });
  eq('v9.1 paginate empty list', L.paginate(0, 0, 20), { pages: 1, page: 0, offset: 0, hasPrev: false, hasNext: false });
  eq('v9.1 paginate exact multiple', L.paginate(40, 1, 20), { pages: 2, page: 1, offset: 20, hasPrev: true, hasNext: false });

  /* #18 planCellDimmed */
  eq('v9.1 dim none selected', L.planCellDimmed({ hasShift: true, shiftSiteId: 'A', selectedSiteId: '' }), false);
  eq('v9.1 dim shift same project', L.planCellDimmed({ hasShift: true, shiftSiteId: 'A', selectedSiteId: 'A' }), false);
  eq('v9.1 dim shift other project', L.planCellDimmed({ hasShift: true, shiftSiteId: 'A', selectedSiteId: 'B' }), true);
  eq('v9.1 dim remote shift legacy', L.planCellDimmed({ hasShift: true, shiftSiteId: null, selectedSiteId: 'B' }), true);
  eq('v9.1 dim shift covered keeps', L.planCellDimmed({ hasShift: true, shiftSiteId: 'A', coveredSiteIds: ['B'], selectedSiteId: 'B' }), false);
  eq('v9.1 dim shift null site but field ticket selected', L.planCellDimmed({ hasShift: true, shiftSiteId: null, fieldSiteId: 'B', selectedSiteId: 'B' }), false);
  eq('v9.1 dim shift null site but field ticket other', L.planCellDimmed({ hasShift: true, shiftSiteId: null, fieldSiteId: 'A', selectedSiteId: 'B' }), true);
  eq('v9.1 dim field-only cell other project', L.planCellDimmed({ hasShift: false, fieldSiteId: 'A', selectedSiteId: 'B' }), true);
  eq('v9.1 dim field-only cell same project', L.planCellDimmed({ hasShift: false, fieldSiteId: 'B', selectedSiteId: 'B' }), false);
  eq('v9.1 dim empty cell fades when a project is selected', L.planCellDimmed({ hasShift: false, fieldSiteId: null, selectedSiteId: 'B' }), true);
  eq('v9.1 dim empty cell never', L.planCellDimmed({ hasShift: false, fieldSiteId: null, selectedSiteId: '' }), false);
})();

/* ------------------------------------------------------------------ */
/* v11 — M9-03 cross-warehouse transfers                               */
/* ------------------------------------------------------------------ */
(function () {
  /* transferNextStatuses */
  arrEq('v11 flow pending', L.transferNextStatuses('pending'), ['approved', 'rejected', 'cancelled']);
  arrEq('v11 flow approved', L.transferNextStatuses('approved'), ['dispatched', 'cancelled']);
  arrEq('v11 flow dispatched', L.transferNextStatuses('dispatched'), ['received']);
  arrEq('v11 flow received', L.transferNextStatuses('received'), []);
  arrEq('v11 flow rejected', L.transferNextStatuses('rejected'), []);
  arrEq('v13 flow cancelled', L.transferNextStatuses('cancelled'), []);
  arrEq('v11 flow unknown', L.transferNextStatuses('nope'), []);

  /* pmSiteInScope */
  var pmAll = { role: 'pm', project_scope: [] };
  var pmNull = { role: 'pm', project_scope: null };
  var pmOne = { role: 'pm', project_scope: ['S1'] };
  eq('v11 pm empty scope covers any site', L.pmSiteInScope(pmAll, 'S9'), true);
  eq('v11 pm null scope covers any site', L.pmSiteInScope(pmNull, 'S9'), true);
  eq('v11 pm scoped site hit', L.pmSiteInScope(pmOne, 'S1'), true);
  eq('v11 pm scoped site miss', L.pmSiteInScope(pmOne, 'S2'), false);
  eq('v11 pm scoped central warehouse denied', L.pmSiteInScope(pmOne, null), false);
  eq('v11 pm empty scope central warehouse allowed', L.pmSiteInScope(pmAll, null), true);
  eq('v11 admin is not a pm', L.pmSiteInScope({ role: 'admin', project_scope: [] }, 'S1'), false);
  eq('v11 no profile', L.pmSiteInScope(null, 'S1'), false);

  /* canCreateTransfer */
  eq('v11 create admin anywhere', L.canCreateTransfer({ role: 'admin' }, 'S1'), true);
  eq('v11 create pm own project', L.canCreateTransfer(pmOne, 'S1'), true);
  eq('v11 create pm other project', L.canCreateTransfer(pmOne, 'S2'), false);
  eq('v11 create dispatcher denied', L.canCreateTransfer({ role: 'dispatcher' }, 'S1'), false);
  eq('v11 create engineer denied', L.canCreateTransfer({ role: 'engineer' }, 'S1'), false);
  eq('v11 create customer denied', L.canCreateTransfer({ role: 'customer' }, 'S1'), false);

  /* canApproveTransfer */
  eq('v11 approve dispatcher', L.canApproveTransfer({ role: 'dispatcher' }), true);
  eq('v11 approve admin', L.canApproveTransfer({ role: 'admin' }), true);
  eq('v11 approve pm denied', L.canApproveTransfer({ role: 'pm' }), false);
  eq('v11 approve engineer denied', L.canApproveTransfer({ role: 'engineer' }), false);

  /* v13 canCancelTransfer — requester (admin/pm who created it) or admin,
     only while pending or approved. */
  var trPending = { status: 'pending', requested_by: 'pm-1' };
  var trApproved = { status: 'approved', requested_by: 'pm-1' };
  var trDispatched = { status: 'dispatched', requested_by: 'pm-1' };
  eq('v13 cancel requester pending', L.canCancelTransfer({ role: 'pm', id: 'pm-1' }, trPending), true);
  eq('v13 cancel requester approved', L.canCancelTransfer({ role: 'pm', id: 'pm-1' }, trApproved), true);
  eq('v13 cancel other pm denied', L.canCancelTransfer({ role: 'pm', id: 'pm-2' }, trPending), false);
  eq('v13 cancel admin any', L.canCancelTransfer({ role: 'admin', id: 'a-1' }, trApproved), true);
  eq('v13 cancel dispatcher denied', L.canCancelTransfer({ role: 'dispatcher', id: 'd-1' }, trPending), false);
  eq('v13 cancel dispatched denied', L.canCancelTransfer({ role: 'pm', id: 'pm-1' }, trDispatched), false);
  eq('v13 cancel admin dispatched denied', L.canCancelTransfer({ role: 'admin', id: 'a-1' }, trDispatched), false);
  eq('v13 cancel no profile', L.canCancelTransfer(null, trPending), false);
  eq('v13 cancel no transfer', L.canCancelTransfer({ role: 'admin', id: 'a-1' }, null), false);

  /* canDispatchTransfer / canReceiveTransfer */
  eq('v11 dispatch dispatcher', L.canDispatchTransfer({ role: 'dispatcher' }, 'S1'), true);
  eq('v11 dispatch admin', L.canDispatchTransfer({ role: 'admin' }, 'S1'), true);
  eq('v11 dispatch pm source scope', L.canDispatchTransfer(pmOne, 'S1'), true);
  eq('v11 dispatch pm other project', L.canDispatchTransfer(pmOne, 'S2'), false);
  eq('v11 dispatch engineer denied', L.canDispatchTransfer({ role: 'engineer' }, 'S1'), false);
  eq('v11 receive pm dest scope', L.canReceiveTransfer(pmOne, 'S1'), true);
  eq('v11 receive pm other project', L.canReceiveTransfer(pmOne, 'S2'), false);
  eq('v11 receive dispatcher', L.canReceiveTransfer({ role: 'dispatcher' }, 'S2'), true);

  /* transferPhotoPath */
  eq('v11 photo path shape', L.transferPhotoPath('T1', 'IMG_01.JPG', 'u1'), 'T1/u1-IMG_01.JPG');
  eq('v11 photo path sanitizes', L.transferPhotoPath('T1', 'my photo (1).png', 'u1'), 'T1/u1-my_photo_1_.png');

  /* transferQtyCheck */
  eq('v11 qty ok', L.transferQtyCheck(3, 8), null);
  eq('v11 qty exact stock ok', L.transferQtyCheck(8, 8), null);
  eq('v11 qty over', L.transferQtyCheck(9, 8), 'over');
  eq('v11 qty zero invalid', L.transferQtyCheck(0, 8), 'invalid');
  eq('v11 qty negative invalid', L.transferQtyCheck(-2, 8), 'invalid');
  eq('v11 qty fractional invalid', L.transferQtyCheck(1.5, 8), 'invalid');
  eq('v11 qty unknown stock allowed', L.transferQtyCheck(5, null), null);
  eq('v11 qty string number ok', L.transferQtyCheck('3', 8), null);

  /* transferWarnsLowStock */
  eq('v11 low warn below min', L.transferWarnsLowStock(3, 8, 6), true);
  eq('v11 low no warn at min', L.transferWarnsLowStock(2, 8, 6), false);
  eq('v11 low no warn above min', L.transferWarnsLowStock(1, 8, 6), false);
  eq('v11 low null min never', L.transferWarnsLowStock(8, 8, null), false);
  eq('v11 low zero min never', L.transferWarnsLowStock(8, 8, 0), false);
  eq('v11 low unknown stock never', L.transferWarnsLowStock(3, null, 6), false);

  /* transferDispatchCheck */
  eq('v11 dispatch courier ok', L.transferDispatchCheck('courier', 'SF123', 2), null);
  eq('v11 dispatch courier missing tracking', L.transferDispatchCheck('courier', '', 2), 'tracking');
  eq('v11 dispatch courier blank tracking', L.transferDispatchCheck('courier', '   ', 1), 'tracking');
  eq('v11 dispatch courier no photo', L.transferDispatchCheck('courier', 'SF123', 0), 'photo');
  eq('v11 dispatch self carry ok', L.transferDispatchCheck('self_carry', '', 1), null);
  eq('v11 dispatch self carry no photo', L.transferDispatchCheck('self_carry', '', 0), 'photo');
  eq('v11 dispatch unknown method', L.transferDispatchCheck('pigeon', '', 1), 'method');
})();

/* ------------------------------------------------------------------ */
/* v12 — M9-06 approval sub-tickets + reserve model                    */
/* ------------------------------------------------------------------ */
(function () {
  /* availableStock */
  eq('v12 avail plain', L.availableStock(8, 0), 8);
  eq('v12 avail reserved', L.availableStock(8, 3), 5);
  eq('v12 avail fully reserved', L.availableStock(2, 2), 0);
  eq('v12 avail over reserved floors at 0', L.availableStock(2, 5), 0);
  eq('v12 avail null reserved', L.availableStock(8, null), 8);
  eq('v12 avail null qty', L.availableStock(null, 0), 0);
  eq('v12 avail string numbers', L.availableStock('8', '3'), 5);

  /* isApprovalSubTicket / isApprovalDone */
  ok('v12 approval sub-ticket detected', L.isApprovalSubTicket({ source_transaction_id: 'abc' }));
  ok('v12 normal ticket not approval', !L.isApprovalSubTicket({ source_transaction_id: null }));
  ok('v12 no ticket not approval', !L.isApprovalSubTicket(null));
  eq('v12 resolved is done', L.isApprovalDone('resolved'), true);
  eq('v12 closed is done', L.isApprovalDone('closed'), true);
  eq('v12 open is not done', L.isApprovalDone('open'), false);
  eq('v12 hq_approval is not done', L.isApprovalDone('hq_approval'), false);
  eq('v12 in_progress is not done', L.isApprovalDone('in_progress'), false);

  /* hasOpenApprovalSubTickets — the parent-close gate */
  ok('v12 parent blocked by open approval', L.hasOpenApprovalSubTickets([
    { source_transaction_id: 't1', status: 'open' },
    { source_transaction_id: 't2', status: 'resolved' }
  ]));
  ok('v12 parent free when all done', !L.hasOpenApprovalSubTickets([
    { source_transaction_id: 't1', status: 'resolved' },
    { source_transaction_id: 't2', status: 'closed' }
  ]));
  ok('v12 manual sub-tickets do not block', !L.hasOpenApprovalSubTickets([
    { source_transaction_id: null, status: 'open' }
  ]));
  ok('v12 empty list does not block', !L.hasOpenApprovalSubTickets([]));
  ok('v12 null list does not block', !L.hasOpenApprovalSubTickets(null));

  /* approvalInventoryAction */
  eq('v12 approve finalizes', L.approvalInventoryAction('resolved'), 'finalize');
  eq('v12 reject releases', L.approvalInventoryAction('closed'), 'release');
  eq('v12 in_progress no action', L.approvalInventoryAction('in_progress'), null);
  eq('v12 hq_approval no action', L.approvalInventoryAction('hq_approval'), null);
  eq('v12 open no action', L.approvalInventoryAction('open'), null);
  eq('v12 pending_customer no action', L.approvalInventoryAction('pending_customer'), null);
})();

/* ------------------------------------------------------------------ */
{
  const notified = '2026-12-07T08:00:00Z';
  const reply = '2026-12-07T08:15:00Z';
  const acknowledged = '2026-12-07T09:05:00Z';
  eq('legacy first response uses first public reply', L.responseStoppedAt({ responded_at: reply }), reply);
  eq('new first response waits for acknowledgement',
    L.responseStoppedAt({ first_notified_at: notified, responded_at: reply }), null);
  eq('new first response stops on acknowledgement',
    L.responseStoppedAt({ first_notified_at: notified, responded_at: reply, taken_in_charge_at: acknowledged }), acknowledged);
  eq('acknowledgement elapsed time in HH:mm', L.elapsedHHMM(notified, acknowledged), '01:05');
  eq('elapsed time preserves hours beyond one day',
    L.elapsedHHMM(notified, null, Date.parse('2026-12-08T11:05:00Z')), '27:05');
  eq('elapsed time clamps a timestamp in the future', L.elapsedHHMM(notified, null, Date.parse('2026-12-07T07:59:00Z')), '00:00');
}
{
  const flow = { open: ['checking_stock'], checking_stock: ['closed'] };
  eq('custom configured state available to dispatcher',
    L.allowedTransitionsWf(flow, 'open', 'dispatcher', {}, true), ['checking_stock']);
  eq('custom configured state unavailable to unassigned engineer',
    L.allowedTransitionsWf(flow, 'open', 'engineer', {}, true), []);
  eq('configured custom state can close via dispatcher',
    L.allowedTransitionsWf(flow, 'checking_stock', 'dispatcher', {}, true), ['closed']);
  eq('configured custom state cannot bypass engineer close restrictions',
    L.allowedTransitionsWf(flow, 'checking_stock', 'engineer', { isAssignee: true }, true), []);
}
{
  const fresh = 'Domani va bene.';
  const quote = 'Il 12 dicembre, Help Desk ha scritto:\n> Il tecnico passerà domani.';
  eq('reply separates quoted Italian email while retaining it', L.splitEmailQuote(fresh + '\r\n\r\n' + quote), {
    body: fresh, quoted: quote
  });
  const interleaved = '> Press reset.\nWe have already tried that.\n> Call support.';
  eq('quote handling preserves replies written between quoted lines', L.splitEmailQuote(interleaved).body, interleaved);
  eq('unmatched plain horizontal line stays in the message',
    L.splitEmailQuote('Measured values\n_______\n500 V').body, 'Measured values\n_______\n500 V');
  const incoming = { id: 'a', status: 'received', direction: 'inbound', created_at: '2026-12-01T10:00:00Z' };
  const draft = { id: 'draft', status: 'draft', direction: 'outbound', reply_to_message_id: 'a',
    created_at: '2026-12-01T10:01:00Z' };
  const outgoing = { id: 'b', status: 'sent', direction: 'outbound', reply_to_message_id: 'a',
    created_at: '2026-12-01T10:02:00Z', sent_at: '2026-12-01T10:10:00Z' };
  const reply = { id: 'c', status: 'received', direction: 'inbound', reply_to_message_id: 'b',
    created_at: '2026-12-01T11:00:00Z' };
  const replies = L.emailReplies([reply, draft, incoming, outgoing]);
  eq('draft does not stop the team response clock', replies.get('a').id, 'b');
  eq('external reply is paired with original outgoing message', replies.get('b').id, 'c');
  eq('response time starts from actual send, after draft creation',
    L.elapsedHHMM(L.emailMessageTime(outgoing), L.emailMessageTime(reply)), '00:50');
}
eq('Reply preserves To and CC and removes self and duplicates', L.emailReplyRecipients({
  direction: 'inbound', sender_email: 'sender@example.test',
  recipients_to: ['helpdesk@example.test', 'lead@example.test'],
  recipients_cc: ['LEAD@example.test', 'copy@example.test'], recipients_bcc: ['private@example.test']
}, ['HelpDesk@example.test']), { to: ['sender@example.test', 'lead@example.test'], cc: ['copy@example.test'] });
eq('Reply to sent message retains its original recipients', L.emailReplyRecipients({
  direction: 'outbound', sender_email: 'helpdesk@example.test',
  recipients_to: ['lead@example.test'], recipients_cc: ['copy@example.test']
}, []), { to: ['lead@example.test'], cc: ['copy@example.test'] });
console.log(`\nlogic.test.js: ${pass} passed, ${fail} failed`);
if (fail) { console.log('Failed:', failures.join(' | ')); process.exit(1); }
