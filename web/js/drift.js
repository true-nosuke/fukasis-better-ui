// SPDX-License-Identifier: MIT
// ドリフト走査 (追尾を止めて太陽をスリットに横切らせながら連射) の解析. web 版だけの機能.
//   - 位置: x = v × (t_mid − t_ref) [″], v = 15.04 × cos δ [″/s]. δ は撮影日から計算 (手で上書きできる)
//   - 分類: 各フレームの積算強度を, 近くのフレームの中央値と比べて 光球 / 黒点 / 除外 に分ける (手で直せる)
//   - 比: R(λ) = 黒点の平均 / 光球の平均. 装置の感度ムラは割り算で消える
//   - 温度: R(λ) に B(λ, T) / B(λ, T_phot) を当てはめて T_spot を出す. T_phot は光球の平均スペクトルを
//           solar.js の estimate() に通した値 (使えなければ 5778 K)
// ブラウザでは window.FukasisDrift, Node では require() で使える (solar.js が先に要る).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./solar.js'));
  } else {
    root.FukasisDrift = factory(root.FukasisSolar);
  }
})(typeof self !== 'undefined' ? self : this, function (solar) {
  'use strict';

  // 日周運動の角速度 (″/s, 赤道上). 15.04 × cos δ が太陽の像が東西に動く速さ
  const SIDEREAL_RATE = 15.04;
  // 太陽の半径 (″, 1 au のとき)
  const SUN_RADIUS_AU = 959.63;

  const DEFAULTS = {
    minNm: 450, // 比と当てはめに使う波長の範囲
    maxNm: 670,
    slitArcsec: 20, // スリットの帯の幅 (″)
    baselineHalf: 7, // 分類: 近くのフレームとして使う, 前後のフレーム数
    spotRatio: 0.92, // 分類: 近くのフレームから決めた基準に対する比がこれより小さければ黒点
    offRatio: 0.08, // 分類: 全体の中央値に対する比がこれより小さければ円盤の外 (除外). 本影は 0.2 前後なので, それより十分小さく
    photWindow: 10, // 光球の平均に使うのは, 黒点のフレームから前後この数までの光球 (0 なら光球すべて)
    tMin: 2000, // 黒点の温度を探す範囲 (K)
    tMax: 9000,
    tPhotFallback: solar.SUN_TEFF,
    tPhotWarnK: 500, // 光球の温度が 5800 K からこれ以上ずれたら警告する
    tPhotExpected: 5800,
    referenceNm: [500, 600, 650],
    referenceT: [3800, 3900, 4000, 4100, 4200, 4300, 4400, 4500],
    referenceHalfNm: 3, // 参照の波長での実測値は, ±この幅の平均
  };

  function driftError(code, detail) {
    const e = new Error(code + (detail ? ': ' + detail : ''));
    e.code = code;
    e.detail = detail;
    return e;
  }

  // ---------------------------------------------------------------- 太陽の位置

  // 太陽の赤緯 (度). NOAA の近似式 (誤差 0.1° 程度). ms は UTC のミリ秒
  function solarDeclination(ms) {
    const d = new Date(ms);
    const start = Date.UTC(d.getUTCFullYear(), 0, 1);
    const year = Date.UTC(d.getUTCFullYear() + 1, 0, 1) - start;
    const g = (2 * Math.PI * (ms - start - 12 * 3600e3)) / year; // 1 月 1 日の正午が 0
    const rad =
      0.006918 -
      0.399912 * Math.cos(g) +
      0.070257 * Math.sin(g) -
      0.006758 * Math.cos(2 * g) +
      0.000907 * Math.sin(2 * g) -
      0.002697 * Math.cos(3 * g) +
      0.00148 * Math.sin(3 * g);
    return (rad * 180) / Math.PI;
  }

  // 太陽までの距離 (au) と視直径 (″)
  function solarDistanceAu(ms) {
    const days = ms / 86400e3 + 2440587.5 - 2451545.0;
    const g = ((357.529 + 0.98560028 * days) * Math.PI) / 180;
    return 1.00014 - 0.01671 * Math.cos(g) - 0.00014 * Math.cos(2 * g);
  }
  function solarDiameterArcsec(ms) {
    return (2 * SUN_RADIUS_AU) / solarDistanceAu(ms);
  }

  // 像の動く速さ (″/s)
  function driftRate(declinationDeg) {
    return SIDEREAL_RATE * Math.cos((declinationDeg * Math.PI) / 180);
  }

  // 各フレームの東西の位置 (″). tRef が null なら先頭のフレーム (t_mid が読めた最初のもの) を 0 とする
  function positions(tMid, rate, tRef) {
    let ref = tRef;
    if (ref === null || ref === undefined || !Number.isFinite(ref)) ref = tMid.find((v) => Number.isFinite(v));
    return tMid.map((t) => (Number.isFinite(t) && Number.isFinite(ref) ? rate * (t - ref) : NaN));
  }

  // 隣り合うフレームの移動量が帯の幅を超えたところ (そこはスリットが通らなかった隙間がある).
  // order は時刻の順に並んだ添字. 返すのは [{from, to, dx}] (from, to は添字)
  function coverageGaps(x, order, slitArcsec) {
    const gaps = [];
    for (let k = 1; k < order.length; k++) {
      const a = order[k - 1];
      const b = order[k];
      const dx = Math.abs(x[b] - x[a]);
      if (dx > slitArcsec) gaps.push({ from: a, to: b, dx });
    }
    return gaps;
  }

  // ---------------------------------------------------------------- 分類

  function median(values) {
    const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    if (!v.length) return NaN;
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
  }

  // スペクトルの積算強度 (minNm - maxNm の中の平均. 波長の点の数によらない)
  function integratedIntensity(spectrum, minNm, maxNm) {
    if (!spectrum) return NaN;
    let sum = 0;
    let n = 0;
    for (let i = 0; i < spectrum.wavelength.length; i++) {
      const nm = spectrum.wavelength[i];
      const v = spectrum.intensity[i];
      if (nm >= minNm && nm <= maxNm && Number.isFinite(v)) {
        sum += v;
        n++;
      }
    }
    return n ? sum / n : NaN;
  }

  // 点 [[j, v], ...] に最小二乗で当てた 2 次式 (点が 4 つ以下なら直線) の, j = at での値
  function trendAt(points, at) {
    const n = points.length;
    if (n === 1) return points[0][1];
    const deg = n >= 5 ? 2 : 1;
    const size = deg + 1;
    // 正規方程式 (u = j − at として, u = 0 での値が定数項)
    const m = [];
    for (let r = 0; r < size; r++) m.push(new Array(size + 1).fill(0));
    for (const [j, v] of points) {
      const u = j - at;
      const pw = [1, u, u * u];
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) m[r][c] += pw[r] * pw[c];
        m[r][size] += pw[r] * v;
      }
    }
    // ガウスの消去法
    for (let c = 0; c < size; c++) {
      let piv = c;
      for (let r = c + 1; r < size; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r;
      [m[c], m[piv]] = [m[piv], m[c]];
      if (Math.abs(m[c][c]) < 1e-12) return median(points.map((p) => p[1]));
      for (let r = 0; r < size; r++) {
        if (r === c) continue;
        const f = m[r][c] / m[c][c];
        for (let k = c; k <= size; k++) m[r][k] -= f * m[c][k];
      }
    }
    return m[0][size] / m[0][0];
  }

  // 積算強度 values から 光球 'phot' / 黒点 'spot' / 除外 'excluded' に分ける.
  // skip[i] が真のフレーム (条件違い・画像なし) は 'excluded' のまま.
  // 返すのは {classes, reasons, ratio, median}. reasons は 除外の理由 ('skip' | 'offDisk'), ratio は近くのフレームから決めた基準に対する比
  function classify(values, skip, options) {
    const o = Object.assign({}, DEFAULTS, options);
    const n = values.length;
    const classes = new Array(n).fill('excluded');
    const reasons = new Array(n).fill(null);
    const ratio = new Array(n).fill(NaN);
    const global = median(values.filter((v, i) => !(skip && skip[i])));
    const onDisk = [];
    for (let i = 0; i < n; i++) {
      if ((skip && skip[i]) || !Number.isFinite(values[i])) {
        reasons[i] = 'skip';
        continue;
      }
      if (!(values[i] >= o.offRatio * global)) {
        reasons[i] = 'offDisk';
        continue;
      }
      onDisk.push(i);
    }
    // 基準は, 円盤の中の前後のフレーム (自分は除く) に当てた 2 次式の, 自分の位置での値.
    // 中央値でなく式にするのは, 縁の減光のような滑らかな変化を基準の側に入れるため (端のフレームでも片側から延ばせる).
    // 近くに別の黒点があると式が下がるので, 式より spotRatio 以上暗い点を除いて当て直す
    for (let k = 0; k < onDisk.length; k++) {
      let near = [];
      for (let j = Math.max(0, k - o.baselineHalf); j <= Math.min(onDisk.length - 1, k + o.baselineHalf); j++) {
        if (j !== k) near.push([j, values[onDisk[j]]]);
      }
      let base = NaN;
      for (let pass = 0; pass < 3 && near.length; pass++) {
        base = trendAt(near, k);
        const line = near.map(([j]) => trendAt(near, j));
        const kept = near.filter(([, v], m) => !(v < o.spotRatio * line[m]));
        if (kept.length === near.length || kept.length < 2) break;
        near = kept;
      }
      const i = onDisk[k];
      ratio[i] = Number.isFinite(base) && base > 0 ? values[i] / base : 1;
      classes[i] = ratio[i] < o.spotRatio ? 'spot' : 'phot';
    }
    return { classes, reasons, ratio, median: global };
  }

  // 光球の平均に使うフレーム. 黒点のフレームから前後 photWindow 以内の光球 (無ければ光球すべて)
  function photFrames(classes, photWindow) {
    const all = [];
    const spots = [];
    classes.forEach((c, i) => {
      if (c === 'phot') all.push(i);
      if (c === 'spot') spots.push(i);
    });
    if (!(photWindow > 0) || !spots.length) return all;
    const near = all.filter((i) => spots.some((s) => Math.abs(s - i) <= photWindow));
    return near.length ? near : all;
  }

  // ---------------------------------------------------------------- スペクトル

  function sortedSpectrum(s) {
    const order = s.wavelength.map((_, i) => i).filter((i) => Number.isFinite(s.wavelength[i]));
    order.sort((a, b) => s.wavelength[a] - s.wavelength[b]);
    return { wavelength: order.map((i) => s.wavelength[i]), intensity: order.map((i) => s.intensity[i]) };
  }

  function interpolate(xs, ys, v) {
    const n = xs.length;
    if (!n || !(v >= xs[0] && v <= xs[n - 1])) return NaN;
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] <= v) lo = mid;
      else hi = mid;
    }
    if (xs[hi] === xs[lo]) return ys[lo];
    return ys[lo] + ((v - xs[lo]) * (ys[hi] - ys[lo])) / (xs[hi] - xs[lo]);
  }

  // スペクトルの平均. 波長の格子は 1 本目に合わせる (同じ校正・同じ 0次光なら格子は同じ)
  function meanSpectrum(spectra) {
    const list = spectra.filter(Boolean).map(sortedSpectrum);
    if (!list.length) return null;
    const grid = list[0].wavelength;
    const intensity = grid.map((nm, i) => {
      let sum = 0;
      let n = 0;
      for (let k = 0; k < list.length; k++) {
        const v = k === 0 ? list[0].intensity[i] : interpolate(list[k].wavelength, list[k].intensity, nm);
        if (Number.isFinite(v)) {
          sum += v;
          n++;
        }
      }
      return n ? sum / n : NaN;
    });
    return { wavelength: grid.slice(), intensity, count: list.length };
  }

  // R(λ) = 黒点 / 光球. 範囲の中の点だけ. used は吸収線のまわりでなく, 光球が正の点
  function ratioSpectrum(spot, phot, options) {
    const o = Object.assign({}, DEFAULTS, options);
    const masks = (options && options.masks) || solar.MASKS;
    const s = sortedSpectrum(spot);
    const x = [];
    const y = [];
    const used = [];
    for (let i = 0; i < s.wavelength.length; i++) {
      const nm = s.wavelength[i];
      if (nm < o.minNm || nm > o.maxNm) continue;
      const p = interpolate(phot.wavelength, phot.intensity, nm);
      if (!(p > 0) || !Number.isFinite(s.intensity[i])) continue;
      if (x.length && nm === x[x.length - 1]) continue;
      x.push(nm);
      y.push(s.intensity[i] / p);
      used.push(!solar.isMasked(nm, masks));
    }
    return { x, y, used, masks };
  }

  // プランク関数の比 B(λ, T) / B(λ, T_phot)
  function planckRatio(nm, T, tPhot) {
    return solar.planckShape(nm, T) / solar.planckShape(nm, tPhot);
  }

  // T を決めたときの最小二乗. freeScale なら R = A × B/B_phot の A も決める (A = 1 に固定もできる)
  function ratioResidual(x, y, T, tPhot, freeScale) {
    let smm = 0;
    let smy = 0;
    for (let i = 0; i < x.length; i++) {
      const m = planckRatio(x[i], T, tPhot);
      smm += m * m;
      smy += m * y[i];
    }
    const A = freeScale ? smy / smm : 1;
    let chi2 = 0;
    for (let i = 0; i < x.length; i++) {
      const d = y[i] - A * planckRatio(x[i], T, tPhot);
      chi2 += d * d;
    }
    return { A, chi2 };
  }

  // R(λ) に B(λ, T) / B(λ, T_phot) を当てはめる. x, y は使う点だけ.
  // options.freeScale (既定 true): 強度の倍率 A も当てはめる (混光や平均の取り方で全体の明るさがずれても形で決まる).
  //   false なら A = 1 (比の絶対値も使う).
  // 返すのは {temperature, sigma, scale, chi2, rms, n, atBoundary, tPhot}
  function fitRatio(x, y, tPhot, options) {
    const o = Object.assign({ freeScale: true }, DEFAULTS, options);
    const n = x.length;
    const p = o.freeScale ? 2 : 1;
    if (n < 5) throw driftError('tooFewPoints', String(n));
    if (!(tPhot > 0)) throw driftError('badPhotTemperature', String(tPhot));
    const f = (lnT) => ratioResidual(x, y, Math.exp(lnT), tPhot, o.freeScale).chi2;
    const lo = Math.log(o.tMin);
    const hi = Math.log(o.tMax);
    const steps = 400;
    let best = 0;
    let bestChi = Infinity;
    for (let k = 0; k <= steps; k++) {
      const chi = f(lo + ((hi - lo) * k) / steps);
      if (chi < bestChi) {
        bestChi = chi;
        best = k;
      }
    }
    let a = lo + ((hi - lo) * Math.max(0, best - 1)) / steps;
    let b = lo + ((hi - lo) * Math.min(steps, best + 1)) / steps;
    const g = (Math.sqrt(5) - 1) / 2;
    let c = b - g * (b - a);
    let d = a + g * (b - a);
    let fc = f(c);
    let fd = f(d);
    for (let it = 0; it < 100 && b - a > 1e-10; it++) {
      if (fc < fd) {
        b = d;
        d = c;
        fd = fc;
        c = b - g * (b - a);
        fc = f(c);
      } else {
        a = c;
        c = d;
        fc = fd;
        d = a + g * (b - a);
        fd = f(d);
      }
    }
    const T = Math.exp((a + b) / 2);
    const { A, chi2 } = ratioResidual(x, y, T, tPhot, o.freeScale);
    // 誤差: χ² の T についての曲率から. σ² = 2 s² / (d²χ²/dT²), s² = χ² / (n − p)
    const h = T * 1e-3;
    const curv = (ratioResidual(x, y, T + h, tPhot, o.freeScale).chi2 - 2 * chi2 + ratioResidual(x, y, T - h, tPhot, o.freeScale).chi2) / (h * h);
    const s2 = n > p ? chi2 / (n - p) : NaN;
    const sigma = curv > 0 ? Math.sqrt((2 * s2) / curv) : NaN;
    const edge = (o.tMax - o.tMin) * 0.002;
    return {
      temperature: T,
      sigma,
      scale: A,
      chi2,
      rms: Math.sqrt(chi2 / n),
      n,
      atBoundary: T - o.tMin < edge || o.tMax - T < edge,
      tPhot,
      freeScale: o.freeScale,
    };
  }

  // 参照表: 各温度での B(λ, T) / B(λ, T_phot)
  function referenceTable(tPhot, options) {
    const o = Object.assign({}, DEFAULTS, options);
    return o.referenceT.map((T) => ({ T, r: o.referenceNm.map((nm) => planckRatio(nm, T, tPhot)) }));
  }

  // 参照の波長での実測の R (±halfNm の, 吸収線でない点の平均)
  function ratioAt(ratio, nm, halfNm) {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < ratio.x.length; i++) {
      if (!ratio.used[i] || Math.abs(ratio.x[i] - nm) > halfNm) continue;
      sum += ratio.y[i];
      n++;
    }
    return n ? sum / n : NaN;
  }

  function usedPoints(ratio) {
    const x = [];
    const y = [];
    for (let i = 0; i < ratio.x.length; i++) {
      if (!ratio.used[i]) continue;
      x.push(ratio.x[i]);
      y.push(ratio.y[i]);
    }
    return { x, y };
  }

  // まとめて解析する.
  //   spectra[i]: フレーム i のスペクトル {wavelength, intensity} (強度は正規化していない値) か null
  //   classes[i]: 'phot' | 'spot' | 'excluded'
  //   options: DEFAULTS に加えて
  //     tPhot: 光球の温度を手で決めるとき (K). 無ければ光球の平均を solar.estimate() に通す
  //     photUsable: false なら estimate() を使わない (感度校正をしていないときなど) → tPhotFallback
  // 返すのは {phot, spot, photIndices, spotIndices, ratio, fit, fitFixed, tPhot, tPhotSource, photEstimate,
  //          photError, perFrame, reference, referenceMeasured, warnings, options}
  function analyze(spectra, classes, options) {
    const o = Object.assign({}, DEFAULTS, options);
    const warnings = [];
    const spotIndices = classes.map((c, i) => (c === 'spot' && spectra[i] ? i : -1)).filter((i) => i >= 0);
    const photIndices = photFrames(
      classes.map((c, i) => (spectra[i] ? c : 'excluded')),
      o.photWindow
    );
    if (!photIndices.length) throw driftError('noPhotFrames');
    if (!spotIndices.length) throw driftError('noSpotFrames');
    const phot = meanSpectrum(photIndices.map((i) => spectra[i]));
    const spot = meanSpectrum(spotIndices.map((i) => spectra[i]));

    // 光球の温度
    let tPhot = null;
    let tPhotSource = 'fallback';
    let photEstimate = null;
    let photError = null;
    if (Number.isFinite(o.tPhot) && o.tPhot > 0) {
      tPhot = o.tPhot;
      tPhotSource = 'manual';
    } else if (o.photUsable !== false) {
      try {
        photEstimate = solar.estimate(phot.wavelength, phot.intensity, { minNm: o.minNm, maxNm: o.maxNm, masks: o.masks });
        if (!photEstimate.full.atBoundary && Number.isFinite(photEstimate.full.temperature)) {
          tPhot = photEstimate.full.temperature;
          tPhotSource = 'measured';
        } else {
          photError = 'boundary';
        }
      } catch (e) {
        photError = e.code || e.message;
      }
    } else {
      photError = 'noSensitivity';
    }
    if (tPhot === null) {
      tPhot = o.tPhotFallback;
      warnings.push({ code: 'tPhotFallback', detail: photError });
    }
    if (photEstimate && Math.abs(photEstimate.full.temperature - o.tPhotExpected) > o.tPhotWarnK) {
      warnings.push({ code: 'tPhotOff', detail: photEstimate.full.temperature });
    }

    const ratio = ratioSpectrum(spot, phot, o);
    const pts = usedPoints(ratio);
    const fit = fitRatio(pts.x, pts.y, tPhot, Object.assign({}, o, { freeScale: true }));
    const fitFixed = fitRatio(pts.x, pts.y, tPhot, Object.assign({}, o, { freeScale: false }));
    if (fit.atBoundary) warnings.push({ code: 'boundary', detail: o.tMin + ' – ' + o.tMax });

    // 個別のフレームのまま比を取る (光球は同じ平均)
    const perFrame = spotIndices.map((i) => {
      try {
        const r = ratioSpectrum(spectra[i], phot, o);
        const p = usedPoints(r);
        return { index: i, fit: fitRatio(p.x, p.y, tPhot, Object.assign({}, o, { freeScale: true })) };
      } catch (e) {
        return { index: i, fit: null, error: e.code || e.message };
      }
    });

    return {
      phot,
      spot,
      photIndices,
      spotIndices,
      ratio,
      fit,
      fitFixed,
      tPhot,
      tPhotSource,
      photEstimate,
      photError,
      perFrame,
      reference: referenceTable(tPhot, o),
      referenceMeasured: o.referenceNm.map((nm) => ratioAt(ratio, nm, o.referenceHalfNm)),
      model: (nm) => fit.scale * planckRatio(nm, fit.temperature, tPhot),
      modelFixed: (nm) => planckRatio(nm, fitFixed.temperature, tPhot),
      warnings,
      options: o,
    };
  }

  // ---------------------------------------------------------------- csv

  const csvField = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const num = (v, digits) => (Number.isFinite(v) ? v.toFixed(digits) : '');
  const sig = (v) => (Number.isFinite(v) ? v.toPrecision(6) : '');

  // 結果を csv にする (solar.js の toCsv と同じ作り). 前半は「項目,値」, 空行のあとにフレームの表,
  // もう 1 つ空行のあとに波長ごとの 光球, 黒点, 比, 当てはめ, 使ったか.
  // info は {source, header, t0, declination, rate, slitArcsec, frames: [{frame, name, tMidS, dtPrevS, x, intensity, cls}]}
  function toCsv(result, info) {
    info = info || {};
    const o = result.options;
    const rows = [
      ['# FUKASIS drift-scan sunspot temperature estimate'],
      ['item', 'value'],
      ['source', info.source],
      ['observation', (info.header || '').split(/\r?\n/)[0].trim()],
      ['t0_utc', info.t0],
      ['declination_deg', num(info.declination, 3)],
      ['drift_rate_arcsec_s', num(info.rate, 4)],
      ['slit_arcsec', info.slitArcsec],
      ['range_nm', o.minNm + '-' + o.maxNm],
      ['masked_nm', result.ratio.masks.map((m) => m.label + ' ' + m.from + '-' + m.to).join('; ')],
      ['phot_frames', result.photIndices.length],
      ['spot_frames', result.spotIndices.length],
      ['T_phot_K', num(result.tPhot, 1)],
      ['T_phot_source', result.tPhotSource],
      ['T_phot_estimate_K', result.photEstimate ? num(result.photEstimate.full.temperature, 1) : ''],
      ['T_spot_K', num(result.fit.temperature, 1)],
      ['T_spot_sigma_K', num(result.fit.sigma, 1)],
      ['T_spot_scale', sig(result.fit.scale)],
      ['T_spot_rms', sig(result.fit.rms)],
      ['T_spot_points', result.fit.n],
      ['T_spot_fixed_scale_K', num(result.fitFixed.temperature, 1)],
      ['T_spot_fixed_scale_rms', sig(result.fitFixed.rms)],
    ];
    o.referenceNm.forEach((nm, k) => rows.push(['R_' + nm + 'nm', sig(result.referenceMeasured[k])]));
    rows.push(['note', 'stray photospheric light makes T_spot too high; wavelength calibration errors do not cancel in the ratio']);
    rows.push([]);
    rows.push(['frame', 'name', 't_mid_s', 'dt_prev_s', 'x_arcsec', 'intensity', 'class', 'T_spot_frame_K']);
    const per = new Map(result.perFrame.map((p) => [p.index, p.fit]));
    (info.frames || []).forEach((f, i) => {
      const fit = per.get(i);
      rows.push([f.frame, f.name, f.tMidS, f.dtPrevS === null ? '' : f.dtPrevS, num(f.x, 2), sig(f.intensity), f.cls, fit ? num(fit.temperature, 1) : '']);
    });
    rows.push([]);
    rows.push(['wavelength/nm', 'photosphere', 'spot', 'ratio', 'ratio_fit', 'used_in_fit']);
    const r = result.ratio;
    for (let i = 0; i < r.x.length; i++) {
      const nm = r.x[i];
      rows.push([
        nm.toFixed(3),
        sig(interpolate(result.phot.wavelength, result.phot.intensity, nm)),
        sig(interpolate(result.spot.wavelength, result.spot.intensity, nm)),
        sig(r.y[i]),
        sig(result.model(nm)),
        r.used[i] ? 1 : 0,
      ]);
    }
    return rows.map((row) => row.map(csvField).join(',')).join('\n') + '\n';
  }

  return {
    SIDEREAL_RATE,
    DEFAULTS,
    solarDeclination,
    solarDistanceAu,
    solarDiameterArcsec,
    driftRate,
    positions,
    coverageGaps,
    median,
    integratedIntensity,
    classify,
    photFrames,
    meanSpectrum,
    ratioSpectrum,
    planckRatio,
    fitRatio,
    referenceTable,
    ratioAt,
    analyze,
    toCsv,
  };
});
