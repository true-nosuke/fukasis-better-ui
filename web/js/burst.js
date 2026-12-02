// SPDX-License-Identifier: MIT
// 連射 (BURST) の撮影記録 burst/<名前>.csv を読む. web 版だけの機能.
//   1 行目: # burst <名前>, t0 <UTC>, interval <n> s, frames <n>, ISO <n>, fd <値>, <n> msec, zoom <n>, timestamp <時計>
//   2 行目: frame,name,utc_exposure_start,t_start_s,t_mid_s,dt_prev_s,exposure_ns,iso,fd,same_as_first,sensor_timestamp_ns
//   以降 1 フレーム 1 行. dt_prev_s は 1 枚目だけ空. 最後に # end: ... の行.
// ブラウザでは window.FukasisBurst, Node では require() で使える.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.FukasisBurst = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const COLUMNS = [
    'frame',
    'name',
    'utc_exposure_start',
    't_start_s',
    't_mid_s',
    'dt_prev_s',
    'exposure_ns',
    'iso',
    'fd',
    'same_as_first',
    'sensor_timestamp_ns',
  ];

  function burstError(code, detail) {
    const e = new Error(code + (detail ? ': ' + detail : ''));
    e.code = code;
    e.detail = detail;
    return e;
  }

  const numberOrNull = (s) => {
    if (s === undefined || s === null) return null;
    const v = String(s).trim();
    if (v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };

  // 1 行目のコメントを読む. 読めない項目は null
  function parseHeader(line) {
    const text = String(line || '')
      .replace(/^\s*#\s*/, '')
      .trim();
    const pick = (re) => {
      const m = re.exec(text);
      return m ? m[1] : null;
    };
    const t0 = pick(/\bt0\s+(\S+?)(?:,|\s|$)/i);
    const t0Ms = t0 ? Date.parse(t0) : NaN;
    return {
      text,
      name: pick(/^burst\s+([^,]+?)\s*(?:,|$)/i),
      t0,
      t0Ms: Number.isFinite(t0Ms) ? t0Ms : null,
      intervalS: numberOrNull(pick(/\binterval\s+([-+0-9.eE]+)\s*s\b/i)),
      frames: numberOrNull(pick(/\bframes\s+([0-9]+)/i)),
      iso: numberOrNull(pick(/\bISO\s+([0-9.]+)/i)),
      fd: numberOrNull(pick(/\bfd\s+([-+0-9.eE]+)/i)),
      exposureMs: numberOrNull(pick(/([0-9]+(?:\.[0-9]+)?)\s*msec/i)),
      zoom: numberOrNull(pick(/\bzoom\s+([-+0-9.]+)/i)),
      timestamp: pick(/\btimestamp\s+(\S+)/i),
    };
  }

  // 最後の行 "# end: completed, 5 of 5 frames saved" を読む
  function parseEnd(line) {
    const text = String(line || '')
      .replace(/^\s*#\s*end:\s*/i, '')
      .trim();
    const m = /([0-9]+)\s+of\s+([0-9]+)\s+frames?\s+saved/i.exec(text);
    return {
      text,
      status: (text.split(',')[0] || '').trim() || null,
      saved: m ? Number(m[1]) : null,
      total: m ? Number(m[2]) : null,
    };
  }

  // 撮影記録の csv 全体を読む. 返すのは {header, end, columns, frames}
  //   frames[i] = {frame, name, utcExposureStart, tStartS, tMidS, dtPrevS, exposureNs, iso, fd, sameAsFirst, sensorTimestampNs}
  //   sameAsFirst は true / false / null (空欄). sensorTimestampNs は桁が大きいので文字列のまま
  function parse(text) {
    const lines = String(text || '')
      .replace(/^﻿/, '')
      .split(/\r?\n/);
    let header = null;
    let end = null;
    let columns = null;
    const frames = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('#')) {
        if (/^#\s*burst\b/i.test(line) && !header) header = parseHeader(line);
        else if (/^#\s*end:/i.test(line)) end = parseEnd(line);
        continue;
      }
      const fields = line.split(',').map((f) => f.trim());
      if (!columns) {
        if (fields.includes('frame') && fields.includes('name')) {
          columns = fields;
          continue;
        }
        // 列の見出しが無いときは, 決まった並びとみなす
        columns = COLUMNS;
      }
      const get = (key) => {
        const i = columns.indexOf(key);
        return i >= 0 ? fields[i] : undefined;
      };
      const frame = numberOrNull(get('frame'));
      if (frame === null) continue;
      const same = (get('same_as_first') || '').toLowerCase();
      frames.push({
        frame,
        name: get('name') || '',
        utcExposureStart: get('utc_exposure_start') || '',
        tStartS: numberOrNull(get('t_start_s')),
        tMidS: numberOrNull(get('t_mid_s')),
        dtPrevS: numberOrNull(get('dt_prev_s')),
        exposureNs: numberOrNull(get('exposure_ns')),
        iso: numberOrNull(get('iso')),
        fd: numberOrNull(get('fd')),
        sameAsFirst: same === 'yes' ? true : same === 'no' ? false : null,
        sensorTimestampNs: get('sensor_timestamp_ns') || '',
      });
    }
    if (!frames.length) throw burstError('noFrames');
    return { header: header || parseHeader(''), end, columns: columns || COLUMNS, frames };
  }

  // 露出の条件を確かめる. 返すのは [{frame, name, code, value, expected}]
  //   code: notSame (same_as_first が no), iso / fd / exposure (ヘッダーの値と違う), noTime (t_mid_s が空)
  function checkConditions(parsed) {
    const h = parsed.header || {};
    const issues = [];
    const near = (a, b, tol) => Math.abs(a - b) <= tol;
    for (const f of parsed.frames) {
      const add = (code, value, expected) => issues.push({ frame: f.frame, name: f.name, code, value, expected });
      if (f.sameAsFirst === false) add('notSame', 'no', 'yes');
      if (h.iso !== null && f.iso !== null && !near(f.iso, h.iso, 0.5)) add('iso', f.iso, h.iso);
      if (h.fd !== null && f.fd !== null && !near(f.fd, h.fd, 1e-4)) add('fd', f.fd, h.fd);
      if (h.exposureMs !== null && f.exposureNs !== null) {
        const ms = f.exposureNs / 1e6;
        // ヘッダーは整数 ms のことがあるので, 0.5 ms か 1 % の大きい方まで許す
        if (!near(ms, h.exposureMs, Math.max(0.5, h.exposureMs * 0.01))) add('exposure', ms, h.exposureMs);
      }
      if (f.tMidS === null) add('noTime', '', '');
    }
    return issues;
  }

  // ファイルのパス (フォルダごと選んだときは imgs/test1_001/stacked.tif など) が, どのフレームの画像かを返す.
  //   - ファイル名 (拡張子を除く) がフレーム名と同じ, またはフレーム名 + 区切り (_ - . 空白) で始まる
  //   - 途中のフォルダ名がフレーム名と同じ (アプリの imgs/<名前>/stacked.tif)
  // 当てはまらなければ null
  function frameNameOf(path, names) {
    const parts = String(path || '')
      .split(/[\\/]/)
      .filter(Boolean);
    if (!parts.length) return null;
    const file = parts[parts.length - 1].replace(/\.[^.]*$/, '');
    const dirs = parts.slice(0, -1);
    let best = null;
    for (const name of names) {
      if (!name) continue;
      const hit = file === name || (file.startsWith(name) && /^[_\-. ]/.test(file.slice(name.length))) || dirs.includes(name);
      if (hit && (best === null || name.length > best.length)) best = name;
    }
    return best;
  }

  return { COLUMNS, parseHeader, parseEnd, parse, checkConditions, frameNameOf };
});
