// Some states route licensing through a department rather than a standalone
// board. These are starting points, never a source of inferred due dates.
const propertyAuthorities={
  AL:['Alabama Real Estate Commission','arec.alabama.gov'],
  AK:['Alaska Real Estate Commission','www.commerce.alaska.gov/web/cbpl/'],
  AZ:['Arizona Department of Real Estate','azre.gov'],
  AR:['Arkansas Real Estate Commission','arec.arkansas.gov'],
  CA:['California Department of Real Estate','www.dre.ca.gov'],
  CO:['Colorado Division of Real Estate','dre.colorado.gov'],
  CT:['Connecticut Department of Consumer Protection','portal.ct.gov/dcp'],
  DE:['Delaware Real Estate Commission','dpr.delaware.gov/boards/realestate/'],
  DC:['DC Real Estate Commission','dlcp.dc.gov'],
  FL:['Florida Real Estate Commission','www2.myfloridalicense.com'],
  GA:['Georgia Real Estate Commission','grec.state.ga.us'],
  HI:['Hawaii Real Estate Branch','cca.hawaii.gov/reb/'],
  ID:['Idaho Real Estate Commission','dopl.idaho.gov/rec/'],
  IL:['Illinois Division of Real Estate','idfpr.illinois.gov'],
  IN:['Indiana Real Estate Commission','www.in.gov/pla/'],
  IA:['Iowa Real Estate Commission','dial.iowa.gov'],
  KS:['Kansas Real Estate Commission','krec.ks.gov'],
  KY:['Kentucky Real Estate Commission','krec.ky.gov'],
  LA:['Louisiana Real Estate Commission','lrec.gov'],
  ME:['Maine Real Estate Commission','www.maine.gov/pfr/professionallicensing/'],
  MD:['Maryland Real Estate Commission','www.labor.maryland.gov/license/mrec/'],
  MA:['Board of Registration of Real Estate Brokers and Salespersons','www.mass.gov/orgs/board-of-registration-of-real-estate-brokers-and-salespersons'],
  MI:['Michigan Department of Licensing and Regulatory Affairs','www.michigan.gov/lara'],
  MN:['Minnesota Department of Commerce','mn.gov/commerce/'],
  MS:['Mississippi Real Estate Commission','www.mrec.ms.gov'],
  MO:['Missouri Real Estate Commission','pr.mo.gov/realestate.asp'],
  MT:['Montana Board of Realty Regulation','boards.bsd.dli.mt.gov/realty-regulation/'],
  NE:['Nebraska Real Estate Commission','nrec.nebraska.gov'],
  NV:['Nevada Real Estate Division','red.nv.gov'],
  NH:['New Hampshire Real Estate Commission','www.oplc.nh.gov'],
  NJ:['New Jersey Real Estate Commission','www.nj.gov/dobi/division_rec/'],
  NM:['New Mexico Real Estate Commission','www.rld.nm.gov'],
  NY:['New York Department of State','dos.ny.gov/licensing-services'],
  NC:['North Carolina Real Estate Commission','www.ncrec.gov'],
  ND:['North Dakota Real Estate Commission','www.realestatend.org'],
  OH:['Ohio Division of Real Estate and Professional Licensing','com.ohio.gov'],
  OK:['Oklahoma Real Estate Commission','oklahoma.gov/orec.html'],
  OR:['Oregon Real Estate Agency','www.oregon.gov/rea/'],
  PA:['Pennsylvania State Real Estate Commission','www.pa.gov/agencies/dos'],
  RI:['Rhode Island Department of Business Regulation','dbr.ri.gov'],
  SC:['South Carolina Real Estate Commission','llr.sc.gov/re/'],
  SD:['South Dakota Real Estate Commission','dlr.sd.gov/realestate/'],
  TN:['Tennessee Real Estate Commission','www.tn.gov/commerce/regboards/trec.html'],
  TX:['Texas Real Estate Commission','www.trec.texas.gov'],
  UT:['Utah Division of Real Estate','realestate.utah.gov'],
  VT:['Vermont Office of Professional Regulation','sos.vermont.gov/opr/'],
  VA:['Virginia Real Estate Board','www.dpor.virginia.gov/Boards/Real-Estate'],
  WA:['Washington Department of Licensing','dol.wa.gov'],
  WV:['West Virginia Real Estate Commission','rec.wv.gov'],
  WI:['Wisconsin Real Estate Examining Board','dsps.wi.gov'],
  WY:['Wyoming Real Estate Commission','realestate.wyo.gov'],
};

export const realtyOffice=code=>{
  const [agency,url]=propertyAuthorities[code];
  return {agency,url:'https://'+url};
};

export const phases={
  start:'Form the business',operate:'Before taking work',hire:'First employee',
  team:'Growing team',expand:'New market or branch',sale:'Sale or succession',
};
export const industries={
  contractor:'General contracting',roofing:'Roofing',remodeling:'Remodeling and painting',hvac:'HVAC',
  electrical:'Electrical',plumbing:'Plumbing',landscape:'Landscaping',facilities:'Facilities maintenance',
  cleaning:'Commercial cleaning',realty:'Real estate brokerage',property:'Property management',
};
export const types={license:'License or permit',filing:'Filing or return',training:'Education or certification',
  insurance:'Insurance or bond',review:'Review or inspection'};
export const cycles={
  none:'One time',monthly:'Monthly',quarterly:'Quarterly',semiannual:'Every six months',
  annual:'Every year',biennial:'Every two years',triennial:'Every three years',
};
const months={none:0,monthly:1,quarterly:3,semiannual:6,annual:12,biennial:24,triennial:36};
export function nextDeadline(day,cadence,anchor) {
  if(!day||!Object.hasOwn(months,cadence)||!months[cadence]) return null;
  const [year,month,d]=day.split('-').map(Number);
  // Retain the original day through shorter months and leap years.
  const end=new Date(Date.UTC(year,month+months[cadence],0));
  if(end.getUTCFullYear()>9999) return null;
  end.setUTCDate(Math.min(anchor||d,end.getUTCDate()));
  return end.toISOString().slice(0,10);
}

const destination=(agency,url)=>({agency,url});
const local=destination('City or county office','https://www.usa.gov/local-governments');
const irs=destination('Internal Revenue Service','https://www.irs.gov/businesses/small-businesses-self-employed');
const safety=destination('Occupational Safety and Health Administration','https://www.osha.gov/');
const lead=destination('Environmental Protection Agency','https://www.epa.gov/lead/lead-renovation-repair-and-painting-program');
const refrigerants=destination('Environmental Protection Agency','https://www.epa.gov/section608');
const fairHousing=destination('HUD Office of Fair Housing and Equal Opportunity','https://www.hud.gov/fairhousing');
const pesticide=destination('Environmental Protection Agency','https://www.epa.gov/pesticide-worker-safety');
const profiles={
  contractor:['Scope and contract limits','Confirm residential and commercial license classes, monetary limits, qualifying parties and rules for subcontractor registration.',
    'Site safety and subcontractor checks','Check safety training, subcontractor credentials, worker classification and project-specific inspections.',safety],
  roofing:['Roofing classification','Confirm whether roofing, waterproofing and storm restoration require distinct credentials. Check local registration and consumer contract rules.',
    'Fall protection and training','Review applicable fall prevention, equipment training and recordkeeping before scheduling crews at height.',safety],
  remodeling:['Remodeling and home improvement','Check home improvement registration, contract disclosures, deposit limits and changes that require a licensed specialty contractor.',
    'Lead-safe renovation','Check federal and authorized state rules for paint disturbance in pre-1978 housing and child-occupied facilities. Verify firm and individual certification needs.',lead],
  hvac:['Mechanical trade credentials','Compare contractor, journeyperson, apprentice and master registrations for the exact scope. Confirm who may supervise and pull permits.',
    'Refrigerant technician certification','Check EPA Section 608 for each appliance type, refrigerant handling task and technician. Keep separate training and credential records.',refrigerants],
  electrical:['Electrical contractor and worker credentials','Confirm master, contractor and journeyperson classifications, supervision ratios, low-voltage exceptions and local electrical permits.',
    'Electrical safety training','Check applicable training, work practices and documentation for electrical hazards and energy control.',safety],
  plumbing:['Plumber and contractor qualifications','Ask who can contract, supervise apprentices and sign for work. Check gas piping, backflow testing and specialty credentials separately.',
    'Site and excavation safety','Confirm trenching, confined space and protective equipment training for the planned work.',safety],
  landscape:['Landscape trade scope','Check irrigation, tree work, nursery sales, pesticide applicator categories and commercial business registration with the relevant state agencies.',
    'Pesticide credentials','Confirm whether pesticide use requires a certified applicator or business credential, including renewals and recordkeeping.',pesticide],
  facilities:['Maintenance or regulated trade','Review the exact activities at each client location. Separate general maintenance from fire protection, elevators, electrical, HVAC and other specialist work.',
    'Client facility safety','Ask about site inductions, access restrictions, training and isolation procedures for each facility.',safety],
  cleaning:['Cleaning service and specialist work','Check local business registration, taxable services and any specialist remediation, biohazard or waste handling approvals.',
    'Cleaning product safety','Review hazard communication, safety data sheets, staff training and protective equipment for the products in use.',safety],
};

export function researchLinks(region,city) {
  if(region?.code!=='KY') return [];
  const links=[
    destination('Kentucky Secretary of State business search','https://sosbes.sos.ky.gov/BusSearchNProfile/search.aspx'),
    destination('Kentucky trade license lookup','https://dhbc.ky.gov/Search/HBC_List_Licensees.aspx'),
    destination('Kentucky state permits','https://dept-hbc-ky.smartgovcommunity.com/Public/Home'),
    destination('Kentucky Department of Revenue','https://revenue.ky.gov/'),
  ];
  if(/\b(louisville|jefferson)\b/i.test(city)){
    links.push(destination('Louisville Metro contractor licenses','https://louisvilleky.gov/government/construction-review/contractor-licenses'),
      destination('Louisville Metro permit search','https://louisvilleky.gov/government/construction-review/search-permits'));
  }else if(/\b(lexington|fayette)\b/i.test(city)){
    links.push(destination('Lexington contractor registration','https://www.lexingtonky.gov/working/bids-quotes-rfps/how-register-contractor'),
      destination('Lexington commercial construction','https://www.lexingtonky.gov/working/building-permits/commercial-construction'));
  }
  return links;
}

// All items begin as research. Neither names nor accounting years imply a legal
// requirement. The owner supplies evidence, effective dates and cadence.
export function planChecks(region,industry,phase,city) {
  const list=[];
  const property=['realty','property'].includes(industry);
  const trade=industries[industry];
  const ky=researchLinks(region,city);
  const regulator=property?region.realty:region;
  const registry=ky[0]||destination(region.name+' business registry',region.portal);
  const tax=ky[3]||destination(region.name+' revenue agency',region.portal);
  const employer=destination(region.name+' employer agencies',region.portal);
  const add=(key,type,level,title,notes,office,responsible='Owner')=>{
    list.push({key:phase+'-'+key,state:region.code,level,type,title,authority:level==='local'?city:office.agency,
      source:office.url,notes,status:'research',evidence:'',days:30,expires:null,cadence:'none',responsible});
  };
  if(phase==='start') {
    add('register','filing','state','Entity formation and business names','Confirm entity type, assumed name registration, registered agent and any publication duties. Record approval separately from application.',registry);
    add('reports','filing','state','Entity reports and good standing','Ask about annual, biennial or initial reports, fees, due-date calculations and extension rules. Track each confirmed filing separately.',registry);
    add('returns','filing','federal','Federal return and estimated payments','Ask an adviser which entity returns, estimated payments and information returns apply. Check the tax year and any separate payment deadlines.',irs,'Accountant');
    add('local','filing','local','Local business registration','Check local occupational licenses, gross receipts returns and home-office zoning with both the city and county.',local);
    add('tax','filing','state',trade+' tax accounts','Check sales and use tax on materials, taxable services, resale documentation and income or franchise returns. Confirm filing frequency with the agency.',tax,'Accountant');
  }
  if(phase==='operate'){
    if(property) {
      add('authority','license','state',trade+' licensing','Verify agent and broker license classes, sponsorship, firm registration, branch approval and the designated broker. Check any exemptions before accepting fees.',regulator,'Broker');
      add('trust','review','state',trade+' client funds','Ask about escrow accounts, trust reconciliations, required ledgers, record retention and notices to the regulator. Track each required review separately.',regulator,'Broker');
      add('training','training','state','Real estate continuing education','Confirm initial, post-license, core course and continuing education hours and separate completion and renewal deadlines.',regulator,'Broker');
      add('adverts','review','state',trade+' disclosures and advertising','Confirm representation agreements, agency and compensation disclosures, broker supervision and permitted advertising names. Check local listing-service agreements separately.',regulator,'Broker');
      add('fair','review','federal','Fair housing practices','Confirm applicable protected classes, accommodation procedures, advertising and record retention with federal, state and local authorities.',fairHousing);
      add('office','license','local',trade+' local operating rules',industry==='property'?'Check rental registrations, inspection schedules, security deposit rules and permissions for each property type.':'Confirm brokerage office use, sign ordinances and local occupational registrations.',local);
      if(industry==='property') add('manage','license','state','Management and leasing authority','Confirm which leasing, rent collection and management services require a brokerage or management license. Ask about owner-managed property exceptions.',regulator);
    }else{
      const [title,note,training,instructions,agency]=profiles[industry];
      add('authority','license','state',title,note,ky[1]||regulator);
      add('training','training','federal',training,instructions,agency,'Safety lead');
      add('register','license','local',trade+' local registration','Check registration, qualifying party, fees and local bond requirements for this exact scope before advertising or bidding.',ky[4]||local);
      add('inspection','review','local',trade+' permit and inspection sequence','Ask who may pull the permit, which inspections are required and what closes the permit. Add a record for each project.',ky[5]||local,'Project manager');
    }
    add('cover','insurance','state',trade+' coverage and bonds',property?'Verify errors and omissions coverage, any state group plan and proof required for the brokerage and each agent.':'Check general liability, vehicle coverage, required bonds, certificate holders and each policy renewal date.',regulator);
  }
  if(phase==='hire'){
    add('wages','filing','federal','Payroll deposits and payroll returns','Confirm deposit schedule, applicable employment tax returns and wage reporting. Track deposit and filing deadlines separately.',irs,'Payroll lead');
    add('employment','filing','state','Employer accounts and new hire reporting','Check withholding, unemployment insurance, wage reports, new-hire notification and required notices.',employer,'Payroll lead');
    add('insurance','insurance','state','Workers’ compensation coverage','Verify thresholds, exemptions, owner elections, subcontractor coverage and proof before the first shift.',employer);
    add('permissions','training','state',trade+' worker qualifications','Confirm required supervision, credential checks, exemptions and who may sign work. Keep personnel documents in an appropriate secure system.',regulator);
  }
  if(phase==='team'){
    add('headcount','review','state','Employment thresholds','Recheck obligations when employee counts or work locations change. Confirm leave, benefits, training and reporting responsibilities.',employer,'HR lead');
    add('safety','review','federal','Safety recordkeeping and posting','Confirm industry classification, headcount thresholds, record retention and posting or reporting dates.',safety,'Safety lead');
    add('qualifier','review','state',trade+' supervision and credential roster','Review required continuing education and renewals. Identify a backup qualifying party and verify notification duties if the primary person leaves.',regulator);
  }
  if(phase==='expand'){
    add('foreign','filing','state','Authority to operate in another state','Check foreign qualification, registered agent, business names, entity reports and withdrawal procedures in the destination state.',registry);
    add('branch','license','state',trade+' branch and reciprocity','Confirm branch registration, local manager, continuing education and licensing by reciprocity or examination. Do not rely on an out-of-state credential alone.',regulator);
    add('newtax','filing','state','New market tax and payroll exposure','Review sales, use, withholding and income tax obligations triggered by local workers, contracts or sales.',tax,'Accountant');
    add('local','license','local',trade+' new branch registration','Confirm zoning, occupancy, permits, signage, licensing and local business taxes at the destination.',property?local:(ky[4]||local));
  }
  if(phase==='sale'){
    add('transfer','review','state',trade+' transfer or reapplication','Confirm whether a sale, asset transfer or change of control triggers consent, reapplication, new bonds or a replacement qualifying party.',regulator);
    add('close','filing','state','Sale notices and entity updates','Check change of registered agent, ownership notices, dissolution or withdrawal requirements and any post-closing reports.',registry,'Owner and counsel');
    add('returns','filing','state','Tax clearance and remaining returns','Confirm any tax clearance, final sales and payroll reports, account closures and successor liability reviews with counsel and the tax agency.',tax,'Accountant');
    add('federal','filing','federal','Federal closing returns and records','Confirm final returns, payroll reporting, sale allocation and record retention with a tax professional.',irs,'Accountant');
    if(property) add('escrow','review','state','Escrow and client handoff','Review client consents, trust balances, file custody and supervisory changes with the regulator and counsel before transition.',regulator,'Broker');
  }
  return list;
}
