/* Green Survey two-capture core maths, v0.1.0 (research prototype, 18 Dec 2026).
   Pure functions only: no DOM, no sensors. Used by app/index.html and by tests/test_core.js (Node).
   Conventions (see METHOD.md):
   - Device frame: x = right edge of the screen, y = top of the phone, z = out of the screen (W3C DeviceMotion frame).
   - Phone lies SCREEN UP on the surface/board. "Up" vector u = unit reaction-to-gravity in device frame (u_z > 0).
   - Grade vector G (percent) in device frame = 100 * (u_x, u_y) / u_z : points UPHILL, |G| = 100 * tan(tilt).
   - Headings are clockwise from north, degrees. A clockwise device turn delta (seen from above) maps a fixed
     world vector v (device coords) to Rot(+delta) v, Rot = counter-clockwise rotation matrix.
   - Downhill bearing = heading_of_top + atan2(Dx, Dy), D = -G. */
(function (root) {
  'use strict';
  var D2R = Math.PI / 180, R2D = 180 / Math.PI;
  function wrap360(a) { a = a % 360; return a < 0 ? a + 360 : a; }
  function wrap180(a) { a = wrap360(a); return a > 180 ? a - 360 : a; }
  function rot(v, deg) { var c = Math.cos(deg * D2R), s = Math.sin(deg * D2R); return [c * v[0] - s * v[1], s * v[0] + c * v[1]]; }
  function mean(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : NaN; }
  function std(a) { if (a.length < 2) return NaN; var m = mean(a), s = 0; for (var i = 0; i < a.length; i++) s += (a[i] - m) * (a[i] - m); return Math.sqrt(s / (a.length - 1)); }
  function circMean(degs) { var s = 0, c = 0; for (var i = 0; i < degs.length; i++) { s += Math.sin(degs[i] * D2R); c += Math.cos(degs[i] * D2R); } return { mean: wrap360(Math.atan2(s, c) * R2D), R: Math.sqrt(s * s + c * c) / Math.max(1, degs.length) }; }

  /* Detect the sign convention of accelerationIncludingGravity from a face-up window.
     W3C spec: face up => z ~ +9.81 ("spec"). Some iOS versions report the opposite ("inverted"). */
  function detectConvention(samples) {
    var z = mean(samples.map(function (s) { return s[2]; }));
    return { sign: z >= 0 ? 1 : -1, name: z >= 0 ? 'spec(+z up)' : 'inverted(-z up)', meanZ: z };
  }

  /* Reduce a window of raw accelerationIncludingGravity samples [[ax,ay,az],...] (m/s^2) to one capture.
     Normalises each sample (direction only), then averages the unit vectors. */
  function reduceWindow(samples, sign, opts) {
    opts = opts || {};
    var ux = [], uy = [], uz = [], mag = [];
    for (var i = 0; i < samples.length; i++) {
      var a = samples[i], m = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
      if (!(m > 0)) continue;
      mag.push(m); ux.push(sign * a[0] / m); uy.push(sign * a[1] / m); uz.push(sign * a[2] / m);
    }
    var n = ux.length, mx = mean(ux), my = mean(uy), mz = mean(uz), norm = Math.sqrt(mx * mx + my * my + mz * mz);
    var u = [mx / norm, my / norm, mz / norm];
    var G = [100 * u[0] / u[2], 100 * u[1] / u[2]];
    // per-sample scatter in grade units (percent); effective-sample correction k for correlated noise
    var k = opts.corrFactor || 10;
    var sx = 100 * std(ux), sy = 100 * std(uy);
    var half = Math.floor(n / 2), drift = NaN;
    if (n >= 8) {
      var g1 = [100 * mean(ux.slice(0, half)) / mean(uz.slice(0, half)), 100 * mean(uy.slice(0, half)) / mean(uz.slice(0, half))];
      var g2 = [100 * mean(ux.slice(half)) / mean(uz.slice(half)), 100 * mean(uy.slice(half)) / mean(uz.slice(half))];
      drift = Math.hypot(g2[0] - g1[0], g2[1] - g1[1]);
    }
    return { n: n, u: u, G: G, tiltPct: Math.hypot(G[0], G[1]), sampleSdPct: [sx, sy],
      semPct: Math.hypot(sx, sy) / Math.sqrt(Math.max(1, n / k)) / Math.SQRT2, driftPct: drift,
      gMean: mean(mag), gSd: std(mag), faceUp: u[2] > 0 };
  }

  /* Least-squares solve of G_i = Rot(delta_i) T + b over captures.
     caps: [{G:[gx,gy], delta: deg clockwise relative to capture 1}], prior: optional known bias [bx,by] for 1 capture.
     Returns T (true grade in capture-1 device frame, uphill), b (device-fixed bias), residual RMS. */
  function solve(caps, prior) {
    if (!caps.length) return null;
    if (caps.length === 1 || prior) {
      var b0 = prior || [0, 0], acc = [0, 0];
      caps.forEach(function (c) { var t = rot([c.G[0] - b0[0], c.G[1] - b0[1]], -c.delta); acc[0] += t[0]; acc[1] += t[1]; });
      var T1 = [acc[0] / caps.length, acc[1] / caps.length];
      return { T: T1, b: prior ? b0.slice() : null, biasEstimated: false, rms: residualRms(caps, T1, b0), cond: null };
    }
    // Normal equations for p = [Tx, Ty, bx, by]; rows: Gx = c Tx - s Ty + bx ; Gy = s Tx + c Ty + by
    var A = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]], r = [0, 0, 0, 0];
    caps.forEach(function (cp) {
      var c = Math.cos(cp.delta * D2R), s = Math.sin(cp.delta * D2R);
      var rows = [[c, -s, 1, 0, cp.G[0]], [s, c, 0, 1, cp.G[1]]];
      rows.forEach(function (row) { for (var i = 0; i < 4; i++) { r[i] += row[i] * row[4]; for (var j = 0; j < 4; j++) A[i][j] += row[i] * row[j]; } });
    });
    var p = solve4(A, r);
    if (!p) return null;
    var T = [p[0], p[1]], b = [p[2], p[3]];
    return { T: T, b: b, biasEstimated: true, rms: residualRms(caps, T, b), cond: reversalConditioning(caps) };
  }
  function residualRms(caps, T, b) {
    var s = 0;
    caps.forEach(function (c) { var m = rot(T, c.delta); s += Math.pow(c.G[0] - m[0] - b[0], 2) + Math.pow(c.G[1] - m[1] - b[1], 2); });
    return Math.sqrt(s / (2 * caps.length));
  }
  // |mean of unit heading vectors|: 0 = perfectly balanced (bias fully separable), 1 = all same heading (inseparable)
  function reversalConditioning(caps) { var s = 0, c = 0; caps.forEach(function (k) { s += Math.sin(k.delta * D2R); c += Math.cos(k.delta * D2R); }); return Math.hypot(s, c) / caps.length; }
  function solve4(A, r) {
    var M = A.map(function (row, i) { return row.concat([r[i]]); }), n = 4;
    for (var i = 0; i < n; i++) {
      var piv = i; for (var k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[piv][i])) piv = k;
      if (Math.abs(M[piv][i]) < 1e-9) return null;
      var t = M[i]; M[i] = M[piv]; M[piv] = t;
      for (k = 0; k < n; k++) if (k !== i) { var f = M[k][i] / M[i][i]; for (var j = i; j <= n; j++) M[k][j] -= f * M[i][j]; }
    }
    return M.map(function (row, i) { return row[n] / row[i]; });
  }

  /* Convert the solved grade T (capture-1 device frame) to slope + downhill bearing.
     heading1: heading of the phone top at capture 1 (deg, true or magnetic as labelled), may be null. */
  function toResult(T, heading1) {
    var slope = Math.hypot(T[0], T[1]);
    // Exact horizontal angle (clockwise, seen from above) from the phone top to the downhill direction.
    // Small-tilt form is atan2(-Tx, -Ty); the exact form removes the ~tan^2/4 foreshortening (0.05 deg at 6 %).
    var u = [T[0] / 100, T[1] / 100, 1], un = Math.sqrt(u[0] * u[0] + u[1] * u[1] + 1); u = [u[0] / un, u[1] / un, u[2] / un];
    var nh = [-u[0] * u[2], -u[1] * u[2], 1 - u[2] * u[2]], yh = [-u[0] * u[1], 1 - u[1] * u[1], -u[1] * u[2]];
    var cr = cross3(yh, nh), dRel = slope > 0 ? wrap360(Math.atan2(-dot3(u, cr), dot3(yh, nh)) * R2D) : 0;
    return { slopePct: slope, downhillRelDeg: dRel, downhillBearingDeg: heading1 == null ? null : wrap360(heading1 + dRel),
      alongTopPct: T[1], acrossRightPct: T[0] };
  }

  /* Direction uncertainty (1-sigma, deg) from component noise sigmaPct and slope; heading sigma added in quadrature. */
  function directionSigma(slopePct, sigmaPct, headingSigmaDeg) {
    var geo = slopePct > 0 ? Math.atan2(sigmaPct, slopePct) * R2D : 180;
    if (sigmaPct >= slopePct) geo = Math.max(geo, 60);
    return Math.sqrt(geo * geo + Math.pow(headingSigmaDeg || 0, 2));
  }

  var DEFAULT_THRESH = { flatPct: 0.5, lowDirPct: 1.0, reversalWarnDeg: 10, reversalBadDeg: 25, headingAccWarnDeg: 15,
    biasWarnPct: 1.0, maxTiltPct: 15, residualWarnPct: 0.2, driftWarnPct: 0.1 };

  /* Full analysis of a measurement (2 or 4 captures, or 1).
     m: {captures:[{G, delta, heading (abs, deg|null), headingAccDeg, semPct, driftPct, stable, deltaSource}], declinationDeg|null,
         headingRef:'magnetic'|'true'|'unknown', headingRefVerified:bool, priorBias:[bx,by]|null}
     All flags are explicit; nothing is silently substituted. */
  function analyze(m, th) {
    th = Object.assign({}, DEFAULT_THRESH, th || {});
    var caps = m.captures, flags = [];
    var sol = caps.length >= 2 ? solve(caps) : solve(caps, m.priorBias || null);
    if (!sol) return { ok: false, flags: ['SOLVE_FAILED'] };
    // absolute heading of capture-1 frame: circular mean of (heading_i - delta_i)
    var hs = caps.filter(function (c) { return c.heading != null && isFinite(c.heading); });
    var h1 = hs.length ? circMean(hs.map(function (c) { return c.heading - c.delta; })).mean : null;
    var headingTrue = null, northLabel = 'none';
    if (h1 != null) {
      if (m.headingRef === 'true') { headingTrue = h1; northLabel = 'true(device-reported)'; }
      else if (m.headingRef === 'magnetic' && m.declinationDeg != null && isFinite(m.declinationDeg)) { headingTrue = wrap360(h1 + m.declinationDeg); northLabel = 'true(magnetic+WMM2025)'; }
      else { northLabel = m.headingRef === 'magnetic' ? 'magnetic(no declination)' : 'unverified-reference'; flags.push('TRUE_NORTH_UNAVAILABLE'); }
    } else flags.push('NO_HEADING');
    if (h1 != null && !m.headingRefVerified) flags.push('HEADING_REFERENCE_UNVERIFIED');
    var res = toResult(sol.T, headingTrue);
    res.downhillBearingRawDeg = h1 == null ? null : wrap360(h1 + res.downhillRelDeg);
    res.northLabel = northLabel;
    // uncertainty: capture SEMs combined; two-capture halves variance of each component
    var sems = caps.map(function (c) { return c.semPct || 0; });
    var sigma = Math.sqrt(mean(sems.map(function (s) { return s * s; })) / caps.length);
    if (caps.length >= 3) sigma = Math.max(sigma, sol.rms / Math.sqrt(caps.length - 2));
    var hAcc = mean(caps.map(function (c) { return c.headingAccDeg == null || c.headingAccDeg < 0 ? NaN : c.headingAccDeg; }).filter(isFinite));
    res.slopeSigmaPct = sigma;
    res.directionSigmaDeg = directionSigma(res.slopePct, sigma, isFinite(hAcc) ? hAcc : 0);
    res.headingAccDeg = isFinite(hAcc) ? hAcc : null;
    // flags
    if (res.slopePct < th.flatPct) flags.push('FLAT_DIRECTION_UNDEFINED');
    else if (res.slopePct < th.lowDirPct) flags.push('NEAR_FLAT_LOW_DIRECTION_CONFIDENCE');
    if (caps.length === 2) {
      var dev = Math.abs(wrap180(caps[1].delta - 180));
      res.reversalErrorDeg = wrap180(caps[1].delta - 180);
      if (dev > th.reversalBadDeg) flags.push('REVERSAL_OUT_OF_RANGE');
      else if (dev > th.reversalWarnDeg) flags.push('REVERSAL_IMPERFECT');
    }
    if (caps.some(function (c) { return c.deltaSource === 'assumed'; })) flags.push('TURN_ANGLE_ASSUMED');
    if (!isFinite(hAcc)) { if (h1 != null) flags.push('HEADING_ACCURACY_UNKNOWN'); }
    else if (hAcc > th.headingAccWarnDeg) flags.push('HEADING_LOW_ACCURACY');
    if (sol.b && Math.hypot(sol.b[0], sol.b[1]) > th.biasWarnPct) flags.push('LARGE_DEVICE_BIAS');
    if (caps.length === 1 && !m.priorBias) flags.push('SINGLE_CAPTURE_UNCORRECTED');
    if (caps.length >= 3 && sol.rms > th.residualWarnPct) flags.push('INCONSISTENT_ORIENTATIONS');
    if (caps.some(function (c) { return c.stable === false; })) flags.push('UNSTABLE_CAPTURE');
    if (caps.some(function (c) { return c.driftPct > th.driftWarnPct; })) flags.push('DRIFT_DURING_CAPTURE');
    if (caps.some(function (c) { return Math.hypot(c.G[0], c.G[1]) > th.maxTiltPct; })) flags.push('TILT_TOO_LARGE');
    var grade = flags.some(function (f) { return /OUT_OF_RANGE|FAILED|TOO_LARGE|UNSTABLE|FLAT_DIRECTION/.test(f); }) ? 'POOR'
      : flags.some(function (f) { return /IMPERFECT|LOW|NEAR_FLAT|INCONSISTENT|DRIFT|LARGE|UNCORRECTED|ASSUMED|UNKNOWN|UNAVAILABLE|NO_HEADING|UNVERIFIED/.test(f); }) ? 'CHECK' : 'GOOD';
    return { ok: true, method: caps.length + '-capture', T: sol.T, biasPct: sol.b, biasEstimated: sol.biasEstimated,
      residualRmsPct: sol.rms, heading1Deg: h1, headingTrue1Deg: headingTrue, result: res, flags: flags, quality: grade, thresholds: th };
  }

  /* Synthetic forward model (exact 3-D). World: east,north,up. Surface grade W=[We,Wn] percent (uphill vector).
     Device top heading psi (deg clockwise from north). mountTilt=[ax,ay] percent: device-fixed tilt of the phone
     relative to the surface (camera bump, case, board shim). accelBias=[bx,by,bz] m/s^2 additive sensor offset.
     Returns accelerationIncludingGravity in device frame under convention sign (+1 spec / -1 inverted). */
  function synthAccel(W, psi, mountTilt, accelBias, sign, g) {
    g = g || 9.80665;
    var n = norm3([-W[0] / 100, -W[1] / 100, 1]);
    var top = [Math.sin(psi * D2R), Math.cos(psi * D2R), 0];
    var y = norm3(sub3(top, scale3(n, dot3(top, n))));
    var x = cross3(y, n);
    // device-fixed tilt: rotate the device frame relative to the surface frame (small tilt about device axes)
    var mt = mountTilt || [0, 0];
    var zDev = norm3(add3(n, add3(scale3(x, -mt[0] / 100), scale3(y, -mt[1] / 100))));
    var yDev = norm3(sub3(y, scale3(zDev, dot3(y, zDev))));
    var xDev = cross3(yDev, zDev);
    var up = [0, 0, 1];
    var a = [g * dot3(up, xDev), g * dot3(up, yDev), g * dot3(up, zDev)];
    var bb = accelBias || [0, 0, 0];
    var s = sign == null ? 1 : sign;
    var out = [s * a[0] + bb[0], s * a[1] + bb[1], s * a[2] + bb[2]];
    out.headingDeg = wrap360(Math.atan2(yDev[0], yDev[1]) * R2D); // horizontal heading of the device top (what a compass reports)
    return out;
  }
  function dot3(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function add3(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
  function sub3(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
  function scale3(a, k) { return [a[0] * k, a[1] * k, a[2] * k]; }
  function cross3(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function norm3(a) { var m = Math.sqrt(dot3(a, a)); return [a[0] / m, a[1] / m, a[2] / m]; }

  /* Downhill bearing (deg) and slope of a world grade vector W (uphill, percent). */
  function worldTruth(W) { return { slopePct: Math.hypot(W[0], W[1]), downhillBearingDeg: wrap360(Math.atan2(-W[0], -W[1]) * R2D) }; }

  /* ---- WMM2025 declination (geodetic lat/lon deg, height km above ellipsoid, decimal year) ---- */
  function declination(model, lat, lon, hKm, year) {
    var a = 6378.137, f = 1 / 298.257223563, e2 = f * (2 - f), re = 6371.2;
    var phi = lat * D2R, lam = lon * D2R, sp = Math.sin(phi), cp = Math.cos(phi);
    var Rc = a / Math.sqrt(1 - e2 * sp * sp), p = (Rc + hKm) * cp, zz = (Rc * (1 - e2) + hKm) * sp;
    var r = Math.sqrt(p * p + zz * zz), phc = Math.asin(zz / r);
    var dt = year - model.epoch, N = 12, gg = [], hh = [];
    for (var i = 0; i <= N; i++) { gg.push(new Array(N + 1).fill(0)); hh.push(new Array(N + 1).fill(0)); }
    model.coef.forEach(function (c) { gg[c[0]][c[1]] = c[2] + dt * c[4]; hh[c[0]][c[1]] = c[3] + dt * c[5]; });
    function legendre(ph) { // Schmidt semi-normalised P[n][m](sin ph)
      var x = Math.sin(ph), y = Math.cos(ph), P = [];
      for (var n = 0; n <= N; n++) P.push(new Array(N + 1).fill(0));
      P[0][0] = 1;
      for (n = 1; n <= N; n++) {
        P[n][n] = n === 1 ? y : Math.sqrt((2 * n - 1) / (2 * n)) * y * P[n - 1][n - 1];
        for (var m = 0; m < n; m++) {
          var t = (2 * n - 1) * x * P[n - 1][m] - (n >= 2 ? Math.sqrt((n - 1) * (n - 1) - m * m) * P[n - 2][m] : 0);
          P[n][m] = t / Math.sqrt(n * n - m * m);
        }
      }
      return P;
    }
    var P = legendre(phc), hs = 1e-6, Pp = legendre(phc + hs), Pm = legendre(phc - hs);
    var X = 0, Y = 0, Z = 0;
    for (var n = 1; n <= N; n++) {
      var ar = Math.pow(re / r, n + 2);
      for (var m = 0; m <= n; m++) {
        var cm = Math.cos(m * lam), sm = Math.sin(m * lam), gh = gg[n][m] * cm + hh[n][m] * sm;
        var dP = (Pp[n][m] - Pm[n][m]) / (2 * hs);
        X += -ar * gh * dP * -1;            // north: -(1/r) dV/dphi, V = a sum (a/r)^(n+1) gh P
        Y += ar * m * (gg[n][m] * sm - hh[n][m] * cm) * P[n][m] / Math.cos(phc);
        Z += -(n + 1) * ar * gh * P[n][m];
      }
    }
    X = -X; // sign so that X is northward (B = -grad V)
    var psi = phc - phi;
    var Xg = X * Math.cos(psi) - Z * Math.sin(psi);
    return Math.atan2(Y, Xg) * R2D;
  }

  /* NOAA-style solar azimuth (deg clockwise from true north) for an independent true-north reference (shadow method). */
  function solarAzimuth(date, lat, lon) {
    var jd = date.getTime() / 86400000 + 2440587.5, T = (jd - 2451545) / 36525;
    var L0 = wrap360(280.46646 + T * (36000.76983 + 0.0003032 * T)), M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
    var e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
    var C = Math.sin(M * D2R) * (1.914602 - T * (0.004817 + 0.000014 * T)) + Math.sin(2 * M * D2R) * (0.019993 - 0.000101 * T) + Math.sin(3 * M * D2R) * 0.000289;
    var lambda = L0 + C - 0.00569 - 0.00478 * Math.sin((125.04 - 1934.136 * T) * D2R);
    var eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60, eps = eps0 + 0.00256 * Math.cos((125.04 - 1934.136 * T) * D2R);
    var decl = Math.asin(Math.sin(eps * D2R) * Math.sin(lambda * D2R));
    var yv = Math.pow(Math.tan(eps * D2R / 2), 2);
    var eqt = 4 * R2D * (yv * Math.sin(2 * L0 * D2R) - 2 * e * Math.sin(M * D2R) + 4 * e * yv * Math.sin(M * D2R) * Math.cos(2 * L0 * D2R) - 0.5 * yv * yv * Math.sin(4 * L0 * D2R) - 1.25 * e * e * Math.sin(2 * M * D2R));
    var mins = date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60;
    var ha = (mins + eqt + 4 * lon) / 4 - 180;
    var zen = Math.acos(Math.sin(lat * D2R) * Math.sin(decl) + Math.cos(lat * D2R) * Math.cos(decl) * Math.cos(ha * D2R));
    var az = Math.atan2(Math.sin(ha * D2R), Math.cos(ha * D2R) * Math.sin(lat * D2R) - Math.tan(decl) * Math.cos(lat * D2R)) * R2D + 180;
    return { azimuthDeg: wrap360(az), elevationDeg: 90 - zen * R2D };
  }

  function decimalYear(d) { var y = d.getUTCFullYear(), s = Date.UTC(y, 0, 1), e = Date.UTC(y + 1, 0, 1); return y + (d.getTime() - s) / (e - s); }

  var api = { VERSION: '0.1.0', wrap360: wrap360, wrap180: wrap180, rot: rot, mean: mean, std: std, circMean: circMean,
    detectConvention: detectConvention, reduceWindow: reduceWindow, solve: solve, toResult: toResult, analyze: analyze,
    directionSigma: directionSigma, DEFAULT_THRESH: DEFAULT_THRESH, synthAccel: synthAccel, worldTruth: worldTruth,
    declination: declination, solarAzimuth: solarAzimuth, decimalYear: decimalYear };
  if (typeof module !== 'undefined') module.exports = api; else root.GSCore = api;
})(this);
