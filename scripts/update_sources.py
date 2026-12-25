#!/usr/bin/env python3
"""
WebHomeTV Lite — Auto VOD Source Checker & Home Poster Wall Generator
Pure Python 3.12 stdlib (zero external pip dependencies).
"""
from __future__ import annotations

import concurrent.futures
import datetime as dt
import html
import json
import os
import re
import ssl
import time
import urllib.error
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
    r"福利|倫理|伦理|理论|理論|寫真|写真|午夜|三级|三級|情色|里番|里蕃|(?<![A-Za-z])AV(?![A-Za-z])|成人|色情|美女|主播|解说|解說|预告|預告",
    re.IGNORECASE,
)

TAG_RE = re.compile(r"<[^>]+>")


def make_ssl_ctx() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


SSL_CTX = make_ssl_ctx()


def http_get_text(url: str, timeout: float = 8.0, headers: dict[str, str] | None = None, max_bytes: int = 2_000_000) -> tuple[int, str]:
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


def probe_m3u8(url: str, timeout: float = 6.0) -> bool:
    if not url:
        return False
    try:
        status, body = http_get_text(url, timeout=timeout, max_bytes=16_384)
        return status == 200 and "#EXTM3U" in body.upper()
    except Exception:
        return False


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

    m3u8_ok = probe_m3u8(sample_m3u8, timeout=6.0)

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

    tag = "OK  " if m3u8_ok else "WARN"
    print(f"[{tag}] {name}: {latency_ms}ms | m3u8_ok={m3u8_ok} | cats={len(categories)}")
    return {
        "id": sid,
        "name": name,
        "api": api,
        "latency_ms": latency_ms,
        "m3u8_ok": m3u8_ok,
        "sample_count": len(items),
        "latest_time": latest_time,
        "categories": categories[:24],
    }


def normalize_vod_item(item: dict[str, Any], source: dict[str, Any]) -> dict[str, Any] | None:
    title = clean_text(item.get("vod_name"), 60)
    type_name = clean_text(item.get("type_name"), 24)
    pic = str(item.get("vod_pic") or "").strip()
    if not title or is_nsfw_text(title, type_name):
        return None
    if not parse_first_m3u8(item.get("vod_play_from", ""), item.get("vod_play_url", "")):
        return None
    if not pic.startswith(("http://", "https://")):
        pic = ""
    score = clean_text(item.get("vod_douban_score") or item.get("vod_score") or "", 10)
    if score in ("0", "0.0", "0.00"):
        score = ""
    return {
        "title": title,
        "pic": pic,
        "remarks": clean_text(item.get("vod_remarks"), 24),
        "year": clean_text(item.get("vod_year"), 8),
        "area": clean_text(item.get("vod_area"), 16),
        "score": score,
        "type_name": type_name,
        "blurb": clean_text(item.get("vod_blurb") or item.get("vod_content"), 180),
        "source_id": source["id"],
        "source_name": source["name"],
        "vod_id": str(item.get("vod_id") or ""),
    }


def fetch_douban_section(kind: str, tag: str, section_title: str, limit: int = 16) -> list[dict[str, Any]]:
    url = (
        f"https://movie.douban.com/j/search_subjects"
        f"?type={urllib.parse.quote(kind)}&tag={urllib.parse.quote(tag)}"
        f"&sort=recommend&page_limit={limit}&page_start=0"
    )
    try:
        status, text = http_get_text(
            url,
            timeout=6.0,
            headers={"Referer": "https://movie.douban.com/"},
        )
        if status != 200:
            return []
        data = json.loads(text)
        subjects = data.get("subjects")
        if not isinstance(subjects, list):
            return []
        out: list[dict[str, Any]] = []
        for s in subjects:
            title = clean_text(s.get("title"), 60)
            if not title or is_nsfw_text(title):
                continue
            rate = clean_text(s.get("rate"), 8)
            out.append({
                "title": title,
                "pic": str(s.get("cover") or "").strip(),
                "remarks": f"豆瓣 {rate}" if rate else ("新" if s.get("is_new") else ""),
                "year": "",
                "area": "",
                "score": rate,
                "type_name": section_title,
                "blurb": "",
                "source_id": "",
                "source_name": "豆瓣熱播",
                "vod_id": "",
            })
        return out
    except Exception:
        return []


def match_category_ids(categories: list[dict[str, Any]], keywords: tuple[str, ...]) -> list[Any]:
    ids: list[Any] = []
    for c in categories:
        cname = c.get("name", "")
        if any(kw in cname for kw in keywords):
            ids.append(c["id"])
    return ids


def fetch_vod_section(source: dict[str, Any], type_id: Any | None = None, limit: int = 18) -> list[dict[str, Any]]:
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


def build_home_feed(healthy_sources: list[dict[str, Any]], updated_at: str, updated_at_tw: str) -> dict[str, Any]:
    top_source = next((s for s in healthy_sources if s["m3u8_ok"]), healthy_sources[0])
    alt_sources = [s for s in healthy_sources if s["m3u8_ok"]][:4] or healthy_sources[:4]

    # Try Douban trending first (gracefully falls back to VOD APIs if blocked)
    douban_tasks = {
        "movie": ("movie", "热门", "熱門電影"),
        "tv": ("tv", "热门", "熱門戲劇"),
        "anime": ("tv", "日本动画", "熱門動漫"),
        "variety": ("tv", "综艺", "熱門綜藝"),
    }
    douban_results: dict[str, list[dict[str, Any]]] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futs = {
            key: pool.submit(fetch_douban_section, k, t, st, 16)
            for key, (k, t, st) in douban_tasks.items()
        }
        for key, fut in futs.items():
            try:
                douban_results[key] = fut.result()
            except Exception:
                douban_results[key] = []

    def fallback_from_vod(keywords: tuple[str, ...], limit: int = 16) -> list[dict[str, Any]]:
        for src in alt_sources:
            cids = match_category_ids(src.get("categories", []), keywords)
            for cid in cids[:2]:
                rows = fetch_vod_section(src, type_id=cid, limit=limit)
                if len(rows) >= 6:
                    return rows
        return fetch_vod_section(top_source, type_id=None, limit=limit)

    movies_vod = fallback_from_vod(("电影", "電影", "动作", "動作", "剧情", "劇情", "科幻", "喜剧", "喜劇"), 18)
    dramas_vod = fallback_from_vod(("连续剧", "連續劇", "剧", "劇", "国产", "國產", "欧美", "歐美", "韩剧", "韓劇"), 18)
    anime_vod = fallback_from_vod(("动漫", "動漫", "动画", "動畫", "番"), 18)
    variety_vod = fallback_from_vod(("综艺", "綜藝"), 18)
    latest_vod = fetch_vod_section(top_source, type_id=None, limit=20)

    def merge_section(douban_items: list[dict[str, Any]], vod_items: list[dict[str, Any]], max_items: int = 18) -> list[dict[str, Any]]:
        # Prefer VOD items that already have direct vod_id + blurb, or Douban if rich.
        # Keep Douban rows tagged clearly so TV can auto-search across sources on click.
        if len(douban_items) >= 8:
            merged: list[dict[str, Any]] = []
            seen: set[str] = set()
            for item in douban_items + vod_items:
                t = item["title"]
                if t in seen:
                    continue
                seen.add(t)
                merged.append(item)
                if len(merged) >= max_items:
                    break
            return merged
        return vod_items[:max_items]

    sections = [
        {"id": "movies", "title": "熱門電影", "items": merge_section(douban_results.get("movie", []), movies_vod)},
        {"id": "dramas", "title": "熱門戲劇", "items": merge_section(douban_results.get("tv", []), dramas_vod)},
        {"id": "anime", "title": "熱門動漫", "items": merge_section(douban_results.get("anime", []), anime_vod)},
        {"id": "variety", "title": "熱門綜藝", "items": merge_section(douban_results.get("variety", []), variety_vod)},
        {"id": "latest", "title": "最新更新", "items": latest_vod},
    ]

    # Pick a rich hero spotlight (prefer item with poster + blurb + direct vod_id)
    hero_candidates = [
        x for x in (latest_vod + movies_vod + dramas_vod)
        if x.get("pic") and x.get("title")
    ]
    hero_candidates.sort(key=lambda x: (1 if x.get("blurb") else 0, 1 if x.get("score") else 0), reverse=True)
    hero = hero_candidates[0] if hero_candidates else (sections[0]["items"][0] if sections[0]["items"] else None)

    douban_ok = any(len(v) >= 8 for v in douban_results.values())
    return {
        "updated_at": updated_at,
        "updated_at_tw": updated_at_tw,
        "douban_used": douban_ok,
        "hero": hero,
        "sections": [s for s in sections if s["items"]],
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

    results.sort(key=lambda x: (0 if x["m3u8_ok"] else 1, x["latency_ms"]))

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
    print(
        f"Saved {HOME_OUT} (douban_used={home_payload['douban_used']}, "
        f"sections={len(home_payload['sections'])}, cards={total_cards})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
