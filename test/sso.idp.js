// test/sso.idp.js — a stand-in OpenID Connect identity provider for the sign-in tests (test/sso.test.js, test/sso.browser.test.js).
// Discovery, keys, authorize (sends the person straight back with a code), token (checks the client secret, redirect URI and PKCE) and RS256 ID
// tokens. It runs on 127.0.0.1 only; every name, key and secret is a fixture.
import http from 'node:http';
import crypto from 'node:crypto';

export const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
export const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
export const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
export const idp = { server: null, base: '', codes: new Map(), secret: 'idp-secret-fixture', clientId: 'client-fixture', tokenCalls: 0, discoveryCalls: 0, claims: {}, signWith: pair.privateKey, kid: 'k1', alg: 'RS256', issuerOverride: null, nonceOverride: null };
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
function mintIdToken(extra, nonce) {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: idp.base, aud: idp.clientId, sub: 'sub-1', iat: now, exp: now + 300, nonce, ...idp.claims, ...extra };
  for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k];
  const head = b64({ alg: idp.alg, typ: 'JWT', kid: idp.kid });
  const body = b64(claims);
  const sig = idp.alg === 'RS256' ? crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), idp.signWith).toString('base64url') : 'AAAA';
  return `${head}.${body}.${sig}`;
}
export function startIdp() {
  return new Promise((resolve) => {
    idp.server = http.createServer((req, res) => {
      const u = new URL(req.url, idp.base);
      const json = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/.well-known/openid-configuration') { idp.discoveryCalls += 1; if (idp.hugeDoc) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ pad: 'x'.repeat(300000) })); } return json({ issuer: idp.issuerOverride || idp.base, authorization_endpoint: `${idp.base}/authorize`, token_endpoint: `${idp.base}/token`, jwks_uri: `${idp.base}/jwks`, ...(idp.docOverride || {}) }); }
      if (u.pathname === '/jwks') return json({ keys: [jwk] });
      if (u.pathname === '/authorize') { // a person who signs in at the provider: back to the app with a one-time code
        const code = crypto.randomBytes(8).toString('hex');
        idp.codes.set(code, { nonce: u.searchParams.get('nonce'), challenge: u.searchParams.get('code_challenge'), method: u.searchParams.get('code_challenge_method'), clientId: u.searchParams.get('client_id'), redirect: u.searchParams.get('redirect_uri') });
        res.writeHead(302, { location: `${u.searchParams.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(u.searchParams.get('state'))}` }); return res.end();
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        let body = ''; req.on('data', (d) => { body += d; });
        req.on('end', () => {
          idp.tokenCalls += 1;
          const f = new URLSearchParams(body); const c = idp.codes.get(f.get('code'));
          if (!c || f.get('client_secret') !== idp.secret || f.get('client_id') !== idp.clientId || f.get('redirect_uri') !== c.redirect) return json({ error: 'invalid_grant' }, 400);
          const challenge = crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url');
          if (c.method !== 'S256' || challenge !== c.challenge) return json({ error: 'invalid_grant', error_description: 'pkce' }, 400);
          idp.codes.delete(f.get('code'));
          return json({ access_token: 'x', token_type: 'Bearer', id_token: mintIdToken({}, idp.nonceOverride ?? c.nonce) });
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    idp.server.listen(0, '127.0.0.1', () => { idp.base = `http://127.0.0.1:${idp.server.address().port}`; resolve(); });
  });
}

export const stopIdp = () => new Promise((r) => idp.server.close(r));
