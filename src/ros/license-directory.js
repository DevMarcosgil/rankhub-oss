import { realtyOffice } from './license-research.js';
// Official agency starting points and state-specific IRS links for registration,
// employer and tax agencies. Verify the trade and location with the issuing office.
// The directory makes no determination about applicability or licensing status.
const directory = [
  ['AL', 'Alabama', 'Licensing Board for General Contractors', 'https://genconbd.alabama.gov'],
  ['AK', 'Alaska', 'Corporations, Business and Professional Licensing', 'https://www.commerce.alaska.gov/web/cbpl/'],
  ['AZ', 'Arizona', 'Registrar of Contractors', 'https://roc.az.gov'],
  ['AR', 'Arkansas', 'Contractors Licensing Board', 'https://labor.arkansas.gov/licensing/arkansas-contractors-licensing-board/'],
  ['CA', 'California', 'Contractors State License Board', 'https://www.cslb.ca.gov'],
  ['CO', 'Colorado', 'Division of Professions and Occupations', 'https://dpo.colorado.gov'],
  ['CT', 'Connecticut', 'Department of Consumer Protection', 'https://portal.ct.gov/dcp'],
  ['DE', 'Delaware', 'Division of Professional Regulation', 'https://dpr.delaware.gov'],
  ['DC', 'District of Columbia', 'Department of Licensing and Consumer Protection', 'https://dlcp.dc.gov'],
  ['FL', 'Florida', 'Department of Business and Professional Regulation', 'https://www2.myfloridalicense.com'],
  ['GA', 'Georgia', 'Professional Licensing Boards Division', 'https://sos.ga.gov/licensing-division-georgia-secretary-states-office'],
  ['HI', 'Hawaii', 'Professional and Vocational Licensing', 'https://cca.hawaii.gov/pvl/'],
  ['ID', 'Idaho', 'Division of Occupational and Professional Licenses', 'https://dopl.idaho.gov'],
  ['IL', 'Illinois', 'Department of Financial and Professional Regulation', 'https://idfpr.illinois.gov'],
  ['IN', 'Indiana', 'Professional Licensing Agency', 'https://www.in.gov/pla/'],
  ['IA', 'Iowa', 'Department of Inspections, Appeals and Licensing', 'https://dial.iowa.gov'],
  ['KS', 'Kansas', 'Business One Stop', 'https://ksbiz.kansas.gov'],
  ['KY', 'Kentucky', 'Department of Housing, Buildings and Construction', 'https://dhbc.ky.gov'],
  ['LA', 'Louisiana', 'State Licensing Board for Contractors', 'https://lslbc.gov'],
  ['ME', 'Maine', 'Office of Professional and Occupational Regulation', 'https://www.maine.gov/pfr/professionallicensing/'],
  ['MD', 'Maryland', 'Division of Occupational and Professional Licensing', 'https://www.labor.maryland.gov/license/'],
  ['MA', 'Massachusetts', 'Division of Occupational Licensure', 'https://www.mass.gov/orgs/division-of-occupational-licensure'],
  ['MI', 'Michigan', 'Licensing and Regulatory Affairs', 'https://www.michigan.gov/lara'],
  ['MN', 'Minnesota', 'Department of Labor and Industry', 'https://www.dli.mn.gov'],
  ['MS', 'Mississippi', 'State Board of Contractors', 'https://www.msboc.us'],
  ['MO', 'Missouri', 'Division of Professional Registration', 'https://pr.mo.gov'],
  ['MT', 'Montana', 'Department of Labor and Industry', 'https://dli.mt.gov'],
  ['NE', 'Nebraska', 'Department of Labor', 'https://dol.nebraska.gov'],
  ['NV', 'Nevada', 'State Contractors Board', 'https://www.nvcontractorsboard.com'],
  ['NH', 'New Hampshire', 'Office of Professional Licensure and Certification', 'https://www.oplc.nh.gov'],
  ['NJ', 'New Jersey', 'Division of Consumer Affairs', 'https://www.njconsumeraffairs.gov'],
  ['NM', 'New Mexico', 'Regulation and Licensing Department', 'https://www.rld.nm.gov'],
  ['NY', 'New York', 'Department of State licensing services', 'https://dos.ny.gov/licensing-services'],
  ['NC', 'North Carolina', 'Board of General Contractors', 'https://www.nclbgc.org'],
  ['ND', 'North Dakota', 'Secretary of State', 'https://www.sos.nd.gov'],
  ['OH', 'Ohio', 'Ohio eLicense', 'https://elicense.ohio.gov'],
  ['OK', 'Oklahoma', 'Construction Industries Board', 'https://oklahoma.gov/cib.html'],
  ['OR', 'Oregon', 'Construction Contractors Board', 'https://www.oregon.gov/ccb/'],
  ['PA', 'Pennsylvania', 'Department of State', 'https://www.pa.gov/agencies/dos'],
  ['RI', 'Rhode Island', 'Contractors’ Registration and Licensing Board', 'https://crb.ri.gov'],
  ['SC', 'South Carolina', 'Department of Labor, Licensing and Regulation', 'https://llr.sc.gov'],
  ['SD', 'South Dakota', 'Department of Labor and Regulation', 'https://dlr.sd.gov'],
  ['TN', 'Tennessee', 'Tennessee license verification', 'https://verify.tn.gov'],
  ['TX', 'Texas', 'Department of Licensing and Regulation', 'https://www.tdlr.texas.gov'],
  ['UT', 'Utah', 'Division of Professional Licensing', 'https://commerce.utah.gov/dopl/'],
  ['VT', 'Vermont', 'Office of Professional Regulation', 'https://sos.vermont.gov/opr/'],
  ['VA', 'Virginia', 'Department of Professional and Occupational Regulation', 'https://www.dpor.virginia.gov'],
  ['WA', 'Washington', 'Labor and Industries contractor registration', 'https://www.lni.wa.gov/licensing-permits/contractors/register-as-a-contractor/'],
  ['WV', 'West Virginia', 'Division of Labor', 'https://labor.wv.gov'],
  ['WI', 'Wisconsin', 'Department of Safety and Professional Services', 'https://dsps.wi.gov'],
  ['WY', 'Wyoming', 'Department of Fire Prevention and Electrical Safety', 'https://wsfm.wyo.gov'],
];

export const states = directory.map(([code, name, agency, url]) => ({
  code, name, agency, url, realty: realtyOffice(code),
  portal: 'https://www.irs.gov/businesses/small-businesses-self-employed/' + name.toLowerCase().replaceAll(' ', '-'),
}));

export const references = [
  { label: 'Federal permits by activity', url: 'https://www.sba.gov/counseling/launch-your-business/#licenses-permits' },
  { label: 'Find a city or county office', url: 'https://www.usa.gov/local-governments' },
  { label: 'EPA renovation and lead rules', url: 'https://www.epa.gov/lead/lead-renovation-repair-and-painting-program' },
];

export const statuses = {
  research: 'Check requirements',
  applying: 'Preparing application',
  pending: 'Awaiting decision',
  active: 'On file',
  exempt: 'Does not apply',
  scheduled: 'Deadline confirmed',
  closed: 'Completion recorded',
};
export const levels = { federal: 'Federal', state: 'State or district', local: 'City or county' };

export function starterChecks(region, trade, city) {
  const state = region.code;
  const checks = [
    ['entity', 'state', 'Business registration and renewals', region.name + ' business registry',
      'Check entity registration, assumed names and recurring filings. If based elsewhere, ask whether you need authority to operate here.'],
    ['trade', 'state', trade + ' licensing', region.agency,
      'Confirm the exact trade, scope, project value and residential or commercial classification. Ask about exams, experience and who can qualify the company.'],
    ['tax', 'state', 'Tax accounts and resale permits', region.name + ' tax agency',
      'Confirm which accounts, sales or use taxes and exemptions apply to your services and materials. Keep tax IDs in secure storage.'],
    ['insurance', 'state', trade + ' insurance and bonds', region.agency,
      'Check the issuing office and customer contract for liability insurance, bonding and certificate requirements. Track each renewal separately.'],
    ['local', 'local', trade + ' local registration', city,
      'Check both city and county rules. Ask about local business licenses, occupational taxes, zoning and registration before bidding.'],
    ['permit', 'local', trade + ' job permits', city,
      'Ask the building department about work permits, inspection milestones and who may pull permits. Add a separate record per job as needed.'],
    ['federal', 'federal', trade + ' federal permits and certifications', 'Federal agency for your activity',
      'Check the SBA activity list and agency rules. For renovation, check EPA lead-safe certification and any authorized state program.'],
    ['hiring', 'state', 'Before the first hire', region.name + ' labor and employer agencies',
      'Confirm employer registration, unemployment insurance, workers’ compensation, payroll withholding and new-hire reporting.'],
  ];
  return checks.map(([key, level, title, authority, notes]) => ({
    key, state, level, title, authority, notes, status: 'research', evidence: '', days: 30, expires: null,
  }));
}
