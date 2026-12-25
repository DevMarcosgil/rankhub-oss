// src/pm/tour-schedule.js — the time sheet of a multi-stop buyer tour (realty lane 248). Pure: no database, no clock, no
// routing service. Drive minutes are typed by the agent per stop (the minutes to reach that stop from the one before, from
// the start point for stop 1); nothing here calls a geocoder or a routing API. Times are minutes since midnight on the
// wall clock where the tour happens, so a tour that crosses noon reads 11:40 AM then 12:15 PM then 1:05 PM.
export const MAX_STOPS = 12;
export const SHOWING_MIN = 5;
export const SHOWING_MAX = 240;
export const DRIVE_MAX = 240;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseHHMM(v) {
  const m = HHMM.exec(String(v ?? '').trim());
  if (!m) throw new RangeError('Start time must be HH:MM on a 24-hour clock, like 09:30 or 13:15');
  return Number(m[1]) * 60 + Number(m[2]);
}
export const hhmm = (mins) => `${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
// 0 = 12:00 AM, 720 = 12:00 PM, 780 = 1:00 PM. A time past midnight wraps (the caller refuses such a tour).
export function clock12(mins) {
  const h24 = Math.floor(mins / 60) % 24; const mm = mins % 60;
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h}:${String(mm).padStart(2, '0')} ${h24 < 12 ? 'AM' : 'PM'}`;
}

// stops: [{ showing_minutes, drive_minutes, ... }] in tour order. Every other field of a stop is carried through.
// Returns rows with arrive/depart (labels and minutes), the end of the tour, and the totals.
export function buildSchedule({ start_time, stops }) {
  const start = parseHHMM(start_time);
  let clock = start; let drive = 0; let showing = 0;
  const rows = (stops || []).map((s, i) => {
    const d = Number(s.drive_minutes ?? 0); const sh = Number(s.showing_minutes);
    if (!Number.isInteger(d) || d < 0 || d > DRIVE_MAX) throw new RangeError(`Drive minutes for stop ${i + 1} must be a whole number from 0 to ${DRIVE_MAX}`);
    if (!Number.isInteger(sh) || sh < SHOWING_MIN || sh > SHOWING_MAX) throw new RangeError(`Showing minutes for stop ${i + 1} must be a whole number from ${SHOWING_MIN} to ${SHOWING_MAX}`);
    const arrive = clock + d; const depart = arrive + sh;
    clock = depart; drive += d; showing += sh;
    return { ...s, position: i + 1, drive_minutes: d, showing_minutes: sh, arrive_min: arrive, depart_min: depart, arrive: clock12(arrive), depart: clock12(depart) };
  });
  return {
    start_min: start, start: clock12(start), rows, end_min: clock, end: clock12(clock),
    total_drive_minutes: drive, total_showing_minutes: showing, total_minutes: clock - start, past_midnight: clock >= 24 * 60,
  };
}
