/* RankHub ROS — CSP-Safe Interactive Behavior (v4, Zero inline onclick/onchange)
 * Lives at public/ros-universal-schema.js -> served at /static/ros-universal-schema.js
 * Sends credentials: 'same-origin' + X-CSRF-Token on every POST.
 */
(function initRosUniversalSchema() {
  if (typeof document === 'undefined') return;

  var spanish = document.documentElement && document.documentElement.lang === 'es';
  var crewEs = document.documentElement?.dataset?.crewLang === 'es';
  var isRosShell = Boolean(
    document.body && (document.body.classList.contains('lib') || document.body.getAttribute('data-shell') === 'ros')
  );
  var readCsrf = function () {
    var m = document.querySelector('meta[name="csrf-token"]');
    return m ? m.content : '';
  };

  function showAlertBanner(message) {
    var host = document.getElementById('ros-alert-host');
    if (!host) return;
    host.textContent = message;
    host.hidden = false;
    host.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function postJson(url, payload) {
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': readCsrf() },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload || {}),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data };
      });
    });
  }

  // 1. Park legacy floating feedback pill cleanly inside Zone 6 footer row
  function dockLegacyFeedbackPill() {
    if (!isRosShell) return;
    var pill = document.querySelector('.w16-fb-open');
    var target = document.querySelector('.ros-docked-feedback-row');
    if (pill && target && !target.contains(pill)) {
      target.appendChild(pill);
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', dockLegacyFeedbackPill);
  } else {
    dockLegacyFeedbackPill();
  }

  // 2. Open/close accessible ROS modals (Business Switcher, Manual Call Log, etc.)
  document.addEventListener('click', function (ev) {
    var switcher = ev.target.closest('[data-ros-open-business-switcher]');
    if (switcher) {
      var bm = document.getElementById('ros-business-modal');
      if (bm) bm.hidden = false;
      return;
    }
    var opener = ev.target.closest('[data-ros-open-modal]');
    if (opener) {
      var id = opener.getAttribute('data-ros-open-modal');
      var m = id ? document.getElementById(id) : null;
      if (m) m.hidden = false;
      return;
    }
    var closer = ev.target.closest('[data-ros-close-modal]');
    if (closer) {
      var cid = closer.getAttribute('data-ros-close-modal');
      var cm = cid ? document.getElementById(cid) : closer.closest('.ros-modal-backdrop');
      if (cm) cm.hidden = true;
    }
  });

  // 3. 1-Tap Next Step on Job Cards (Needs Bid -> Paid)
  document.addEventListener('click', function (ev) {
    var btn = ev.target.closest('[data-ros-next-step]');
    if (!btn) return;
    ev.preventDefault();
    var jobId = btn.getAttribute('data-job-id');
    var projectId = Number(btn.getAttribute('data-project-id'));
    var currentStage = btn.getAttribute('data-current-stage');
    if (!jobId || !projectId) return;
    btn.disabled = true;
    postJson('/api/ros/jobs/' + encodeURIComponent(jobId) + '/next-step', {
      project: projectId,
      current_stage: currentStage,
    })
      .then(function (result) {
        btn.disabled = false;
        if (!result.ok) {
          showAlertBanner(spanish ? 'No se pudo avanzar. Revisa el estado del trabajo y tus permisos.' : result.data.error || result.data.message || 'Could not move this job forward.');
          return;
        }
        window.location.reload();
      })
      .catch(function () {
        btn.disabled = false;
        showAlertBanner(spanish ? 'Problema de conexión. Inténtalo de nuevo.' : 'Connection problem. Please try again.');
      });
  });

  // 4. Async CSRF-safe forms (Manual Call Log, Rename Business, Start My Books)
  document.addEventListener('submit', function (ev) {
    var form = ev.target.closest('form[data-ros-async-form]');
    if (!form) return;
    ev.preventDefault();
    var submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    var fd = new FormData(form);
    var body = {};
    fd.forEach(function (val, key) { body[key] = val; });
    postJson(form.getAttribute('action') || window.location.pathname, body)
      .then(function (result) {
        if (submitBtn) submitBtn.disabled = false;
        if (!result.ok) {
          showAlertBanner(spanish ? 'No se pudo guardar. Verifica los datos y tus permisos.' : result.data.error || result.data.message || 'Could not save changes.');
          return;
        }
        if (result.data.redirect) {
          window.location.assign(result.data.redirect);
        } else {
          window.location.reload();
        }
      })
      .catch(function () {
        if (submitBtn) submitBtn.disabled = false;
        showAlertBanner(spanish ? 'Problema de conexión. Verifica si se guardaron los cambios antes de intentarlo de nuevo.' : 'Connection problem. Nothing was saved—please try again.');
      });
  });

  // 5. Prevent accidental ROS -> Classic ejections on internal links & Sketch Pro "Price work"
  document.addEventListener('click', function (ev) {
    if (!isRosShell) return;
    var sketchBtn = ev.target.closest('[data-ros-sketch-price-work]');
    if (sketchBtn) {
      ev.preventDefault();
      var params = new URLSearchParams();
      params.set('from', 'sketch');
      if (sketchBtn.getAttribute('data-sketch-id')) params.set('sketch_id', sketchBtn.getAttribute('data-sketch-id'));
      if (sketchBtn.getAttribute('data-job-id')) params.set('job_id', sketchBtn.getAttribute('data-job-id'));
      if (sketchBtn.getAttribute('data-project-id')) params.set('project', sketchBtn.getAttribute('data-project-id'));
      window.location.assign('/field/estimates?' + params.toString());
      return;
    }

    var link = ev.target.closest('a[href]');
    if (!link) return;
    if (link.hasAttribute('data-allow-classic')) return;
    var href = link.getAttribute('href') || '';
    if (!href.startsWith('/') || href.startsWith('//')) return;
    if (href.indexOf('mode=classic') !== -1) return;
    if (href.indexOf('shell=classic') !== -1) {
      ev.preventDefault();
      var cleaned = href.replace(/([?&])shell=classic(&?)/, function (_, p1, p2) {
        return p2 ? p1 : '';
      }).replace(/[?&]$/, '');
      window.location.assign(cleaned || '/library');
    }
  });

  // 6. Board Starred & Search Stage Auto-Jump + Clean Unstar Sync (#61)
  function syncBoardFilters() {
    var searchEl = document.querySelector('[data-ros-board-search]');
    var starToggle = document.querySelector('[data-ros-starred-toggle]');
    var query = searchEl ? String(searchEl.value || '').trim().toLowerCase() : '';
    var starredOnly = starToggle ? starToggle.getAttribute('aria-pressed') === 'true' : false;
    var stagePanels = Array.prototype.slice.call(document.querySelectorAll('[data-ros-stage-panel]'));
    if (!stagePanels.length) return;

    var firstMatchingStage = null;
    var activeStageHasMatch = false;

    stagePanels.forEach(function (panel) {
      var stageKey = panel.getAttribute('data-ros-stage-panel');
      var cards = Array.prototype.slice.call(panel.querySelectorAll('[data-ros-job-card]'));
      var visibleInStage = 0;

      cards.forEach(function (card) {
        var isStarred = card.getAttribute('data-starred') === 'true';
        var hay = String(card.getAttribute('data-search-text') || card.textContent || '').toLowerCase();
        var show = (!starredOnly || isStarred) && (!query || hay.indexOf(query) !== -1);
        card.hidden = !show;
        if (show) visibleInStage += 1;
      });

      var chip = document.querySelector('[data-ros-stage-chip="' + stageKey + '"]');
      if (chip) {
        var badge = chip.querySelector('[data-ros-stage-count]');
        if (badge) badge.textContent = ' (' + visibleInStage + ')';
      }

      if (visibleInStage > 0) {
        if (!firstMatchingStage) firstMatchingStage = stageKey;
        if (!panel.hidden) activeStageHasMatch = true;
      }
    });

    if ((query || starredOnly) && !activeStageHasMatch && firstMatchingStage) {
      stagePanels.forEach(function (panel) {
        var key = panel.getAttribute('data-ros-stage-panel');
        panel.hidden = key !== firstMatchingStage;
        var chip = document.querySelector('[data-ros-stage-chip="' + key + '"]');
        if (chip) chip.setAttribute('aria-current', key === firstMatchingStage ? 'true' : 'false');
      });
    }
  }

  document.addEventListener('input', function (ev) {
    if (ev.target && ev.target.matches('[data-ros-board-search]')) {
      syncBoardFilters();
    }
  });

  document.addEventListener('click', function (ev) {
    var starToggle = ev.target.closest('[data-ros-starred-toggle]');
    if (starToggle) {
      var next = starToggle.getAttribute('aria-pressed') !== 'true';
      starToggle.setAttribute('aria-pressed', String(next));
      starToggle.classList.toggle('is-active', next);
      syncBoardFilters();
      return;
    }

    var starBtn = ev.target.closest('[data-ros-star-btn]');
    if (starBtn) {
      var card = starBtn.closest('[data-ros-job-card]');
      var nextStarred = starBtn.getAttribute('aria-pressed') !== 'true';
      starBtn.setAttribute('aria-pressed', String(nextStarred));
      if (card) card.setAttribute('data-starred', String(nextStarred));
      syncBoardFilters();
      return;
    }
  });

  // 7. Toggle empty stages & Clear Search
  document.addEventListener('click', function (ev) {
    var toggleBtn = ev.target.closest('[data-ros-toggle-empty-stages]');
    if (toggleBtn) {
      var showing = toggleBtn.getAttribute('aria-pressed') === 'true';
      var next = !showing;
      toggleBtn.setAttribute('aria-pressed', String(next));
      toggleBtn.textContent = crewEs
        ? (next ? 'Ocultar etapas vacías' : 'Mostrar etapas vacías')
        : (next ? 'Hide empty stages' : 'Show empty stages');
      document.querySelectorAll('.ros-chip.is-empty-stage').forEach(function (chip) {
        chip.setAttribute('data-hidden-empty', next ? 'false' : 'true');
      });
      return;
    }

    var clearBtn = ev.target.closest('[data-ros-clear-search]');
    if (clearBtn) {
      var targetId = clearBtn.getAttribute('data-ros-clear-search');
      var input = targetId ? document.getElementById(targetId) : null;
      if (input) {
        input.value = '';
        input.focus();
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  });

  // 8. Accessible Danger Zone Modal (replaces native confirm() so HTTP 409 surfaces visibly)
  var modal = document.getElementById('ros-danger-modal');
  var modalTitle = document.getElementById('ros-danger-modal-title');
  var modalBody = document.getElementById('ros-danger-modal-body');
  var modalConfirm = document.getElementById('ros-danger-modal-confirm');
  var modalCancel = document.getElementById('ros-danger-modal-cancel');
  var activeActionUrl = null;
  var activePayload = null;

  document.addEventListener('click', function (ev) {
    var trigger = ev.target.closest('[data-ros-danger-action]');
    if (!trigger || !modal) return;
    ev.preventDefault();
    activeActionUrl = trigger.getAttribute('data-action-url');
    activePayload = trigger.getAttribute('data-action-payload') || '{}';
    if (modalTitle) modalTitle.textContent = trigger.getAttribute('data-confirm-title') || (crewEs ? 'Confirmar acción' : 'Confirm action');
    if (modalBody) modalBody.textContent = trigger.getAttribute('data-confirm-body') || (crewEs ? '¿Quieres continuar?' : 'Are you sure you want to continue?');
    modal.hidden = false;
  });

  if (modalCancel && modal) {
    modalCancel.addEventListener('click', function () {
      modal.hidden = true;
      activeActionUrl = null;
    });
  }

  if (modalConfirm && modal) {
    modalConfirm.addEventListener('click', function () {
      if (!activeActionUrl) return;
      modalConfirm.disabled = true;
      postJson(activeActionUrl, activePayload)
        .then(function (result) {
          modal.hidden = true;
          modalConfirm.disabled = false;
          if (!result.ok) {
            showAlertBanner(crewEs ? 'No se pudo completar la acción. Revisa el registro y tus permisos.'
              : result.data.message || result.data.error || 'This action could not be completed.');
            return;
          }
          if (result.data.redirect) {
            window.location.assign(result.data.redirect);
          } else {
            window.location.reload();
          }
        })
        .catch(function () {
          modal.hidden = true;
          modalConfirm.disabled = false;
          showAlertBanner(crewEs ? 'Se perdió la conexión. Revisa el registro antes de volver a intentarlo.'
            : 'Connection problem. Nothing was deleted—please try again.');
        });
    });
  }
  // Ask quick-search chips
  document.addEventListener('click', function (ev) {
    var chip = ev.target.closest('[data-ros-ask-chip]');
    if (!chip) return;
    var input = document.getElementById('ros-ask-input');
    if (input) {
      input.value = chip.getAttribute('data-ros-ask-chip') || '';
      if (input.form) input.form.submit();
    }
  });

})();
