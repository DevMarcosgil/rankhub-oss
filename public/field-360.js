/* CompanyCam completion part 2 (2026-11-29): interactive viewer for 360 (equirectangular) photos.
   Dependency-free WebGL: a full-quad fragment shader turns each pixel into a view direction from
   yaw/pitch/fov and samples the equirect texture — no geometry, no library. Mounted by
   views/tools/field-photo.ejs on [data-360-viewer] with data-src = the photo's original URL.
   If WebGL or the image load fails, the flat preview above the mount stays and a note says why. */
(function () {
  'use strict';
  function note(el, text) { el.innerHTML = ''; var p = document.createElement('p'); p.className = 'muted small'; p.textContent = text; el.appendChild(p); }
  function mount(el) {
    var src = el.getAttribute('data-src');
    if (!src) return;
    var canvas = document.createElement('canvas');
    canvas.style.cssText = 'width:100%;aspect-ratio:16/9;display:block;touch-action:none;cursor:grab;background:#000';
    var gl = canvas.getContext('webgl', { antialias: false });
    if (!gl) { note(el, '360 viewer needs WebGL, which this browser has off. The flat preview above still shows the whole frame.'); return; }
    var img = new Image();
    img.onload = function () { start(el, canvas, gl, img); };
    img.onerror = function () { note(el, 'The 360 original could not be loaded for the viewer. The flat preview above still shows the whole frame.'); };
    img.src = src;
  }
  function start(el, canvas, gl, img) {
    var vs = 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}';
    var fs = [
      'precision highp float;uniform sampler2D t;uniform vec2 res;uniform float yaw,pitch,fov;',
      'void main(){vec2 uv=(gl_FragCoord.xy/res)*2.-1.;uv.x*=res.x/res.y;',
      'float f=1./tan(fov*.5);vec3 d=normalize(vec3(uv.x,uv.y,f));',
      'float cy=cos(yaw),sy=sin(yaw),cp=cos(pitch),sp=sin(pitch);',
      'vec3 r;d=vec3(d.x,cp*d.y-sp*d.z,sp*d.y+cp*d.z);r=vec3(cy*d.x+sy*d.z,d.y,-sy*d.x+cy*d.z);',
      'float lon=atan(r.x,r.z);float lat=asin(clamp(r.y,-1.,1.));',
      'vec2 e=vec2(lon/6.2831853+.5,.5-lat/3.1415927);',
      'gl_FragColor=texture2D(t,e);}'
    ].join('\n');
    function sh(type, src) { var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; }
    var prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { note(el, 'The 360 viewer could not start in this browser. The flat preview above still shows the whole frame.'); return; }
    gl.useProgram(prog);
    var buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    var loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    var u = { res: gl.getUniformLocation(prog, 'res'), yaw: gl.getUniformLocation(prog, 'yaw'), pitch: gl.getUniformLocation(prog, 'pitch'), fov: gl.getUniformLocation(prog, 'fov') };
    var yaw = 0, pitch = 0, fov = 1.2; // radians; fov ~69 degrees to start
    function draw() {
      var w = canvas.clientWidth * (window.devicePixelRatio || 1), h = canvas.clientHeight * (window.devicePixelRatio || 1);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(u.res, canvas.width, canvas.height);
      gl.uniform1f(u.yaw, yaw); gl.uniform1f(u.pitch, pitch); gl.uniform1f(u.fov, fov);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    el.innerHTML = '';
    el.appendChild(canvas);
    var hint = document.createElement('p');
    hint.className = 'muted small'; hint.textContent = '360 photo — drag to look around, scroll to zoom.';
    el.appendChild(hint);
    draw();
    var drag = null;
    canvas.addEventListener('pointerdown', function (e) { drag = { x: e.clientX, y: e.clientY, yaw: yaw, pitch: pitch }; canvas.setPointerCapture(e.pointerId); canvas.style.cursor = 'grabbing'; });
    canvas.addEventListener('pointermove', function (e) {
      if (!drag) return;
      yaw = drag.yaw - (e.clientX - drag.x) * 0.005;
      pitch = Math.max(-1.4, Math.min(1.4, drag.pitch + (e.clientY - drag.y) * 0.005));
      draw();
    });
    canvas.addEventListener('pointerup', function () { drag = null; canvas.style.cursor = 'grab'; });
    canvas.addEventListener('wheel', function (e) { e.preventDefault(); fov = Math.max(0.5, Math.min(1.9, fov + Math.sign(e.deltaY) * 0.1)); draw(); }, { passive: false });
    window.addEventListener('resize', draw);
  }
  document.querySelectorAll('[data-360-viewer]').forEach(mount);
})();
