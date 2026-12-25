/**
 * view-helpers.js
 * Sanitizes EJS template locals before rendering.
 */

import { stripProprietaryFields } from './client-payload-sanitizer.js';

export function safeViewLocals(locals = {}) {
  const { sanitized } = stripProprietaryFields(locals, {
    extraForbiddenKeys: ['env', 'process', 'db', 'pool', 'connection', 'jwtsecret', 'sessionsecret'],
  });
  return sanitized && typeof sanitized === 'object' ? sanitized : {};
}
