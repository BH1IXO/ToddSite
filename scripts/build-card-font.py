#!/usr/bin/env python3
# 分享卡片用的字形打包（开发期工具，线上不运行，需要 fontTools）。
# 把字体按指定字重和字符表导出成折线轮廓的紧凑二进制（gzip），线上由 lib/card.js 读取并自行光栅化，
# 这样服务器上不需要任何字体文件、图像库或系统命令。
# 用法：python3 -I scripts/build-card-font.py chars.txt 输出目录 名字=字体路径@字重@all|latin ...
# 例：  名字=/tmp/NotoSansSC.ttf@600@all  geist=/tmp/Geist-600.ttf@@latin
# 二进制格式（小端）：u16 upem, u32 字数；每字 u32 码点, u16 字宽, u8 轮廓数；每轮廓 u16 点数, 点数 x (i16 x, i16 y)
import sys, os, gzip, math, struct
from fontTools.ttLib import TTFont
from fontTools import subset
from fontTools.varLib import instancer
from fontTools.pens.basePen import BasePen

TOL = 1.5  # 曲线折成直线段允许的误差（字体单位，upem=1000 时约 0.15%）


class Flat(BasePen):
    def __init__(self, gs):
        BasePen.__init__(self, gs)
        self.contours, self.cur = [], None

    def _moveTo(self, p):
        self.cur = [p]

    def _lineTo(self, p):
        self.cur.append(p)

    def _curve(self, pts):
        pts = [self._getCurrentPoint()] + list(pts)
        d = sum(math.dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1))
        n = max(2, min(14, math.ceil(math.sqrt(d / (4 * TOL)))))
        for i in range(1, n + 1):
            t = i / n
            q = list(pts)
            while len(q) > 1:
                q = [((1 - t) * a[0] + t * b[0], (1 - t) * a[1] + t * b[1]) for a, b in zip(q, q[1:])]
            self.cur.append(q[0])

    def _qCurveToOne(self, p1, p2):
        self._curve([p1, p2])

    def _curveToOne(self, p1, p2, p3):
        self._curve([p1, p2, p3])

    def _close(self):
        if self.cur and len(self.cur) >= 3:
            self.contours.append(self.cur)
        self.cur = None

    _closePath = _endPath = _close


def want(cp, mode):
    return mode == 'all' or cp < 0x250 or 0x2010 <= cp <= 0x203a


def build(chars, path, wght, mode, dest):
    font = TTFont(path)
    keep = sorted(set(ord(c) for c in chars if want(ord(c), mode)))
    opt = subset.Options()
    opt.layout_features = []
    opt.notdef_outline = False
    sub = subset.Subsetter(opt)
    sub.populate(unicodes=keep)
    sub.subset(font)
    if 'fvar' in font and wght:
        font = instancer.instantiateVariableFont(font, {'wght': float(wght)})
    cmap, gs, hmtx = font.getBestCmap(), font.getGlyphSet(), font['hmtx']
    upem = font['head'].unitsPerEm
    rows = []
    for cp in keep:
        g = cmap.get(cp)
        if not g:
            continue
        pen = Flat(gs)
        gs[g].draw(pen)
        rows.append((cp, hmtx[g][0], pen.contours))
    buf = bytearray(struct.pack('<HI', upem, len(rows)))
    for cp, adv, cs in rows:
        buf += struct.pack('<IHB', cp, adv, len(cs))
        for c in cs:
            pts = []
            for x, y in c:
                q = (round(x), round(y))
                if not pts or pts[-1] != q:
                    pts.append(q)
            buf += struct.pack('<H', len(pts))
            for x, y in pts:
                buf += struct.pack('<hh', x, y)
    with open(dest, 'wb') as f:
        f.write(gzip.compress(bytes(buf), 9))
    print(os.path.basename(dest), 'upem', upem, 'glyphs', len(rows), 'raw', len(buf), 'gz', os.path.getsize(dest))


if __name__ == '__main__':
    chars = open(sys.argv[1], encoding='utf-8').read()
    out = sys.argv[2]
    os.makedirs(out, exist_ok=True)
    for spec in sys.argv[3:]:
        name, rest = spec.split('=', 1)
        path, wght, mode = rest.split('@')
        build(chars, path, wght, mode, os.path.join(out, name + '.bin.gz'))
