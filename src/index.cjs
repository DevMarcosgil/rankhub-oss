// Hostinger entry point. LiteSpeed's lsnode.js `require()`s the entry file, and a CommonJS
// require cannot load an ESM graph that uses top-level await (ERR_REQUIRE_ASYNC_MODULE).
// This shim is plain CommonJS and hands off to the ESM server with a dynamic import.
// Local dev and tests keep using `node src/server.js` directly.
import('./server.js').catch((err) => {
  console.error(JSON.stringify({ level: 'fatal', msg: 'server failed to start', err: String(err && err.stack || err) }));
  process.exit(1);
});
