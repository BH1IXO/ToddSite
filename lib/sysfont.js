'use strict';
// 系统字体读取（零依赖）：直接从 .ttf / .ttc 里取出字形轮廓，供 lib/card.js 光栅化。
// 支持两种轮廓：TrueType 的 glyf/loca（SFNSMono、Menlo）和 OpenType 的 CFF Type2
// （Hiragino Sans GB 的四个面都是 OTTO/CFF，没有 glyf，所以必须自带一个最小 CFF 解释器）。
// 字形按需解析并缓存，不会一次性把 29000 个汉字全读进内存；每次调用返回的点集是
// “字体单位”下的多边形（曲线已折线化），与 lib/card-raster 的 drawGlyph 输入格式一致。
// 字体不存在或解析出错时由调用方 try/catch 后回退到 lib/card-fonts 里的位图字体。
const fs = require('fs');

const tag = (b, o) => b.toString('latin1', o, o + 4);

// TTC 里按序号取某个面；普通 ttf 只有一个面
function faceOffset(b, index) {
  if (tag(b, 0) === 'ttcf') {
    const n = b.readUInt32BE(8);
    return b.readUInt32BE(12 + 4 * Math.min(index, n - 1));
  }
  return 0;
}

function readTables(b, base) {
  const num = b.readUInt16BE(base + 4), t = {};
  for (let i = 0; i < num; i++) {
    const o = base + 12 + i * 16;
    t[tag(b, o)] = { off: b.readUInt32BE(o + 8), len: b.readUInt32BE(o + 12) };
  }
  return t;
}

// cmap：优先 format 12（含辅助平面），否则 format 4。返回 cp -> gid 的查询函数。
function cmapLookup(b, off) {
  const n = b.readUInt16BE(off + 2);
  let best = null;
  for (let i = 0; i < n; i++) {
    const pid = b.readUInt16BE(off + 4 + i * 8), eid = b.readUInt16BE(off + 6 + i * 8);
    const sub = off + b.readUInt32BE(off + 8 + i * 8), fmt = b.readUInt16BE(sub);
    const score = (pid === 3 && eid === 10) || (pid === 0 && eid === 4) ? 3 : (pid === 3 && eid === 1) || (pid === 0 && eid === 3) ? 2 : 0;
    if (fmt !== 12 && fmt !== 4) continue;
    if (!best || score > best.score) best = { sub, fmt, score };
  }
  if (!best) return () => 0;
  if (best.fmt === 12) {
    const sub = best.sub, groups = b.readUInt32BE(sub + 12);
    return cp => {
      let lo = 0, hi = groups - 1;
      while (lo <= hi) {
        const m = (lo + hi) >> 1, o = sub + 16 + m * 12;
        const s = b.readUInt32BE(o), e = b.readUInt32BE(o + 4);
        if (cp < s) hi = m - 1; else if (cp > e) lo = m + 1;
        else return b.readUInt32BE(o + 8) + (cp - s);
      }
      return 0;
    };
  }
  const sub = best.sub, segX2 = b.readUInt16BE(sub + 6), seg = segX2 / 2;
  const endO = sub + 14, startO = endO + segX2 + 2, deltaO = startO + segX2, rangeO = deltaO + segX2;
  return cp => {
    if (cp > 0xffff) return 0;
    let lo = 0, hi = seg - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1, e = b.readUInt16BE(endO + m * 2);
      if (cp > e) lo = m + 1; else hi = m - 1;
    }
    if (lo >= seg) return 0;
    const s = b.readUInt16BE(startO + lo * 2);
    if (cp < s) return 0;
    const delta = b.readInt16BE(deltaO + lo * 2), ro = b.readUInt16BE(rangeO + lo * 2);
    if (!ro) return (cp + delta) & 0xffff;
    const g = b.readUInt16BE(rangeO + lo * 2 + ro + (cp - s) * 2);
    return g ? (g + delta) & 0xffff : 0;
  };
}

// ---------- 曲线折线化 ----------
function quad(out, x0, y0, x1, y1, x2, y2, tol) {
  // 控制点到弦的距离足够小就收工，否则二分
  const dx = x2 - x0, dy = y2 - y0, L = Math.hypot(dx, dy) || 1;
  const d = Math.abs((x1 - x0) * dy - (y1 - y0) * dx) / L;
  if (d * d <= tol * tol * 4) { out.push(x2, y2); return; }
  const x01 = (x0 + x1) / 2, y01 = (y0 + y1) / 2, x12 = (x1 + x2) / 2, y12 = (y1 + y2) / 2;
  const xm = (x01 + x12) / 2, ym = (y01 + y12) / 2;
  quad(out, x0, y0, x01, y01, xm, ym, tol);
  quad(out, xm, ym, x12, y12, x2, y2, tol);
}
function cubic(out, x0, y0, x1, y1, x2, y2, x3, y3, tol) {
  const d1 = Math.abs((x1 - x0) * (y3 - y0) - (y1 - y0) * (x3 - x0)) / (Math.hypot(x3 - x0, y3 - y0) || 1);
  const d2 = Math.abs((x2 - x0) * (y3 - y0) - (y2 - y0) * (x3 - x0)) / (Math.hypot(x3 - x0, y3 - y0) || 1);
  if (Math.max(d1, d2) <= tol * 2) { out.push(x3, y3); return; }
  const x01 = (x0 + x1) / 2, y01 = (y0 + y1) / 2, x12 = (x1 + x2) / 2, y12 = (y1 + y2) / 2;
  const x23 = (x2 + x3) / 2, y23 = (y2 + y3) / 2;
  const xa = (x01 + x12) / 2, ya = (y01 + y12) / 2, xb = (x12 + x23) / 2, yb = (y12 + y23) / 2;
  const xm = (xa + xb) / 2, ym = (ya + yb) / 2;
  cubic(out, x0, y0, x01, y01, xa, ya, xm, ym, tol);
  cubic(out, xm, ym, xb, yb, x23, y23, x3, y3, tol);
}

// ---------- CFF ----------
function cffIndex(b, off) {
  const n = b.readUInt16BE(off);
  if (!n) return { list: [], end: off + 2 };
  const osz = b[off + 2], p = off + 3, os = [];
  for (let i = 0; i <= n; i++) {
    let v = 0;
    for (let k = 0; k < osz; k++) v = v * 256 + b[p + i * osz + k];
    os.push(v);
  }
  const data = p + (n + 1) * osz - 1;
  return { list: os.slice(0, n).map((s, i) => [data + s, data + os[i + 1]]), end: data + os[n] };
}

function cffDict(b, s, e) {
  const d = {}; let st = [], i = s;
  const num = () => {
    const x = b[i];
    if (x === 28) { i += 3; return b.readInt16BE(i - 2); }
    if (x === 29) { i += 5; return b.readInt32BE(i - 4); }
    if (x === 30) { // real
      let t = ''; i++;
      for (; i < e; i++) {
        const y = b[i], hi = y >> 4, lo = y & 15;
        if (hi === 15) break;
        t += '0123456789.EE?-?'[hi] || '';
        if (lo === 15) { i++; break; }
        t += '0123456789.EE?-?'[lo] || '';
      }
      return parseFloat(t) || 0;
    }
    if (x >= 32 && x <= 246) { i++; return x - 139; }
    if (x >= 247 && x <= 250) { i += 2; return (x - 247) * 256 + b[i - 1] + 108; }
    if (x >= 251 && x <= 254) { i += 2; return -(x - 251) * 256 - b[i - 1] - 108; }
    if (x === 255) { i += 5; return b.readInt32BE(i - 4) / 65536; }
    i++; return 0;
  };
  while (i < e) {
    const x = b[i];
    if (x <= 21) {
      i++;
      const op = x === 12 ? 1200 + b[i++] : x;
      d[op] = st; st = [];
    } else st.push(num());
  }
  return d;
}

function loadCFF(b, t) {
  const cff = t['CFF '].off, hdr = b[cff + 2];
  let o = cffIndex(b, cff + hdr).end; // 跳过 Name INDEX
  const tops = cffIndex(b, o); o = tops.end;
  const strings = cffIndex(b, o); o = strings.end;
  const gsubrs = cffIndex(b, o);
  const dict = cffDict(b, tops.list[0][0], tops.list[0][1]);
  const csOff = cff + dict[17][0];
  const charStrings = cffIndex(b, csOff);
  const priv = dict[18] ? { size: dict[18][0], off: cff + dict[18][1] } : null;
  let lsubrs = { list: [] }, biasL = 107, biasG = 107;
  if (priv) {
    const pd = cffDict(b, priv.off, priv.off + priv.size);
    if (pd[19]) lsubrs = cffIndex(b, priv.off + pd[19][0]);
  }
  const bias = n => (n < 1240 ? 107 : n < 33900 ? 1131 : 32768);
  biasL = bias(lsubrs.list.length); biasG = bias(gsubrs.list.length);

  // Type2 charstring 解释：输出若干条折线轮廓（字体单位，y 向上）
  function glyph(gid) {
    if (gid < 0 || gid >= charStrings.list.length) return [];
    const [s0, e0] = charStrings.list[gid];
    const out = [], tol = 0.3;
    let stack = [], nStems = 0, x = 0, y = 0, sx = 0, sy = 0, cur = null, open = false;
    const moveto = (dx, dy) => {
      x += dx; y += dy; sx = x; sy = y;
      cur = [x, y]; out.push(cur); open = true;
    };
    const lineto = (dx, dy) => {
      x += dx; y += dy;
      if (!open) { cur = [x, y]; out.push(cur); open = true; } else cur.push(x, y);
    };
    const close = () => { open = false; };
    const curve = (dx1, dy1, dx2, dy2, dx3, dy3) => {
      const x0 = x, y0 = y;
      quadContext(cur, x0, y0, x0 + dx1, y0 + dy1, x0 + dx1 + dx2, y0 + dy1 + dy2, x0 + dx1 + dx2 + dx3, y0 + dy1 + dy2 + dy3);
      x += dx1 + dx2 + dx3; y += dy1 + dy2 + dy3;
    };
    function quadContext(c, ...pts) { if (!c) return; cubic(c, ...pts, tol); }
    function run(s, e, depth) {
      let i = s;
      const more = () => i < e;
      const subr = (bias, list) => {
        if (!stack.length) return;
        const idx = stack.pop() + bias;
        if (list[idx]) run(list[idx][0], list[idx][1], depth + 1);
      };
      while (more() && depth < 12) {
        const op = b[i++];
        if (op === 12) {
          const op2 = b[i++];
          if (op2 === 35) { // flex: dx1 dy1 dx2 dy2 dx3 dy3 dx4 dy4 dx5 dy5 dx6 dy6 fd
            curve(stack[0], stack[1], stack[2], stack[3], stack[4], stack[5]);
            curve(stack[6], stack[7], stack[8], stack[9], stack[10], stack[11]);
            stack = [];
          } else if (op2 === 34) { // hflex: dx1 dx2 dy2 dx3 dx4 dx5 dx6
            const y0 = y, x0 = x;
            if (cur) {
              cubic(cur, x0, y0, x0 + stack[0], y0, x0 + stack[0] + stack[1], y0 + stack[2], x0 + stack[0] + stack[1] + stack[3], y0, tol);
              const x3 = x0 + stack[0] + stack[1] + stack[3];
              cubic(cur, x3, y0, x3 + stack[4], y0, x3 + stack[4] + stack[5], y0 - stack[2], x3 + stack[4] + stack[5] + stack[6], y0, tol);
            }
            x = x0 + stack[0] + stack[1] + stack[3] + stack[4] + stack[5] + stack[6]; y = y0; stack = [];
          } else if (op2 === 36) { // hflex1: dx1 dy1 dx2 dy2 dx3 dx4 dx5 dy5 dx6
            const y0 = y, x0 = x;
            if (cur) {
              const x3 = x0 + stack[0] + stack[2] + stack[3], y3 = y0 + stack[1] + stack[4];
              cubic(cur, x0, y0, x0 + stack[0], y0 + stack[1], x0 + stack[0] + stack[2], y0 + stack[1] + stack[4], x3, y3, tol);
              cubic(cur, x3, y3, x3 + stack[5], y3, x3 + stack[5] + stack[6], y3 + stack[7], x0 + stack[0] + stack[2] + stack[3] + stack[5] + stack[6] + stack[8], y0, tol);
            }
            x = x0 + stack[0] + stack[2] + stack[3] + stack[5] + stack[6] + stack[8]; y = y0; stack = [];
          } else if (op2 === 37) { // flex1: 5 个相对点 + 最后一维由总位移较大的一维补齐
            let sx = 0, sy = 0;
            for (let k = 0; k < 10; k += 2) { sx += stack[k]; sy += stack[k + 1]; }
            const x0 = x, y0 = y;
            const x3 = x0 + stack[0] + stack[2] + stack[4], y3 = y0 + stack[1] + stack[3] + stack[5];
            const x6 = x3 + stack[6] + stack[8], y6 = y3 + stack[7] + stack[9];
            const fx = Math.abs(sx) > Math.abs(sy) ? x0 + sx : x6;
            const fy = Math.abs(sx) > Math.abs(sy) ? y6 : y0 + sy;
            if (cur) {
              cubic(cur, x0, y0, x0 + stack[0], y0 + stack[1], x0 + stack[0] + stack[2], y0 + stack[1] + stack[3], x3, y3, tol);
              cubic(cur, x3, y3, x3 + stack[6], y3 + stack[7], x3 + stack[6] + stack[8], y3 + stack[7] + stack[9], fx, fy, tol);
            }
            x = fx; y = fy; stack = [];
          } else {
            // 算术/存储类操作在实际字体里极少见，忽略且清栈，避免污染状态
            stack = [];
          }
          continue;
        }
        if (op === 1 || op === 3 || op === 18 || op === 23) { // hstem/vstem/hstemhm/vstemhm
          if (stack.length & 1) stack = stack.slice(1);
          nStems += stack.length >> 1; stack = [];
        } else if (op === 19 || op === 20) { // hintmask/cntrmask
          if (stack.length) { if (stack.length & 1) stack = stack.slice(1); nStems += stack.length >> 1; stack = []; }
          i += (nStems + 7) >> 3;
        } else if (op === 21) { // rmoveto
          if (stack.length > 2) stack = stack.slice(1);
          close(); moveto(stack[0] || 0, stack[1] || 0); stack = [];
        } else if (op === 22) { // hmoveto
          if (stack.length > 1) stack = stack.slice(1);
          close(); moveto(stack[0] || 0, 0); stack = [];
        } else if (op === 4) { // vmoveto
          if (stack.length > 1) stack = stack.slice(1);
          close(); moveto(0, stack[0] || 0); stack = [];
        } else if (op === 5) { // rlineto
          for (let k = 0; k + 1 < stack.length; k += 2) lineto(stack[k], stack[k + 1]);
          stack = [];
        } else if (op === 6 || op === 7) { // hlineto/vlineto
          let horiz = op === 6;
          for (let k = 0; k < stack.length; k++) {
            if (horiz) lineto(stack[k], 0); else lineto(0, stack[k]);
            horiz = !horiz;
          }
          stack = [];
        } else if (op === 8) { // rrcurveto
          for (let k = 0; k + 5 < stack.length; k += 6) curve(stack[k], stack[k + 1], stack[k + 2], stack[k + 3], stack[k + 4], stack[k + 5]);
          stack = [];
        } else if (op === 24) { // rcurveline
          let k = 0;
          for (; k + 8 <= stack.length; k += 6) curve(stack[k], stack[k + 1], stack[k + 2], stack[k + 3], stack[k + 4], stack[k + 5]);
          if (k + 1 < stack.length) lineto(stack[k], stack[k + 1]);
          stack = [];
        } else if (op === 25) { // rlinecurve
          let k = 0;
          for (; stack.length - k > 6; k += 2) lineto(stack[k], stack[k + 1]);
          if (k + 5 < stack.length) curve(stack[k], stack[k + 1], stack[k + 2], stack[k + 3], stack[k + 4], stack[k + 5]);
          stack = [];
        } else if (op === 26 || op === 27) { // vvcurveto/hhcurveto
          let k = 0, dx1 = 0, dy1 = 0;
          if (stack.length & 1) { if (op === 26) dx1 = stack[k++]; else dy1 = stack[k++]; }
          for (; k + 3 < stack.length; k += 4) {
            if (op === 26) curve(dx1, stack[k], stack[k + 1], stack[k + 2], 0, stack[k + 3]);
            else curve(stack[k], dy1, stack[k + 1], stack[k + 2], stack[k + 3], 0);
            dx1 = dy1 = 0;
          }
          stack = [];
        } else if (op === 30 || op === 31) { // vhcurveto/hvcurveto
          let k = 0, horiz = op === 31;
          while (k + 3 < stack.length) {
            let d1, d2;
            if (horiz) { d1 = stack[k]; d2 = stack[k + 3]; } else { d1 = stack[k + 3]; d2 = stack[k]; }
            if (k + 4 < stack.length && stack.length - k === 5) {
              const extra = stack[k + 4];
              if (horiz) curve(stack[k], 0, stack[k + 1], stack[k + 2], extra, stack[k + 3]);
              else curve(0, stack[k], stack[k + 1], stack[k + 2], stack[k + 3], extra);
              k += 5; break;
            }
            if (horiz) curve(stack[k], 0, stack[k + 1], stack[k + 2], 0, stack[k + 3]);
            else curve(0, stack[k], stack[k + 1], stack[k + 2], stack[k + 3], 0);
            void d1; void d2;
            horiz = !horiz; k += 4;
          }
          stack = [];
        } else if (op === 10) { subr(biasL, lsubrs.list); }
        else if (op === 29) { subr(biasG, gsubrs.list); }
        else if (op === 11) { return; }
        else if (op === 14) { close(); return; }
        else if (op === 28) { i += 2; stack.push(b.readInt16BE(i - 2)); }
        else if (op === 255) { i += 4; stack.push(b.readInt32BE(i - 4) / 65536); }
        else if (op >= 32 && op <= 246) stack.push(op - 139);
        else if (op >= 247 && op <= 250) { stack.push((op - 247) * 256 + b[i] + 108); i++; }
        else if (op >= 251 && op <= 254) { stack.push(-(op - 251) * 256 - b[i] - 108); i++; }
        // 其余操作码（保留/未定义）直接跳过
      }
    }
    run(s0, e0, 0);
    // 去掉点数不足 3 的退化轮廓
    const cs = [];
    for (const p of out) if (p.length >= 6) cs.push(p);
    return cs;
  }
  return { upem: 1000, glyph };
}

// ---------- TrueType glyf ----------
function loadGlyf(b, t) {
  const head = t.head.off, maxp = t.maxp.off;
  const upem = b.readUInt16BE(head + 18), longLoca = b.readInt16BE(head + 50) === 1;
  const numGlyphs = b.readUInt16BE(maxp + 4);
  const loca = t.loca.off, glyf = t.glyf.off;
  const locaAt = g => longLoca ? b.readUInt32BE(loca + g * 4) : b.readUInt16BE(loca + g * 2) * 2;
  const cache = new Map();

  function contourPoints(s, e, depth) {
    // 返回 [{x,y,on}] 的轮廓数组
    if (s >= e) return [];
    const nc = b.readInt16BE(s);
    if (nc >= 0) {
      const endPts = [];
      for (let i = 0; i < nc; i++) endPts.push(b.readUInt16BE(s + 10 + i * 2));
      if (!nc) return [];
      const nPts = endPts[nc - 1] + 1;
      let p = s + 10 + nc * 2, il = b.readUInt16BE(p); p += 2 + il;
      const flags = new Uint8Array(nPts);
      for (let i = 0; i < nPts; i++) {
        const f = b[p++]; flags[i] = f;
        if (f & 8) { const r = b[p++]; for (let k = 0; k < r; k++) flags[i + k] = f; i += r; }
      }
      const xs = new Int32Array(nPts), ys = new Int32Array(nPts);
      let v = 0;
      for (let i = 0; i < nPts; i++) {
        const f = flags[i];
        if (f & 2) { v += (f & 16) ? b[p] : -b[p]; p++; } else if (!(f & 16)) { v += b.readInt16BE(p); p += 2; }
        xs[i] = v;
      }
      v = 0;
      for (let i = 0; i < nPts; i++) {
        const f = flags[i];
        if (f & 4) { v += (f & 32) ? b[p] : -b[p]; p++; } else if (!(f & 32)) { v += b.readInt16BE(p); p += 2; }
        ys[i] = v;
      }
      const cs = []; let st = 0;
      for (const en of endPts) {
        const c = [];
        for (let i = st; i <= en; i++) c.push({ x: xs[i], y: ys[i], on: !!(flags[i] & 1) });
        cs.push(c); st = en + 1;
      }
      return cs;
    }
    // 复合字形
    let p = s + 10, cs = [];
    if (depth > 4) return cs;
    for (;;) {
      const f = b.readUInt16BE(p), gi = b.readUInt16BE(p + 2); p += 4;
      let dx, dy;
      if (f & 1) { dx = b.readInt16BE(p); dy = b.readInt16BE(p + 2); p += 4; }
      else { dx = b.readInt8(p); dy = b.readInt8(p + 1); p += 2; }
      if (!(f & 2)) { dx = 0; dy = 0; }                       // 点位匹配锚定，极罕见，按 0 偏移
      let a = 1, bb = 0, c = 0, d = 1;                        // 变换矩阵（F2Dot14）
      if (f & 8) { const sc = b.readInt16BE(p) / 16384; p += 2; a = d = sc; }
      else if (f & 64) { a = b.readInt16BE(p) / 16384; d = b.readInt16BE(p + 2) / 16384; p += 4; }
      else if (f & 128) { a = b.readInt16BE(p) / 16384; bb = b.readInt16BE(p + 2) / 16384; c = b.readInt16BE(p + 4) / 16384; d = b.readInt16BE(p + 6) / 16384; p += 8; }
      const sub = outline(gi, depth + 1);
      for (const ct of sub) cs.push(ct.map(q => ({ x: a * q.x + c * q.y + dx, y: bb * q.x + d * q.y + dy, on: q.on })));
      if (!(f & 32)) break;
    }
    return cs;
  }

  function outline(gid, depth) {
    if (gid < 0 || gid >= numGlyphs) return [];
    const s = locaAt(gid), e = locaAt(gid + 1);
    if (s >= e) return [];
    return contourPoints(glyf + s, glyf + e, depth || 0);
  }

  function glyph(gid) {
    if (cache.has(gid)) return cache.get(gid);
    const cs = [];
    for (const c of outline(gid)) {
      const n = c.length;
      if (!n) continue;
      // 两个连续的控制点之间补一个隐含的曲线上点，之后只需处理 直线/二次曲线
      const pts = [];
      for (let k = 0; k < n; k++) {
        const a = c[k], b = c[(k + 1) % n];
        pts.push(a);
        if (!a.on && !b.on) pts.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, on: true });
      }
      let start = pts.findIndex(q => q.on);
      if (start < 0) { start = 0; pts.unshift({ x: pts[0].x, y: pts[0].y, on: true }); }
      const out = [pts[start].x, pts[start].y];
      let prev = pts[start];
      for (let k = 1; k < pts.length; k++) {
        const q = pts[(start + k) % pts.length];
        if (q.on) { out.push(q.x, q.y); prev = q; }
        else {
          const nxt = pts[(start + k + 1) % pts.length];
          quad(out, prev.x, prev.y, q.x, q.y, nxt.x, nxt.y, 0.3);
          prev = nxt; k++;
        }
      }
      if (out.length >= 6) cs.push(out);
    }
    cache.set(gid, cs);
    return cs;
  }
  return { upem, glyph };
}

// 打开一个字体面，返回 { upem, cmap(cp)->gid, glyph(gid)->cs, adv(gid), g: {get(cp)} }
function open(file, faceIndex) {
  const b = fs.readFileSync(file);
  const base = faceOffset(b, faceIndex || 0);
  const t = readTables(b, base);
  const cm = cmapLookup(b, t.cmap.off);
  let impl;
  if (t['CFF ']) impl = loadCFF(b, t);
  else if (t.glyf && t.loca) impl = loadGlyf(b, t);
  else throw new Error('不支持的字体轮廓：' + file);

  const hhea = t.hhea.off, nH = b.readUInt16BE(hhea + 34);
  const adv = gid => {
    const i = Math.min(gid, nH - 1);
    return i < 0 ? 0 : b.readUInt16BE(t.hmtx.off + i * 4);
  };
  const shapes = new Map(); // cp -> 轮廓（card-raster 需要的是 cs 数组）
  const g = {
    get(cp) {
      const gid = cm(cp);
      if (!gid) return null;
      if (!shapes.has(cp)) shapes.set(cp, impl.glyph(gid));
      const cs = shapes.get(cp);
      if (!cs.length) return { adv: adv(gid), cs: [] }; // 空白字形（空格等）
      return { adv: adv(gid), cs };
    },
  };
  return { upem: impl.upem, g, gid: cm, outline: impl.glyph, adv };
}

module.exports = { open };
