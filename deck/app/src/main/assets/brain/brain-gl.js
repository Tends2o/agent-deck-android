'use strict';
// Zeichner des zweiten Gehirns: WebGL2 ohne Bibliothek. Raster, Kacheln, Linien; alles deckend, gezeichnet wird nur bei Bedarf.
(function (global) {
  const RAD = Math.PI / 180;
  const FOV0 = 7,
    FOV1 = 26,
    AZ_MAX = 48 * RAD,
    PI_MIN = -34 * RAD,
    PI_MAX = 8 * RAD,
    AZ_TIME = 32 * RAD,
    PI_TIME = -20 * RAD;
  const DEPTH = 2.6,
    SINK = 7;
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  /* ---------- Rechnen (ohne Browser prüfbar) ---------- */
  /** Tiefe aus Alter in Millisekunden: gestern −3, eine Woche −7,5, ein Jahr −17,6. */
  const depthOf = age => -DEPTH * Math.log1p(Math.max(0, age) / 3.6e6 / 10);
  const ageOf = z => Math.expm1(-z / DEPTH) * 10 * 3.6e6;
  const tiltOf = (az, pi) => Math.min(1, Math.max(Math.abs(az) / AZ_TIME, Math.abs(pi) / -PI_TIME));

  /** cam: {x, y, h, az, pi}; Schirm W×H Punkte. Die Ebene des Blickpunkts behält beim Kippen ihre Größe. */
  function view(cam, W, H) {
    const tilt = tiltOf(cam.az, cam.pi),
      ease = tilt * tilt * (3 - 2 * tilt);
    const fov = (FOV0 + (FOV1 - FOV0) * ease) * RAD,
      f = 1 / Math.tan(fov / 2),
      D = (cam.h / 2) * f;
    return {
      cam,
      W,
      H,
      tilt,
      depth: ease,
      f,
      D,
      tz: -SINK * ease,
      ca: Math.cos(cam.az),
      sa: Math.sin(cam.az),
      cp: Math.cos(cam.pi),
      sp: Math.sin(cam.pi),
      scale: H / cam.h
    };
  }
  /** Punkt der Welt → [x, y, Entfernung, Punkte je Zelle]. z ist schon mit view.depth verrechnet. */
  function project(v, x, y, z) {
    x -= v.cam.x;
    y -= v.cam.y;
    z -= v.tz;
    const z1 = x * v.sa + z * v.ca,
      w = v.D - (z1 * v.cp - y * v.sp),
      s = ((v.H / 2) * v.f) / w;
    return [v.W / 2 + (x * v.ca - z * v.sa) * s, v.H / 2 + (y * v.cp + z1 * v.sp) * s, w, s];
  }
  /** Schirmpunkt → Punkt auf der Ebene z (Welt). */
  function unproject(v, px, py, z = 0) {
    const k = (v.H / 2) * v.f,
      dx = (px - v.W / 2) / k,
      dy = (py - v.H / 2) / k;
    // Kamera sitzt bei (0,0,D) im gedrehten System; Strahl (dx,dy,-1) zurückdrehen.
    const back = (X, Y, Z) => {
      const z1 = Y * v.sp + Z * v.cp;
      return [X * v.ca + z1 * v.sa, Y * v.cp - Z * v.sp, -X * v.sa + z1 * v.ca];
    };
    const o = back(0, 0, v.D),
      d = back(dx, dy, -1),
      t = (z - v.tz - o[2]) / d[2];
    return [v.cam.x + o[0] + d[0] * t, v.cam.y + o[1] + d[1] * t];
  }
  /** Spaltenweise 4×4-Matrix, die dasselbe rechnet wie project(). */
  function matrix(v, out = new Float32Array(16)) {
    const { ca, sa, cp, sp, f, D } = v,
      ax = (f * v.H) / v.W,
      n = Math.max(D * 0.05, D - 110),
      r = D + 130;
    const A = (r + n) / (r - n),
      B = (-2 * r * n) / (r - n);
    const X = [ca, 0, -sa],
      Y = [sp * sa, cp, sp * ca],
      Z = [cp * sa, -sp, cp * ca];
    const cx = v.cam.x,
      cy = v.cam.y,
      cz = v.tz,
      off = R => -(R[0] * cx + R[1] * cy + R[2] * cz);
    const w = [-Z[0], -Z[1], -Z[2], D - off(Z)];
    for (let i = 0; i < 4; i++) {
      out[i * 4] = ax * (i < 3 ? X[i] : off(X));
      out[i * 4 + 1] = -f * (i < 3 ? Y[i] : off(Y));
      out[i * 4 + 2] = A * w[i] + (i === 3 ? B : 0);
      out[i * 4 + 3] = w[i];
    }
    return out;
  }
  /** Kamera so stellen, dass der Kasten in den freien Teil des Schirms passt. */
  function frame(box, W, H, { top = 0, bottom = 0, margin = 1.4, min = 8, max = 120, az = 0, pi = 0, back = 0 } = {}) {
    const avail = Math.max(120, H - top - bottom),
      b = [box[0] - margin, box[1] - margin, box[2] + margin, box[3] + margin];
    const cam = {
      x: (b[0] + b[2]) / 2,
      y: (b[1] + b[3]) / 2,
      h: clamp(Math.max(((b[3] - b[1]) * H) / avail, ((b[2] - b[0]) * H) / W), min, max),
      az,
      pi
    };
    // Gekippt gibt es keine einfache Formel: Ecken abbilden, Größe und Mitte nachstellen, wenige Schritte genügen.
    for (let k = 0; k < 6; k++) {
      const v = view(cam, W, H),
        r = [Infinity, Infinity, -Infinity, -Infinity];
      for (const z of [0, back * v.depth])
        for (const x of [b[0], b[2]])
          for (const y of [b[1], b[3]]) {
            const p = project(v, x, y, z);
            r[0] = Math.min(r[0], p[0]);
            r[1] = Math.min(r[1], p[1]);
            r[2] = Math.max(r[2], p[0]);
            r[3] = Math.max(r[3], p[1]);
          }
      const s = H / cam.h;
      cam.x += ((r[0] + r[2]) / 2 - W / 2) / s / Math.max(0.5, v.ca);
      cam.y += ((r[1] + r[3]) / 2 - (top + avail / 2)) / s / Math.max(0.5, v.cp);
      cam.h = clamp(cam.h * Math.max((r[2] - r[0]) / W, (r[3] - r[1]) / avail), min, max);
    }
    return { x: cam.x, y: cam.y, h: cam.h };
  }
  /** Nächste Kachel unter dem Finger. Fast gleich nah: die vordere. */
  function pick(v, n, px, py, reach = 24) {
    let best = -1,
      bd = Infinity,
      bw = 0;
    for (let i = 0; i < n.length; i++) {
      const p = project(v, n.x[i], n.y[i], n.z[i] * v.depth);
      const r = Math.max(reach, p[3] * 0.46),
        d = Math.hypot(p[0] - px, p[1] - py);
      if (p[2] <= 0 || d > r) continue;
      if (d < bd - 6 || (d < bd + 6 && p[2] < bw)) {
        best = i;
        bd = Math.min(d, bd);
        bw = p[2];
      }
    }
    return best;
  }
  /** Rechtwinkliger Weg entlang der Fugen: aus der Kachel, quer, längs, dann in die Tiefe. */
  function route(a, b) {
    const side = b[0] >= a[0] ? 0.5 : -0.5,
      foot = b[1] > a[1] ? -0.5 : 0.5;
    if (a[0] === b[0] && a[1] === b[1])
      return [
        [a[0], a[1], a[2]],
        [b[0], b[1], b[2]]
      ];
    return [
      [a[0] + side * 0.84, a[1], a[2]],
      [a[0] + side, a[1], a[2]],
      [a[0] + side, b[1] + foot, a[2]],
      [b[0], b[1] + foot, a[2]],
      [b[0], b[1] + foot, b[2]],
      [b[0], b[1] + foot * 0.8, b[2]]
    ];
  }

  /* ---------- Formen ---------- */
  function ring(k, r, seg) {
    const p = [];
    for (const [sx, sy, a0] of [
      [1, 1, 0],
      [-1, 1, 90],
      [-1, -1, 180],
      [1, -1, 270]
    ]) {
      for (let i = 0; i <= seg; i++) {
        const a = (a0 + (90 * i) / seg) * RAD,
          c = Math.cos(a),
          s = Math.sin(a);
        p.push([sx * (k - r) + c * r, sy * (k - r) + s * r, c, s]);
      }
    }
    return p;
  }
  function tileMesh(hollow, seg = 5) {
    const vtx = [],
      idx = [];
    const add = (x, y, z, nx, ny, nz, floor = 0) => vtx.push(x, y, z, floor, nx, ny, nz) / 7 - 1;
    const band = (A, za, B, zb, nrm) => {
      const o = vtx.length / 7,
        N = A.length;
      for (let i = 0; i < N; i++) {
        const n = nrm(A[i]);
        add(A[i][0], A[i][1], za, ...n);
        add(B[i][0], B[i][1], zb, ...n);
      }
      for (let i = 0; i < N; i++) {
        const a = o + i * 2,
          b = o + ((i + 1) % N) * 2;
        idx.push(a, b, a + 1, b, b + 1, a + 1);
      }
    };
    const fan = (A, z, floor) => {
      const o = vtx.length / 7;
      add(0, 0, z, 0, 0, 1, floor);
      for (const p of A) add(p[0], p[1], z, 0, 0, 1, floor);
      for (let i = 0; i < A.length; i++) idx.push(o, o + 1 + i, o + 1 + ((i + 1) % A.length));
    };
    const outer = ring(1, 0.32, seg),
      top = ring(0.9, 0.24, seg),
      S = Math.SQRT1_2;
    band(top, 0, outer, -0.28, p => [p[2] * S, p[3] * S, S]);
    band(outer, -0.28, outer, -1, p => [p[2], p[3], 0]);
    if (hollow) {
      const inner = ring(0.64, 0.12, seg);
      band(top, 0, inner, 0, () => [0, 0, 1]);
      band(inner, 0, inner, -0.7, p => [-p[2], -p[3], 0]);
      fan(inner, -0.7, 1);
    } else fan(top, 0, 0);
    return { vtx: new Float32Array(vtx), idx: new Uint16Array(idx) };
  }

  const TILE_VS = `#version 300 es
  layout(location=0) in vec4 aPos; layout(location=1) in vec3 aNrm;
  layout(location=2) in vec4 iPos; layout(location=3) in vec4 iCol; layout(location=4) in vec4 iExt;
  uniform mat4 uVP; uniform vec3 uBg, uLight, uInk; uniform float uDepth, uSide, uFloor; out vec3 vCol;
  void main() {
    float thick = iExt.x * (.25 + .75 * uDepth);
    vec3 w = vec3(iPos.xy + aPos.xy * iPos.w, iPos.z * uDepth + iExt.y * .6 + aPos.z * thick);
    gl_Position = uVP * vec4(w, 1.);
    float fog = max(.2, exp(iPos.z * .075));
    vec3 base = mix(uBg, iCol.rgb, fog);
    float up = clamp(dot(aNrm, uLight), 0., 1.);
    vec3 c = mix(mix(uBg, base, uSide), base, smoothstep(.12, .74, up));
    c = mix(c, mix(uBg, base, uFloor), aPos.w);
    c = mix(c, uInk, iExt.z * .55 * (1. - aPos.w));
    vCol = mix(uBg, c, iCol.a);
  }`;
  const FLAT_FS = `#version 300 es
  precision mediump float; in vec3 vCol; out vec4 o; void main() { o = vec4(vCol, 1.); }`;
  const GRID_VS = `#version 300 es
  layout(location=0) in vec2 aPos; uniform mat4 uVP; uniform vec4 uRect; out vec2 vP;
  void main() { vP = uRect.xy + aPos * uRect.zw; gl_Position = uVP * vec4(vP, 0., 1.); }`;
  const GRID_FS = `#version 300 es
  precision highp float; in vec2 vP; uniform vec3 uBg, uInk; uniform float uPx, uDot; out vec4 o;
  void main() {
    vec2 fw = max(fwidth(vP), vec2(1e-5));
    vec2 q = vP - .5, c = floor(q + .5), d = abs(q - c) / fw;
    vec2 m = abs(mod(c, 4.));
    bool cross = min(m.x, 4. - m.x) < .5 && min(m.y, 4. - m.y) < .5;
    float cell = 1. / max(fw.x, fw.y);
    float near = smoothstep(9., 20., cell / uPx);
    float dotA = (1. - smoothstep(uDot * .7, uDot * 1.3, max(d.x, d.y))) * .1 * near;
    vec2 arm = abs(q - c);
    float lineA = max(step(arm.x, .16) * (1. - smoothstep(uPx * .5, uPx, d.y)), step(arm.y, .16) * (1. - smoothstep(uPx * .5, uPx, d.x)));
    float a = cross ? lineA * .17 * smoothstep(3., 9., cell / uPx) : dotA;
    o = vec4(mix(uBg, uInk, a), 1.);
  }`;
  const LINE_VS = `#version 300 es
  layout(location=0) in vec2 aPos; layout(location=1) in vec3 iA; layout(location=2) in vec3 iB; layout(location=3) in vec4 iCol; layout(location=4) in float iW;
  uniform mat4 uVP; uniform vec2 uView; uniform vec3 uBg; uniform float uDepth; out vec3 vCol;
  void main() {
    vec4 a = uVP * vec4(iA.xy, iA.z * uDepth + .04, 1.), b = uVP * vec4(iB.xy, iB.z * uDepth + .04, 1.);
    vec2 d = (b.xy / b.w - a.xy / a.w) * uView, n = length(d) > 1e-4 ? normalize(vec2(-d.y, d.x)) : vec2(0., 1.);
    vec4 p = mix(a, b, aPos.x);
    p.xy += n * aPos.y * iW / uView * p.w;
    gl_Position = p;
    float fog = max(.35, exp(mix(iA.z, iB.z, aPos.x) * .05));
    vCol = mix(uBg, iCol.rgb, iCol.a * fog);
  }`;

  const STRIDE = 28;
  /** Kachelspeicher: x, y, z, halbe Größe · Farbe, Betonung · Dicke, Anhebung, Aufhellung. */
  class Tiles {
    constructor(gl, mesh) {
      this.gl = gl;
      this.count = 0;
      this.cap = 0;
      this.n = mesh.idx.length;
      this.vao = gl.createVertexArray();
      gl.bindVertexArray(this.vao);
      const vb = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vb);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.vtx, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 28, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 28, 16);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.idx, gl.STATIC_DRAW);
      this.buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
      [
        [2, 4, gl.FLOAT, false, 0],
        [3, 4, gl.UNSIGNED_BYTE, true, 16],
        [4, 2, gl.FLOAT, false, 20]
      ].forEach(([l, c, t, norm, off]) => {
        gl.enableVertexAttribArray(l);
        gl.vertexAttribPointer(l, l === 4 ? 4 : c, l === 4 ? gl.UNSIGNED_BYTE : t, l === 4 ? true : norm, STRIDE, off);
        gl.vertexAttribDivisor(l, 1);
      });
      gl.bindVertexArray(null);
    }
    reserve(n) {
      if (n > this.cap) {
        this.cap = Math.ceil(n * 1.3) + 32;
        this.data = new ArrayBuffer(this.cap * STRIDE);
        this.f = new Float32Array(this.data);
        this.u = new Uint8Array(this.data);
        this.fresh = true;
      }
    }
    put(i, x, y, z, half, col, emph, thick, lift, light) {
      const f = i * 7,
        u = i * STRIDE;
      this.f[f] = x;
      this.f[f + 1] = y;
      this.f[f + 2] = z;
      this.f[f + 3] = half;
      this.u[u + 16] = col[0];
      this.u[u + 17] = col[1];
      this.u[u + 18] = col[2];
      this.u[u + 19] = clamp(emph, 0, 1) * 255;
      this.u[u + 20] = thick * 255;
      this.u[u + 21] = clamp(lift, 0, 1) * 255;
      this.u[u + 22] = clamp(light, 0, 1) * 255;
    }
    draw(upload) {
      if (!this.count) return;
      const gl = this.gl;
      gl.bindVertexArray(this.vao);
      if (upload || this.fresh) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
        if (this.fresh) {
          gl.bufferData(gl.ARRAY_BUFFER, this.data, gl.DYNAMIC_DRAW);
          this.fresh = false;
        } else gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array(this.data, 0, this.count * STRIDE));
      }
      gl.drawElementsInstanced(gl.TRIANGLES, this.n, gl.UNSIGNED_SHORT, 0, this.count);
    }
  }

  function createRenderer(canvas) {
    let gl,
      prog,
      solid,
      frameT,
      line,
      grid,
      lineData = new Float32Array(0),
      lineCount = 0,
      lost = false,
      W = 1,
      H = 1,
      dpr = 1;
    const vp = new Float32Array(16),
      theme = { bg: [0, 0, 0], ink: [1, 1, 1], side: 0.42, floor: 0.17 };
    function compile(vs, fs) {
      const p = gl.createProgram();
      for (const [t, src] of [
        [gl.VERTEX_SHADER, vs],
        [gl.FRAGMENT_SHADER, fs]
      ]) {
        const s = gl.createShader(t);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
        gl.attachShader(p, s);
      }
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(p));
      const u = {};
      for (let i = 0; i < (gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0); i++) {
        const a = gl.getActiveUniform(p, i);
        u[a.name] = gl.getUniformLocation(p, a.name);
      }
      return { p, u };
    }
    function init() {
      gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: true, powerPreference: 'low-power' });
      if (!gl) return false;
      prog = { tile: compile(TILE_VS, FLAT_FS), grid: compile(GRID_VS, GRID_FS), line: compile(LINE_VS, FLAT_FS) };
      solid = new Tiles(gl, tileMesh(false));
      frameT = new Tiles(gl, tileMesh(true));
      grid = gl.createVertexArray();
      gl.bindVertexArray(grid);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      line = { vao: gl.createVertexArray(), buf: gl.createBuffer() };
      gl.bindVertexArray(line.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 1, -1, 0, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, line.buf);
      [
        [1, 3, 0],
        [2, 3, 12],
        [3, 4, 24],
        [4, 1, 40]
      ].forEach(([l, c, o]) => {
        gl.enableVertexAttribArray(l);
        gl.vertexAttribPointer(l, c, gl.FLOAT, false, 44, o);
        gl.vertexAttribDivisor(l, 1);
      });
      gl.bindVertexArray(null);
      return true;
    }
    if (!init()) return null;
    const api = {
      get lost() {
        return lost;
      },
      get solid() {
        return solid;
      },
      get frame() {
        return frameT;
      },
      theme(t) {
        Object.assign(theme, t);
      },
      resize(w, h) {
        W = Math.max(1, w);
        H = Math.max(1, h);
        dpr = Math.min(global.devicePixelRatio || 1, 2.5, Math.sqrt(2.6e6 / (W * H)));
        const pw = Math.round(W * dpr),
          ph = Math.round(H * dpr);
        if (canvas.width !== pw || canvas.height !== ph) {
          canvas.width = pw;
          canvas.height = ph;
        }
      },
      /** Linien: [[a, b, rgb 0…1, Deckkraft, Breite]] */
      lines(list) {
        lineCount = list.length;
        if (lineData.length < lineCount * 11) lineData = new Float32Array(Math.ceil(lineCount * 1.4) * 11 + 44);
        list.forEach((l, i) =>
          lineData.set(
            [l[0][0], l[0][1], l[0][2], l[1][0], l[1][1], l[1][2], l[2][0], l[2][1], l[2][2], l[3], (l[4] || 1.25) * dpr],
            i * 11
          )
        );
        if (lineCount) {
          gl.bindBuffer(gl.ARRAY_BUFFER, line.buf);
          gl.bufferData(gl.ARRAY_BUFFER, lineData.subarray(0, lineCount * 11), gl.DYNAMIC_DRAW);
        }
      },
      draw(v, upload) {
        if (lost || gl.isContextLost()) return;
        matrix(v, vp);
        const { bg, ink } = theme;
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(bg[0], bg[1], bg[2], 1);
        gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        // Raster zuerst und ohne Tiefe: Kacheln versinken dahinter und bleiben trotzdem sichtbar.
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.CULL_FACE);
        const span = v.cam.h * (1.2 + v.depth * 1.6),
          wide = Math.max(1, v.W / v.H),
          sx = span * wide;
        gl.useProgram(prog.grid.p);
        gl.bindVertexArray(grid);
        gl.uniformMatrix4fv(prog.grid.u.uVP, false, vp);
        gl.uniform4f(prog.grid.u.uRect, v.cam.x - sx, v.cam.y - span, sx * 2, span * 2);
        gl.uniform3fv(prog.grid.u.uBg, bg);
        gl.uniform3fv(prog.grid.u.uInk, ink);
        gl.uniform1f(prog.grid.u.uPx, dpr);
        gl.uniform1f(prog.grid.u.uDot, dpr * 0.75);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        const u = prog.tile.u;
        gl.useProgram(prog.tile.p);
        gl.uniformMatrix4fv(u.uVP, false, vp);
        gl.uniform3fv(u.uBg, bg);
        gl.uniform3fv(u.uInk, ink);
        gl.uniform1f(u.uDepth, v.depth);
        gl.uniform1f(u.uSide, theme.side);
        gl.uniform1f(u.uFloor, theme.floor);
        // Licht von links oben, fest an der Kamera: in die Welt zurückgedreht.
        const L = [-0.34, -0.52, 0.78],
          z1 = L[1] * v.sp + L[2] * v.cp;
        gl.uniform3f(u.uLight, L[0] * v.ca + z1 * v.sa, L[1] * v.cp - L[2] * v.sp, -L[0] * v.sa + z1 * v.ca);
        solid.draw(upload);
        frameT.draw(upload);
        if (lineCount) {
          gl.useProgram(prog.line.p);
          gl.bindVertexArray(line.vao);
          gl.uniformMatrix4fv(prog.line.u.uVP, false, vp);
          gl.uniform2f(prog.line.u.uView, canvas.width, canvas.height);
          gl.uniform3fv(prog.line.u.uBg, bg);
          gl.uniform1f(prog.line.u.uDepth, v.depth);
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, lineCount);
        }
        gl.bindVertexArray(null);
      },
      release() {
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
    };
    canvas.addEventListener('webglcontextlost', e => {
      e.preventDefault();
      lost = true;
    });
    canvas.addEventListener('webglcontextrestored', () => {
      lost = false;
      init();
      api.onRestored?.();
    });
    return api;
  }

  global.DeckBrainGL = {
    createRenderer,
    pure: { depthOf, ageOf, tiltOf, view, project, unproject, matrix, frame, pick, route, tileMesh },
    AZ_MAX,
    PI_MIN,
    PI_MAX,
    AZ_TIME,
    PI_TIME
  };
})(typeof window !== 'undefined' ? window : globalThis);
