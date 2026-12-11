"""ローカル編集用サーバー（Python 標準ライブラリのみ）

    python server.py            # http://localhost:8000 を開く
    python server.py 8080       # ポート指定

このサーバー経由でアクセスしたときだけ編集機能が有効になります。
docs/ フォルダは GitHub Pages で公開され、そちらは閲覧専用になります。
編集後は画面の「公開サイトへアップロード」ボタン（または publish.bat）で反映します。
"""
import http.server
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime

import station_voronoi

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(BASE, "docs")
DATA = os.path.join(ROOT, "data", "events.json")
HOST = "127.0.0.1"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
ALLOWED_HOSTS = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}
# API キーなど、GitHub に上げない設定（.gitignore 済み）
CONFIG_LOCAL = os.path.join(BASE, "config.local.json")


def load_local_config():
    try:
        with open(CONFIG_LOCAL, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def validate(data):
    if not isinstance(data, dict) or not isinstance(data.get("events"), list):
        raise ValueError("events が配列ではありません")
    for e in data["events"]:
        if not isinstance(e.get("id"), str) or not isinstance(e.get("name"), str):
            raise ValueError("イベントの id / name が不正です")
        if not _num(e.get("defaultRadius")) or e["defaultRadius"] <= 0:
            raise ValueError(f"イベント「{e['name']}」の defaultRadius が不正です")
        # 開催期間（任意）: "YYYY-MM-DD"
        for k in ("startDate", "endDate"):
            if k in e and not (isinstance(e[k], str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", e[k])):
                raise ValueError(f"イベント「{e['name']}」の {k} が不正です")
        if "startDate" in e and "endDate" in e and e["endDate"] < e["startDate"]:
            raise ValueError(f"イベント「{e['name']}」の終了日が開始日より前です")
        if not isinstance(e.get("spots"), list):
            raise ValueError(f"イベント「{e['name']}」の spots が配列ではありません")
        for s in e["spots"]:
            if not isinstance(s.get("id"), str) or not isinstance(s.get("name"), str):
                raise ValueError("スポットの id / name が不正です")
            if not (_num(s.get("lat")) and -90 <= s["lat"] <= 90 and
                    _num(s.get("lng")) and -180 <= s["lng"] <= 180):
                raise ValueError(f"スポット「{s['name']}」の座標が不正です")
            if not _num(s.get("radius")) or s["radius"] <= 0:
                raise ValueError(f"スポット「{s['name']}」の radius が不正です")
            # 駅スポット: 最寄りエリア（ボロノイ領域）の多角形を持つ
            if "area" in s:
                a = s["area"]
                if not (isinstance(a, list) and len(a) >= 3 and all(
                        isinstance(p, list) and len(p) == 2 and _num(p[0]) and _num(p[1]) for p in a)):
                    raise ValueError(f"スポット「{s['name']}」の area が不正です")
                st = s.get("station")
                if not (isinstance(st, dict) and isinstance(st.get("code"), int) and isinstance(st.get("name"), str)):
                    raise ValueError(f"スポット「{s['name']}」の station が不正です")


# ---------- GitHub Pages へのアップロード（git commit & push） ----------
class PublishError(Exception):
    pass


PUBLISH_LOCK = threading.Lock()


def git(*args, check=True):
    try:
        r = subprocess.run(
            ["git", "-c", "core.quotepath=false", *args], cwd=BASE,
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
        )
    except FileNotFoundError:
        raise PublishError("git が見つかりません")
    except subprocess.TimeoutExpired:
        raise PublishError(f"git {args[0]} がタイムアウトしました")
    if check and r.returncode != 0:
        raise PublishError(f"git {args[0]} に失敗しました:\n{(r.stderr or r.stdout).strip()}")
    return r.stdout.strip()


def pages_url():
    """origin の URL から https://<user>.github.io/<repo>/ を組み立てる"""
    url = git("remote", "get-url", "origin", check=False)
    m = re.search(r"github\.com[:/]([^/]+)/([^/]+?)(?:\.git)?$", url)
    return f"https://{m.group(1).lower()}.github.io/{m.group(2)}/" if m else None


def publish_status():
    if not os.path.isdir(os.path.join(BASE, ".git")):
        return {"available": False, "reason": "git リポジトリが未設定です"}
    pending = bool(git("status", "--porcelain", "--", "docs", check=False))
    # まだ push していないコミットがあるか
    ahead = git("rev-list", "--count", "@{u}..HEAD", check=False)
    return {"available": True, "pending": pending or (ahead.isdigit() and int(ahead) > 0),
            "url": pages_url()}


def publish():
    if not PUBLISH_LOCK.acquire(blocking=False):
        raise PublishError("アップロード処理が実行中です")
    try:
        git("add", "--", "docs")
        committed = False
        if git("diff", "--cached", "--name-only", check=False):
            git("commit", "-m", f"データ更新 {datetime.now():%Y-%m-%d %H:%M}")
            committed = True
        git("push", "origin", "HEAD")
        return {"ok": True, "committed": committed, "url": pages_url()}
    finally:
        PUBLISH_LOCK.release()


# ---------- Yahoo! ローカルサーチ / ジオコーダ（YOLP） ----------
# Yahoo! の API はブラウザから直接呼べないため、ローカルサーバーが中継する。
# Client ID は config.local.json の "yahooClientId" に書く。
class YahooError(Exception):
    pass


def _yahoo_get(path, appid, params):
    url = "https://map.yahooapis.jp/" + path + "?" + urllib.parse.urlencode(
        {"appid": appid, "output": "json", **params})
    req = urllib.request.Request(url, headers={"User-Agent": "spot-circle-map (local editor)"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        reason = e.headers.get("X-YahooJ-AuthError") or e.reason
        raise YahooError(f"Yahoo! API エラー (HTTP {e.code}: {reason})")
    except (urllib.error.URLError, TimeoutError) as e:
        raise YahooError(f"Yahoo! API に接続できません: {e}")


def _coords(feature):
    lng, lat = (float(v) for v in feature["Geometry"]["Coordinates"].split(","))
    return lat, lng


def yahoo_search(q, lat=None, lng=None):
    appid = load_local_config().get("yahooClientId")
    if not appid:
        return None
    out = []
    # 注意: lat/lon を渡すと周辺のごく狭い範囲に検索が絞られて、ほとんどヒットしなくなる。
    # 近い順の並べ替えはブラウザ側で行うので、ここでは位置を渡さない（lat/lng は将来用に受け取るだけ）
    params = {"query": q, "results": 20, "sort": "score", "detail": "standard"}
    for f in _yahoo_get("search/local/V1/localSearch", appid, params).get("Feature", []):
        prop = f.get("Property", {})
        genres = [g.get("Name", "") for g in prop.get("Genre", [])]
        g = " ".join(genres)
        g_rail = g.replace("道の駅", "").replace("駅前", "")  # 「道の駅」「駅前」は鉄道駅ではない
        kind = "駅" if "駅" in g_rail else ("バス停" if "バス" in g and "停" in g else None)
        la, ln = _coords(f)
        out.append({"src": "Yahoo", "kind": kind, "lat": la, "lng": ln, "name": f.get("Name", ""),
                    "detail": " ".join(x for x in [prop.get("Address", ""), "／".join(genres)] if x)})
    for f in _yahoo_get("geocode/V1/geoCoder", appid, {"query": q, "results": 10}).get("Feature", []):
        la, ln = _coords(f)
        out.append({"src": "Yahoo", "kind": "地名", "lat": la, "lng": ln, "name": f.get("Name", ""),
                    "detail": f.get("Property", {}).get("Address", "")})
    return out


# ---------- 駅の最寄りエリア（ボロノイ領域） ----------
# 駅メモ用現在地通知アプリと同じ駅データ・同じ計算方法（station_voronoi.py 参照）。
# 駅データの場所は config.local.json の "stationsCsv" で変更できる。
STATION_INDEX = None


def station_index():
    global STATION_INDEX
    path = load_local_config().get("stationsCsv") or station_voronoi.DEFAULT_CSV
    if STATION_INDEX is None or STATION_INDEX.path != path:
        STATION_INDEX = station_voronoi.StationIndex(path)
    return STATION_INDEX


def _station_base(name):
    """比較用の駅名: 全角半角・空白を揃え、末尾のカッコ書きと「駅」を除く（例: 東城駅（JR） → 東城）"""
    s = re.sub(r"\s+", "", unicodedata.normalize("NFKC", name))
    s = re.sub(r"\([^)]*\)$", "", s)
    return re.sub(r"駅$", "", s)


def station_area(lat=None, lng=None, name="", code=None):
    """スポットの位置・名前から対応する駅を選び、その最寄りエリアを返す。code 指定時はその駅"""
    idx = station_index()
    st = idx.stations()
    cands = idx.nearest(lat, lng, 8) if lat is not None else []
    if code is not None:
        best = idx.index_of(code)
        if best is None:
            raise ValueError(f"駅データにコード {code} の駅がありません")
    else:
        # 近い 8 駅のうち、名前が一致する最も近い駅。無ければ一番近い駅
        base = _station_base(name)
        named = [j for j, _ in cands if base and _station_base(st[j].name) == base]
        best = named[0] if named else cands[0][0]
    km_per_deg = 111.0  # 候補一覧の目安表示用（おおよその距離）
    return {
        "station": st[best].to_dict(),
        "nameMatched": code is not None or _station_base(st[best].name) == _station_base(name),
        "candidates": [{**st[j].to_dict(), "distKm": round(d * km_per_deg, 2)} for j, d in cands],
        "area": station_voronoi.compute_cell(st, best),
    }


# ---------- Google マップ短縮リンクの展開 ----------
SHORT_HOSTS = {"maps.app.goo.gl", "goo.gl", "g.co"}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def resolve_short_url(url):
    """短縮リンクのリダイレクトを辿り、Google 側の最終 URL を返す（本文は取得しない）"""
    opener = urllib.request.build_opener(_NoRedirect)
    for _ in range(5):
        u = urllib.parse.urlsplit(url)
        if u.scheme not in ("http", "https") or u.hostname not in SHORT_HOSTS:
            return url
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "Mozilla/5.0"})
        try:
            opener.open(req, timeout=10)
            return url  # リダイレクトしなかった
        except urllib.error.HTTPError as e:
            loc = e.headers.get("Location")
            if e.code not in (301, 302, 303, 307, 308) or not loc:
                raise ValueError(f"短縮リンクを展開できませんでした (HTTP {e.code})")
            url = urllib.parse.urljoin(url, loc)
        except (urllib.error.URLError, TimeoutError) as e:
            raise ValueError(f"短縮リンクを展開できませんでした: {e}")
    return url


class Handler(http.server.SimpleHTTPRequestHandler):
    # Windows のレジストリ次第で .js が text/plain になるのを防ぐ
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "application/javascript",
        ".json": "application/json",
        ".css": "text/css",
        ".html": "text/html; charset=utf-8",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _host_ok(self):
        # DNS リバインディング対策: Host ヘッダーがローカルのものだけ許可
        return self.headers.get("Host", "") in ALLOWED_HOSTS

    def _origin_ok(self):
        # 他サイトからの POST（CSRF）対策: Origin があればローカルのものだけ許可し、
        # JSON 指定を必須にしてブラウザのプリフライト（このサーバーは応答しない）を強制する
        origin = self.headers.get("Origin")
        if origin and origin.split("://", 1)[-1] not in ALLOWED_HOSTS:
            return False
        return self.headers.get("Content-Type", "").startswith("application/json")

    def do_GET(self):
        path = self.path.split("?")[0]
        if path.startswith("/api/") and not self._host_ok():
            return self._json(403, {"error": "forbidden"})
        if path == "/api/status":
            return self._json(200, {"edit": True, "yahoo": bool(load_local_config().get("yahooClientId"))})
        if path == "/api/yahoo-search":
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            q = (qs.get("q") or [""])[0].strip()
            if not q:
                return self._json(400, {"error": "q が必要です"})
            try:
                lat = float(qs["lat"][0]) if "lat" in qs else None
                lng = float(qs["lng"][0]) if "lng" in qs else None
                results = yahoo_search(q, lat, lng)
            except ValueError:
                return self._json(400, {"error": "lat / lng が不正です"})
            except YahooError as ex:
                return self._json(502, {"error": str(ex)})
            if results is None:
                return self._json(404, {"error": "Yahoo! の Client ID が設定されていません"})
            return self._json(200, {"results": results})
        if path == "/api/station-area":
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            one = lambda k: (qs.get(k) or [None])[0]
            try:
                lat = float(one("lat")) if one("lat") else None
                lng = float(one("lng")) if one("lng") else None
                code = int(one("code")) if one("code") else None
                if code is None and (lat is None or lng is None):
                    raise ValueError("lat/lng または code が必要です")
                return self._json(200, station_area(lat, lng, one("name") or "", code))
            except OSError as ex:
                return self._json(500, {"error": f"駅データを読み込めません: {ex}"})
            except ValueError as ex:
                return self._json(400, {"error": str(ex)})
        if path == "/api/publish":
            return self._json(200, publish_status())
        super().do_GET()

    def do_POST(self):
        if self.path not in ("/api/publish", "/api/resolve-url"):
            return self._json(404, {"error": "not found"})
        if not (self._host_ok() and self._origin_ok()):
            return self._json(403, {"error": "forbidden"})
        if self.path == "/api/resolve-url":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                url = json.loads(self.rfile.read(length).decode("utf-8")).get("url", "")
                if urllib.parse.urlsplit(url).hostname not in SHORT_HOSTS:
                    raise ValueError("対応していない短縮リンクです")
                return self._json(200, {"url": resolve_short_url(url)})
            except (ValueError, AttributeError) as ex:
                return self._json(400, {"error": str(ex)})
        try:
            self._json(200, publish())
        except PublishError as ex:
            self._json(500, {"error": str(ex)})

    def do_PUT(self):
        if self.path != "/api/data":
            return self._json(404, {"error": "not found"})
        if not self._host_ok():
            return self._json(403, {"error": "forbidden"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            validate(data)
        except (ValueError, UnicodeDecodeError) as ex:
            return self._json(400, {"error": str(ex)})

        os.makedirs(os.path.dirname(DATA), exist_ok=True)
        if os.path.exists(DATA):
            shutil.copyfile(DATA, DATA + ".bak")
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(DATA), suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp, DATA)
        self._json(200, {"ok": True})


def main():
    url = f"http://localhost:{PORT}/"
    with http.server.ThreadingHTTPServer((HOST, PORT), Handler) as httpd:
        print(f"編集モードで起動しました: {url}  (Ctrl+C で終了)")
        webbrowser.open(url)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\n終了します")


if __name__ == "__main__":
    main()
