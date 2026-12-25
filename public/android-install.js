// Android Chrome only. The iPhone app is the store build; this file stays quiet there and inside an installed window.
(function () {
  if (window.matchMedia("(display-mode: standalone)").matches || window.matchMedia("(display-mode: fullscreen)").matches) return;
  var ua = navigator.userAgent || "";
  if (!/Android/i.test(ua)) return;
  if (!document.querySelector('link[rel="manifest"]')) {
    var manifest = document.createElement("link");
    manifest.rel = "manifest";
    manifest.href = "/static/manifest.webmanifest";
    document.head.appendChild(manifest);
  }
  var KEY = "rh-android-install-dismissed";
  try { if (localStorage.getItem(KEY) === "1") return; } catch (e) {}

  function dismiss(el) {
    try { localStorage.setItem(KEY, "1"); } catch (e) {}
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  function bar(text, actionLabel) {
    var el = document.createElement("div");
    el.setAttribute("role", "region");
    el.setAttribute("aria-label", "Install RankHub");
    el.style.cssText = "position:fixed;left:12px;right:12px;bottom:calc(16px + env(safe-area-inset-bottom));z-index:80;display:flex;gap:8px;align-items:center;padding:12px 14px;background:#1c1f25;color:#f4f5f7;border:1px solid rgba(255,255,255,.14);border-radius:16px;font:500 15px/1.35 Archivo,system-ui,sans-serif";
    var p = document.createElement("p");
    p.style.cssText = "margin:0;flex:1";
    p.textContent = text;
    var go = document.createElement("button");
    go.type = "button";
    go.textContent = actionLabel;
    go.style.cssText = "min-height:44px;padding:0 14px;border:0;border-radius:999px;background:#f4f5f7;color:#1c1f25;font:600 14px Archivo,system-ui,sans-serif";
    var no = document.createElement("button");
    no.type = "button";
    no.textContent = "Not now";
    no.style.cssText = "min-height:44px;padding:0 8px;border:0;background:transparent;color:#c5c8ce;font:500 14px Archivo,system-ui,sans-serif";
    no.addEventListener("click", function () { dismiss(el); });
    el.appendChild(p);
    el.appendChild(go);
    el.appendChild(no);
    document.body.appendChild(el);
    return { el: el, go: go };
  }

  var deferred = null;
  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault();
    deferred = e;
    var ui = bar("Put RankHub on this Pixel. It opens full screen, the same way as on iPhone.", "Install");
    ui.go.addEventListener("click", function () {
      deferred.prompt();
      var choice = deferred.userChoice;
      deferred = null;
      if (choice && choice.then) choice.then(function () { dismiss(ui.el); }, function () { dismiss(ui.el); });
      else dismiss(ui.el);
    });
  });
})();
