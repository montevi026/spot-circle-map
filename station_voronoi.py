"""駅の最寄りエリア（ボロノイ領域）の計算

駅メモ用現在地通知アプリ（~/EkimemoNotifier の Voronoi.kt / Station.kt）と同じ方法で計算する。

- 駅データ: アプリ同梱の stations.csv（station_database, CC BY-SA 4.0 + 手作業での追加分）
- 距離: 緯度・経度の「度」をそのまま平面座標 (x=経度, y=緯度) とみなしたユークリッド距離
  （駅メモ互換データのボロノイ図がこの距離で作られているため）
- 領域: 日本全域を覆う外枠の矩形を、近い駅との垂直二等分線で近い順に切り取る（半平面交差法）。
  領域の最遠頂点までの距離を R としたとき、距離 2R より遠い駅の二等分線は領域に届かないので、
  そこで打ち切っても厳密なボロノイ領域になる。
- 描画用に、長い辺は MAX_EDGE_DEG ごとに分割する（Web 地図のメルカトル上ではわずかに曲がるため）。
"""
import csv
import io
import math
import os
import threading

BOX_MIN_X, BOX_MAX_X = 118.0, 156.0   # 外枠（経度）
BOX_MIN_Y, BOX_MAX_Y = 18.0, 52.0     # 外枠（緯度）
MAX_EDGE_DEG = 0.05

DEFAULT_CSV = os.path.join(os.path.expanduser("~"), "EkimemoNotifier", "app", "src", "main",
                           "assets", "stations.csv")


class Station:
    __slots__ = ("code", "name", "kana", "lat", "lng", "pref", "lines", "closed")

    def __init__(self, code, name, kana, lat, lng, pref, lines, closed):
        self.code, self.name, self.kana = code, name, kana
        self.lat, self.lng, self.pref, self.lines, self.closed = lat, lng, pref, lines, closed

    # ボロノイ計算用の平面座標（Station.kt と同じく度をそのまま使う）
    @property
    def x(self):
        return self.lng

    @property
    def y(self):
        return self.lat

    def to_dict(self):
        return {"code": self.code, "name": self.name, "kana": self.kana, "lat": self.lat,
                "lng": self.lng, "prefecture": self.pref, "lines": self.lines, "closed": self.closed}


def parse_csv(text):
    """StationRepository.kt の StationCsv.parse と同じ規則で読む（# 行と空行は無視、code 重複は先勝ち）"""
    lines = [ln for ln in text.splitlines() if ln.strip() and not ln.lstrip().startswith("#")]
    rows = list(csv.reader(io.StringIO("\n".join(lines))))
    if not rows:
        raise ValueError("駅データ(CSV)が空です")
    header = [h.strip().lstrip("﻿").lower() for h in rows[0]]
    col = {h: i for i, h in enumerate(header)}
    for need in ("code", "name", "lat", "lng"):
        if need not in col:
            raise ValueError("駅データのヘッダに code,name,lat,lng が必要です")

    def get(r, name):
        i = col.get(name, -1)
        return r[i].strip() if 0 <= i < len(r) else ""

    out, seen = [], set()
    for r in rows[1:]:
        code = int(get(r, "code"))
        if code in seen:
            continue
        seen.add(code)
        out.append(Station(code, get(r, "name"), get(r, "name_kana"), float(get(r, "lat")),
                           float(get(r, "lng")), get(r, "prefecture"),
                           [s.strip() for s in get(r, "lines").split("/") if s.strip()],
                           get(r, "closed") == "1"))
    return out


def _clip(px, py, ax, ay, bx, by):
    """凸多角形を「点 a より点 b に近い側」を捨てる半平面で切り取る（Voronoi.kt の clip と同じ）"""
    nx, ny = bx - ax, by - ay
    if nx == 0.0 and ny == 0.0:
        return None
    mx, my = (ax + bx) / 2, (ay + by) / 2
    f = [(x - mx) * nx + (y - my) * ny for x, y in zip(px, py)]
    if not any(v > 0 for v in f):
        return None  # 変化なし
    ox, oy = [], []
    m = len(px)
    for k in range(m):
        k2 = (k + 1) % m
        fa, fb = f[k], f[k2]
        if fa <= 0:
            ox.append(px[k]); oy.append(py[k])
        if (fa <= 0) != (fb <= 0):
            t = fa / (fa - fb)
            ox.append(px[k] + t * (px[k2] - px[k]))
            oy.append(py[k] + t * (py[k2] - py[k]))
    return ox, oy


def _max_dist2(px, py, x, y):
    return max((a - x) ** 2 + (b - y) ** 2 for a, b in zip(px, py))


def compute_cell(stations, i):
    """駅 i のボロノイ領域を [[lat, lng], ...] で返す"""
    si = stations[i]
    x, y = si.x, si.y
    px = [BOX_MIN_X, BOX_MAX_X, BOX_MAX_X, BOX_MIN_X]
    py = [BOX_MIN_Y, BOX_MIN_Y, BOX_MAX_Y, BOX_MAX_Y]
    r2 = _max_dist2(px, py, x, y)
    # 近い順に切り取り、距離 2R を超えたら打ち切る（Voronoi.kt の computeAll と同じ順序・条件）
    order = sorted((((s.x - x) ** 2 + (s.y - y) ** 2), j) for j, s in enumerate(stations) if j != i)
    for d2, j in order:
        if d2 > 4 * r2 * (1 + 1e-6):
            break
        clipped = _clip(px, py, x, y, stations[j].x, stations[j].y)
        if clipped is None:
            continue
        px, py = clipped
        r2 = _max_dist2(px, py, x, y)

    out = []
    for k in range(len(px)):
        k2 = (k + 1) % len(px)
        length = math.hypot(px[k2] - px[k], py[k2] - py[k])
        parts = max(1, math.ceil(length / MAX_EDGE_DEG))
        for s in range(parts):
            t = s / parts
            out.append([round(py[k] + t * (py[k2] - py[k]), 6), round(px[k] + t * (px[k2] - px[k]), 6)])
    return out


class StationIndex:
    """stations.csv を読み込んで保持する（ファイルが更新されたら読み直す）"""

    def __init__(self, path=DEFAULT_CSV):
        self.path = path
        self._mtime = None
        self._stations = []
        self._lock = threading.Lock()

    def stations(self):
        with self._lock:
            mtime = os.path.getmtime(self.path)  # 無ければ OSError
            if mtime != self._mtime:
                with open(self.path, encoding="utf-8") as f:
                    self._stations = parse_csv(f.read())
                self._mtime = mtime
            return self._stations

    def nearest(self, lat, lng, n=8):
        """平面距離（度）で近い順に n 駅"""
        st = self.stations()
        d = sorted(((s.lng - lng) ** 2 + (s.lat - lat) ** 2, j) for j, s in enumerate(st))
        return [(j, math.sqrt(dd)) for dd, j in d[:n]]

    def index_of(self, code):
        for j, s in enumerate(self.stations()):
            if s.code == code:
                return j
        return None
