// SPDX-License-Identifier: MIT
// 実行: node --test web/test/drift.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../js/core.js');
const solar = require('../js/solar.js');
const burst = require('../js/burst.js');
const drift = require('../js/drift.js');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

// 再現できる乱数 (-0.5 – 0.5)
function random(seed) {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647 - 0.5;
  };
}

// ---------------------------------------------------------------- 撮影記録 (burst.js)

test('撮影記録: test1.csv のフレームとヘッダーを読む', () => {
  const p = burst.parse(fixture('test1.csv'));
  assert.equal(p.frames.length, 5);
  assert.equal(p.header.name, 'test1');
  assert.equal(p.header.t0, '2026-12-02T07:56:27.341925Z');
  assert.equal(p.header.t0Ms, Date.parse('2026-12-02T07:56:27.341925Z'));
  assert.equal(p.header.intervalS, 1);
  assert.equal(p.header.frames, 5);
  assert.equal(p.header.iso, 3200);
  assert.equal(p.header.fd, -1.74);
  assert.equal(p.header.exposureMs, 100);
  assert.equal(p.header.zoom, 0);
  assert.equal(p.header.timestamp, 'REALTIME');
  assert.deepEqual(
    p.frames.map((f) => f.name),
    ['test1_001', 'test1_002', 'test1_003', 'test1_004', 'test1_005']
  );
  assert.deepEqual(
    p.frames.map((f) => f.tMidS),
    [0.106289, 1.659808, 3.420565, 5.106892, 6.89118]
  );
  // 1 枚目の dt_prev_s は空欄
  assert.equal(p.frames[0].dtPrevS, null);
  assert.equal(p.frames[1].dtPrevS, 1.553519);
  assert.equal(p.frames[0].exposureNs, 100000000);
  assert.equal(p.frames[0].iso, 3200);
  assert.equal(p.frames[0].fd, -1.74);
  assert.equal(p.frames[0].sameAsFirst, true);
  assert.equal(p.frames[0].sensorTimestampNs, '1764662187398214000');
  // 最後の # end: 行
  assert.equal(p.end.status, 'completed');
  assert.equal(p.end.saved, 5);
  assert.equal(p.end.total, 5);
  assert.deepEqual(burst.checkConditions(p), []);
});

test('撮影記録: 条件の違うフレームを見つける. CRLF・BOM・列の並びが違っても読める', () => {
  const text =
    '\uFEFF# burst sun, t0 2026-12-02T03:00:00Z, interval 1.5 s, frames 3, ISO 100, fd -1.700000, 2 msec, zoom 0, timestamp BOOTTIME\r\n' +
    'name,frame,t_mid_s,dt_prev_s,exposure_ns,iso,fd,same_as_first\r\n' +
    'sun_001,1,0.1,,2000000,100,-1.700000,yes\r\n' +
    'sun_002,2,1.7,1.6,2000000,200,-1.700000,no\r\n' +
    'sun_003,3,,1.5,3000000,100,-1.600000,yes\r\n' +
    '# end: stopped, 3 of 10 frames saved\r\n';
  const p = burst.parse(text);
  assert.equal(p.frames.length, 3);
  assert.equal(p.header.intervalS, 1.5);
  assert.equal(p.header.exposureMs, 2);
  assert.equal(p.end.status, 'stopped');
  assert.equal(p.end.saved, 3);
  const issues = burst.checkConditions(p).map((i) => i.name + ':' + i.code);
  assert.deepEqual(issues, ['sun_002:notSame', 'sun_002:iso', 'sun_003:fd', 'sun_003:exposure', 'sun_003:noTime']);
  assert.throws(() => burst.parse('# burst x\n# end: completed\n'), /noFrames/);
});

test('撮影記録: ファイル名やフォルダ名からフレームを決める', () => {
  const names = ['test1_001', 'test1_002', 'test1_010'];
  assert.equal(burst.frameNameOf('test1_001.tif', names), 'test1_001');
  assert.equal(burst.frameNameOf('test1_002_stacked.tiff', names), 'test1_002');
  assert.equal(burst.frameNameOf('imgs/test1_010/stacked.tif', names), 'test1_010');
  assert.equal(burst.frameNameOf('C:\\data\\imgs\\test1_002\\stacked.tif', names), 'test1_002');
  // test1_0010 は test1_001 ではない
  assert.equal(burst.frameNameOf('test1_0010.tif', names), null);
  assert.equal(burst.frameNameOf('other.tif', names), null);
});

// ---------------------------------------------------------------- 位置 (drift.js)

test('赤緯・ドリフトの速さ・視直径', () => {
  const dec2 = drift.solarDeclination(Date.parse('2026-12-02T07:56:27Z'));
  assert.ok(Math.abs(dec2 - -21.9) < 0.4, String(dec2));
  assert.ok(Math.abs(drift.solarDeclination(Date.parse('2026-06-21T12:00:00Z')) - 23.44) < 0.3);
  assert.ok(Math.abs(drift.solarDeclination(Date.parse('2026-03-20T12:00:00Z'))) < 0.6);
  const v = drift.driftRate(dec2);
  assert.ok(Math.abs(v - 13.95) < 0.1, String(v));
  // 12 月初めの視直径は 1,950″ 前後, 7 月初めは 1,890″ 前後
  assert.ok(Math.abs(drift.solarDiameterArcsec(Date.parse('2026-12-02T00:00:00Z')) - 1946) < 5);
  assert.ok(Math.abs(drift.solarDiameterArcsec(Date.parse('2026-07-04T00:00:00Z')) - 1888) < 5);

  const p = burst.parse(fixture('test1.csv'));
  const x = drift.positions(p.frames.map((f) => f.tMidS), 14, null);
  assert.equal(x[0], 0);
  assert.ok(Math.abs(x[1] - 14 * (1.659808 - 0.106289)) < 1e-9);
  // 実際の間隔は 1.5 – 1.8 s なので, 14″/s では隣どうしが 20″ を超える
  const gaps = drift.coverageGaps(x, [0, 1, 2, 3, 4], 20);
  assert.equal(gaps.length, 4);
  assert.equal(drift.coverageGaps(x, [0, 1, 2, 3, 4], 30).length, 0);
});

// ---------------------------------------------------------------- 比の当てはめ

test('参照値: 光球 5778 K 基準のプランク比', () => {
  const r = (nm, T) => drift.planckRatio(nm, T, 5778);
  const near = (a, b) => Math.abs(a - b) < 0.0015;
  assert.ok(near(r(500, 4200), 0.153), String(r(500, 4200)));
  assert.ok(near(r(600, 4200), 0.208), String(r(600, 4200)));
  assert.ok(near(r(650, 4200), 0.233), String(r(650, 4200)));
  assert.ok(near(r(500, 4000), 0.109) && near(r(600, 4000), 0.156) && near(r(650, 4000), 0.179));
  assert.ok(near(r(500, 4500), 0.242) && near(r(600, 4500), 0.304) && near(r(650, 4500), 0.332));
});

function synthRatio(tSpot, tPhot, noise, seed) {
  const rand = random(seed);
  const x = [];
  const y = [];
  for (let nm = 450; nm <= 670; nm += 0.5) {
    x.push(nm);
    y.push(drift.planckRatio(nm, tSpot, tPhot) * (1 + noise * rand()));
  }
  return { x, y };
}

test('比の当てはめ: 合成したプランク比 (4200 K / 5778 K) + 雑音から 4200 K ± 100 K を戻す', () => {
  for (const seed of [1, 7, 42]) {
    const { x, y } = synthRatio(4200, 5778, 0.1, seed);
    const free = drift.fitRatio(x, y, 5778);
    const fixed = drift.fitRatio(x, y, 5778, { freeScale: false });
    assert.ok(Math.abs(free.temperature - 4200) < 100, `free ${seed}: ${free.temperature}`);
    assert.ok(Math.abs(fixed.temperature - 4200) < 100, `fixed ${seed}: ${fixed.temperature}`);
    assert.ok(free.sigma > 0 && free.sigma < 100, String(free.sigma));
    assert.ok(Math.abs(free.scale - 1) < 0.2, String(free.scale));
    assert.equal(free.atBoundary, false);
  }
  // 雑音が無ければほぼ一致
  const { x, y } = synthRatio(4200, 5778, 0, 1);
  assert.ok(Math.abs(drift.fitRatio(x, y, 5778).temperature - 4200) < 1);
  assert.throws(() => drift.fitRatio([500, 600], [0.1, 0.2], 5778), /tooFewPoints/);
});

// ---------------------------------------------------------------- 分類と全体

// ドリフト走査の合成データ: 光球 (縁で暗くなる) の中を黒点が 2 フレームだけ通る
function synthScan(options = {}) {
  const { tPhot = 5778, tSpot = 4200, n = 40, spotAt = [20, 21], offDisk = [0, 1, 38, 39], noise = 0.01, seed = 3 } = options;
  const limbOf = options.limb || ((i) => 0.85 + 0.15 * Math.sin((Math.PI * i) / (n - 1))); // 縁の減光 (緩やか)
  const rand = random(seed);
  const spectra = [];
  for (let i = 0; i < n; i++) {
    const limb = limbOf(i);
    const wavelength = [];
    const intensity = [];
    for (let nm = 420; nm <= 690; nm += 0.5) {
      let v = solar.planckShape(nm, tPhot) * limb;
      if (spotAt.includes(i)) v = solar.planckShape(nm, tSpot) * limb;
      if (offDisk.includes(i)) v *= 0.02;
      for (const m of solar.MASKS) v *= 1 - 0.5 * Math.exp(-Math.pow((nm - m.nm) / 1.2, 2));
      wavelength.push(nm);
      intensity.push(v * 1000 * (1 + noise * rand()));
    }
    spectra.push({ wavelength, intensity });
  }
  return spectra;
}

test('分類: 暗いフレームを黒点に, 円盤の外を除外にする', () => {
  const spectra = synthScan();
  const values = spectra.map((s) => drift.integratedIntensity(s, 450, 670));
  const skip = values.map((_, i) => i === 10); // 条件違いのフレーム
  const c = drift.classify(values, skip);
  const of = (cls) => c.classes.map((v, i) => (v === cls ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(of('spot'), [20, 21]);
  assert.deepEqual(of('excluded'), [0, 1, 10, 38, 39]);
  assert.equal(c.reasons[10], 'skip');
  assert.equal(c.reasons[0], 'offDisk');
  // 光球の平均に使うのは黒点の近くだけ
  const near = drift.photFrames(c.classes, 3);
  assert.deepEqual(near, [17, 18, 19, 22, 23, 24]);
  assert.equal(drift.photFrames(c.classes, 0).length, 40 - 5 - 2);
});

test('分類: 縁に向かって急に暗くなっても (縁の減光), 黒点にしない', () => {
  // 円盤の中心からの距離 r に対して I = 0.4 + 0.6 cos θ (端のフレームは r = 0.97 あたり)
  const n = 30;
  const limb = (i) => {
    const r = Math.abs(i - (n - 1) / 2) / ((n - 1) / 2) * 0.97;
    return 0.4 + 0.6 * Math.sqrt(1 - r * r);
  };
  const spectra = synthScan({ n, spotAt: [12], offDisk: [], limb });
  const values = spectra.map((s) => drift.integratedIntensity(s, 450, 670));
  const c = drift.classify(values, null);
  assert.deepEqual(
    c.classes.map((v, i) => (v === 'spot' ? i : -1)).filter((i) => i >= 0),
    [12]
  );
});

test('全体: 合成した走査から光球と黒点の温度を出し, csv に書ける', () => {
  const spectra = synthScan();
  const values = spectra.map((s) => drift.integratedIntensity(s, 450, 670));
  const { classes } = drift.classify(values, null);
  const r = drift.analyze(spectra, classes);
  assert.equal(r.tPhotSource, 'measured');
  assert.ok(Math.abs(r.tPhot - 5778) < 60, String(r.tPhot));
  assert.ok(Math.abs(r.fit.temperature - 4200) < 100, String(r.fit.temperature));
  assert.ok(Math.abs(r.fitFixed.temperature - 4200) < 100, String(r.fitFixed.temperature));
  assert.equal(r.perFrame.length, 2);
  for (const p of r.perFrame) assert.ok(Math.abs(p.fit.temperature - 4200) < 150, String(p.fit.temperature));
  // 吸収線のまわりは当てはめに使わない
  r.ratio.x.forEach((nm, i) => assert.equal(r.ratio.used[i], !solar.MASKS.some((m) => nm >= m.from && nm <= m.to)));
  // 参照の波長での実測値
  assert.ok(Math.abs(r.referenceMeasured[0] - drift.planckRatio(500, 4200, r.tPhot)) < 0.02);
  assert.equal(r.reference.length, 8);
  assert.deepEqual(r.warnings, []);

  const csv = drift.toCsv(r, {
    source: 'synth',
    header: '# burst synth, t0 2026-12-02T00:00:00Z',
    frames: classes.map((cls, i) => ({ frame: i + 1, name: 'f' + i, tMidS: i, dtPrevS: i ? 1 : null, x: i * 14, intensity: values[i], cls })),
  });
  const lines = csv.split('\n');
  assert.equal(lines[0], '# FUKASIS drift-scan sunspot temperature estimate');
  assert.ok(lines.some((l) => /^T_spot_K,4[12]\d\d\.\d$/.test(l)));
  assert.ok(lines.includes('frame,name,t_mid_s,dt_prev_s,x_arcsec,intensity,class,T_spot_frame_K'));
  assert.ok(lines.includes('wavelength/nm,photosphere,spot,ratio,ratio_fit,used_in_fit'));
});

test('全体: 光球の温度が出せないときは 5778 K を使い, 手で決めた値も使える', () => {
  const spectra = synthScan();
  const values = spectra.map((s) => drift.integratedIntensity(s, 450, 670));
  const { classes } = drift.classify(values, null);
  const fallback = drift.analyze(spectra, classes, { photUsable: false });
  assert.equal(fallback.tPhotSource, 'fallback');
  assert.equal(fallback.tPhot, 5778);
  assert.deepEqual(fallback.warnings.map((w) => w.code), ['tPhotFallback']);
  const manual = drift.analyze(spectra, classes, { tPhot: 5600 });
  assert.equal(manual.tPhotSource, 'manual');
  assert.equal(manual.tPhot, 5600);
  // 光球の推定が 5800 K から大きく外れたら警告する
  const hot = drift.analyze(synthScan({ tPhot: 7000, tSpot: 5000 }), classes);
  assert.ok(hot.warnings.some((w) => w.code === 'tPhotOff'));
  assert.throws(() => drift.analyze(spectra, classes.map(() => 'phot')), /noSpotFrames/);
});

test('core.extract の scale で正規化する前の強度に戻せる (フレームの明るさを比べられる)', () => {
  const cal = { t: [51, 189, 241, 271], c: [435.8, 546.1, 587.6, 611.6] };
  const light = core.synthImage(12345, true);
  const darkImg = core.synthImage(777, false);
  const a = core.extract(core.subtract(light, darkImg), cal, null, 390, { noSensitivity: true });
  const half = core.subtract(light, darkImg);
  half.data = half.data.map((v) => v / 2);
  const b = core.extract(half, cal, null, 390, { noSensitivity: true });
  assert.ok(a.scale > 0);
  assert.ok(Math.abs(b.scale / a.scale - 0.5) < 1e-6);
  assert.deepEqual(b.intensity.map((v) => v.toFixed(6)), a.intensity.map((v) => v.toFixed(6)));
});
