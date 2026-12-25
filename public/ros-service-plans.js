// US-dollar entry is converted as digits. Extra decimals never silently round.
export function priceToCents(value) {
  const raw = value.trim();
  if (!raw) return null;
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(raw)) throw new RangeError('price');
  const [whole, fraction = ''] = raw.replaceAll(',', '').split('.');
  const cents = Number(whole + fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0) throw new RangeError('price');
  return cents;
}

// Keep the same request ID if the network drops after the server has saved a row.
export function createSubmission(action, key, request = fetch) {
  let previous;
  let requestId;
  return async (payload, token) => {
    if (!token) throw Object.assign(new Error('session'), { status: 403 });
    const signature = JSON.stringify(payload);
    if (previous !== signature) {
      requestId = crypto.randomUUID();
      previous = signature;
    }
    const response = await request(action, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token, Accept: 'application/json' },
      body: JSON.stringify({ ...payload, request_id: requestId }),
    });
    if (!response.ok) throw Object.assign(new Error('save'), { status: response.status });
    const data = await response.json();
    const id = Number(data?.[key]?.id);
    if (data?.ok !== true || !Number.isSafeInteger(id) || id <= 0) throw new Error('missing record');
    return id;
  };
}

function bindServiceForms(root) {
  const t = (en, es) => root.lang === 'es' ? es : en;
  const saved = document.getElementById(location.hash.slice(1));
  if (saved && saved.matches('.service-record')) {
    saved.open = true;
    saved.querySelector('summary').focus();
  }
  for (const form of root.querySelectorAll('[data-service-form]')) {
    const key = form.dataset.serviceForm;
    const send = createSubmission(form.action, key);
    const fields = form.querySelector('fieldset');
    const status = form.querySelector('[role="status"]');
    const price = form.elements.namedItem('price');
    price?.addEventListener('input', () => price.setCustomValidity(''));
    form.querySelector('button[type="submit"]').disabled = false;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (fields.disabled) return;
      const payload = Object.fromEntries(new FormData(form));
      delete payload._csrf;
      for (const name of ['project', 'job_id', 'customer_id', 'interval_months']) {
        if (name in payload) payload[name] = Number(payload[name]);
      }
      if (price) {
        try {
          const cents = priceToCents(price.value);
          if (price.required && cents === null) throw new RangeError('price');
          payload[key === 'plan' ? 'price_cents' : 'amount_cents'] = cents;
          delete payload.price;
        } catch {
          price.setCustomValidity(t('Enter a positive amount, like 125.50.', 'Ingresa un monto positivo, como 125.50.'));
          price.reportValidity();
          return;
        }
      }
      fields.disabled = true;
      status.textContent = t('Saving…', 'Guardando…');
      status.classList.remove('is-error');
      try {
        const id = await send(payload, document.querySelector('meta[name="csrf-token"]')?.content);
        status.textContent = t('Saved.', 'Guardado.');
        history.replaceState(null, '', '#' + key + '-' + id);
        location.reload();
      } catch (error) {
        fields.disabled = false;
        status.classList.add('is-error');
        const messages = {
          400: t('Check the details and try again.', 'Revisa los datos e inténtalo de nuevo.'),
          401: t('Sign in again to save.', 'Vuelve a iniciar sesión para guardar.'),
          403: t('Check your access and reload this page.', 'Verifica tus permisos y recarga esta página.'),
          404: t('This record is unavailable. Check the selected business.', 'El registro no está disponible. Revisa la empresa seleccionada.'),
          409: t('The record changed. Reload and review before saving.', 'El registro cambió. Recarga la página y revísalo antes de guardar.'),
        };
        status.textContent = messages[error.status] || t('Could not confirm the save. Check your connection and retry here.', 'No se pudo confirmar el registro. Revisa tu conexión e inténtalo aquí de nuevo.');
        status.focus();
      }
    });
  }
}

if (typeof document !== 'undefined') {
  const root = document.querySelector('.ros-service');
  if (root) bindServiceForms(root);
}
