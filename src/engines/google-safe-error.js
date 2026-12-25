// Google error text never reaches a page. A failed Google call becomes one of four fixed short texts by HTTP status;
// the detail goes to the server log only (the same console.error pattern the sibling tools use).

export function googleFailureText(err) {
  const code = err?.statusCode;
  if (err?.code === 'needs_property' || err?.code === 'needs_site') return 'the GA4 property or Search Console site is not picked for this project';
  if (code === 401 || code === 403) return 'permission missing or the API is not enabled';
  if (code === 404) return 'property or site not found';
  if (code === 429) return 'Google quota reached; try again later';
  return 'Google did not answer; try again later';
}

export function logGoogleFailure(where, err) {
  console.error(`[${where}] Google request failed (status ${err?.statusCode ?? err?.code ?? 'none'}): ${err?.message ?? 'unknown error'}`);
}
