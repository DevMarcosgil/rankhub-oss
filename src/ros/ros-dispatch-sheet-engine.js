/**
 * RankHub ROS — Morning Crew Dispatch Sheet & "On My Way" Text Engine
 * Node 22 ESM | Zero external dependencies
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export function buildOnMyWayMessage({
  companyName = 'Your Contractor',
  customerName = '',
  etaMinutes = 20,
} = {}) {
  const first = sanitizeContractorCopy(customerName).split(/\s+/)[0] || 'there';
  const biz = sanitizeContractorCopy(companyName) || 'our team';
  const mins = Number.isFinite(Number(etaMinutes)) && Number(etaMinutes) > 0 ? Math.round(Number(etaMinutes)) : 20;
  return `Hi ${first}, this is ${biz}. We are headed your way and should be there in about ${mins} minutes.`;
}

export function buildMorningDispatchSheet({
  events = [],
  date = null,
  companyName = 'Your Contractor',
  projectId = null,
} = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))
    ? String(date)
    : new Date().toISOString().slice(0, 10);

  const stops = (Array.isArray(events) ? events : [])
    .filter((ev) => {
      if (safeProjectId && ev?.project_id !== undefined && Number(ev.project_id) !== safeProjectId) return false;
      return String(ev?.date || ev?.start_at || '').startsWith(targetDate);
    })
    .sort((a, b) => String(a.start_time || '08:00').localeCompare(String(b.start_time || '08:00')))
    .map((ev, idx) => {
      const address = sanitizeContractorCopy(ev.address || '');
      return {
        stop_number: idx + 1,
        event_id: ev.id ?? null,
        job_id: ev.job_id ?? null,
        time_label: sanitizeContractorCopy(`${ev.start_time || '08:00'} – ${ev.end_time || '12:00'}`),
        title: sanitizeContractorCopy(ev.title || 'Scheduled Stop'),
        customer_name: sanitizeContractorCopy(ev.customer_name || 'Customer'),
        phone: sanitizeContractorCopy(ev.phone || ''),
        address,
        maps_href: address ? `https://maps.google.com/?q=${encodeURIComponent(address)}` : null,
        on_my_way_sms: buildOnMyWayMessage({ companyName, customerName: ev.customer_name }),
      };
    });

  return {
    project_id: safeProjectId,
    date: targetDate,
    stop_count: stops.length,
    stops,
  };
}
