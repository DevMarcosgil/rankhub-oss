/**
 * RankHub ROS — Touch/Mouse Signature Pad Controller (Strict CSP)
 */
(function initRosSignaturePad() {
  if (typeof document === 'undefined') return;

  document.querySelectorAll('[data-ros-sig-canvas]').forEach((canvas) => {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#0f172a';

    let drawing = false;
    let hasInk = false;

    function getPos(ev) {
      const rect = canvas.getBoundingClientRect();
      const pt = ev.touches ? ev.touches[0] : ev;
      return { x: pt.clientX - rect.left, y: pt.clientY - rect.top };
    }

    function start(ev) {
      drawing = true;
      hasInk = true;
      const p = getPos(ev);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ev.preventDefault();
    }

    function move(ev) {
      if (!drawing) return;
      const p = getPos(ev);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      ev.preventDefault();
    }

    function end() {
      drawing = false;
      const hidden = canvas.closest('form')?.querySelector('[data-ros-sig-output]');
      if (hidden && hasInk) hidden.value = canvas.toDataURL('image/png');
    }

    canvas.addEventListener('mousedown', start);
    canvas.addEventListener('mousemove', move);
    window.addEventListener('mouseup', end);
    canvas.addEventListener('touchstart', start, { passive: false });
    canvas.addEventListener('touchmove', move, { passive: false });
    canvas.addEventListener('touchend', end);

    const clearBtn = canvas.closest('form')?.querySelector('[data-ros-sig-clear]');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        hasInk = false;
        const hidden = canvas.closest('form')?.querySelector('[data-ros-sig-output]');
        if (hidden) hidden.value = '';
      });
    }
  });
})();
