// W5.1: the safe formula parser lives in public/crm-form-expr.js so the server (authoritative score) and the public page (display) run
// the very same code. Re-exported here so server modules import it from src/crm like the rest of the form logic.
export * from '../../public/crm-form-expr.js';
