/* Green Survey 0.1.0 — UI, sensor capture, storage, export. Maths lives in gs_core.js (GSCore). */
(function () {
  'use strict';
  var C = window.GSCore, WMM = window.WMM2025, VERSION = '0.1.0', K = 'gs2c_v010:';
  var $ = function (id) { return document.getElementById(id); };
  function load(k, d) { try { var v = localStorage.getItem(K + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem(K + k, JSON.stringify(v)); return true; } catch (e) { showDlg('Could not save on this phone (' + e.name + '). Export your records now.', [['OK']]); return false; } }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }
  function f(x, d) { return x == null || !isFinite(x) ? '—' : Number(x).toFixed(d == null ? 1 : d); }
  function now() { return performance.now(); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

  var settings = Object.assign({ mode: 'bench', headingRef: 'magnetic', headRefVerified: false, headRefCheckId: null, lat: null, lon: null,
    settle: 1.5, win: 2.5, sd: 1.0, rot: 1.5, turnTol: 10, timeout: 25, alphaSign: 1 }, load('settings', {}));
  var records = load('records', []), checks = load('checks', []), biasHist = load('bias', []);

  /* ---------------- sensors ---------------- */
  var S = { on: false, motion: [], orient: [], gps: [], watch: null, t0: now(), perm: {}, info: { motionEvents: 0, orientEvents: 0, interval: null,
    hasAIG: false, hasRotationRate: false, hasUserAccel: false, hasAlpha: false, hasCompass: false, hasCompassAcc: false, absolute: null, secure: window.isSecureContext } };
  function onMotion(e) {
    var g = e.accelerationIncludingGravity; S.info.motionEvents++;
    if (!g || g.x == null) return;
    S.info.hasAIG = true; S.info.interval = e.interval;
    var rr = e.rotationRate && e.rotationRate.alpha != null ? [e.rotationRate.alpha, e.rotationRate.beta, e.rotationRate.gamma] : null;
    if (rr) S.info.hasRotationRate = true;
    if (e.acceleration && e.acceleration.x != null) S.info.hasUserAccel = true;
    S.motion.push({ t: now(), ts: e.timeStamp, a: [g.x, g.y, g.z], rr: rr });
    if (S.motion.length > 4000) S.motion.splice(0, 1000);
  }
  function onOrient(e) {
    S.info.orientEvents++;
    var h = e.webkitCompassHeading, ha = e.webkitCompassAccuracy, src = 'webkitCompassHeading';
    if (h == null && e.absolute && e.alpha != null) { h = C.wrap360(360 - e.alpha); src = 'absolute-alpha'; }
    if (e.alpha != null) S.info.hasAlpha = true;
    if (h != null) S.info.hasCompass = true;
    if (ha != null && ha >= 0) S.info.hasCompassAcc = true;
    S.info.absolute = e.absolute; S.info.headingSource = h != null ? src : null;
    S.orient.push({ t: now(), al: e.alpha, be: e.beta, ga: e.gamma, h: h == null ? null : h, ha: ha == null ? null : ha });
    if (S.orient.length > 4000) S.orient.splice(0, 1000);
  }
  function startSensors() {
    var reqs = [];
    if (window.DeviceMotionEvent && typeof DeviceMotionEvent.requestPermission === 'function') reqs.push(DeviceMotionEvent.requestPermission().then(function (r) { S.perm.motion = r; }, function (e) { S.perm.motion = 'error:' + e.name; }));
    else S.perm.motion = window.DeviceMotionEvent ? 'not-required' : 'unsupported';
    if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') reqs.push(DeviceOrientationEvent.requestPermission().then(function (r) { S.perm.orient = r; }, function (e) { S.perm.orient = 'error:' + e.name; }));
    else S.perm.orient = window.DeviceOrientationEvent ? 'not-required' : 'unsupported';
    return Promise.all(reqs).then(function () {
      window.addEventListener('devicemotion', onMotion); window.addEventListener('deviceorientation', onOrient);
      S.on = true;
      try { navigator.wakeLock && navigator.wakeLock.request('screen').then(function (l) { S.wake = l; }, function () {}); } catch (e) {}
      if (settings.mode === 'field') startGps();
      setTimeout(function () { if (!S.info.hasAIG) showDlg('No motion data is arriving. On iPhone: allow Motion & Orientation access when asked; the page must be opened over HTTPS in Safari. Permission: ' + esc(S.perm.motion), [['OK']]); }, 2500);
    });
  }
  function startGps(cb) {
    if (!navigator.geolocation) { S.gpsErr = 'unsupported'; return; }
    if (S.watch != null) return;
    S.watch = navigator.geolocation.watchPosition(function (p) {
      var c = p.coords; S.gps.push({ t: now(), time: p.timestamp, lat: c.latitude, lon: c.longitude, acc: c.accuracy, alt: c.altitude, altAcc: c.altitudeAccuracy, hdg: c.heading, spd: c.speed });
      if (S.gps.length > 2000) S.gps.splice(0, 500);
      if (cb) cb(p);
    }, function (e) { S.gpsErr = e.message || ('code ' + e.code); }, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
  }
  function stopGps() { if (S.watch != null) { navigator.geolocation.clearWatch(S.watch); S.watch = null; } }
  function since(arr, ms) { var t = now() - ms, out = []; for (var i = arr.length - 1; i >= 0 && arr[i].t >= t; i--) out.push(arr[i]); return out.reverse(); }
  function between(arr, a, b) { return arr.filter(function (s) { return s.t >= a && s.t <= b; }); }
  function lastFix() { return S.gps.length ? S.gps[S.gps.length - 1] : null; }

  /* ---------------- live evaluation ---------------- */
  var L = { ok: false, stableSince: null };
  function faceUpFrom(os) { var b = os.filter(function (o) { return o.be != null; }).map(function (o) { return o.be; }); return b.length ? Math.abs(C.mean(b)) < 90 : null; }
  function evalWindow(ms) {
    var w = since(S.motion, ms); if (w.length < 8) return null;
    var faceUp = faceUpFrom(since(S.orient, ms));
    var conv = C.detectConvention(w.map(function (s) { return s.a; }));
    var sign = faceUp === false ? -conv.sign : conv.sign; // phone face down: flag it, keep maths consistent
    var r = C.reduceWindow(w.map(function (s) { return s.a; }), sign);
    var rots = w.filter(function (s) { return s.rr; }).map(function (s) { return Math.hypot(s.rr[0], s.rr[1], s.rr[2]); });
    var rotMax = rots.length ? Math.max.apply(null, rots) : null;
    var sd = Math.hypot(r.sampleSdPct[0], r.sampleSdPct[1]);
    var stable = sd <= settings.sd && (rotMax == null || rotMax <= settings.rot) && faceUp !== false && r.tiltPct < 25;
    var os = since(S.orient, ms), hs = os.filter(function (o) { return o.h != null; }).map(function (o) { return o.h; });
    var als = os.filter(function (o) { return o.al != null; }).map(function (o) { return o.al; });
    return { r: r, conv: conv, sign: sign, faceUp: faceUp, rotMax: rotMax, sd: sd, stable: stable,
      heading: hs.length ? C.circMean(hs).mean : null, alpha: als.length ? C.circMean(als).mean : null, n: w.length };
  }
  function tick() {
    if (!S.on) return;
    var e = evalWindow(600); L.cur = e;
    if (!e) { $('liveStab').textContent = 'Waiting for motion data…'; return; }
    if (e.stable) { if (L.stableSince == null) L.stableSince = now(); } else L.stableSince = null;
    var held = L.stableSince == null ? 0 : (now() - L.stableSince) / 1000;
    var G = e.r.G, D = [-G[0], -G[1]], rel = Math.atan2(D[0], D[1]) * 180 / Math.PI;
    $('arrow').setAttribute('transform', 'rotate(' + rel.toFixed(1) + ')');
    var sc = Math.min(1, Math.hypot(D[0], D[1]) / 6) * 40;
    $('dot').setAttribute('cx', (Math.sin(rel * Math.PI / 180) * sc).toFixed(1)); $('dot').setAttribute('cy', (-Math.cos(rel * Math.PI / 180) * sc).toFixed(1));
    $('arrow').style.opacity = e.r.tiltPct < 0.3 ? 0.25 : 1;
    $('liveSlope').textContent = f(e.r.tiltPct, 2) + ' %';
    var dirTxt = 'Downhill: ' + f(C.wrap360(rel), 0) + '° from phone top (uncorrected)';
    if (e.faceUp === false) dirTxt = 'Phone looks FACE DOWN — turn it screen-up';
    $('liveDir').textContent = dirTxt;
    var frac = Math.max(0, Math.min(1, 1 - (e.sd / settings.sd - 0.3)));
    var bar = $('stabBar'); bar.style.width = (e.stable ? Math.min(100, 40 + 60 * held / settings.settle) : frac * 40) + '%';
    bar.className = e.stable ? (held >= settings.settle ? 'ok' : 'warn') : '';
    $('liveStab').textContent = (e.stable ? 'Steady ' + held.toFixed(1) + ' s' : 'Moving') + ' · scatter ' + f(e.sd, 2) + ' pp' + (e.rotMax != null ? ' · rot ' + f(e.rotMax, 1) + '°/s' : '');
    if (CAP) capTick(e);
    if (M.phase === 'turn' || D4.phase === 'turn') turnTick(e);
  }

  /* ---------------- capture engine ---------------- */
  var CAP = null; // {phase:'settle'|'record', start, recStart, resolve, label}
  function capture(label) {
    return new Promise(function (resolve) { CAP = { phase: 'settle', start: now(), resolve: resolve, label: label }; });
  }
  function capTick(e) {
    var c = CAP, t = now();
    if (c.phase === 'settle') {
      if (L.stableSince != null && (t - L.stableSince) / 1000 >= settings.settle) { c.phase = 'record'; c.recStart = t; }
      else if ((t - c.start) / 1000 > settings.timeout) { c.phase = 'timeout'; onTimeout(); }
      return;
    }
    if (c.phase === 'record') {
      if (!e.stable) { c.phase = 'settle'; c.restarts = (c.restarts || 0) + 1; return; }
      if ((t - c.recStart) / 1000 >= settings.win) finishCapture(c.recStart, t, true);
    }
  }
  function onTimeout() { $('mForce').hidden = false; setMsg('Could not get a steady reading. Check the phone is still and flat, or accept an unsteady capture.'); }
  function forceCapture() { if (!CAP) return; var t = now(); finishCapture(t - settings.win * 1000, t, false); $('mForce').hidden = true; }
  function cancelCapture() { if (CAP) { var c = CAP; CAP = null; c.resolve(null); } }
  function finishCapture(a, b, stable) {
    var c = CAP; CAP = null;
    var mot = between(S.motion, a, b), ori = between(S.orient, a, b), gps = between(S.gps, a - 2000, b);
    if (mot.length < 8) { c.resolve(null); return; }
    var faceUp = faceUpFrom(ori), conv = C.detectConvention(mot.map(function (s) { return s.a; }));
    var sign = faceUp === false ? -conv.sign : conv.sign;
    var r = C.reduceWindow(mot.map(function (s) { return s.a; }), sign);
    var hs = ori.filter(function (o) { return o.h != null; }), als = ori.filter(function (o) { return o.al != null; });
    var hm = hs.length ? C.circMean(hs.map(function (o) { return o.h; })) : null;
    var acc = hs.map(function (o) { return o.ha; }).filter(function (x) { return x != null && x >= 0; });
    var rots = mot.filter(function (s) { return s.rr; }).map(function (s) { return Math.hypot(s.rr[0], s.rr[1], s.rr[2]); });
    var base = mot[0].t;
    c.resolve({
      label: c.label, wallStart: new Date(Date.now() - (now() - a)).toISOString(), durationMs: b - a, restarts: c.restarts || 0,
      raw: { // observations exactly as received (accel m/s^2, rotation deg/s, angles deg); t = ms from first motion sample
        motion: mot.map(function (s) { return [+(s.t - base).toFixed(1), s.a[0], s.a[1], s.a[2]].concat(s.rr || [null, null, null]); }),
        orient: ori.map(function (o) { return [+(o.t - base).toFixed(1), o.al, o.be, o.ga, o.h, o.ha]; }),
        gps: gps.map(function (g) { return [+(g.t - base).toFixed(1), g.time, g.lat, g.lon, g.acc, g.alt, g.altAcc]; }),
        eventInterval: S.info.interval },
      derived: { n: r.n, convention: conv.name, signUsed: sign, faceUp: faceUp, u: r.u, G: r.G, tiltPct: r.tiltPct, sampleSdPct: r.sampleSdPct,
        semPct: r.semPct, driftPct: r.driftPct, gMean: r.gMean, gSd: r.gSd, rotMaxDegS: rots.length ? Math.max.apply(null, rots) : null,
        heading: hm ? hm.mean : null, headingR: hm ? hm.R : null, headingAccDeg: acc.length ? C.mean(acc) : null,
        alpha: als.length ? C.circMean(als.map(function (o) { return o.al; })).mean : null,
        beta: als.length ? C.mean(ori.map(function (o) { return o.be; })) : null, gamma: als.length ? C.mean(ori.map(function (o) { return o.ga; })) : null,
        stable: stable, sampleRateHz: mot.length / ((b - a) / 1000) }
    });
  }
  function turnFrom(c1, e) { // live clockwise turn since capture c1, from gyro alpha (preferred) and compass
    var g = c1.derived.alpha != null && e.alpha != null ? C.wrap360(settings.alphaSign * (c1.derived.alpha - e.alpha)) : null;
    var h = c1.derived.heading != null && e.heading != null ? C.wrap360(e.heading - c1.derived.heading) : null;
    return { gyro: g, compass: h, best: g != null ? g : h, src: g != null ? 'gyro' : h != null ? 'compass' : 'assumed' };
  }
  function capDelta(c1, c, nominal) {
    var g = c1.derived.alpha != null && c.derived.alpha != null ? C.wrap360(settings.alphaSign * (c1.derived.alpha - c.derived.alpha)) : null;
    var h = c1.derived.heading != null && c.derived.heading != null ? C.wrap360(c.derived.heading - c1.derived.heading) : null;
    return { gyro: g, compass: h, value: g != null ? g : h != null ? h : nominal, source: g != null ? 'gyro' : h != null ? 'compass' : 'assumed' };
  }

  /* ---------------- analysis helpers ---------------- */
  function declNow() {
    var lat = settings.lat, lon = settings.lon, fx = lastFix();
    if (settings.mode === 'field' && fx && fx.acc < 5000) { lat = fx.lat; lon = fx.lon; }
    if (lat == null || lon == null || !isFinite(lat) || !isFinite(lon)) return null;
    var yr = C.decimalYear(new Date());
    if (yr < WMM.epoch || yr > WMM.validTo) return null;
    return { deg: C.declination(WMM, lat, lon, 0, yr), lat: lat, lon: lon, year: yr, model: 'WMM2025' };
  }
  function toCap(c, delta) { return { G: c.derived.G, delta: delta.value, deltaSource: delta.source, heading: c.derived.heading, headingAccDeg: c.derived.headingAccDeg,
    semPct: c.derived.semPct, driftPct: c.derived.driftPct, stable: c.derived.stable }; }
  function analyzeCaps(caps, deltas, extra) {
    var d = declNow();
    var a = C.analyze(Object.assign({ captures: caps.map(function (c, i) { return toCap(c, deltas[i]); }), headingRef: settings.headingRef === 'unknown' ? 'unknown' : settings.headingRef,
      headingRefVerified: settings.headingRefVerified, declinationDeg: d ? d.deg : null }, extra || {}));
    a.declination = d; a.headingRef = settings.headingRef; a.headingRefVerified = settings.headingRefVerified;
    deltas.forEach(function (dl) { if (dl.gyro != null && dl.compass != null && Math.abs(C.wrap180(dl.gyro - dl.compass)) > 10 && a.flags.indexOf('TURN_SOURCES_DISAGREE') < 0) a.flags.push('TURN_SOURCES_DISAGREE'); });
    if (caps.some(function (c) { return c.derived.faceUp === false; })) a.flags.push('FACE_DOWN');
    return a;
  }
  function storedBias() { var ok = biasHist.filter(function (b) { return !b.excluded; }); if (!ok.length) return null; return [C.mean(ok.map(function (b) { return b.b[0]; })), C.mean(ok.map(function (b) { return b.b[1]; }))]; }
  function gpsSummary(caps) {
    var fx = []; caps.forEach(function (c) { c.raw.gps.forEach(function (g) { fx.push({ lat: g[2], lon: g[3], acc: g[4] }); }); });
    if (!fx.length) return null;
    var best = Math.min.apply(null, fx.map(function (x) { return x.acc; })), use = fx.filter(function (x) { return x.acc <= 2 * best; });
    return { lat: C.mean(use.map(function (x) { return x.lat; })), lon: C.mean(use.map(function (x) { return x.lon; })), bestAccM: best, n: fx.length };
  }
  function bearingTxt(r) {
    if (!r) return '—';
    var res = r.result;
    if (res.downhillBearingDeg != null) return f(res.downhillBearingDeg, 0) + '° true';
    if (res.downhillBearingRawDeg != null) return f(res.downhillBearingRawDeg, 0) + '° (' + res.northLabel + ')';
    return f(res.downhillRelDeg, 0) + '° from phone top';
  }

  /* ---------------- Measure (two-capture) ---------------- */
  var M = { phase: 'idle', caps: [], t0: null };
  function setMsg(t) { $('mMsg').textContent = t; }
  function setSteps(i) { Array.prototype.forEach.call($('steps').children, function (s, k) { s.className = k < i ? 'done' : k === i ? 'on' : ''; }); }
  function mReset() { cancelCapture(); M = { phase: 'idle', caps: [], t0: null }; setSteps(0); $('mTurn').hidden = true; $('mCancel').hidden = true; $('mForce').hidden = true;
    $('mBtn').disabled = false; $('mBtn').textContent = S.on ? 'CAPTURE 1' : 'START SENSORS'; setMsg(S.on ? 'Lay the phone screen-up on the spot, then tap CAPTURE 1 and let go.' : 'Tap START SENSORS, then lay the phone screen-up on the board.'); }
  function mStart() {
    if (!S.on) { startSensors().then(mReset, function (e) { showDlg('Sensors could not start: ' + esc(e && e.message), [['OK']]); }); return; }
    if (M.phase === 'idle' || M.phase === 'done') {
      M = { phase: 'cap1', caps: [], t0: Date.now(), label: $('mLabel').value }; $('mResult').hidden = true;
      setSteps(1); $('mBtn').disabled = true; $('mCancel').hidden = false; setMsg('Hands off. Capturing 1…');
      capture('c1').then(function (c) {
        if (!c) { mReset(); return; }
        M.caps.push(c); M.phase = 'turn'; setSteps(2); $('mTurn').hidden = false; $('mBtn').disabled = false; $('mBtn').textContent = 'CAPTURE 2 NOW';
        setMsg('Turn the phone (or board) 180° on the same spot. It captures automatically when the turn is right and the phone is still.');
      });
    } else if (M.phase === 'turn') mCap2();
  }
  function mCap2() {
    M.phase = 'cap2'; setSteps(3); $('mBtn').disabled = true; setMsg('Hands off. Capturing 2…');
    capture('c2').then(function (c) {
      if (!c) { M.phase = 'turn'; $('mBtn').disabled = false; return; }
      M.caps.push(c); mFinish();
    });
  }
  function turnTick(e) {
    var c1 = (M.phase === 'turn' ? M.caps : D4.caps)[M.phase === 'turn' ? 0 : 0]; if (!c1) return;
    var target = M.phase === 'turn' ? 180 : [0, 90, 180, 270][D4.caps.length];
    var t = turnFrom(c1, e), el = M.phase === 'turn' ? $('mTurn') : $('dTurn');
    if (t.best == null) { el.textContent = 'Turn ' + target + '° (no turn sensor)'; return; }
    var dev = C.wrap180(t.best - target);
    el.textContent = f(t.best, 0) + '°';
    el.style.color = Math.abs(dev) <= 5 ? 'var(--ok)' : Math.abs(dev) <= settings.turnTol ? 'var(--warn)' : 'var(--ink)';
    var hint = Math.abs(dev) <= 5 ? 'Good. Hands off.' : dev < 0 ? 'Turn ' + f(-dev, 0) + '° more clockwise' : 'Turn back ' + f(dev, 0) + '° anticlockwise';
    if (M.phase === 'turn') { setMsg(hint); if (Math.abs(dev) <= settings.turnTol && L.stableSince != null && (now() - L.stableSince) / 1000 >= settings.settle * 0.5) mCap2(); }
    else { $('dMsg').textContent = hint + ' Then tap CAPTURE ' + target + '°.'; }
  }
  function mFinish() {
    M.phase = 'done'; setSteps(5); $('mTurn').hidden = true; $('mCancel').hidden = true;
    var c1 = M.caps[0], c2 = M.caps[1], d2 = capDelta(c1, c2, 180), d1 = { value: 0, source: 'reference' };
    var two = analyzeCaps(M.caps, [d1, d2]);
    var single = analyzeCaps([c1], [d1]), sb = storedBias();
    var singleBias = sb ? analyzeCaps([c1], [d1], { priorBias: sb }) : null;
    var rec = { id: uid(), kind: 'two-capture', app: VERSION, created: new Date().toISOString(), mode: settings.mode, workflowMs: Date.now() - M.t0,
      meta: metaNow(), turn: { gyro: d2.gyro, compass: d2.compass, used: d2.value, source: d2.source }, gps: gpsSummary(M.caps),
      raw: { captures: M.caps.map(function (c) { return { label: c.label, wallStart: c.wallStart, durationMs: c.durationMs, restarts: c.restarts, data: c.raw }; }) },
      derived: M.caps.map(function (c) { return c.derived; }),
      analysis: { twoCapture: two, singleUncorrected: single, singleStoredBias: singleBias, storedBiasUsed: sb } };
    addRecord(rec);
    if (two.ok && two.quality !== 'POOR' && two.biasPct) { biasHist.push({ t: rec.created, b: two.biasPct, surface: rec.meta.surface, rec: rec.id }); save('bias', biasHist); }
    renderResult($('mResult'), rec); $('mResult').hidden = false;
    $('mBtn').disabled = false; $('mBtn').textContent = 'NEXT SPOT'; setMsg('Done in ' + f(rec.workflowMs / 1000, 0) + ' s. Saved.');
  }
  function metaNow() {
    return { label: $('mLabel').value, surface: $('mSurface').value, refSlopePct: settings.mode === 'bench' ? num($('mRefSlope').value) : null,
      refDownhillTrueDeg: settings.mode === 'bench' ? num($('mRefBrg').value) : null, headingRef: settings.headingRef, headingRefVerified: settings.headingRefVerified,
      thresholds: { settle: settings.settle, win: settings.win, sd: settings.sd, rot: settings.rot, turnTol: settings.turnTol }, alphaSign: settings.alphaSign, userAgent: navigator.userAgent };
  }
  function num(v) { if (v == null || String(v).trim() === '') return null; var x = parseFloat(String(v).replace(',', '.')); return isFinite(x) ? x : null; }
  function errVsRef(a, meta) {
    if (!a || !a.ok) return null; var o = {};
    if (meta.refSlopePct != null) o.slopeErrPp = a.result.slopePct - meta.refSlopePct;
    if (meta.refDownhillTrueDeg != null && a.result.downhillBearingDeg != null) o.dirErrDeg = C.wrap180(a.result.downhillBearingDeg - meta.refDownhillTrueDeg);
    return o;
  }
  function renderResult(el, rec) {
    var a = rec.analysis.twoCapture || rec.analysis.four, r = a.result, rows = [];
    function row(name, x) { if (!x || !x.ok) return; var e = errVsRef(x, rec.meta) || {};
      rows.push('<tr><td>' + esc(name) + '</td><td>' + f(x.result.slopePct, 2) + ' %</td><td>' + esc(bearingTxt(x)) + '</td><td>' + (x.biasPct ? f(x.biasPct[0], 2) + ', ' + f(x.biasPct[1], 2) : '—') + '</td><td>' +
        (e.slopeErrPp != null ? f(e.slopeErrPp, 2) + ' pp' : '') + (e.dirErrDeg != null ? ' / ' + f(e.dirErrDeg, 0) + '°' : '') + '</td></tr>'); }
    var an = rec.analysis;
    if (an.twoCapture) { row('Two-capture', an.twoCapture); row('Capture 1 alone (uncorrected)', an.singleUncorrected); row('Capture 1 + stored bias', an.singleStoredBias); }
    if (an.four) { row('All four', an.four); row('Pair 0/180', an.pairA); row('Pair 90/270', an.pairB); (an.singles || []).forEach(function (s, i) { row('Single ' + (i * 90) + '° (uncorrected)', s); }); }
    var hasRef = rec.meta.refSlopePct != null || rec.meta.refDownhillTrueDeg != null;
    el.innerHTML = '<h2>Result <span class="q-' + a.quality + '">' + a.quality + '</span></h2>' +
      '<div class="big">' + f(r.slopePct, 2) + ' %</div><div class="sub">± ' + f(r.slopeSigmaPct, 2) + ' pp (sensor scatter only)</div>' +
      '<p><b>Downhill:</b> ' + esc(bearingTxt(a)) + ' ± ' + f(r.directionSigmaDeg, 0) + '°<br><span class="sub">' + f(r.downhillRelDeg, 0) + '° clockwise from the phone top at capture 1. North: ' + esc(r.northLabel) +
      (a.declination ? ', declination ' + f(a.declination.deg, 2) + '°' : '') + '</span></p>' +
      (a.biasPct ? '<p class="sub">Device bias estimate (x, y): ' + f(a.biasPct[0], 2) + ', ' + f(a.biasPct[1], 2) + ' pp' + (rec.turn ? ' · turn ' + f(rec.turn.used, 1) + '° (' + esc(rec.turn.source) + ')' : '') + '</p>' : '') +
      '<div class="flags">' + a.flags.map(function (x) { return '<span>' + esc(x) + '</span>'; }).join('') + '</div>' +
      '<div class="scroll"><table><tr><th>Method</th><th>Slope</th><th>Downhill</th><th>Bias x,y</th><th>' + (hasRef ? 'Error vs ref' : '') + '</th></tr>' + rows.join('') + '</table></div>';
  }

  /* ---------------- Four-orientation diagnostic ---------------- */
  var D4 = { phase: 'idle', caps: [] };
  function dReset() { cancelCapture(); D4 = { phase: 'idle', caps: [] }; $('dTurn').hidden = true; $('dBtn').textContent = 'CAPTURE 0°'; $('dBtn').disabled = false; $('dMsg').textContent = 'Lay the phone screen-up, then tap CAPTURE 0°.'; $('dResult').hidden = true; }
  function dStep() {
    if (!S.on) { startSensors().then(dReset); return; }
    if (D4.phase === 'done') dReset();
    var k = D4.caps.length, target = [0, 90, 180, 270][k];
    if (!D4.t0) D4.t0 = Date.now();
    D4.phase = 'cap'; $('dBtn').disabled = true; $('dMsg').textContent = 'Hands off. Capturing ' + target + '°…';
    capture('d' + target).then(function (c) {
      $('dBtn').disabled = false;
      if (!c) { D4.phase = D4.caps.length ? 'turn' : 'idle'; return; }
      D4.caps.push(c);
      if (D4.caps.length === 4) return dFinish();
      D4.phase = 'turn'; $('dTurn').hidden = false; $('dBtn').textContent = 'CAPTURE ' + [0, 90, 180, 270][D4.caps.length] + '°';
    });
  }
  function dFinish() {
    D4.phase = 'done'; $('dTurn').hidden = true; $('dBtn').textContent = 'START AGAIN';
    var c = D4.caps, nom = [0, 90, 180, 270];
    var ds = c.map(function (x, i) { return i ? capDelta(c[0], x, nom[i]) : { value: 0, source: 'reference' }; });
    // gyro sign self-check: compass and gyro must agree on 90/270; if they only agree mirrored, alpha runs the other way
    var mis = ds.slice(1).filter(function (d) { return d.gyro != null && d.compass != null; });
    var note = null;
    if (mis.length === 3 && mis.every(function (d) { return Math.abs(C.wrap180(d.gyro - d.compass)) > 30 && Math.abs(C.wrap180(360 - d.gyro - d.compass)) < 20; })) {
      settings.alphaSign = -settings.alphaSign; save('settings', settings); note = 'Gyro turn direction was reversed relative to the compass; corrected (alphaSign=' + settings.alphaSign + '). Re-run this test.';
    }
    var rebase = function (i, j) { var b = { value: 0, source: 'reference' }, d = ds[j]; return [b, { value: C.wrap360(d.value - ds[i].value), source: d.source, gyro: d.gyro != null && ds[i].gyro != null ? C.wrap360(d.gyro - (ds[i].gyro || 0)) : null, compass: null }]; };
    var rec = { id: uid(), kind: 'four-orientation', app: VERSION, created: new Date().toISOString(), mode: settings.mode, workflowMs: Date.now() - D4.t0, meta: metaNow(),
      turns: ds, note: note, gps: gpsSummary(c),
      raw: { captures: c.map(function (x) { return { label: x.label, wallStart: x.wallStart, durationMs: x.durationMs, restarts: x.restarts, data: x.raw }; }) },
      derived: c.map(function (x) { return x.derived; }),
      analysis: { four: analyzeCaps(c, ds), pairA: analyzeCaps([c[0], c[2]], rebase(0, 2)), pairB: analyzeCaps([c[1], c[3]], rebase(1, 3)),
        singles: c.map(function (x, i) { return analyzeCaps([x], [{ value: ds[i].value, source: ds[i].source }]); }) } };
    addRecord(rec); renderResult($('dResult'), rec); $('dResult').hidden = false;
    $('dMsg').textContent = note || 'Saved. Compare the rows: pairs and all-four should agree; singles show the device bias.';
    D4.t0 = null;
  }

  /* ---------------- Heading check ---------------- */
  var HC = { sun: null };
  function sunRef() {
    var lat = settings.lat, lon = settings.lon, fx = lastFix(); if (fx) { lat = fx.lat; lon = fx.lon; }
    if (lat == null || lon == null) { $('hcSunTxt').textContent = 'Needs a location: set it in Setup (Get GPS now).'; return; }
    var s = C.solarAzimuth(new Date(), lat, lon), sh = C.wrap360(s.azimuthDeg + 180);
    HC.sun = { lat: lat, lon: lon };
    $('hcRef').value = sh.toFixed(1);
    $('hcSunTxt').textContent = 'Sun azimuth ' + f(s.azimuthDeg, 1) + '°, elevation ' + f(s.elevationDeg, 1) + '°. Shadow of a plumb line points ' + f(sh, 1) + '° true. Lay the phone top along the shadow (pointing away from the sun) and capture within a minute; the bearing is recomputed at capture.' + (s.elevationDeg < 5 ? ' Sun too low for a reliable shadow.' : '');
  }
  function hcCapture() {
    if (!S.on) { startSensors(); return; }
    var expected = num($('hcRef').value); if (expected == null) { $('hcOut').innerHTML = '<p class="warnbox">Enter the known true bearing first.</p>'; return; }
    $('hcBtn').disabled = true; $('hcOut').textContent = 'Hold still…';
    capture('heading').then(function (c) {
      $('hcBtn').disabled = false; if (!c) return;
      var src = 'manual';
      if (HC.sun) { var s = C.solarAzimuth(new Date(), HC.sun.lat, HC.sun.lon); expected = C.wrap360(s.azimuthDeg + 180); src = 'sun-shadow'; $('hcRef').value = expected.toFixed(1); }
      var h = c.derived.heading, d = declNow();
      if (h == null) { $('hcOut').innerHTML = '<p class="warnbox">This phone gave no compass heading.</p>'; return; }
      var off = C.wrap180(h - expected), resMag = d ? C.wrap180(off + d.deg) : null, resTrue = off;
      var rec = { id: uid(), t: new Date().toISOString(), expectedTrueDeg: expected, source: src, observedDeg: h, headingAccDeg: c.derived.headingAccDeg, declination: d,
        offsetDeg: off, residualIfMagneticDeg: resMag, residualIfTrueDeg: resTrue, raw: c.raw };
      checks.push(rec); save('checks', checks);
      var verdict = resMag == null ? 'Set a location to compare with the magnetic hypothesis.' :
        Math.abs(Math.abs(resMag) - Math.abs(resTrue)) < 5 ? 'Inconclusive: both explanations fit within 5°. Repeat with a better reference.' :
        Math.abs(resMag) < Math.abs(resTrue) ? 'Fits MAGNETIC (residual ' + f(resMag, 1) + '° vs ' + f(resTrue, 1) + '°).' : 'Fits TRUE (residual ' + f(resTrue, 1) + '° vs ' + f(resMag, 1) + '°).';
      $('hcOut').innerHTML = '<p>Phone heading ' + f(h, 1) + '° (±' + f(c.derived.headingAccDeg, 0) + '°), reference ' + f(expected, 1) + '° true, difference ' + f(off, 1) + '°' + (d ? ', declination ' + f(d.deg, 2) + '°' : '') + '.</p><p><b>' + esc(verdict) + '</b></p>' +
        '<button class="second" id="hcUseMag">Use: magnetic (verified)</button><button class="second" id="hcUseTrue">Use: true (verified)</button>';
      $('hcUseMag').onclick = function () { setRef('magnetic', rec.id); }; $('hcUseTrue').onclick = function () { setRef('true', rec.id); };
    });
  }
  function setRef(ref, id) { settings.headingRef = ref; settings.headingRefVerified = true; settings.headingRefCheckId = id; save('settings', settings); renderSetup(); $('hcOut').insertAdjacentHTML('beforeend', '<p>North reference set to ' + ref + ' (verified by check ' + esc(id) + ').</p>'); }

  /* ---------------- records + export ---------------- */
  function addRecord(rec) { records.push(rec); if (!save('records', records)) records.pop(); renderRecords(); }
  var CSV_COLS = ['id', 'kind', 'created', 'mode', 'label', 'surface', 'method', 'quality', 'slope_pct', 'slope_sigma_pp', 'downhill_true_deg', 'downhill_raw_deg', 'north_label',
    'downhill_rel_top_deg', 'direction_sigma_deg', 'bias_x_pp', 'bias_y_pp', 'residual_rms_pp', 'turn_deg', 'turn_source', 'turn_gyro_deg', 'turn_compass_deg', 'heading_acc_deg', 'declination_deg',
    'heading_ref', 'heading_ref_verified', 'ref_slope_pct', 'ref_downhill_true_deg', 'slope_err_pp', 'dir_err_deg', 'gps_lat', 'gps_lon', 'gps_best_acc_m', 'workflow_s', 'flags'];
  function csvRows() {
    var out = [];
    records.forEach(function (r) {
      var an = r.analysis, list = r.kind === 'two-capture' ? [['two-capture', an.twoCapture], ['single-uncorrected', an.singleUncorrected], ['single-stored-bias', an.singleStoredBias]]
        : [['four', an.four], ['pair-0-180', an.pairA], ['pair-90-270', an.pairB]].concat((an.singles || []).map(function (s, i) { return ['single-' + (i * 90), s]; }));
      list.forEach(function (p) {
        var a = p[1]; if (!a || !a.ok) return; var e = errVsRef(a, r.meta) || {}, res = a.result;
        out.push([r.id, r.kind, r.created, r.mode, r.meta.label, r.meta.surface, p[0], a.quality, res.slopePct, res.slopeSigmaPct, res.downhillBearingDeg, res.downhillBearingRawDeg, res.northLabel,
          res.downhillRelDeg, res.directionSigmaDeg, a.biasPct ? a.biasPct[0] : null, a.biasPct ? a.biasPct[1] : null, a.residualRmsPct,
          r.turn ? r.turn.used : null, r.turn ? r.turn.source : null, r.turn ? r.turn.gyro : null, r.turn ? r.turn.compass : null, res.headingAccDeg, a.declination ? a.declination.deg : null,
          a.headingRef, a.headingRefVerified, r.meta.refSlopePct, r.meta.refDownhillTrueDeg, e.slopeErrPp, e.dirErrDeg, r.gps ? r.gps.lat : null, r.gps ? r.gps.lon : null, r.gps ? r.gps.bestAccM : null,
          r.workflowMs / 1000, a.flags.join(' ')]);
      });
    });
    return out;
  }
  function csvText() { var q = function (v) { if (v == null) return ''; if (typeof v === 'number') return isFinite(v) ? String(+v.toFixed(6)) : ''; var s = String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    return [CSV_COLS.join(',')].concat(csvRows().map(function (r) { return r.map(q).join(','); })).join('\n') + '\n'; }
  function jsonText() { return JSON.stringify({ schema: 'gs2c-raw/0.1', app: 'Green Survey', version: VERSION, exportedAt: new Date().toISOString(), userAgent: navigator.userAgent,
    settings: settings, sensorInfo: S.info, permissions: S.perm, records: records, headingChecks: checks, biasHistory: biasHist }); }
  function stamp() { var d = new Date(), p = function (n) { return String(n).padStart(2, '0'); }; return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes()); }
  function download(name, text, mime) {
    try {
      var blob = new Blob([text], { type: mime }), file = typeof File === 'function' ? new File([blob], name, { type: mime }) : null;
      if (file && navigator.canShare && navigator.canShare({ files: [file] }) && /iPhone|iPad/.test(navigator.userAgent)) {
        navigator.share({ files: [file], title: name }).then(function () { $('exMsg').textContent = 'Shared ' + name; }, function () { plainDownload(blob, name); });
        return;
      }
      plainDownload(blob, name);
    } catch (e) { $('exMsg').textContent = 'Export failed: ' + e.message + '. Use Copy CSV.'; }
  }
  function plainDownload(blob, name) { var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 4000); $('exMsg').textContent = 'Saved ' + name + ' (' + Math.round(blob.size / 1024) + ' KB)'; }
  function renderRecords() {
    var used = 0; try { for (var k in localStorage) if (k.indexOf(K) === 0) used += (localStorage.getItem(k) || '').length; } catch (e) {}
    $('recCount').textContent = records.length + ' records · ' + checks.length + ' heading checks · ' + Math.round(used / 1024) + ' KB stored' + (used > 4e6 ? ' — nearly full, export and clear' : '');
    var rows = records.slice().reverse().map(function (r) { var a = r.analysis.twoCapture || r.analysis.four; if (!a || !a.ok) return '';
      var e = errVsRef(a, r.meta) || {};
      return '<tr><td>' + esc(r.created.slice(5, 16).replace('T', ' ')) + '</td><td>' + esc(r.meta.label || '') + '<br><span class="sub">' + esc(r.kind) + '</span></td><td>' + f(a.result.slopePct, 2) + ' %</td><td>' + esc(bearingTxt(a)) + '</td><td class="q-' + a.quality + '">' + a.quality +
        '</td><td>' + (e.slopeErrPp != null ? f(e.slopeErrPp, 2) : '') + (e.dirErrDeg != null ? ' / ' + f(e.dirErrDeg, 0) + '°' : '') + '</td></tr>'; });
    $('recTable').innerHTML = '<tr><th>When</th><th>Label</th><th>Slope</th><th>Downhill</th><th>Quality</th><th>Err vs ref</th></tr>' + rows.join('');
  }

  /* ---------------- setup ---------------- */
  function renderSetup() {
    $('sMode').value = settings.mode; $('sHeadRef').value = settings.headingRef;
    $('modeTag').textContent = settings.mode.toUpperCase(); $('refRow').hidden = settings.mode !== 'bench';
    $('sLat').value = settings.lat == null ? '' : settings.lat; $('sLon').value = settings.lon == null ? '' : settings.lon;
    var d = declNow(); $('sDecl').textContent = d ? 'WMM2025 declination here: ' + f(d.deg, 2) + '° (' + (d.deg < 0 ? 'west' : 'east') + ')' : 'No location: true bearings will be withheld if the compass is treated as magnetic.';
    $('sHeadVer').textContent = settings.headingRefVerified ? 'Verified by a heading check (' + settings.headingRefCheckId + ').' : 'Not verified on this phone yet: run the Heading check (4-way test tab).';
    [['tSettle', 'settle'], ['tWin', 'win'], ['tSd', 'sd'], ['tRot', 'rot'], ['tTurnTol', 'turnTol'], ['tTimeout', 'timeout']].forEach(function (p) { $(p[0]).value = settings[p[1]]; });
    var sb = storedBias(); $('biasHist').textContent = biasHist.length ? biasHist.length + ' two-capture estimates; mean x ' + f(sb[0], 2) + ' pp, y ' + f(sb[1], 2) + ' pp; spread x ' + f(C.std(biasHist.map(function (b) { return b.b[0]; })), 2) + ', y ' + f(C.std(biasHist.map(function (b) { return b.b[1]; })), 2) : 'None yet.';
  }
  function renderStatus() {
    var p = [], i = S.info;
    if (!S.on) p.push(['Sensors off', '']);
    else {
      var hz = since(S.motion, 1000).length;
      p.push(['Motion ' + (i.hasAIG ? hz + ' Hz' : 'none'), i.hasAIG && hz > 20 ? 'ok' : 'bad']);
      var o = S.orient.length ? S.orient[S.orient.length - 1] : null;
      p.push([o && o.h != null ? 'Compass ' + (o.ha != null && o.ha >= 0 ? '±' + Math.round(o.ha) + '°' : '±?') : 'No compass', o && o.h != null ? (o.ha != null && o.ha >= 0 && o.ha <= 15 ? 'ok' : 'warn') : 'bad']);
      p.push([i.hasAlpha ? 'Gyro turn ✓' : 'No gyro turn', i.hasAlpha ? 'ok' : 'warn']);
    }
    var fx = lastFix();
    p.push([S.watch == null ? 'GPS off' : fx ? 'GPS ±' + Math.round(fx.acc) + ' m' : 'GPS waiting', S.watch == null ? '' : fx && fx.acc <= 5 ? 'ok' : 'warn']);
    p.push(['North: ' + (settings.headingRef === 'magnetic' ? (declNow() ? 'mag+WMM' : 'mag, no location') : settings.headingRef) + (settings.headingRefVerified ? ' ✓' : ' (unverified)'), settings.headingRefVerified ? 'ok' : 'warn']);
    $('status').innerHTML = p.map(function (x) { return '<span class="pill ' + x[1] + '">' + esc(x[0]) + '</span>'; }).join('');
    if (S.on) $('sensRep').innerHTML = '<table>' + [['Secure context (HTTPS)', i.secure], ['Motion permission', S.perm.motion], ['Orientation permission', S.perm.orient], ['accelerationIncludingGravity', i.hasAIG], ['rotationRate', i.hasRotationRate],
      ['acceleration (no gravity)', i.hasUserAccel], ['event interval (ms)', i.interval], ['alpha (relative yaw)', i.hasAlpha], ['compass heading', i.hasCompass ? i.headingSource : false], ['compass accuracy', i.hasCompassAcc],
      ['event.absolute', i.absolute], ['accel sign convention (face-up)', L.cur ? L.cur.conv.name : '—'], ['geolocation', navigator.geolocation ? (S.gpsErr || (S.watch != null ? 'on' : 'available')) : 'unsupported']]
      .map(function (r) { return '<tr><td>' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td></tr>'; }).join('') + '</table>';
  }

  /* ---------------- dialog ---------------- */
  function showDlg(html, btns) {
    $('dlgTxt').innerHTML = '<p>' + html + '</p>';
    $('dlgBtns').innerHTML = ''; btns.forEach(function (b) { var x = document.createElement('button'); x.className = 'second'; x.textContent = b[0]; x.onclick = function () { $('dlg').classList.remove('on'); if (b[1]) b[1](); }; $('dlgBtns').appendChild(x); });
    $('dlg').classList.add('on');
  }

  /* ---------------- wiring ---------------- */
  Array.prototype.forEach.call(document.querySelectorAll('nav button'), function (b) {
    b.onclick = function () { Array.prototype.forEach.call(document.querySelectorAll('nav button'), function (x) { x.setAttribute('aria-selected', x === b); });
      Array.prototype.forEach.call(document.querySelectorAll('section'), function (s) { s.classList.toggle('on', s.id === b.dataset.tab); });
      if (b.dataset.tab === 'records') renderRecords(); if (b.dataset.tab === 'setup') renderSetup(); };
  });
  $('mBtn').onclick = mStart; $('mCancel').onclick = function () { mReset(); }; $('mForce').onclick = forceCapture;
  $('dBtn').onclick = dStep; $('dCancel').onclick = dReset;
  $('hcBtn').onclick = hcCapture; $('hcSun').onclick = sunRef; $('hcRef').oninput = function () { HC.sun = null; $('hcSunTxt').textContent = ''; };
  $('exJson').onclick = function () { download('green_survey_raw_' + stamp() + '.json', jsonText(), 'application/json'); };
  $('exCsv').onclick = function () { download('green_survey_summary_' + stamp() + '.csv', csvText(), 'text/csv'); };
  $('exCopy').onclick = function () { navigator.clipboard.writeText(csvText()).then(function () { $('exMsg').textContent = 'CSV copied.'; }, function () { $('exMsg').textContent = 'Copy refused by the browser.'; }); };
  $('clearAll').onclick = function () { showDlg('Delete all ' + records.length + ' records, heading checks and bias history from this phone? Export first: this cannot be undone.', [['Cancel'], ['Delete all', function () { records = []; checks = []; biasHist = []; save('records', records); save('checks', checks); save('bias', biasHist); renderRecords(); }]]); };
  $('sMode').onchange = function () { settings.mode = this.value; save('settings', settings); if (settings.mode === 'field' && S.on) startGps(); renderSetup(); };
  $('sHeadRef').onchange = function () { settings.headingRef = this.value; settings.headingRefVerified = false; settings.headingRefCheckId = null; save('settings', settings); renderSetup(); };
  $('sLat').onchange = $('sLon').onchange = function () { settings.lat = num($('sLat').value); settings.lon = num($('sLon').value); save('settings', settings); renderSetup(); };
  $('sGps').onclick = function () { $('sDecl').textContent = 'Waiting for GPS…'; startGps(function (p) { settings.lat = +p.coords.latitude.toFixed(4); settings.lon = +p.coords.longitude.toFixed(4); save('settings', settings); renderSetup(); if (settings.mode !== 'field') stopGps(); }); };
  [['tSettle', 'settle'], ['tWin', 'win'], ['tSd', 'sd'], ['tRot', 'rot'], ['tTurnTol', 'turnTol'], ['tTimeout', 'timeout']].forEach(function (p) { $(p[0]).onchange = function () { var v = num(this.value); if (v != null && v > 0) { settings[p[1]] = v; save('settings', settings); } }; });
  $('biasReset').onclick = function () { biasHist.forEach(function (b) { b.excluded = true; }); save('bias', biasHist); renderSetup(); };
  setInterval(tick, 150); setInterval(renderStatus, 1000);
  renderSetup(); renderStatus(); mReset();
  window.__GS = { S: S, settings: settings, records: function () { return records; }, csvText: csvText, jsonText: jsonText }; // test hook
})();
