-- resumable
-- 119_crew_assigned_only.sql (r10 crew track, BUG-002, 2026-10-05). Field roles gain a restriction key,
-- 'jobs.assigned_only' (src/field/job-access.js): a login holding such a role sees and acts only on the jobs assigned
-- to it or to a group it is in. New workspaces get it on the default "Crew" role from src/field/team.js DEFAULT_ROLES;
-- this statement gives it to the "Crew" role that existing workspaces already seeded, so assignment limits a Crew login
-- everywhere at once. Owner and admin are never restricted. The owner can untick it on Team > Roles.
-- Idempotent: a role that already holds the key, or has no JSON array, is left alone. Works on MySQL 8 and MariaDB.
UPDATE field_roles SET permissions = JSON_ARRAY_APPEND(permissions, '$', 'jobs.assigned_only')
WHERE name = 'Crew' AND permissions IS NOT NULL AND JSON_VALID(permissions) AND JSON_TYPE(permissions) = 'ARRAY'
  AND NOT JSON_CONTAINS(permissions, '"jobs.assigned_only"');
