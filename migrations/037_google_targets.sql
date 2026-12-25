-- 037 (2026-10-02): the Google GA4 property + Search Console site are picked per PROJECT.
-- The OAuth token stays per workspace (connectors.config). Picks move to config.targets.{projectId}.

-- 1. Carry the old workspace-level pick onto the workspace's first project (only where no targets map exists yet).
UPDATE connectors c
  JOIN (SELECT workspace_id, MIN(id) AS pid FROM projects GROUP BY workspace_id) p ON p.workspace_id = c.workspace_id
   SET c.config = JSON_SET(c.config, '$.targets', JSON_OBJECT(CAST(p.pid AS CHAR), JSON_OBJECT('propertyId', NULLIF(JSON_UNQUOTE(JSON_EXTRACT(c.config, '$.propertyId')), 'null'), 'siteUrl', NULLIF(JSON_UNQUOTE(JSON_EXTRACT(c.config, '$.siteUrl')), 'null'))))
 WHERE c.kind = 'google' AND c.config IS NOT NULL AND JSON_EXTRACT(c.config, '$.targets') IS NULL;

-- 2. Our two sites, verified 2026-10-02 in GA admin and the site tags (the live connector held a mixed pair).
--    acmeproperty.example -> GA4 549924143 (G-EWPTLNYNHS), sc-domain:acmeproperty.example
--    acmeroofing.example -> GA4 549956933 "Acme Property Services" (G-22VSZGF2J2), sc-domain:acmeroofing.example
UPDATE connectors c
  JOIN projects p ON p.workspace_id = c.workspace_id AND p.domain = 'acmeproperty.example'
   SET c.config = JSON_SET(c.config, CONCAT('$.targets."', p.id, '"'), JSON_OBJECT('propertyId', '549924143', 'siteUrl', 'sc-domain:acmeproperty.example'))
 WHERE c.kind = 'google' AND c.config IS NOT NULL AND JSON_EXTRACT(c.config, '$.targets') IS NOT NULL;

UPDATE connectors c
  JOIN projects p ON p.workspace_id = c.workspace_id AND p.domain = 'acmeroofing.example'
   SET c.config = JSON_SET(c.config, CONCAT('$.targets."', p.id, '"'), JSON_OBJECT('propertyId', '549956933', 'siteUrl', 'sc-domain:acmeroofing.example'))
 WHERE c.kind = 'google' AND c.config IS NOT NULL AND JSON_EXTRACT(c.config, '$.targets') IS NOT NULL;
