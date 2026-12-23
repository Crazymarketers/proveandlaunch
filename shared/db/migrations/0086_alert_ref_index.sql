-- Finds an alert by its cause (detail->>'ref') without reading the whole alert table.
--
-- raiseAlert (platform/admin/alerts.ts) checks for an earlier alert with the same kind and ref before raising one, so
-- each cause alerts once. Scheduled checks now raise many dated refs (SMS route failures once an hour per route,
-- finding S-119), and without this index every check reads every alert ever raised.
--
-- Numbered 0086: 0083 is AI feedback (PR 98), 0084 the opt-out change (PR 100) and 0085 the SMS gateway (PR 99). Additive only and safe to apply
-- before the code ships. Undo: drop index admin.security_alerts_ref;

create index if not exists security_alerts_ref on admin.security_alerts(kind, (detail->>'ref'));
