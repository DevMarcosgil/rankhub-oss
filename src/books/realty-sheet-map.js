// Realty Books tab contract derived from the static workbook schema in JARVIS.
// Formula tabs and formula columns are intentionally excluded from every write plan.
// Keys are short because migration 114's link table uses short tab keys.
export const REALTY_FORMULA_TABS = Object.freeze([
  'Dashboard', 'P&L', 'Cash Flow Forecast', 'Net Sheet Calculator', 'Calc_Data',
]);

export const REALTY_TABS = Object.freeze({
  master: { title: 'Master List', direction: 'both', key: ['Deal ID'], anchor: ['Deal ID', 'Client Name'], types: {
    date_received: 'date', date_closed: 'date', contract_price: 'money', list_price: 'money', commission_percent: 'number', commission: 'money',
    square_feet: 'number', consult_date: 'date', agreement_date: 'date', under_contract_date: 'date', inspection_date: 'date', appraisal_date: 'date', closing_date: 'date',
  }, fields: {
    brokerage: 'Brokerage', status: 'Status', date_received: 'Date Received', date_closed: 'Date Closed', deal_id: 'Deal ID',
    client_name: 'Client Name', phone: 'Phone', email: 'Email', address: 'Property Address', side: 'Side',
    lead_source: 'Lead Source', agent: 'Agent', square_feet: 'Sq Ft', description: 'Deal Description',
    contract_price: 'Contract Price', list_price: 'List Price', commission_percent: 'Commission %', commission: 'Commission $',
    property_type: 'Property Type', consult_date: 'Consult Date', agreement_date: 'Agreement Date',
    under_contract_date: 'Under Contract Date', inspection_date: 'Inspection Date', appraisal_date: 'Appraisal Date',
    closing_date: 'Closing Date', mls_number: 'MLS #', coop_agent: 'Co-op Agent', lender_title: 'Lender / Title',
  }, formulas: [] },
  ar: { title: 'Commissions Receivable', direction: 'push_existing', key: ['Deal ID'], anchor: ['Deal ID', 'Balance Due'], types: {
    closing_date: 'date', commission_due: 'money', contract_price: 'money', gross_commission: 'money', brokerage_split: 'money', referral_fee: 'money', received: 'money',
  }, fields: {
    brokerage: 'Brokerage', status: 'Status', deal_id: 'Deal ID', side: 'Side', client: 'Client', closing_date: 'Closing Date',
    commission_due: 'Commission Due', contract_price: 'Contract Price', gross_commission: 'Gross Commission',
    brokerage_split: 'Brokerage Split', referral_fee: 'Referral Fee', received: 'Received',
  }, formulas: ['Net Commission', 'Balance Due', 'Days Past Due'] },
  ap: { title: 'Accounts Payable', direction: 'both', key: ['Invoice or Check #', 'Deal ID', 'Vendor'], keyRequired: ['Vendor'], anchor: ['Deal ID', 'Vendor'], types: {
    invoice_date: 'date', due_date: 'date', amount: 'money',
  }, fields: {
    invoice_no: 'Invoice or Check #', deal_id: 'Deal ID', vendor: 'Vendor', invoice_date: 'Invoice Date', due_date: 'Due Date',
    category: 'Category', amount: 'Amount Owed', status: 'Status', notes: 'Notes',
  }, formulas: [] },
  bank: { title: 'Master Transaction Bank', direction: 'both', key: ['Date', 'Payee/Payer', 'Money IN', 'Money OUT', 'Deal ID / OVERHEAD'], keyRequired: ['Date', 'Payee/Payer'], anchor: ['Date', 'Payee/Payer'], types: {
    date: 'date', money_in: 'money', money_out: 'money', cleared: 'bool',
  }, fields: {
    date: 'Date', money_in: 'Money IN', money_out: 'Money OUT', payee_payer: 'Payee/Payer', coa_category: 'COA Category',
    deal_id: 'Deal ID / OVERHEAD', notes: 'Notes', cleared: 'Cleared?',
  }, formulas: [] },
  costing: { title: 'Deal Costing', direction: 'both', key: ['Deal ID'], anchor: ['Deal ID', 'Actual Revenue'], types: {
    date: 'date', actual_revenue: 'money', marketing_spend: 'money', photography_staging: 'money', referral_fees: 'money', brokerage_split: 'money', other_costs: 'money', agent_split: 'money', company_overhead: 'money',
  }, fields: {
    deal_id: 'Deal ID', date: 'Date', actual_revenue: 'Actual Revenue', marketing_spend: 'Marketing Spend',
    photography_staging: 'Photography / Staging', referral_fees: 'Referral Fees', brokerage_split: 'Brokerage Split',
    other_costs: 'Other Costs', cost_notes: 'Cost Notes', agent_split: 'Agent Split', company_overhead: 'Company Overhead',
  }, formulas: ['Net Profit $', 'Net Margin %'] },
  coa: { title: 'Chart of Accounts', direction: 'push', key: ['Account Name'], anchor: ['Account Type', 'Account Name'], types: {}, fields: {
    account_type: 'Account Type', account_name: 'Account Name', type_lookup: 'Type (lookup)', description: 'Description',
  }, formulas: [] },
  assets: { title: 'Fixed Asset & Equipment Log', direction: 'both', key: ['Item Description'], anchor: ['Item Description', 'Purchase Price'], types: {
    purchase_date: 'date', purchase_price: 'money', useful_life_years: 'number',
  }, fields: {
    description: 'Item Description', category: 'Category', purchase_date: 'Purchase Date', purchase_price: 'Purchase Price',
    useful_life_years: 'Estimated Life (Years)', status: 'Status',
  }, formulas: [] },
  splits: { title: 'Agent Splits & Referral Payouts', direction: 'both', key: ['Agent / Partner', 'Deal ID'], anchor: ['Agent / Partner', 'Deal ID'], types: {
    gross_commission: 'money', split_percent: 'number',
  }, fields: {
    agent_partner: 'Agent / Partner', deal_id: 'Deal ID', gross_commission: 'Gross Commission', split_percent: 'Split %',
    paid_status: 'Paid Status',
  }, formulas: ['Amount Owed'] },
  vendors: { title: 'Vendor & Partner Tracker', direction: 'both', key: ['Name'], anchor: ['Name', 'Service'], types: {
    w9_on_file: 'bool', insurance_on_file: 'bool', expiration_date: 'date',
  }, fields: {
    name: 'Name', service: 'Service', phone_email: 'Phone Number and Email', w9_on_file: 'W-9 on File',
    insurance_on_file: 'License / Insurance on File', expiration_date: 'Expiration Date', status: 'Status', notes: 'Notes',
  }, formulas: ['Total Paid YTD'] },
  bank_import: { title: 'Bank Import', direction: 'pull', key: ['Date', 'Description', 'Amount', 'Deal ID / OVERHEAD'], keyRequired: ['Date', 'Description', 'Amount'], anchor: ['Date', 'Description'], types: {
    date: 'date', amount: 'money', moved_to_bank: 'bool',
  }, fields: {
    date: 'Date', description: 'Description', amount: 'Amount', deal_id: 'Deal ID / OVERHEAD', coa_category: 'COA Category',
    moved_to_bank: 'Moved to Bank?',
  }, formulas: [] },
  marketing: { title: 'Marketing ROI', direction: 'both', key: ['Campaign Name'], anchor: ['Campaign Name', 'Spend'], types: {
    spend: 'money', leads_generated: 'number', deals_won: 'number', commission_generated: 'money',
  }, fields: {
    campaign_name: 'Campaign Name', spend: 'Spend', leads_generated: 'Leads Generated', deals_won: 'Deals Won',
    commission_generated: 'Commission Generated',
  }, formulas: ['CAC', 'ROI'] },
  inventory: { title: 'Signs & Lockbox Inventory', direction: 'both', key: ['Item Name'], anchor: ['Item Name', 'Quantity on Hand'], types: {
    quantity_on_hand: 'number', quantity_out: 'number', estimated_value: 'money',
  }, fields: {
    item_name: 'Item Name', category: 'Category', quantity_on_hand: 'Quantity on Hand', quantity_out: 'Quantity Out (on listings)',
    unit: 'Unit', estimated_value: 'Est Value', where_text: 'Where (Deal ID / address)',
  }, formulas: [] },
  mileage: { title: 'Vehicle & Mileage Log', direction: 'both', key: ['Vehicle ID', 'Date', 'Odometer'], keyRequired: ['Vehicle ID', 'Date'], anchor: ['Vehicle ID', 'Date'], types: {
    date: 'date', odometer: 'number', miles: 'number', cost: 'money', next_service_due: 'date',
  }, fields: {
    vehicle_id: 'Vehicle ID', date: 'Date', odometer: 'Odometer', purpose: 'Purpose / Deal ID', miles: 'Miles',
    service_type: 'Service Type', cost: 'Cost', next_service_due: 'Next Service Due',
  }, formulas: [] },
  lists: { title: 'Lists', direction: 'both', rowShape: 'columns', key: [], anchor: ['Lead Source', 'Agent'], types: {}, fields: {
    lead_source: 'Lead Source', agent: 'Agent', side: 'Side', property_type: 'Property Type', status: 'Status',
  }, formulas: [] },
  clients: { title: 'Clients', direction: 'both', key: ['Client ID'], anchor: ['Client ID', 'Client Name'], types: {
    deal_count: 'number', lifetime_commission: 'money',
  }, fields: {
    client_id: 'Client ID', name: 'Client Name', phone: 'Phone', email: 'Email', addresses: 'Addresses', role: 'Role',
    first_deal: 'First Deal', last_deal: 'Last Deal', deal_count: 'Deals', lifetime_commission: 'Lifetime Commission $', notes: 'Notes',
  }, formulas: [] },
  deal_log: { title: 'Deal Log', direction: 'both', key: ['Log ID'], anchor: ['Deal ID', 'Event'], types: {
    when: 'date', photos: 'number',
  }, fields: {
    log_id: 'Log ID', when: 'When', deal_id: 'Deal ID', event: 'Event', what: 'What was said', photo_stage: 'Photo stage',
    photos: 'Photos', drive_links: 'Drive links', next_action: 'Next action',
  }, formulas: [] },
});

export const realtyTabKeys = Object.freeze(Object.keys(REALTY_TABS));
