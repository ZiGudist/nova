-- Nova's health, read from its own records: what went wrong, how often, and what it cost. Read-only.
--   sqlite3 -readonly ~/.nova/nova.db < tools/health.sql
-- Run it before and after a change to Nova and compare. Runs (minutes and own cost) are kept from 1 Nov 2026 on.
.headers on
.mode column

.print '== Jobs of the last 7 days: rounds, failures, denials and cost'
SELECT j.id, substr(j.title, 1, 40) AS title, j.status, j.fix_rounds AS fix, j.review_rounds AS review, j.signoff_rounds AS signoff,
  (SELECT count(*) FROM mail m WHERE m.job_id = j.id AND m.subject LIKE '%verify failed%') AS verify_failed,
  (SELECT count(*) FROM events e WHERE e.job_id = j.id AND e.kind = 'denied') AS denied,
  (SELECT count(*) FROM events e WHERE e.job_id = j.id AND e.kind = 'report-refused') AS refused,
  (SELECT count(*) FROM steps s WHERE s.job_id = j.id) AS steps,
  round((j.updated_at - j.created_at) / 60000.0) AS wall_min,
  (SELECT round(sum(r.minutes)) FROM runs r WHERE r.job_id = j.id) AS agent_min,
  (SELECT round(sum(r.cost_usd), 2) FROM runs r WHERE r.job_id = j.id) AS cost_usd
FROM jobs j WHERE j.created_at > (strftime('%s', 'now') - 7 * 86400) * 1000 ORDER BY j.id;

.print ''
.print '== Failure signals of the last 24 hours'
SELECT kind, count(*) AS n FROM events
WHERE at > (strftime('%s', 'now') - 86400) * 1000
  AND kind IN ('denied', 'permission-fallthrough', 'report-refused', 'gate-error', 'agent-error', 'lead-error', 'watch-error', 'order-error', 'job-failed', 'warning')
GROUP BY kind ORDER BY n DESC;
SELECT 'merge order failed (chat)' AS kind, count(*) AS n FROM chat WHERE at > (strftime('%s', 'now') - 86400) * 1000 AND text LIKE '%Couldn''t merge%'
UNION ALL SELECT 'verify failed (mail)', count(*) FROM mail WHERE at > (strftime('%s', 'now') - 86400) * 1000 AND subject LIKE '%verify failed%'
UNION ALL SELECT 'gates held for a fix (status)', count(*) FROM events WHERE at > (strftime('%s', 'now') - 86400) * 1000 AND kind = 'status' AND text LIKE '%handed in failing checks%';

.print ''
.print '== Why agents were refused, last 24 hours (the reasons that repeat are the ones to fix)'
.mode list
.separator '  '
SELECT count(*) AS n, substr(text, instr(text, ' — ') + 3, 100) AS reason FROM events
WHERE kind = 'denied' AND instr(text, ' — ') > 0 AND at > (strftime('%s', 'now') - 86400) * 1000
GROUP BY reason ORDER BY n DESC LIMIT 12;
.mode column

.print ''
.print '== Roles over the last 7 days: runs, minutes, own cost, outcomes'
SELECT role, count(*) AS runs, round(avg(minutes), 1) AS avg_min, round(max(minutes), 1) AS max_min, round(sum(cost_usd), 2) AS cost_usd,
  group_concat(DISTINCT outcome) AS outcomes
FROM runs WHERE at > (strftime('%s', 'now') - 7 * 86400) * 1000 GROUP BY role ORDER BY cost_usd DESC;
