for (const picker of document.querySelectorAll('[data-logo-file]')) {
  const data = picker.form.elements.namedItem('logo_data');
  const button = picker.form.querySelector('button[type="submit"]');
  picker.addEventListener('change', () => {
    const file = picker.files[0];
    data.value = '';
    picker.setCustomValidity('');
    if (!file) return;
    if (file.size > 200 * 1024) {
      picker.setCustomValidity('Choose a logo of 200 KB or less.');
      picker.reportValidity();
      return;
    }
    const reader = new FileReader();
    picker.disabled = true;
    button.disabled = true;
    reader.onload = () => { data.value = reader.result; };
    reader.onerror = () => { picker.setCustomValidity('Choose the image again.'); };
    reader.onloadend = () => { picker.disabled = false; button.disabled = false; };
    reader.readAsDataURL(file);
  });
}
