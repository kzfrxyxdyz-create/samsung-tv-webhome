#!/usr/bin/env python3
"""
WebHomeTV v4 — Strict 3-Sample VOD Source Auditor & Traditional Chinese Home Generator
Pure Python 3.12 stdlib (zero external pip dependencies).
Builds:
  - dist/sources.json (3-sample live .ts verification, strict CA SSL, CORS audit,
                       #EXT-X-DISCONTINUITY ad_splices audit, GeoIP, zero dead-site loophole)
  - dist/home.json    (100% Taiwan Traditional Chinese display text, direct VOD CDN posters,
                       0 Douban 418 URLs, 0 hard-ad sources)
"""
from __future__ import annotations

import concurrent.futures
import datetime as dt
import html
import json
import re
import socket
import ssl
import statistics
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
SEED_PATH = ROOT_DIR / "scripts" / "seed-sources.json"
ZH_CONV_JS_PATH = ROOT_DIR / "tizen-app" / "js" / "zh-conv.js"
DIST_DIR = ROOT_DIR / "dist"
SOURCES_OUT = DIST_DIR / "sources.json"
HOME_OUT = DIST_DIR / "home.json"

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)
PROBE_ORIGIN = "https://webhometv.local"

NSFW_RE = re.compile(
    r"福利|倫理|伦理|理论|理論|寫真|写真|午夜|三级|三級|情色|里番|里蕃|(?<![A-Za-z])AV(?![A-Za-z])|"
    r"成人|色情|美女|主播|解说|解說|预告|預告|擦边|擦邊|短剧|短劇|资讯|資訊|公告|头条|頭條|AI漫剧|AI漫劇",
    re.IGNORECASE,
)

TAG_RE = re.compile(r"<[^>]+>")
AD_TOKEN_RE = re.compile(r"/(?:ad|ads|adv|adjump|advideo|guanggao)/", re.IGNORECASE)
AD_FILE_RE = re.compile(r"^(?:ad|ads|adv)[_-]?\d+$", re.IGNORECASE)

MAX_AUDIT_SAMPLES = 3
MIN_CLEAN_TS_POOL = 3
MAX_PRIMARY_AD_SPLICES = 4
SAFETY_MIN_DURATION_RATIO = 0.85


def load_s2t_converter() -> tuple[dict[str, str], list[list[str]]]:
    """Load the exact Simplified -> Taiwan Traditional table from tizen-app/js/zh-conv.js (zero pip deps)."""
    try:
        js_text = ZH_CONV_JS_PATH.read_text(encoding="utf-8")
        m_simp = re.search(r"var\s+S2T_SIMP_CHARS\s*=\s*(\".*?\");", js_text)
        m_trad = re.search(r"var\s+S2T_TRAD_CHARS\s*=\s*(\".*?\");", js_text)
        m_phr = re.search(r"var\s+S2T_PHRASES\s*=\s*(\[.*?\]);", js_text)
        if m_simp and m_trad and m_phr:
            simp_s = json.loads(m_simp.group(1))
            trad_s = json.loads(m_trad.group(1))
            phrases = json.loads(m_phr.group(1))
            char_map = dict(zip(simp_s, trad_s))
            return char_map, phrases
    except Exception as exc:
        print(f"[WARN] Could not parse S2T table from zh-conv.js: {exc}")
    return {}, []


S2T_CHAR_MAP, S2T_PHRASES = load_s2t_converter()


def to_traditional(text: str) -> str:
    if not text or not S2T_CHAR_MAP:
        return text or ""
    s = text
    replacements: list[tuple[str, str]] = []
    for frm, to in S2T_PHRASES:
        if frm in s:
            tok = f"\x01{len(replacements)}\x02"
            replacements.append((tok, to))
            s = s.replace(frm, tok)
    s = "".join(S2T_CHAR_MAP.get(ch, ch) for ch in s)
    for tok, val in replacements:
        s = s.replace(tok, val)
    return s.replace("臺", "台")


def make_ssl_ctx() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


SSL_CTX = make_ssl_ctx()
STRICT_SSL_CTX = ssl.create_default_context()


def is_ssl_error(exc: BaseException) -> bool:
    if isinstance(exc, ssl.SSLError):
        return True
    if isinstance(exc, urllib.error.URLError) and isinstance(getattr(exc, "reason", None), ssl.SSLError):
        return True
    msg = str(exc)
    return "CERTIFICATE_VERIFY_FAILED" in msg or "SSL:" in msg


def has_cors_header(headers: Any) -> bool:
    if not headers:
        return False
    val = headers.get("Access-Control-Allow-Origin") or ""
    return bool(str(val).strip())


def is_standard_port(url: str) -> bool:
    try:
        return urllib.parse.urlparse(url).port in (None, 80, 443)
    except Exception:
        return True


def http_get_text(
    url: str,
    timeout: float = 8.0,
    headers: dict[str, str] | None = None,
    max_bytes: int = 2_000_000,
    strict_ssl: bool = False,
) -> tuple[int, str, str, Any]:
    req_headers = {"User-Agent": UA, "Accept": "application/json,text/plain,*/*"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    ctx = STRICT_SSL_CTX if strict_ssl else SSL_CTX
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
        data = resp.read(max_bytes)
        text = data.decode("utf-8", errors="ignore")
        return resp.status, text, resp.geturl(), resp.headers


def fetch_media_text(
    url: str,
    timeout: float = 6.5,
    max_bytes: int = 524_288,
) -> tuple[int, str, str, bool, bool]:
    """
    Fetch an M3U8 playlist with Origin header to verify both strict CA SSL and CORS.
    Returns (status, body, final_url, strict_ssl_ok, cors_ok).
    """
    hdrs = {"User-Agent": UA, "Origin": PROBE_ORIGIN, "Accept": "*/*"}
    try:
        status, body, final_url, resp_headers = http_get_text(
            url, timeout=timeout, headers=hdrs, max_bytes=max_bytes, strict_ssl=True
        )
        return status, body, final_url, True, has_cors_header(resp_headers)
    except Exception as exc:
        if is_ssl_error(exc):
            status, body, final_url, resp_headers = http_get_text(
                url, timeout=timeout, headers=hdrs, max_bytes=max_bytes, strict_ssl=False
            )
            return status, body, final_url, False, has_cors_header(resp_headers)
        raise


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


def pick_audit_samples(items: list[dict[str, Any]], max_samples: int = MAX_AUDIT_SAMPLES) -> list[dict[str, str]]:
    """
    Pick up to 3 distinct non-NSFW VOD items from page 1 for live audit.
    Prefer distinct categories (e.g. drama + movie + variety/anime) and spread across page 1
    so a single brand-new unpropagated shard doesn't mask a healthy source or hide ad splices.
    """
    valid: list[dict[str, str]] = []
    seen_titles: set[str] = set()
    for item in items:
        title = clean_text(item.get("vod_name"), 60)
        type_name = clean_text(item.get("type_name"), 24)
        if not title or title in seen_titles or is_nsfw_text(title, type_name):
            continue
        m3u8 = parse_first_m3u8(item.get("vod_play_from", ""), item.get("vod_play_url", ""))
        if not m3u8:
            continue
        seen_titles.add(title)
        valid.append({"title": title, "type_name": type_name, "m3u8": m3u8})

    if len(valid) <= max_samples:
        return valid

    picked: list[dict[str, str]] = []
    picked_titles: set[str] = set()
    picked_types: set[str] = set()

    # Pass 1: try to cover distinct categories, stepping across page 1
    step_order = [0, len(valid) // 2, len(valid) - 1] + list(range(len(valid)))
    for idx in step_order:
        cand = valid[idx]
        if cand["title"] in picked_titles:
            continue
        t = cand["type_name"] or ""
        if t and t not in picked_types:
            picked.append(cand)
            picked_titles.add(cand["title"])
            picked_types.add(t)
            if len(picked) >= max_samples:
                return picked

    # Pass 2: fill remaining slots evenly across page 1
    for idx in step_order:
        cand = valid[idx]
        if cand["title"] in picked_titles:
            continue
        picked.append(cand)
        picked_titles.add(cand["title"])
        if len(picked) >= max_samples:
            return picked

    return picked


def classify_file_pattern(file_base: str) -> str:
    if not file_base:
        return "empty"
    if file_base.isdigit():
        return f"digits:{len(file_base)}"
    m = re.match(r"^([A-Za-z_-]{2,}?)\d+$", file_base)
    if m:
        return f"prefixDigits:{m.group(1).lower()}"
    if len(file_base) >= 8 and re.match(r"^[0-9a-fA-F]+$", file_base):
        return f"hex:{len(file_base)}"
    if len(file_base) >= 6 and re.match(r"^[0-9A-Za-z]+$", file_base):
        return f"alnum:{len(file_base)}"
    return f"other:{len(file_base)}"


def extract_seg_sig(abs_url: str) -> dict[str, Any]:
    parsed = urllib.parse.urlparse(abs_url)
    host = (parsed.hostname or "").lower()
    path = parsed.path or "/"
    slash_idx = path.rfind("/")
    dir_path = path[: slash_idx + 1] if slash_idx >= 0 else "/"
    fname = path[slash_idx + 1 :] if slash_idx >= 0 else path
    dot_idx = fname.rfind(".")
    fbase = fname[:dot_idx] if dot_idx > 0 else fname
    has_ad = bool(AD_TOKEN_RE.search(path) or AD_FILE_RE.match(fbase))
    return {
        "origin_dir": f"{host}|{dir_path}",
        "pattern": classify_file_pattern(fbase),
        "has_ad": has_ad,
    }


def analyze_media_playlist(playlist_body: str, base_url: str) -> tuple[int, bool, float, tuple[str, float] | None]:
    """
    Mirrors m3u8-cleaner.js heuristics:
    - Counts injected ad discontinuity blocks (2.5s..32s + host/dir/filename/key jump),
      NEVER flagging legitimate FFmpeg discontinuities that share main CDN path/pattern.
    - Tracks whether removing those blocks would drop duration below SAFETY_MIN_DURATION_RATIO (0.85),
      matching m3u8-cleaner.js's usedFallback safety valve.
    - Returns (ad_splices_count, used_fallback, removed_sec, (representative_main_segment_abs_url, extinf_duration_sec)).
    """
    blocks: list[dict[str, Any]] = []
    cur_block: dict[str, Any] | None = None
    active_key = "NONE"
    pending_dur = 0.0

    def ensure_blk() -> dict[str, Any]:
        nonlocal cur_block
        if cur_block is None:
            cur_block = {"segments": [], "dur": 0.0}
            blocks.append(cur_block)
        return cur_block

    for raw_ln in playlist_body.splitlines():
        ln = raw_ln.strip()
        if not ln:
            continue
        upper = ln.upper()
        if upper.startswith("#EXT-X-DISCONTINUITY") and not upper.startswith("#EXT-X-DISCONTINUITY-SEQUENCE"):
            pending_dur = 0.0
            cur_block = {"segments": [], "dur": 0.0}
            blocks.append(cur_block)
            continue
        if upper.startswith("#EXT-X-KEY:"):
            m_meth = re.search(r"METHOD=([^,\s]+)", ln, re.IGNORECASE)
            m_uri = re.search(r'URI="([^"]+)"', ln, re.IGNORECASE)
            meth = m_meth.group(1).upper() if m_meth else "UNKNOWN"
            k_uri = urllib.parse.urljoin(base_url, m_uri.group(1)) if m_uri else ""
            active_key = f"{meth}|{k_uri}"
            continue
        if upper.startswith("#EXTINF:"):
            m_dur = re.match(r"^#EXTINF:\s*([\d.]+)", ln, re.IGNORECASE)
            pending_dur = float(m_dur.group(1)) if m_dur else 0.0
            continue
        if ln.startswith("#"):
            continue

        abs_seg = urllib.parse.urljoin(base_url, ln)
        blk = ensure_blk()
        dur = pending_dur if pending_dur > 0 else 0.0
        blk["segments"].append({
            "url": abs_seg,
            "dur": dur,
            "sig": extract_seg_sig(abs_seg),
            "key": active_key,
        })
        blk["dur"] += dur
        pending_dur = 0.0

    non_empty = [b for b in blocks if b["segments"]]
    if not non_empty:
        return 0, False, 0.0, None

    origin_w: dict[str, float] = {}
    pat_w: dict[str, float] = {}
    key_w: dict[str, float] = {}
    for b in non_empty:
        for seg in b["segments"]:
            w = seg["dur"] if seg["dur"] > 0 else 1.0
            od = seg["sig"]["origin_dir"]
            pt = seg["sig"]["pattern"]
            ky = seg["key"]
            origin_w[od] = origin_w.get(od, 0.0) + w
            pat_w[pt] = pat_w.get(pt, 0.0) + w
            key_w[ky] = key_w.get(ky, 0.0) + w

    dom_origin = max(origin_w.items(), key=lambda kv: kv[1])[0]
    dom_pat = max(pat_w.items(), key=lambda kv: kv[1])[0]
    dom_key = max(key_w.items(), key=lambda kv: kv[1])[0]

    ad_splices = 0
    removed_sec = 0.0
    total_sec = sum(b["dur"] for b in non_empty)
    kept_blocks = 0
    first_main_seg: tuple[str, float] | None = None

    for b in non_empty:
        segs = b["segments"]
        is_short = 2.5 <= b["dur"] <= 32.0
        origin_mm = sum(1 for s in segs if s["sig"]["origin_dir"] != dom_origin) == len(segs)
        pat_mm = sum(1 for s in segs if s["sig"]["pattern"] != dom_pat) == len(segs)
        ad_tok = any(s["sig"]["has_ad"] for s in segs)
        key_mm = dom_key.startswith("AES-128|") and sum(1 for s in segs if s["key"] != dom_key) == len(segs)
        is_ad = len(non_empty) >= 2 and is_short and (origin_mm or pat_mm or ad_tok or key_mm)
        if is_ad:
            ad_splices += 1
            removed_sec += b["dur"]
        else:
            kept_blocks += 1
            if first_main_seg is None:
                pick = segs[1] if len(segs) >= 2 else segs[0]
                first_main_seg = (pick["url"], pick["dur"])

    used_fallback = False
    if ad_splices > 0 and total_sec > 0:
        if kept_blocks == 0 or ((total_sec - removed_sec) / total_sec) < SAFETY_MIN_DURATION_RATIO:
            used_fallback = True

    if first_main_seg is None:
        s0 = non_empty[0]["segments"][0]
        first_main_seg = (s0["url"], s0["dur"])

    return ad_splices, used_fallback, round(removed_sec, 2), first_main_seg


def probe_m3u8_info(url: str, timeout: float = 6.5) -> dict[str, Any]:
    info: dict[str, Any] = {
        "m3u8_ok": False,
        "ts_ok": False,
        "ts_kbps": 0,
        "ts_ttfb_ms": 0,
        "measured_mbps": 0.0,
        "ad_splices": 0,
        "ad_clean": False,
        "ad_cleaner_fallback": False,
        "ad_removed_sec": 0.0,
        "strict_ssl_ok": True,
        "standard_port": True,
        "cors_ok": False,
        "m3u8_cors_ok": False,
        "ts_cors_ok": False,
        "quality_tier": 0,
        "quality_label": "HD",
        "bitrate_kbps": 0,
        "cdn_host": "",
        "cdn_ip": "",
        "fail_reason": "",
    }
    if not url:
        info["fail_reason"] = "empty_url"
        return info
    try:
        if not is_standard_port(url):
            info["standard_port"] = False
        parsed_m3u8 = urllib.parse.urlparse(url)
        host = parsed_m3u8.hostname or ""
        info["cdn_host"] = host
        if host:
            try:
                info["cdn_ip"] = socket.gethostbyname(host)
            except Exception:
                pass

        # 1. Fetch master/media playlist (strict CA SSL + CORS header check)
        status, body, final_m3u8_url, m_ssl_ok, m_cors_ok = fetch_media_text(url, timeout=timeout)
        info["strict_ssl_ok"] = info["strict_ssl_ok"] and m_ssl_ok
        info["m3u8_cors_ok"] = m_cors_ok
        if not is_standard_port(final_m3u8_url):
            info["standard_port"] = False
        if status != 200 or "#EXTM3U" not in body.upper():
            info["fail_reason"] = f"m3u8_http_{status}"
            return info
        info["m3u8_ok"] = True

        has_explicit_res = False
        res_matches = re.findall(r"RESOLUTION=(\d+)x(\d+)", body, re.IGNORECASE)
        if res_matches:
            has_explicit_res = True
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

        # 2. Follow master -> media playlist (highest-bandwidth variant)
        playlist_url = final_m3u8_url
        playlist_body = body
        if "#EXT-X-STREAM-INF" in body.upper():
            best_variant_url = ""
            best_bw = -1
            raw_lns = [ln.strip() for ln in body.splitlines() if ln.strip()]
            for i, ln in enumerate(raw_lns):
                if ln.upper().startswith("#EXT-X-STREAM-INF"):
                    m_bw = re.search(r"BANDWIDTH=(\d+)", ln, re.IGNORECASE)
                    bw_val = int(m_bw.group(1)) if m_bw else 0
                    if i + 1 < len(raw_lns) and not raw_lns[i + 1].startswith("#"):
                        if bw_val >= best_bw:
                            best_bw = bw_val
                            best_variant_url = urllib.parse.urljoin(final_m3u8_url, raw_lns[i + 1])
            if not best_variant_url:
                non_hash = [ln for ln in raw_lns if not ln.startswith("#")]
                if non_hash:
                    best_variant_url = urllib.parse.urljoin(final_m3u8_url, non_hash[0])
            if best_variant_url:
                if not is_standard_port(best_variant_url):
                    info["standard_port"] = False
                s_status, s_body, s_final_url, s_ssl_ok, s_cors_ok = fetch_media_text(best_variant_url, timeout=timeout)
                info["strict_ssl_ok"] = info["strict_ssl_ok"] and s_ssl_ok
                info["m3u8_cors_ok"] = info["m3u8_cors_ok"] and s_cors_ok
                if not is_standard_port(s_final_url):
                    info["standard_port"] = False
                if s_status == 200 and "#EXTM3U" in s_body.upper():
                    playlist_url = s_final_url
                    playlist_body = s_body
                else:
                    info["fail_reason"] = f"variant_http_{s_status}"
                    return info

        ad_splices, used_fallback, removed_sec, target_seg = analyze_media_playlist(playlist_body, playlist_url)
        info["ad_splices"] = ad_splices
        info["ad_cleaner_fallback"] = used_fallback
        info["ad_removed_sec"] = removed_sec

        # 3. Verify AES-128 #EXT-X-KEY URI if present (strict CA SSL + CORS)
        key_ok = True
        key_cors_ok = True
        key_uris = re.findall(r'#EXT-X-KEY:[^\r\n]*URI="([^"]+)"', playlist_body, re.IGNORECASE)
        if key_uris:
            key_url = urllib.parse.urljoin(playlist_url, key_uris[0])
            if not is_standard_port(key_url):
                info["standard_port"] = False
            try:
                req_k = urllib.request.Request(key_url, headers={"User-Agent": UA, "Origin": PROBE_ORIGIN})
                with urllib.request.urlopen(req_k, timeout=4.5, context=STRICT_SSL_CTX) as resp_k:
                    k_bytes = resp_k.read(64)
                    if not is_standard_port(resp_k.geturl()):
                        info["standard_port"] = False
                    key_cors_ok = has_cors_header(resp_k.headers)
                    if resp_k.status != 200 or len(k_bytes) < 16:
                        key_ok = False
                        info["fail_reason"] = "key_invalid"
            except Exception as exc:
                key_ok = False
                key_cors_ok = False
                if is_ssl_error(exc):
                    info["strict_ssl_ok"] = False
                    info["fail_reason"] = "key_ssl_failed"
                else:
                    info["fail_reason"] = f"key_{type(exc).__name__}"

        # 4. Download real .ts segment with STRICT SSL verification & CORS check
        if not target_seg:
            info["fail_reason"] = "no_segments"
            return info
        if not key_ok:
            return info

        seg_url, seg_dur = target_seg
        if not is_standard_port(seg_url):
            info["standard_port"] = False
        seg_host = urllib.parse.urlparse(seg_url).hostname or ""
        if seg_host:
            info["cdn_host"] = seg_host
            try:
                info["cdn_ip"] = socket.gethostbyname(seg_host)
            except Exception:
                pass

        if not info["strict_ssl_ok"]:
            info["fail_reason"] = "m3u8_ssl_failed"
            return info

        t0 = time.monotonic()
        max_seg_cap = 2_097_152  # 2MB cap covers full 2s-6s 1080P .ts segment
        req = urllib.request.Request(seg_url, headers={"User-Agent": UA, "Origin": PROBE_ORIGIN})
        try:
            with urllib.request.urlopen(req, timeout=timeout, context=STRICT_SSL_CTX) as resp:
                final_seg_url = resp.geturl()
                if not is_standard_port(final_seg_url):
                    info["standard_port"] = False
                final_seg_host = urllib.parse.urlparse(final_seg_url).hostname or ""
                if final_seg_host and final_seg_host != info["cdn_host"]:
                    info["cdn_host"] = final_seg_host
                    try:
                        info["cdn_ip"] = socket.gethostbyname(final_seg_host)
                    except Exception:
                        pass

                first = resp.read(8192)
                ttfb_ms = int((time.monotonic() - t0) * 1000)
                rest = resp.read(max_seg_cap - len(first) + 1)
                total_bytes = len(first) + len(rest)
                hit_cap = total_bytes > max_seg_cap
                info["ts_cors_ok"] = has_cors_header(resp.headers)
                info["cors_ok"] = bool(info["m3u8_cors_ok"] and info["ts_cors_ok"] and key_cors_ok)

                if resp.status == 200 and total_bytes >= 4096 and info["strict_ssl_ok"]:
                    dt_s = max(0.01, time.monotonic() - t0)
                    info["ts_ok"] = True
                    info["ad_clean"] = (ad_splices == 0)
                    info["ts_ttfb_ms"] = ttfb_ms
                    info["ts_kbps"] = int((total_bytes * 8 / 1000) / dt_s)
                    if seg_dur >= 0.5 and not hit_cap:
                        mbps = round((total_bytes * 8 / 1_000_000) / seg_dur, 2)
                        info["measured_mbps"] = mbps
                        if info["bitrate_kbps"] == 0:
                            info["bitrate_kbps"] = int(mbps * 1000)
                        if not has_explicit_res:
                            if mbps >= 1.65:
                                info["quality_tier"] = 1080
                                info["quality_label"] = "1080P"
                            elif mbps >= 0.85:
                                info["quality_label"] = "HD"
                            else:
                                info["quality_tier"] = 720
                                info["quality_label"] = "720P"
                    elif hit_cap and seg_dur >= 0.5:
                        mbps = round((max_seg_cap * 8 / 1_000_000) / seg_dur, 2)
                        info["measured_mbps"] = mbps
                        if not has_explicit_res:
                            info["quality_tier"] = 1080
                            info["quality_label"] = "1080P"
                else:
                    info["fail_reason"] = f"ts_http_{resp.status}_bytes_{total_bytes}"
        except Exception as exc:
            if is_ssl_error(exc):
                info["strict_ssl_ok"] = False
                info["fail_reason"] = "ts_ssl_failed"
            else:
                info["fail_reason"] = f"ts_{type(exc).__name__}"
    except Exception as exc:
        if is_ssl_error(exc):
            info["strict_ssl_ok"] = False
            info["fail_reason"] = "m3u8_ssl_failed"
        else:
            info["fail_reason"] = f"{type(exc).__name__}"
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
        r["cdn_country"] = cc or ("OVERSEAS" if (r.get("cdn_ip") and not cc) else "")
        r["is_overseas"] = bool(cc and cc != "CN")

        has_ads = bool(r.get("has_ads"))
        hard_ads = bool(r.get("hard_ads"))
        ts_ok = bool(r.get("ts_ok"))
        strict_ssl_ok = bool(r.get("strict_ssl_ok", True))
        standard_port = bool(r.get("standard_port", True))
        cors_ok = bool(r.get("cors_ok", False))
        ad_splices = int(r.get("ad_splices") or 0)

        if has_ads or hard_ads or not ts_ok or ad_splices > 0:
            r["ad_clean"] = False
        else:
            r["ad_clean"] = True

        # Eliminate dead-site loophole: ONLY ts_ok sources earn quality / region / bandwidth points!
        if ts_ok:
            tier = r.get("quality_tier", 0)
            q_pts = 300 if tier >= 1080 else (160 if tier == 0 else (60 if tier >= 720 else 10))
            ov_pts = 120 if r["is_overseas"] else 0
            mbps = float(r.get("measured_mbps") or 0.0)
            mbps_pts = min(int(mbps * 45), 160) if mbps > 0 else min((r.get("bitrate_kbps") or 0) // 100, 50)
            ts_pts = 150 + min((r.get("ts_kbps") or 0) // 250, 45)
        else:
            q_pts = 0
            ov_pts = 0
            mbps_pts = 0
            ts_pts = 0

        cors_pts = 80 if cors_ok else -200
        clean_pts = 160 if r["ad_clean"] else (-250 * min(ad_splices, 4) if ad_splices > 0 else 0)

        # Light penalty (-25) for non-443 port ONLY when ts_ok + strict_ssl_ok + cors_ok all pass
        if standard_port:
            port_pen = 0
        elif ts_ok and strict_ssl_ok and cors_ok:
            port_pen = 25
        else:
            port_pen = 450

        ssl_pen = 0 if strict_ssl_ok else 600
        ad_pen = 1000 if (has_ads or hard_ads) else 0
        lat_pen = (r.get("latency_ms") or 0) // 40

        r["quality_score"] = q_pts + ov_pts + mbps_pts + ts_pts + cors_pts + clean_pts - port_pen - ssl_pen - ad_pen - lat_pen
        r.pop("cdn_ip", None)


def check_source(seed: dict[str, Any]) -> tuple[dict[str, Any] | None, dict[str, str] | None]:
    api = seed["api"].strip()
    if "/provide/vod" in api and not api.endswith("/") and not api.endswith((".php", ".html")):
        api += "/"
    name = seed["name"]
    sid = seed["id"]
    hard_ads = bool(seed.get("hard_ads", False))
    has_ads = bool(seed.get("has_ads", False) or hard_ads)

    t0 = time.monotonic()
    try:
        detail_url = build_api_url(api, {"ac": "detail", "pg": 1})
        status, text, _, _ = http_get_text(detail_url, timeout=8.0, strict_ssl=False)
        latency_ms = int((time.monotonic() - t0) * 1000)
        if status != 200:
            print(f"[SKIP] {name}: HTTP {status}")
            return None, {"id": sid, "name": name, "reason": f"api_http_{status}"}
        data = json.loads(text)
    except Exception as exc:
        print(f"[FAIL] {name}: detail error ({type(exc).__name__}: {exc})")
        return None, {"id": sid, "name": name, "reason": f"api_{type(exc).__name__}"}

    items = data.get("list")
    if not isinstance(items, list) or not items:
        print(f"[SKIP] {name}: empty list")
        return None, {"id": sid, "name": name, "reason": "api_empty_list"}

    latest_time = ""
    for item in items:
        if item.get("vod_time"):
            latest_time = str(item["vod_time"])
            break

    samples = pick_audit_samples(items, max_samples=MAX_AUDIT_SAMPLES)
    if not samples:
        print(f"[SKIP] {name}: no .m3u8 links in page 1")
        return None, {"id": sid, "name": name, "reason": "no_m3u8_links"}

    probes: list[dict[str, Any]] = []
    for sample in samples:
        p = probe_m3u8_info(sample["m3u8"], timeout=6.5)
        probes.append(p)

    m3u8_probes = [p for p in probes if p["m3u8_ok"]]
    ts_probes = [p for p in probes if p["ts_ok"] and p["strict_ssl_ok"]]

    m3u8_ok = len(m3u8_probes) > 0
    ts_ok = len(ts_probes) > 0

    # Sum ad splices across all readable playlists so ANY 1 bad sample blocks ad_clean=True
    total_ad_splices = sum(int(p["ad_splices"]) for p in m3u8_probes)
    max_ad_splices = max((int(p["ad_splices"]) for p in m3u8_probes), default=0)
    ad_cleaner_fallback = any(bool(p.get("ad_cleaner_fallback")) for p in m3u8_probes)
    ad_clean = ts_ok and total_ad_splices == 0 and not ad_cleaner_fallback and not has_ads and not hard_ads

    if ts_ok:
        strict_ssl_ok = True
        standard_port = all(p["standard_port"] for p in ts_probes)
        cors_ok = all(p["cors_ok"] for p in ts_probes)
        ts_kbps = int(statistics.median(p["ts_kbps"] for p in ts_probes))
        ts_ttfb_ms = int(statistics.median(p["ts_ttfb_ms"] for p in ts_probes))
        mbps_vals = [float(p["measured_mbps"]) for p in ts_probes if p["measured_mbps"] > 0]
        measured_mbps = round(statistics.median(mbps_vals), 2) if mbps_vals else 0.0
        br_vals = [int(p["bitrate_kbps"]) for p in ts_probes if p["bitrate_kbps"] > 0]
        bitrate_kbps = int(statistics.median(br_vals)) if br_vals else 0
        rep = max(ts_probes, key=lambda p: (int(p["quality_tier"]), float(p["measured_mbps"]), int(p["ts_kbps"])))
        quality_tier = rep["quality_tier"]
        quality_label = rep["quality_label"]
        cdn_host = rep["cdn_host"]
        cdn_ip = rep["cdn_ip"]
    else:
        strict_ssl_ok = any(p["strict_ssl_ok"] for p in m3u8_probes) if m3u8_ok else any(p["strict_ssl_ok"] for p in probes)
        standard_port = all(p["standard_port"] for p in probes)
        cors_ok = False
        ts_kbps = 0
        ts_ttfb_ms = 0
        measured_mbps = 0.0
        bitrate_kbps = 0
        quality_tier = 0
        quality_label = "HD"
        rep = m3u8_probes[0] if m3u8_probes else probes[0]
        cdn_host = rep["cdn_host"]
        cdn_ip = rep["cdn_ip"]

    categories: list[dict[str, Any]] = []
    if ts_ok:
        try:
            list_url = build_api_url(api, {"ac": "list", "pg": 1})
            l_status, l_text, _, _ = http_get_text(list_url, timeout=6.0, strict_ssl=False)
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

    fail_reasons = sorted({p["fail_reason"] for p in probes if p.get("fail_reason")})
    tag = "TSOK" if ts_ok else ("M3U8" if m3u8_ok else "DEAD")
    flags = " [HARD_ADS]" if hard_ads else (" [HAS_ADS]" if has_ads else "")
    print(
        f"[{tag}] {name}({sid}): {latency_ms}ms | ts={len(ts_probes)}/{len(samples)} | "
        f"cors={cors_ok} | ssl={strict_ssl_ok} | port443={standard_port} | "
        f"mbps={measured_mbps} | ad_splices={total_ad_splices}(max={max_ad_splices}) | "
        f"{quality_label} | cats={len(categories)}{flags}"
        + (f" | notes={','.join(fail_reasons)}" if not ts_ok and fail_reasons else "")
    )

    rec = {
        "id": sid,
        "name": name,
        "api": api,
        "latency_ms": latency_ms,
        "m3u8_ok": m3u8_ok,
        "ts_ok": ts_ok,
        "ts_kbps": ts_kbps,
        "ts_ttfb_ms": ts_ttfb_ms,
        "measured_mbps": measured_mbps,
        "ad_splices": total_ad_splices,
        "ad_clean": ad_clean,
        "ad_cleaner_fallback": ad_cleaner_fallback,
        "strict_ssl_ok": strict_ssl_ok,
        "standard_port": standard_port,
        "quality_tier": quality_tier,
        "quality_label": quality_label,
        "bitrate_kbps": bitrate_kbps,
        "has_ads": has_ads,
        "hard_ads": hard_ads,
        "cors_ok": cors_ok,
        "cdn_host": cdn_host,
        "cdn_ip": cdn_ip,
        "sample_count": len(items),
        "latest_time": latest_time,
        "categories": categories,
    }
    rej = None
    if not ts_ok:
        rej_detail = ",".join(fail_reasons) if fail_reasons else ("m3u8_only_ts_failed" if m3u8_ok else "m3u8_and_ts_failed")
        rej = {"id": sid, "name": name, "reason": rej_detail}
    return rec, rej


def normalize_vod_item(item: dict[str, Any], source: dict[str, Any]) -> dict[str, Any] | None:
    raw_title = clean_text(item.get("vod_name"), 60)
    raw_type_name = clean_text(item.get("type_name"), 24)
    pic = str(item.get("vod_pic") or "").strip()
    if not raw_title or is_nsfw_text(raw_title, raw_type_name):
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
        "title": to_traditional(raw_title),
        "pic": pic,
        "remarks": to_traditional(clean_text(item.get("vod_remarks"), 24)),
        "year": year,
        "area": to_traditional(clean_text(item.get("vod_area"), 16)),
        "score": score,
        "type_name": to_traditional(raw_type_name),
        "blurb": to_traditional(clean_text(item.get("vod_blurb") or item.get("vod_content"), 180)),
        "source_id": source["id"],
        "source_name": to_traditional(source["name"]),
        "vod_id": str(item.get("vod_id") or ""),
    }


VIRTUAL_PARENT_NAMES = {
    "电影", "電影",
    "电视剧", "電視劇", "连续剧", "連續劇",
    "动漫", "動漫",
    "综艺", "綜藝", "综艺片", "綜藝片",
}


def match_category_ids(
    categories: list[dict[str, Any]],
    leaf_keywords: tuple[str, ...],
    fallback_parents: tuple[str, ...] = (),
) -> list[Any]:
    """Resolve category IDs strictly in leaf_keywords priority order, avoiding virtual parent folders."""
    out: list[Any] = []
    seen_ids: set[Any] = set()

    for kw in leaf_keywords:
        for c in categories:
            cname = c.get("name", "")
            cid = c.get("id")
            if cname in VIRTUAL_PARENT_NAMES or cid in seen_ids:
                continue
            if cname == kw:
                seen_ids.add(cid)
                out.append(cid)

    for kw in leaf_keywords:
        for c in categories:
            cname = c.get("name", "")
            cid = c.get("id")
            if cname in VIRTUAL_PARENT_NAMES or cid in seen_ids:
                continue
            if kw in cname:
                seen_ids.add(cid)
                out.append(cid)

    for pkw in fallback_parents:
        for c in categories:
            cname = c.get("name", "")
            cid = c.get("id")
            if cid not in seen_ids and cname == pkw:
                seen_ids.add(cid)
                out.append(cid)

    return out


def interleave_buckets(buckets: list[list[dict[str, Any]]]) -> list[dict[str, Any]]:
    if not buckets:
        return []
    out: list[dict[str, Any]] = []
    max_len = max(len(b) for b in buckets)
    for idx in range(max_len):
        for b in buckets:
            if idx < len(b):
                out.append(b[idx])
    return out


def fetch_vod_section(source: dict[str, Any], type_id: Any | None = None, limit: int = 12) -> list[dict[str, Any]]:
    query: dict[str, Any] = {"ac": "detail", "pg": 1}
    if type_id is not None:
        query["t"] = type_id
    try:
        url = build_api_url(source["api"], query)
        status, text, _, _ = http_get_text(url, timeout=8.0, strict_ssl=False)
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
    max_cats_per_source: int = 1,
    fallback_parents: tuple[str, ...] = (),
) -> list[dict[str, Any]]:
    merged: list[dict[str, Any]] = []
    seen: set[str] = set()
    for src in sources:
        cids = match_category_ids(src.get("categories", []), keywords, fallback_parents=fallback_parents)
        if not cids:
            continue
        non_empty_buckets: list[list[dict[str, Any]]] = []
        for cid in cids:
            rows = fetch_vod_section(src, type_id=cid, limit=limit)
            if rows:
                non_empty_buckets.append(rows)
                if len(non_empty_buckets) >= max_cats_per_source:
                    break
        for row in interleave_buckets(non_empty_buckets):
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
    # Strictly exclude has_ads / hard_ads and prioritize ts_ok + strict_ssl_ok + standard_port + cors_ok + ad_clean
    clean_pool = [
        s for s in healthy_sources
        if s.get("ts_ok") and not s.get("has_ads") and not s.get("hard_ads") and s.get("strict_ssl_ok", True)
    ]
    preferred = [s for s in clean_pool if s.get("standard_port", True) and s.get("ad_clean") and s.get("cors_ok")]
    std_rest = [s for s in clean_pool if s.get("standard_port", True) and s not in preferred]
    nonstd_rest = [s for s in clean_pool if not s.get("standard_port", True)]
    pool = (preferred + std_rest + nonstd_rest)[:10]

    movies = collect_from_sources(
        pool,
        ("动作片", "動作片", "科幻片", "剧情片", "劇情片", "喜剧片", "喜劇片", "悬疑片", "懸疑片", "爱情片", "愛情片"),
        limit=12,
        max_cats_per_source=4,
        fallback_parents=("电影", "電影"),
    )
    cn_dramas = collect_from_sources(pool, ("内地剧", "內地劇", "大陆剧", "大陸劇", "国产剧", "國產劇"), 12)
    kr_dramas = collect_from_sources(pool, ("韩剧", "韓劇", "韩国剧", "韓國劇"), 8)
    jp_dramas = collect_from_sources(pool, ("日剧", "日劇", "日本剧", "日本劇"), 8)
    tw_dramas = collect_from_sources(pool, ("台湾剧", "台灣劇", "台剧", "台劇"), 8)
    hk_dramas = collect_from_sources(pool, ("香港剧", "香港劇", "港澳剧", "港澳劇", "港剧", "港劇"), 8)
    us_dramas = collect_from_sources(pool, ("欧美剧", "歐美劇"), 12)
    anime = collect_from_sources(
        pool,
        ("日本动漫", "日本動漫", "日韩动漫", "日韓動漫", "国产动漫", "國產動漫", "中国动漫", "中國動漫", "动画片", "動畫片", "动漫电影", "動漫電影"),
        limit=12,
        max_cats_per_source=3,
        fallback_parents=("动漫", "動漫"),
    )
    variety = collect_from_sources(
        pool,
        ("大陆综艺", "大陸綜藝", "港台综艺", "港台綜藝", "日韩综艺", "日韓綜藝", "欧美综艺", "歐美綜藝"),
        limit=12,
        max_cats_per_source=3,
        fallback_parents=("综艺", "綜藝", "综艺片", "綜藝片"),
    )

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
        "ui_lang": "zh-TW",
        "hero": hero,
        "heroes": hero_list[:8],
        "sections": sections,
    }


def main() -> int:
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    seeds = json.loads(SEED_PATH.read_text(encoding="utf-8"))
    print(f"Checking {len(seeds)} candidate MacCMS v10 VOD sources (3-sample strict audit, S2T chars={len(S2T_CHAR_MAP)})...")

    all_records: list[dict[str, Any]] = []
    rejected_reasons: list[dict[str, str]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(check_source, s) for s in seeds]
        for fut in concurrent.futures.as_completed(futs):
            rec, rej = fut.result()
            if rec:
                all_records.append(rec)
            if rej:
                rejected_reasons.append(rej)

    enrich_cdn_geoip(all_records)

    clean_ts_sources = []
    ad_ts_sources = []
    for r in all_records:
        if not r.get("ts_ok"):
            continue
        if r.get("has_ads") or r.get("hard_ads"):
            ad_ts_sources.append(r)
            continue
        if r.get("ad_cleaner_fallback"):
            rejected_reasons.append({"id": r["id"], "name": r["name"], "reason": "ad_cleaner_fallback_triggered"})
            continue
        if int(r.get("ad_splices") or 0) > MAX_PRIMARY_AD_SPLICES:
            rejected_reasons.append({
                "id": r["id"],
                "name": r["name"],
                "reason": f"high_ad_splices_{int(r.get('ad_splices') or 0)}",
            })
            continue
        clean_ts_sources.append(r)

    if len(clean_ts_sources) >= MIN_CLEAN_TS_POOL:
        final_sources = list(clean_ts_sources)
        for ad_src in ad_ts_sources:
            reason = "hard_ads_blacklisted" if ad_src.get("hard_ads") else "has_ads_blacklisted"
            rejected_reasons.append({"id": ad_src["id"], "name": ad_src["name"], "reason": reason})
    else:
        print(
            f"[WARN] Only {len(clean_ts_sources)} clean .ts-verified sources (< {MIN_CLEAN_TS_POOL}); "
            "keeping ad-flagged .ts sources at bottom with negative score as emergency fallback."
        )
        final_sources = list(clean_ts_sources) + list(ad_ts_sources)

    final_sources.sort(
        key=lambda x: (
            1 if (x.get("has_ads") or x.get("hard_ads")) else 0,
            0 if x.get("ad_clean") else 1,
            0 if x.get("cors_ok") else 1,
            -x.get("quality_score", 0),
            x["latency_ms"],
        )
    )
    rejected_reasons.sort(key=lambda x: x["id"])

    m3u8_verified = sum(1 for r in all_records if r.get("m3u8_ok"))
    ts_verified = sum(1 for r in final_sources if r.get("ts_ok"))
    ad_clean_count = sum(1 for r in final_sources if r.get("ad_clean") and r.get("ts_ok"))

    print(
        f"\nAccepted {len(final_sources)}/{len(seeds)} sources "
        f"(rejected={len(rejected_reasons)}, ts_verified={ts_verified}, ad_clean={ad_clean_count}):"
    )
    for r in final_sources:
        reg = r.get("cdn_country") or "?"
        port = "443" if r.get("standard_port", True) else "NON443"
        ad = (
            " [HARD_ADS]" if r.get("hard_ads")
            else (" [HAS_ADS]" if r.get("has_ads")
                  else (f" [SPLICE:{r.get('ad_splices')}]" if r.get("ad_splices") else " [0-AD]"))
        )
        print(
            f"  - {r['id']:7s} {r['name']}: score={r['quality_score']} | cors={r['cors_ok']} | "
            f"port={port} | ssl={r['strict_ssl_ok']} | mbps={r['measured_mbps']} | "
            f"{r['quality_label']} | {reg} | {r['latency_ms']}ms | cats={len(r['categories'])}{ad}"
        )

    now_utc = dt.datetime.now(dt.timezone.utc)
    now_tw = now_utc.astimezone(dt.timezone(dt.timedelta(hours=8)))
    updated_at = now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    updated_at_tw = now_tw.strftime("%Y-%m-%d %H:%M (UTC+8)")

    sources_payload = {
        "updated_at": updated_at,
        "updated_at_tw": updated_at_tw,
        "total_checked": len(seeds),
        "healthy_count": len(final_sources),
        "m3u8_verified_count": m3u8_verified,
        "ts_verified_count": ts_verified,
        "ad_clean_ts_count": ad_clean_count,
        "rejected_count": len(rejected_reasons),
        "rejected_reasons": rejected_reasons,
        "sources": final_sources,
    }
    SOURCES_OUT.write_text(json.dumps(sources_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nSaved {SOURCES_OUT} ({len(final_sources)} accepted, {len(rejected_reasons)} rejected)")

    if not final_sources:
        print("ERROR: Zero ts_ok sources found!")
        return 1

    home_payload = build_home_feed(final_sources, updated_at, updated_at_tw)
    HOME_OUT.write_text(json.dumps(home_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    total_cards = sum(len(s["items"]) for s in home_payload["sections"])
    print(f"Saved {HOME_OUT} (sections={len(home_payload['sections'])}, cards={total_cards}, lang=zh-TW)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
