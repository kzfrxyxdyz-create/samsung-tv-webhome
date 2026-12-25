#!/usr/bin/env python3
"""
WebHomeTV Lite — Auto VOD Source Checker & Home Poster Wall Generator
Pure Python 3.12 stdlib (zero external pip dependencies).
Builds dist/sources.json (all non-NSFW categories preserved) and dist/home.json
using direct VOD CDN poster URLs (no Douban hotlink 418 failures on Tizen TV).
"""
from __future__ import annotations

import concurrent.futures
import datetime as dt
import html
import json
import re
import socket
import ssl
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
SEED_PATH = ROOT_DIR / "scripts" / "seed-sources.json"
DIST_DIR = ROOT_DIR / "dist"
SOURCES_OUT = DIST_DIR / "sources.json"
HOME_OUT = DIST_DIR / "home.json"

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

NSFW_RE = re.compile(
    r"福利|倫理|伦理|理论|理論|寫真|写真|午夜|三级|三級|情色|里番|里蕃|(?<![A-Za-z])AV(?![A-Za-z])|"
    r"成人|色情|美女|主播|解说|解說|预告|預告|擦边|擦邊|短剧|短劇|资讯|資訊|公告|头条|頭條|AI漫剧|AI漫劇",
    re.IGNORECASE,
)

TAG_RE = re.compile(r"<[^>]+>")


def make_ssl_ctx() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


SSL_CTX = make_ssl_ctx()


def http_get_text(
    url: str,
    timeout: float = 8.0,
    headers: dict[str, str] | None = None,
    max_bytes: int = 2_000_000,
) -> tuple[int, str]:
    req_headers = {"User-Agent": UA, "Accept": "application/json,text/plain,*/*"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as resp:
        data = resp.read(max_bytes)
        text = data.decode("utf-8", errors="ignore")
        return resp.status, text


def clean_text(raw: Any, limit: int = 160) -> str:
    if raw is None:
        return ""
    s = html.unescape(str(raw))
    s = TAG_RE.sub("", s)
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) > limit:
        s = s[: limit - 1].rstrip() + "…"
    return s


def is_nsfw_text(*parts: Any) -> bool:
    combined = " ".join(str(p or "") for p in parts)
    return bool(NSFW_RE.search(combined))


def build_api_url(api_base: str, query: dict[str, Any]) -> str:
    sep = "&" if "?" in api_base else "?"
    return f"{api_base}{sep}{urllib.parse.urlencode(query)}"


def parse_first_m3u8(vod_play_from: str, vod_play_url: str) -> str:
    from_parts = (vod_play_from or "").split("$$$")
    url_groups = (vod_play_url or "").split("$$$")
    candidates: list[str] = []
    preferred: list[str] = []

    for idx, group in enumerate(url_groups):
        label = from_parts[idx].lower() if idx < len(from_parts) else ""
        for entry in group.split("#"):
            if not entry:
                continue
            parts = entry.split("$", 1)
            link = parts[1].strip() if len(parts) == 2 else parts[0].strip()
            if link.startswith(("http://", "https://")) and ".m3u8" in link.lower():
                if "m3u8" in label:
                    preferred.append(link)
                else:
                    candidates.append(link)
                break
    return (preferred or candidates or [""])[0]


def probe_m3u8_info(url: str, timeout: float = 6.0) -> dict[str, Any]:
    info: dict[str, Any] = {
        "m3u8_ok": False,
        "ts_ok": False,
        "ts_kbps": 0,
        "ts_ttfb_ms": 0,
        "quality_tier": 0,      # 1080, 720, or 0 (single-variant unlabeled)
        "quality_label": "HD",
        "bitrate_kbps": 0,
        "cdn_host": "",
        "cdn_ip": "",
    }
    if not url:
        return info
    try:
        host = urllib.parse.urlparse(url).hostname or ""
        info["cdn_host"] = host
        if host:
            try:
                info["cdn_ip"] = socket.gethostbyname(host)
            except Exception:
                pass
        status, body = http_get_text(url, timeout=timeout, max_bytes=16_384)
        if status != 200 or "#EXTM3U" not in body.upper():
            return info
        info["m3u8_ok"] = True
        res_matches = re.findall(r"RESOLUTION=(\d+)x(\d+)", body, re.IGNORECASE)
        if res_matches:
            best_dim = max(max(int(w), int(h)) for w, h in res_matches)
            if best_dim >= 1600:
                info["quality_tier"] = 1080
                info["quality_label"] = "1080P"
            elif best_dim >= 1000:
                info["quality_tier"] = 720
                info["quality_label"] = "720P"
            else:
                info["quality_tier"] = 480
                info["quality_label"] = "480P"
        bw_matches = [int(x) for x in re.findall(r"BANDWIDTH=(\d+)", body, re.IGNORECASE)]
        if bw_matches:
            valid_bw = [b for b in bw_matches if b >= 100_000]
            if valid_bw:
                info["bitrate_kbps"] = max(valid_bw) // 1000

        # Verify REAL video media segment (.ts / .m4s / disguised segment) is actually downloadable!
        playlist_url = url
        playlist_body = body
        lines = [ln.strip() for ln in playlist_body.splitlines() if ln.strip() and not ln.startswith("#")]
        if lines and ".m3u8" in lines[0].lower():
            playlist_url = urllib.parse.urljoin(url, lines[0])
            s_status, s_body = http_get_text(playlist_url, timeout=timeout, max_bytes=16_384)
            if s_status == 200 and "#EXTM3U" in s_body.upper():
                playlist_body = s_body
                lines = [ln.strip() for ln in playlist_body.splitlines() if ln.strip() and not ln.startswith("#")]
        if lines:
            seg_url = urllib.parse.urljoin(playlist_url, lines[0])
            seg_host = urllib.parse.urlparse(seg_url).hostname or ""
            if seg_host:
                info["cdn_host"] = seg_host
                try:
                    info["cdn_ip"] = socket.gethostbyname(seg_host)
                except Exception:
                    pass
            t0 = time.monotonic()
            req = urllib.request.Request(seg_url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as resp:
                first = resp.read(8192)
                ttfb_ms = int((time.monotonic() - t0) * 1000)
                rest = resp.read(57344)  # total up to 64KB
                total_bytes = len(first) + len(rest)
                if resp.status == 200 and total_bytes >= 4096:
                    dt_s = max(0.01, time.monotonic() - t0)
                    info["ts_ok"] = True
                    info["ts_ttfb_ms"] = ttfb_ms
                    info["ts_kbps"] = int((total_bytes * 8 / 1000) / dt_s)
    except Exception:
        pass
    return info


def enrich_cdn_geoip(results: list[dict[str, Any]]) -> None:
    ips = sorted({r["cdn_ip"] for r in results if r.get("cdn_ip")})
    geo_map: dict[str, str] = {}
    if ips:
        try:
            req = urllib.request.Request(
                "http://ip-api.com/batch?fields=query,countryCode",
                data=json.dumps(ips[:100]).encode("utf-8"),
                headers={"Content-Type": "application/json", "User-Agent": UA},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=8) as resp:
                rows = json.loads(resp.read().decode("utf-8", errors="ignore"))
            if isinstance(rows, list):
                for row in rows:
                    q = row.get("query")
                    cc = row.get("countryCode")
                    if q and cc:
                        geo_map[q] = cc
        except Exception:
            pass

    for r in results:
        cc = geo_map.get(r.get("cdn_ip", ""), "")
        r["cdn_country"] = cc or "OVERSEAS" if (r.get("cdn_ip") and not cc) else (cc or "")
        r["is_overseas"] = bool(cc and cc != "CN")
        tier = r.get("quality_tier", 0)
        q_pts = 300 if tier >= 1080 else (150 if tier == 0 else (50 if tier >= 720 else 10))
        ov_pts = 120 if r["is_overseas"] else 0
        bw_pts = min((r.get("bitrate_kbps") or 0) // 100, 50)
        ts_pts = (150 + min((r.get("ts_kbps") or 0) // 200, 40)) if r.get("ts_ok") else 0
        ad_pen = 1000 if r.get("has_ads") else 0
        lat_pen = (r.get("latency_ms") or 0) // 40
        r["quality_score"] = q_pts + ov_pts + bw_pts + ts_pts - ad_pen - lat_pen
        r.pop("cdn_ip", None)


def check_source(seed: dict[str, Any]) -> dict[str, Any] | None:
    api = seed["api"].strip()
    if not api.endswith("/"):
        api += "/"
    name = seed["name"]
    sid = seed["id"]

    t0 = time.monotonic()
    try:
        detail_url = build_api_url(api, {"ac": "detail", "pg": 1})
        status, text = http_get_text(detail_url, timeout=8.0)
        latency_ms = int((time.monotonic() - t0) * 1000)
        if status != 200:
            print(f"[SKIP] {name}: HTTP {status}")
            return None
        data = json.loads(text)
    except Exception as exc:
        print(f"[FAIL] {name}: detail error ({type(exc).__name__}: {exc})")
        return None

    items = data.get("list")
    if not isinstance(items, list) or not items:
        print(f"[SKIP] {name}: empty list")
        return None

    sample_m3u8 = ""
    latest_time = ""
    for item in items:
        if not latest_time and item.get("vod_time"):
            latest_time = str(item["vod_time"])
        if not sample_m3u8:
            found = parse_first_m3u8(item.get("vod_play_from", ""), item.get("vod_play_url", ""))
            if found:
                sample_m3u8 = found
        if sample_m3u8 and latest_time:
            break

    if not sample_m3u8:
        print(f"[SKIP] {name}: no .m3u8 links in page 1")
        return None

    m3u8_info = probe_m3u8_info(sample_m3u8, timeout=6.0)
    m3u8_ok = m3u8_info["m3u8_ok"]

    categories: list[dict[str, Any]] = []
    try:
        list_url = build_api_url(api, {"ac": "list", "pg": 1})
        l_status, l_text = http_get_text(list_url, timeout=6.0)
        if l_status == 200:
            l_data = json.loads(l_text)
            for c in l_data.get("class") or []:
                cname = clean_text(c.get("type_name"), 20)
                cid = c.get("type_id")
                if not cname or cid is None or is_nsfw_text(cname):
                    continue
                categories.append({"id": cid, "name": cname})
    except Exception:
        pass

    tag = "TSOK" if m3u8_info["ts_ok"] else ("M3U8" if m3u8_ok else "WARN")
    print(f"[{tag}] {name}: {latency_ms}ms | ts={m3u8_info['ts_ok']} ({m3u8_info['ts_kbps']}kbps) | {m3u8_info['quality_label']} | cats={len(categories)}")
    return {
        "id": sid,
        "name": name,
        "api": api,
        "latency_ms": latency_ms,
        "m3u8_ok": m3u8_ok,
        "ts_ok": m3u8_info["ts_ok"],
        "ts_kbps": m3u8_info["ts_kbps"],
        "ts_ttfb_ms": m3u8_info["ts_ttfb_ms"],
        "quality_tier": m3u8_info["quality_tier"],
        "quality_label": m3u8_info["quality_label"],
        "bitrate_kbps": m3u8_info["bitrate_kbps"],
        "has_ads": bool(seed.get("has_ads", False)),
        "cdn_host": m3u8_info["cdn_host"],
        "cdn_ip": m3u8_info["cdn_ip"],
        "sample_count": len(items),
        "latest_time": latest_time,
        "categories": categories,  # Keep ALL clean categories (no [:24] truncation!)
    }


def normalize_vod_item(item: dict[str, Any], source: dict[str, Any]) -> dict[str, Any] | None:
    title = clean_text(item.get("vod_name"), 60)
    type_name = clean_text(item.get("type_name"), 24)
    pic = str(item.get("vod_pic") or "").strip()
    if not title or is_nsfw_text(title, type_name):
        return None
    if not pic.startswith(("http://", "https://")) or "doubanio.com" in pic.lower():
        return None
    if not parse_first_m3u8(item.get("vod_play_from", ""), item.get("vod_play_url", "")):
        return None
    score = clean_text(item.get("vod_douban_score") or item.get("vod_score") or "", 10)
    if score in ("0", "0.0", "0.00"):
        score = ""
    year = clean_text(item.get("vod_year"), 8)
    if year in ("0", "未知"):
        year = ""
    return {
        "title": title,
        "pic": pic,
        "remarks": clean_text(item.get("vod_remarks"), 24),
        "year": year,
        "area": clean_text(item.get("vod_area"), 16),
        "score": score,
        "type_name": type_name,
        "blurb": clean_text(item.get("vod_blurb") or item.get("vod_content"), 180),
        "source_id": source["id"],
        "source_name": source["name"],
        "vod_id": str(item.get("vod_id") or ""),
    }


def match_category_ids(categories: list[dict[str, Any]], keywords: tuple[str, ...]) -> list[Any]:
    # Prefer exact matches first, then substring matches
    exact: list[Any] = []
    partial: list[Any] = []
    for c in categories:
        cname = c.get("name", "")
        if any(cname == kw for kw in keywords):
            exact.append(c["id"])
        elif any(kw in cname for kw in keywords):
            partial.append(c["id"])
    return exact + partial


def fetch_vod_section(source: dict[str, Any], type_id: Any | None = None, limit: int = 12) -> list[dict[str, Any]]:
    query: dict[str, Any] = {"ac": "detail", "pg": 1}
    if type_id is not None:
        query["t"] = type_id
    try:
        url = build_api_url(source["api"], query)
        status, text = http_get_text(url, timeout=8.0)
        if status != 200:
            return []
        data = json.loads(text)
        out: list[dict[str, Any]] = []
        seen: set[str] = set()
        for raw in data.get("list") or []:
            norm = normalize_vod_item(raw, source)
            if not norm or norm["title"] in seen:
                continue
            seen.add(norm["title"])
            out.append(norm)
            if len(out) >= limit:
                break
        return out
    except Exception:
        return []


def collect_from_sources(
    sources: list[dict[str, Any]],
    keywords: tuple[str, ...],
    limit: int = 12,
) -> list[dict[str, Any]]:
    merged: list[dict[str, Any]] = []
    seen: set[str] = set()
    for src in sources:
        cids = match_category_ids(src.get("categories", []), keywords)
        if not cids:
            continue
        rows = fetch_vod_section(src, type_id=cids[0], limit=limit)
        for row in rows:
            if row["title"] in seen:
                continue
            seen.add(row["title"])
            merged.append(row)
            if len(merged) >= limit:
                return merged
    return merged


def merge_pair(first: list[dict[str, Any]], second: list[dict[str, Any]], limit: int = 12) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    # Interleave 1:1 so mixed rows feel balanced
    max_len = max(len(first), len(second))
    for i in range(max_len):
        for lst in (first, second):
            if i < len(lst):
                item = lst[i]
                if item["title"] not in seen:
                    seen.add(item["title"])
                    out.append(item)
                    if len(out) >= limit:
                        return out
    return out


def build_home_feed(healthy_sources: list[dict[str, Any]], updated_at: str, updated_at_tw: str) -> dict[str, Any]:
    # Strictly exclude ad-injected sources from Home poster rows and Hero carousel!
    clean_sources = [s for s in healthy_sources if not s.get("has_ads")] or healthy_sources
    preferred = [s for s in clean_sources if s.get("ts_ok")] or [s for s in clean_sources if s["m3u8_ok"]] or clean_sources
    pool = preferred[:6]

    movies = collect_from_sources(pool, ("动作片", "動作片", "科幻片", "剧情片", "劇情片", "喜剧片", "喜劇片", "电影", "電影"), 12)
    cn_dramas = collect_from_sources(pool, ("内地剧", "內地劇", "大陆剧", "大陸劇", "国产剧", "國產劇"), 12)
    kr_dramas = collect_from_sources(pool, ("韩剧", "韓劇", "韩国剧", "韓國劇"), 8)
    jp_dramas = collect_from_sources(pool, ("日剧", "日劇", "日本剧", "日本劇"), 8)
    tw_dramas = collect_from_sources(pool, ("台湾剧", "台灣劇", "台剧", "台劇"), 8)
    hk_dramas = collect_from_sources(pool, ("香港剧", "香港劇", "港澳剧", "港澳劇"), 8)
    us_dramas = collect_from_sources(pool, ("欧美剧", "歐美劇"), 12)
    anime = collect_from_sources(pool, ("日本动漫", "日本動漫", "动漫", "動漫", "动画片", "動畫片"), 12)
    variety = collect_from_sources(pool, ("综艺", "綜藝", "大陆综艺", "日韩综艺", "港台综艺"), 12)

    kr_jp = merge_pair(kr_dramas, jp_dramas, 12)
    tw_hk = merge_pair(tw_dramas, hk_dramas, 12)

    sections = [
        {"id": "movies", "title": "熱門電影", "items": movies},
        {"id": "cn_drama", "title": "大陸劇", "items": cn_dramas},
        {"id": "kr_jp", "title": "韓劇 / 日劇", "items": kr_jp},
        {"id": "tw_hk", "title": "台劇 / 港劇", "items": tw_hk},
        {"id": "us_drama", "title": "歐美劇", "items": us_dramas},
        {"id": "anime", "title": "熱門動漫", "items": anime},
        {"id": "variety", "title": "熱門綜藝", "items": variety},
    ]

    sections = [s for s in sections if s["items"]]

    # Build diverse 8-slide hero carousel (all with direct CDN poster + blurb)
    hero_list: list[dict[str, Any]] = []
    hero_seen: set[str] = set()
    pick_buckets = [
        (cn_dramas, 2),
        (movies, 2),
        (kr_jp, 1),
        (tw_hk, 1),
        (us_dramas, 1),
        (anime, 1),
    ]
    for bucket, quota in pick_buckets:
        rich = [x for x in bucket if x.get("pic") and x.get("blurb") and x.get("title") not in hero_seen]
        rich.sort(key=lambda x: (x.get("year") or "0", 1 if x.get("score") else 0), reverse=True)
        for cand in rich[:quota]:
            hero_seen.add(cand["title"])
            hero_list.append(cand)
    if len(hero_list) < 8:
        extras = [
            x for x in (movies + cn_dramas + kr_jp + tw_hk + us_dramas + anime)
            if x.get("pic") and x.get("title") not in hero_seen
        ]
        for cand in extras:
            hero_seen.add(cand["title"])
            hero_list.append(cand)
            if len(hero_list) >= 8:
                break
    hero = hero_list[0] if hero_list else (sections[0]["items"][0] if sections else None)

    return {
        "updated_at": updated_at,
        "updated_at_tw": updated_at_tw,
        "douban_used": False,
        "hero": hero,
        "heroes": hero_list[:8],
        "sections": sections,
    }


def main() -> int:
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    seeds = json.loads(SEED_PATH.read_text(encoding="utf-8"))
    print(f"Checking {len(seeds)} candidate MacCMS v10 VOD sources...")

    results: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(check_source, s) for s in seeds]
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            if res:
                results.append(res)

    enrich_cdn_geoip(results)
    # Clean (no ads) FIRST -> Real TS-verified -> Quality-First -> Overseas-CDN-First!
    results.sort(key=lambda x: (1 if x.get("has_ads") else 0, 0 if x.get("ts_ok") else (1 if x["m3u8_ok"] else 2), -x.get("quality_score", 0), x["latency_ms"]))
    ts_verified = sum(1 for r in results if r.get("ts_ok"))
    print(f"Top ranked sources ({ts_verified} real .ts verified, ad-heavy sources demoted to last):")
    for r in results[:8]:
        reg = r.get("cdn_country") or "?"
        ad = " [ADS]" if r.get("has_ads") else ""
        print(f"  - {r['name']}: score={r.get('quality_score')} | ts={r.get('ts_ok')} ({r.get('ts_kbps')}k) | {r.get('quality_label')} | {reg} | {r['latency_ms']}ms{ad}")

    now_utc = dt.datetime.now(dt.timezone.utc)
    now_tw = now_utc.astimezone(dt.timezone(dt.timedelta(hours=8)))
    updated_at = now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    updated_at_tw = now_tw.strftime("%Y-%m-%d %H:%M (UTC+8)")

    m3u8_verified = sum(1 for r in results if r["m3u8_ok"])
    sources_payload = {
        "updated_at": updated_at,
        "updated_at_tw": updated_at_tw,
        "total_checked": len(seeds),
        "healthy_count": len(results),
        "m3u8_verified_count": m3u8_verified,
        "ts_verified_count": ts_verified,
        "sources": results,
    }
    SOURCES_OUT.write_text(json.dumps(sources_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Saved {SOURCES_OUT} ({len(results)}/{len(seeds)} healthy, {m3u8_verified} m3u8 verified)")

    if not results:
        print("ERROR: Zero healthy sources found!")
        return 1

    home_payload = build_home_feed(results, updated_at, updated_at_tw)
    HOME_OUT.write_text(json.dumps(home_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    total_cards = sum(len(s["items"]) for s in home_payload["sections"])
    print(f"Saved {HOME_OUT} (sections={len(home_payload['sections'])}, cards={total_cards})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
