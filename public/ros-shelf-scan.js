/* RankHub ROS Shelf barcode camera scanner (strict CSP external script) */
(() => {
  const btn = document.getElementById('shelf-scan-camera');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const video = document.getElementById('shelf-scan-video');
    if (!video) return;
    if (!('BarcodeDetector' in window) || !navigator.mediaDevices) {
      const msg = 'Camera scanning is not available in this browser — type or scan the code into the box.';
      if (typeof window.rhToast === 'function') window.rhToast(msg);
      else window.alert(msg);
      return;
    }
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    video.srcObject = stream;
    video.style.display = 'block';
    await video.play();
    const detector = new window.BarcodeDetector();
    const tick = async () => {
      const codes = await detector.detect(video).catch(() => []);
      if (codes.length) {
        const input = document.getElementById('shelf-scan-code');
        if (input) input.value = codes[0].rawValue;
        stream.getTracks().forEach((t) => t.stop());
        video.style.display = 'none';
        const form = document.querySelector('form[action="/ros/shelf/scan"]');
        if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
        return;
      }
      requestAnimationFrame(tick);
    };
    tick();
  });
})();
