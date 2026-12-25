import {disclosedCosts} from './listings-costs.js';
import {vacant} from './leasing-desk.js';

// Apply the same exclusion to approvals and existing offers. The shared SQL
// predicate also covers CSV, directory, inquiry and partner inventory reads.
const privateText=String.raw`[a-f0-9]{32}|/share/|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]`;
const privatePattern=new RegExp(privateText,'i');
export const unsafeRentalText=value=>privatePattern.test(value);
// Preserve the pattern's control escapes across MySQL and MariaDB string parsing,
// and match the schema's utf8mb4_unicode_ci collation so REGEXP never 500s on MariaDB 10.11+.
const sqlPattern=`CONVERT(0x${Buffer.from(privateText).toString('hex')} USING utf8mb4) COLLATE utf8mb4_unicode_ci`;
export const linkJoin=`FROM pm_listing_feeds f JOIN pm_units u ON f.unit_id=u.id AND f.property_id=u.property_id
  AND f.workspace_id=u.workspace_id AND f.project_id=u.project_id
  JOIN pm_properties p ON p.id=u.property_id AND p.workspace_id=u.workspace_id AND p.project_id=u.project_id
  JOIN projects pr ON pr.id=p.project_id AND pr.workspace_id=p.workspace_id
  JOIN workspaces w ON w.id=p.workspace_id AND w.delete_requested_at IS NULL
  JOIN workspace_members m ON m.workspace_id=f.workspace_id AND m.user_id=f.approved_by AND m.role='owner'
  JOIN users usr ON usr.workspace_id=m.workspace_id AND usr.id=m.user_id AND usr.role='owner' AND usr.deactivated_at IS NULL`;
export const available=`f.active_slot=0 AND f.expires_at>UTC_TIMESTAMP(3) AND u.revision=f.unit_revision
  AND LOWER(CONCAT_WS(' ',f.headline,f.description,f.approved_city)) NOT REGEXP ${sqlPattern}
  AND (f.approved_city='' OR (BINARY TRIM(p.city)=BINARY f.approved_city AND BINARY UPPER(TRIM(p.state))=BINARY f.approved_state))
  AND u.market_rent_cents=f.approved_rent AND `+vacant;
const states=new Set('AK AL AR AS AZ CA CO CT DC DE FL GA GU HI IA ID IL IN KS KY LA MA MD ME MI MN MO MP MS MT NC ND NE NH NJ NM NV NY OH OK OR PA PR RI SC SD TN TX UT VA VI VT WA WI WV WY'.split(' '));
export function broadArea(row){
  const city=row.city?.trim(),state=row.state?.trim().toUpperCase();
  if(!city||city.length>80||unsafeRentalText(city)||!states.has(state)||!/^\p{L}[\p{L}\p{M} .’'-]+$/u.test(city)) return null;
  return {city,state};
}
export const publicData=row=>({headline:row.headline,description:row.description,rent_cents:Number(row.approved_rent),
  currency:'USD',period:'month',bedrooms:row.beds==null?null:Number(row.beds),expires_at:new Date(row.expires_at).toISOString(),
  ...(row.approved_city?{city:row.approved_city,state:row.approved_state}:{}),...disclosedCosts(row)});
