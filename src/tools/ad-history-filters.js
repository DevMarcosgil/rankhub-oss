// Shared by the HTML history tab and the narrower report alias. Empty filters
// on the browser form mean all terms or locations within the selected project.
export function adHistoryError(filters) {
  const {keyword,location,from,to,before_id:before} = filters;
  if (keyword != null && (typeof keyword !== 'string' || keyword.length > 255 || /[\x00-\x1f]/.test(keyword)))
    return 'Use a search phrase of at most 255 characters.';
  for (const [key,value] of [['location',location],['before_id',before]]) {
    if (value == null || value === '') continue;
    if (!['number','string'].includes(typeof value) || !/^[1-9]\d{0,9}$/.test(String(value)) || Number(value) > 2147483647)
      return 'Use a positive integer for ' + key + '.';
  }
  for (const day of [from,to]) {
    if (day == null || day === '') continue;
    if (typeof day !== 'string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(day) ||
        !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0,10) !== day)
      return 'Use a valid calendar date in YYYY-MM-DD format.';
  }
  if (from && to && from > to) return 'The first date must be on or before the last date.';
  return null;
}
