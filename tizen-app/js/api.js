/* WebHomeTV Lite — MacCMS v10 JSON VOD API & XHR Helper */
(function (window) {
    'use strict';

    var FILTER_RE = /福利|倫理|伦理|理论|理論|寫真|写真|午夜|三级|三級|情色|里番|里蕃|\bAV\b|成人|色情|美女|主播|解说|解說|预告|預告/i;

    function isFiltered(title, typeName) {
        return FILTER_RE.test(String(title || '') + ' ' + String(typeName || ''));
    }

    function stripHtml(str) {
        if (!str) return '';
        return String(str)
            .replace(/<[^>]+>/g, '')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function toTrad(str) {
        if (!str) return '';
        if (window.WHTVZhConv && typeof window.WHTVZhConv.toTraditional === 'function') {
            return window.WHTVZhConv.toTraditional(str);
        }
        return String(str);
    }

    function createAbortController() {
        if (typeof window.AbortController === 'function') {
            return new window.AbortController();
        }
        var listeners = [];
        var signal = {
            aborted: false,
            addEventListener: function (ev, fn) {
                if (ev === 'abort' && typeof fn === 'function') listeners.push(fn);
            }
        };
        return {
            signal: signal,
            abort: function () {
                if (signal.aborted) return;
                signal.aborted = true;
                for (var i = 0; i < listeners.length; i++) {
                    try { listeners[i](); } catch (e) {}
                }
            }
        };
    }

    function fetchRawText(url, timeoutMs, signal) {
        return new Promise(function (resolve, reject) {
            if (signal && signal.aborted) {
                var preErr = new Error('已取消請求');
                preErr.name = 'AbortError';
                reject(preErr);
                return;
            }
            var xhr = new XMLHttpRequest();
            var settled = false;
            var timer = setTimeout(function () {
                if (settled) return;
                settled = true;
                try { xhr.abort(); } catch (e) {}
                reject(new Error('連線逾時'));
            }, timeoutMs || 8000);

            if (signal && typeof signal.addEventListener === 'function') {
                signal.addEventListener('abort', function () {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    try { xhr.abort(); } catch (e) {}
                    var abErr = new Error('已取消請求');
                    abErr.name = 'AbortError';
                    reject(abErr);
                });
            }

            xhr.onreadystatechange = function () {
                if (xhr.readyState !== 4 || settled) return;
                settled = true;
                clearTimeout(timer);
                if (xhr.status >= 200 && xhr.status < 300) {
                    resolve(xhr.responseText);
                } else {
                    reject(new Error('HTTP ' + xhr.status));
                }
            };

            xhr.onerror = function () {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                reject(new Error('網路連線錯誤'));
            };

            try {
                xhr.open('GET', url, true);
                xhr.send();
            } catch (err) {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                }
            }
        });
    }

    function fetchJson(url, timeoutMs, signal) {
        return fetchRawText(url, timeoutMs, signal).then(function (text) {
            try {
                return JSON.parse(text);
            } catch (err) {
                throw new Error('JSON 解析失敗');
            }
        });
    }

    function resolveSimpleUrl(rel, baseUrl) {
        if (window.WHTVM3u8Cleaner && typeof window.WHTVM3u8Cleaner.resolveUrl === 'function') {
            return window.WHTVM3u8Cleaner.resolveUrl(rel, baseUrl);
        }
        var raw = String(rel || '').trim();
        if (!raw || /^https?:\/\//i.test(raw)) return raw;
        var m = String(baseUrl || '').match(/^(https?:\/\/[^\/?#]+)(\/[^?#]*)?/i);
        if (!m) return raw;
        var origin = m[1];
        var path = m[2] || '/';
        if (raw.charAt(0) === '/') return origin + raw;
        var slash = path.lastIndexOf('/');
        var dir = slash >= 0 ? path.slice(0, slash + 1) : '/';
        return origin + dir + raw;
    }

    /**
     * 1.5s Fast Dead-Link Preflight Check before launching Tizen AVPlay:
     * - Catches HTTP 403/404/410/5xx or soft-404 non-M3U8 pages in ~200-500ms so failover finishes within ~2-3s.
     * - Aborts XHR immediately once HTTP 200 + #EXTM3U media playlist header arrives so zero extra bandwidth is spent.
     * - Follows 1 level of Master -> Variant .m3u8 within remaining budget if time permits.
     */
    function preflightM3u8(url, timeoutMs, signal, _depth) {
        var budgetMs = Math.max(300, timeoutMs || 1500);
        var depth = _depth || 0;
        var t0 = Date.now();

        return new Promise(function (resolve) {
            if (!url || (signal && signal.aborted)) {
                resolve({ ok: false, aborted: true, definiteDead: false, status: 0, reason: 'aborted' });
                return;
            }
            var xhr = new XMLHttpRequest();
            var settled = false;

            function finish(result) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(result);
            }

            var timer = setTimeout(function () {
                if (settled) return;
                // IMPORTANT: Settle FIRST before xhr.abort(), because Chromium xhr.abort() synchronously fires onreadystatechange(readyState=4, status=0)!
                finish({ ok: false, timedOut: true, definiteDead: false, status: 0, reason: '預檢逾時 (' + budgetMs + 'ms)' });
                try { xhr.abort(); } catch (e) {}
            }, budgetMs);

            if (signal && typeof signal.addEventListener === 'function') {
                signal.addEventListener('abort', function () {
                    if (settled) return;
                    finish({ ok: false, aborted: true, definiteDead: false, status: 0, reason: 'aborted' });
                    try { xhr.abort(); } catch (e) {}
                });
            }

            xhr.onreadystatechange = function () {
                if (settled) return;
                if (xhr.readyState >= 2 && xhr.status >= 400) {
                    var badStatus = xhr.status;
                    finish({ ok: false, definiteDead: true, status: badStatus, reason: 'HTTP ' + badStatus });
                    try { xhr.abort(); } catch (e) {}
                    return;
                }
                if (xhr.readyState === 3 && xhr.status >= 200 && xhr.status < 300) {
                    var chunk = '';
                    try { chunk = xhr.responseText || ''; } catch (e2) {}
                    if (chunk.length >= 128 && chunk.toUpperCase().indexOf('#EXTM3U') !== -1 && chunk.toUpperCase().indexOf('#EXT-X-STREAM-INF') === -1) {
                        var okStatus = xhr.status;
                        finish({ ok: true, status: okStatus, elapsedMs: Date.now() - t0 });
                        try { xhr.abort(); } catch (e3) {}
                        return;
                    }
                }
                if (xhr.readyState === 4) {
                    if (xhr.status >= 200 && xhr.status < 300) {
                        var body = xhr.responseText || '';
                        var upper = body.toUpperCase();
                        if (upper.indexOf('#EXTM3U') === -1) {
                            finish({ ok: false, definiteDead: true, status: xhr.status, reason: '非有效 M3U8 清單' });
                            return;
                        }
                        if (depth < 1 && upper.indexOf('#EXT-X-STREAM-INF') !== -1) {
                            var remainMs = budgetMs - (Date.now() - t0);
                            var lines = body.split(/\r?\n/);
                            var variantRel = '';
                            for (var i = 0; i < lines.length; i++) {
                                var ln = lines[i].trim();
                                if (ln && ln.charAt(0) !== '#') {
                                    variantRel = ln;
                                    break;
                                }
                            }
                            if (variantRel && remainMs >= 380) {
                                var variantUrl = resolveSimpleUrl(variantRel, url);
                                settled = true;
                                clearTimeout(timer);
                                preflightM3u8(variantUrl, remainMs, signal, depth + 1).then(function (vRes) {
                                    if (vRes && vRes.definiteDead) {
                                        resolve(vRes);
                                    } else {
                                        resolve({ ok: true, status: 200, elapsedMs: Date.now() - t0 });
                                    }
                                });
                                return;
                            }
                        }
                        finish({ ok: true, status: xhr.status, elapsedMs: Date.now() - t0 });
                    } else if (xhr.status >= 400) {
                        finish({ ok: false, definiteDead: true, status: xhr.status, reason: 'HTTP ' + xhr.status });
                    } else {
                        finish({ ok: false, definiteDead: false, networkError: true, status: 0, reason: '連線失敗' });
                    }
                }
            };

            xhr.onerror = function () {
                if (settled) return;
                finish({ ok: false, definiteDead: false, networkError: true, status: 0, reason: '網路連線失敗' });
            };

            try {
                xhr.open('GET', url, true);
                xhr.send();
            } catch (err) {
                finish({ ok: false, definiteDead: false, networkError: true, status: 0, reason: String(err) });
            }
        });
    }

    function pickBestVariantFallback(masterText, masterUrl) {
        if (window.WHTVM3u8Cleaner && typeof window.WHTVM3u8Cleaner.pickBestVariantFromMaster === 'function') {
            return window.WHTVM3u8Cleaner.pickBestVariantFromMaster(masterText, masterUrl);
        }
        var lines = String(masterText || '').split(/\r?\n/);
        var bestUrl = '';
        var bestBw = -1;
        for (var i = 0; i < lines.length; i++) {
            var ln = lines[i].trim();
            if (!ln) continue;
            if (ln.toUpperCase().indexOf('#EXT-X-STREAM-INF') === 0) {
                var bwMatch = ln.match(/BANDWIDTH=(\d+)/i);
                var bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
                for (var j = i + 1; j < lines.length; j++) {
                    var nextLn = lines[j].trim();
                    if (!nextLn) continue;
                    if (nextLn.charAt(0) !== '#' && bw >= bestBw) {
                        bestBw = bw;
                        bestUrl = resolveSimpleUrl(nextLn, masterUrl);
                    }
                    break;
                }
            }
        }
        return bestUrl;
    }

    function pickFirstCleanSegFallback(mediaText, baseUrl) {
        if (window.WHTVM3u8Cleaner && typeof window.WHTVM3u8Cleaner.extractFirstCleanSegment === 'function') {
            return window.WHTVM3u8Cleaner.extractFirstCleanSegment(mediaText, baseUrl);
        }
        var lines = String(mediaText || '').split(/\r?\n/);
        for (var i = 0; i < lines.length; i++) {
            var ln = lines[i].trim();
            if (ln && ln.charAt(0) !== '#') {
                return resolveSimpleUrl(ln, baseUrl);
            }
        }
        return '';
    }

    /**
     * Header-only live stream probe (fetches M3U8 + 1-hop Master->Variant, cleans ads in memory,
     * then sends Range: bytes=0-1023 on the first clean .ts and aborts IMMEDIATELY on readyState>=2).
     * Never downloads the full .ts segment!
     */
    function probeStreamLive(url, timeoutMs, signal) {
        var budgetMs = Math.max(400, timeoutMs || 2200);
        var t0 = Date.now();

        return new Promise(function (resolve) {
            if (!url || (signal && signal.aborted)) {
                resolve({ ok: false, aborted: true, corsOk: false, ttfbMs: 0, adSplices: 0, removedSec: 0, finalUrl: url || '', reason: 'aborted' });
                return;
            }

            var settled = false;
            var activeXhr = null;
            var currentUrl = url;
            var adSplices = 0;
            var removedSec = 0;

            function onAbort() {
                if (settled) return;
                var xhrToKill = activeXhr;
                finish({
                    ok: false,
                    aborted: true,
                    corsOk: false,
                    definiteDead: false,
                    ttfbMs: Date.now() - t0,
                    adSplices: adSplices,
                    removedSec: removedSec,
                    finalUrl: currentUrl,
                    reason: 'aborted'
                });
                if (xhrToKill) {
                    try { xhrToKill.abort(); } catch (e) {}
                }
            }

            function finish(result) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                activeXhr = null;
                if (signal && typeof signal.removeEventListener === 'function') {
                    try { signal.removeEventListener('abort', onAbort); } catch (e) {}
                }
                resolve(result);
            }

            var timer = setTimeout(function () {
                if (settled) return;
                var xhrToKill = activeXhr;
                // Settle FIRST before abort() to prevent Chromium synchronous readyState=4 status=0 re-entrancy!
                finish({
                    ok: false,
                    timedOut: true,
                    corsOk: false,
                    definiteDead: false,
                    ttfbMs: Date.now() - t0,
                    adSplices: adSplices,
                    removedSec: removedSec,
                    finalUrl: currentUrl,
                    reason: '活體預檢逾時 (' + budgetMs + 'ms)'
                });
                if (xhrToKill) {
                    try { xhrToKill.abort(); } catch (e) {}
                }
            }, budgetMs);

            if (signal && typeof signal.addEventListener === 'function') {
                signal.addEventListener('abort', onAbort);
            }

            function probeFirstSegment(segUrl, finalUrl) {
                if (settled) return;
                var tsXhr = new XMLHttpRequest();
                activeXhr = tsXhr;

                tsXhr.onreadystatechange = function () {
                    if (settled) return;
                    if (tsXhr.readyState >= 2) {
                        var st = tsXhr.status;
                        if (st === 200 || st === 206) {
                            // CRITICAL: Settle FIRST then abort immediately so ZERO full .ts body is downloaded!
                            finish({
                                ok: true,
                                corsOk: true,
                                ttfbMs: Date.now() - t0,
                                adSplices: adSplices,
                                removedSec: removedSec,
                                finalUrl: finalUrl,
                                tsStatus: st
                            });
                            try { tsXhr.abort(); } catch (e) {}
                            return;
                        }
                        if (st >= 400) {
                            finish({
                                ok: false,
                                definiteDead: true,
                                corsOk: false,
                                status: st,
                                tsStatus: st,
                                ttfbMs: Date.now() - t0,
                                adSplices: adSplices,
                                removedSec: removedSec,
                                finalUrl: finalUrl,
                                reason: 'TS HTTP ' + st
                            });
                            try { tsXhr.abort(); } catch (e) {}
                            return;
                        }
                    }
                    if (tsXhr.readyState === 4 && !settled) {
                        var endSt = tsXhr.status;
                        if (endSt === 200 || endSt === 206) {
                            finish({
                                ok: true,
                                corsOk: true,
                                ttfbMs: Date.now() - t0,
                                adSplices: adSplices,
                                removedSec: removedSec,
                                finalUrl: finalUrl,
                                tsStatus: endSt
                            });
                        } else if (endSt >= 400) {
                            finish({
                                ok: false,
                                definiteDead: true,
                                corsOk: false,
                                status: endSt,
                                tsStatus: endSt,
                                ttfbMs: Date.now() - t0,
                                adSplices: adSplices,
                                removedSec: removedSec,
                                finalUrl: finalUrl,
                                reason: 'TS HTTP ' + endSt
                            });
                        } else {
                            finish({
                                ok: false,
                                networkError: true,
                                corsOk: false,
                                status: 0,
                                ttfbMs: Date.now() - t0,
                                adSplices: adSplices,
                                removedSec: removedSec,
                                finalUrl: finalUrl,
                                reason: 'TS CORS或網路錯誤'
                            });
                        }
                    }
                };

                tsXhr.onerror = function () {
                    if (settled) return;
                    finish({
                        ok: false,
                        networkError: true,
                        corsOk: false,
                        status: 0,
                        ttfbMs: Date.now() - t0,
                        adSplices: adSplices,
                        removedSec: removedSec,
                        finalUrl: finalUrl,
                        reason: 'TS 網路連線失敗'
                    });
                };

                try {
                    tsXhr.open('GET', segUrl, true);
                    try { tsXhr.setRequestHeader('Range', 'bytes=0-1023'); } catch (e) {}
                    tsXhr.send();
                } catch (err) {
                    finish({
                        ok: false,
                        networkError: true,
                        corsOk: false,
                        status: 0,
                        ttfbMs: Date.now() - t0,
                        adSplices: adSplices,
                        removedSec: removedSec,
                        finalUrl: finalUrl,
                        reason: String(err)
                    });
                }
            }

            function fetchManifest(reqUrl, depth) {
                if (settled) return;
                currentUrl = reqUrl;
                var xhr = new XMLHttpRequest();
                activeXhr = xhr;

                xhr.onreadystatechange = function () {
                    if (settled) return;
                    if (xhr.readyState >= 2 && xhr.status >= 400) {
                        var badStatus = xhr.status;
                        finish({
                            ok: false,
                            definiteDead: true,
                            corsOk: false,
                            status: badStatus,
                            ttfbMs: Date.now() - t0,
                            adSplices: 0,
                            removedSec: 0,
                            finalUrl: xhr.responseURL || reqUrl,
                            reason: 'HTTP ' + badStatus
                        });
                        try { xhr.abort(); } catch (e) {}
                        return;
                    }
                    if (xhr.readyState === 4) {
                        if (xhr.status >= 200 && xhr.status < 300) {
                            var finalUrl = xhr.responseURL || reqUrl;
                            currentUrl = finalUrl;
                            var body = xhr.responseText || '';
                            if (body.toUpperCase().indexOf('#EXTM3U') === -1) {
                                finish({
                                    ok: false,
                                    definiteDead: true,
                                    corsOk: false,
                                    status: xhr.status,
                                    ttfbMs: Date.now() - t0,
                                    adSplices: 0,
                                    removedSec: 0,
                                    finalUrl: finalUrl,
                                    reason: '非有效 M3U8 清單'
                                });
                                return;
                            }
                            if (depth < 1 && /#EXT-X-STREAM-INF/i.test(body)) {
                                var variantUrl = pickBestVariantFallback(body, finalUrl);
                                var remainMs = budgetMs - (Date.now() - t0);
                                if (variantUrl && remainMs >= 250) {
                                    fetchManifest(variantUrl, depth + 1);
                                    return;
                                }
                                if (!variantUrl) {
                                    finish({
                                        ok: false,
                                        definiteDead: true,
                                        corsOk: false,
                                        status: xhr.status,
                                        ttfbMs: Date.now() - t0,
                                        adSplices: 0,
                                        removedSec: 0,
                                        finalUrl: finalUrl,
                                        reason: 'Master 清單無有效子流'
                                    });
                                    return;
                                }
                                finish({
                                    ok: false,
                                    timedOut: true,
                                    corsOk: false,
                                    ttfbMs: Date.now() - t0,
                                    adSplices: 0,
                                    removedSec: 0,
                                    finalUrl: finalUrl,
                                    reason: '活體預檢預算不足'
                                });
                                return;
                            }

                            var cleanedText = body;
                            if (window.WHTVM3u8Cleaner && typeof window.WHTVM3u8Cleaner.cleanM3u8Manifest === 'function') {
                                var cRes = window.WHTVM3u8Cleaner.cleanM3u8Manifest(body, finalUrl);
                                if (cRes && cRes.ok) {
                                    adSplices = cRes.removedBlocks || 0;
                                    removedSec = cRes.removedSec || 0;
                                    if (cRes.cleanedText) cleanedText = cRes.cleanedText;
                                }
                            }
                            var firstSegUrl = pickFirstCleanSegFallback(cleanedText, finalUrl);
                            if (!firstSegUrl) {
                                finish({
                                    ok: false,
                                    definiteDead: true,
                                    corsOk: false,
                                    status: xhr.status,
                                    ttfbMs: Date.now() - t0,
                                    adSplices: adSplices,
                                    removedSec: removedSec,
                                    finalUrl: finalUrl,
                                    reason: '清單無有效切片'
                                });
                                return;
                            }
                            probeFirstSegment(firstSegUrl, finalUrl);
                        } else if (xhr.status >= 400) {
                            finish({
                                ok: false,
                                definiteDead: true,
                                corsOk: false,
                                status: xhr.status,
                                ttfbMs: Date.now() - t0,
                                adSplices: 0,
                                removedSec: 0,
                                finalUrl: xhr.responseURL || reqUrl,
                                reason: 'HTTP ' + xhr.status
                            });
                        } else {
                            finish({
                                ok: false,
                                networkError: true,
                                corsOk: false,
                                status: 0,
                                ttfbMs: Date.now() - t0,
                                adSplices: 0,
                                removedSec: 0,
                                finalUrl: reqUrl,
                                reason: 'M3U8 CORS或網路錯誤'
                            });
                        }
                    }
                };

                xhr.onerror = function () {
                    if (settled) return;
                    finish({
                        ok: false,
                        networkError: true,
                        corsOk: false,
                        status: 0,
                        ttfbMs: Date.now() - t0,
                        adSplices: 0,
                        removedSec: 0,
                        finalUrl: reqUrl,
                        reason: 'M3U8 網路連線失敗'
                    });
                };

                try {
                    xhr.open('GET', reqUrl, true);
                    xhr.send();
                } catch (err) {
                    finish({
                        ok: false,
                        networkError: true,
                        corsOk: false,
                        status: 0,
                        ttfbMs: Date.now() - t0,
                        adSplices: 0,
                        removedSec: 0,
                        finalUrl: reqUrl,
                        reason: String(err)
                    });
                }
            }

            fetchManifest(url, 0);
        });
    }

    /**
     * Race up to maxParallel candidate sources concurrently using probeStreamLive.
     * - Immediately declares a winner and aborts remaining probes once ANY line returns ok:true && adSplices===0.
     * - Otherwise selects the ok:true line with fewest adSplices and lowest ttfbMs.
     */
    function racePreflightCandidates(candidates, epIdx, opts) {
        opts = opts || {};
        var maxParallel = opts.maxParallel || 3;
        var timeoutMs = opts.timeoutMs || 2200;
        var externalSignal = opts.signal;
        var targetEp = (typeof epIdx === 'number' && epIdx >= 0) ? epIdx : 0;

        var list = Array.isArray(candidates) ? candidates : [];
        var picks = [];
        for (var i = 0; i < list.length && picks.length < maxParallel; i++) {
            var cand = list[i];
            if (!cand || !Array.isArray(cand.episodes)) continue;
            var ep = cand.episodes[targetEp];
            if (ep && ep.url) {
                picks.push({ candidate: cand, index: i, url: ep.url });
            }
        }
        if (!picks.length) {
            return Promise.resolve({ winner: null, results: [] });
        }
        if (externalSignal && externalSignal.aborted) {
            return Promise.resolve({ winner: null, results: [], aborted: true });
        }

        var raceCtrl = createAbortController();
        var settled = false;
        var finishedCount = 0;
        var results = new Array(picks.length);

        return new Promise(function (resolve) {
            function cleanupExtListener() {
                if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
                    try { externalSignal.removeEventListener('abort', onExternalAbort); } catch (e) {}
                }
            }

            function collectResults() {
                var out = [];
                for (var r = 0; r < results.length; r++) {
                    if (results[r]) out.push(results[r]);
                }
                return out;
            }

            function settleRace(payload) {
                if (settled) return;
                settled = true;
                cleanupExtListener();
                resolve(payload);
            }

            function onExternalAbort() {
                if (settled) return;
                raceCtrl.abort();
                settleRace({ winner: null, results: collectResults(), aborted: true });
            }

            if (externalSignal && typeof externalSignal.addEventListener === 'function') {
                externalSignal.addEventListener('abort', onExternalAbort);
            }

            picks.forEach(function (pick, slotIdx) {
                probeStreamLive(pick.url, timeoutMs, raceCtrl.signal).then(function (probeRes) {
                    var entry = {
                        candidate: pick.candidate,
                        index: pick.index,
                        url: pick.url,
                        probe: probeRes
                    };
                    results[slotIdx] = entry;
                    finishedCount++;

                    if (settled) return;

                    if (probeRes && probeRes.ok === true && (probeRes.adSplices || 0) === 0) {
                        settleRace({
                            winner: { candidate: pick.candidate, probe: probeRes },
                            results: collectResults()
                        });
                        raceCtrl.abort();
                        return;
                    }

                    if (finishedCount >= picks.length) {
                        var okList = collectResults().filter(function (x) {
                            return x.probe && x.probe.ok === true;
                        });
                        okList.sort(function (a, b) {
                            var adDiff = (a.probe.adSplices || 0) - (b.probe.adSplices || 0);
                            if (adDiff !== 0) return adDiff;
                            return (a.probe.ttfbMs || 99999) - (b.probe.ttfbMs || 99999);
                        });
                        var winner = okList.length > 0
                            ? { candidate: okList[0].candidate, probe: okList[0].probe }
                            : null;
                        settleRace({
                            winner: winner,
                            results: collectResults()
                        });
                    }
                });
            });
        });
    }

    function appendQuery(baseUrl, params) {
        var qs = [];
        Object.keys(params).forEach(function (k) {
            if (params[k] !== undefined && params[k] !== null && params[k] !== '') {
                qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k])));
            }
        });
        if (!qs.length) return baseUrl;
        return baseUrl + (baseUrl.indexOf('?') === -1 ? '?' : '&') + qs.join('&');
    }

    function parseM3u8Episodes(vodPlayFrom, vodPlayUrl) {
        var fromParts = String(vodPlayFrom || '').split('$$$');
        var urlGroups = String(vodPlayUrl || '').split('$$$');
        var preferred = [];
        var fallback = [];

        for (var i = 0; i < urlGroups.length; i++) {
            var label = (fromParts[i] || '').toLowerCase();
            var entries = urlGroups[i].split('#');
            var eps = [];
            for (var j = 0; j < entries.length; j++) {
                var raw = entries[j].trim();
                if (!raw) continue;
                var sepIdx = raw.indexOf('$');
                var name = sepIdx !== -1 ? raw.slice(0, sepIdx).trim() : ('第 ' + (eps.length + 1) + ' 集');
                var link = sepIdx !== -1 ? raw.slice(sepIdx + 1).trim() : raw;
                if ((link.indexOf('http://') === 0 || link.indexOf('https://') === 0) && link.toLowerCase().indexOf('.m3u8') !== -1) {
                    eps.push({ name: toTrad(name) || ('第 ' + (eps.length + 1) + ' 集'), url: link });
                }
            }
            if (eps.length > 0) {
                if (label.indexOf('m3u8') !== -1) {
                    if (eps.length > preferred.length) preferred = eps;
                } else {
                    if (eps.length > fallback.length) fallback = eps;
                }
            }
        }
        return preferred.length > 0 ? preferred : fallback;
    }

    function normalizeVod(item, source) {
        if (!item) return null;
        var title = stripHtml(item.vod_name);
        var typeName = stripHtml(item.type_name);
        if (!title || isFiltered(title, typeName)) return null;
        var score = stripHtml(item.vod_douban_score || item.vod_score || '');
        if (score === '0' || score === '0.0' || score === '0.00') score = '';
        var pic = String(item.vod_pic || '').trim();
        if (pic.indexOf('http://') !== 0 && pic.indexOf('https://') !== 0) pic = '';
        return {
            title: toTrad(title),
            pic: pic,
            remarks: toTrad(stripHtml(item.vod_remarks)),
            year: stripHtml(item.vod_year),
            area: toTrad(stripHtml(item.vod_area)),
            score: score,
            type_name: toTrad(typeName),
            actor: toTrad(stripHtml(item.vod_actor)),
            director: toTrad(stripHtml(item.vod_director)),
            blurb: toTrad(stripHtml(item.vod_blurb || item.vod_content)),
            source_id: source ? source.id : '',
            source_name: source ? toTrad(source.name) : '',
            source_latency: source ? source.latency_ms : 0,
            vod_id: String(item.vod_id || ''),
            vod_play_from: item.vod_play_from || '',
            vod_play_url: item.vod_play_url || '',
            episodes: parseM3u8Episodes(item.vod_play_from, item.vod_play_url)
        };
    }

    function fetchVodList(source, opts) {
        opts = opts || {};
        var url = appendQuery(source.api, {
            ac: 'detail',
            pg: opts.pg || 1,
            t: opts.t || ''
        });
        return fetchJson(url, 8000, opts.signal).then(function (data) {
            var list = Array.isArray(data.list) ? data.list : [];
            var items = [];
            for (var i = 0; i < list.length; i++) {
                var norm = normalizeVod(list[i], source);
                if (norm && norm.episodes.length > 0) items.push(norm);
            }
            return {
                page: Number(data.page || opts.pg || 1),
                pagecount: Number(data.pagecount || 1),
                items: items
            };
        });
    }

    function fetchVodDetail(source, vodId, signal) {
        var url = appendQuery(source.api, { ac: 'detail', ids: vodId });
        return fetchJson(url, 8000, signal).then(function (data) {
            var list = Array.isArray(data.list) ? data.list : [];
            if (!list.length) throw new Error('找不到影片詳情');
            var norm = normalizeVod(list[0], source);
            if (!norm) throw new Error('影片已下架或被過濾');
            return norm;
        });
    }

    function searchSingleSource(source, keyword, timeoutMs) {
        var url = appendQuery(source.api, { ac: 'detail', wd: keyword, pg: 1 });
        return fetchJson(url, timeoutMs || 6000).then(function (data) {
            var list = Array.isArray(data.list) ? data.list : [];
            var items = [];
            for (var i = 0; i < list.length; i++) {
                var norm = normalizeVod(list[i], source);
                if (norm && norm.episodes.length > 0) items.push(norm);
            }
            return items;
        }).catch(function () {
            return [];
        });
    }

    function runSearchPass(targets, queryWord, onProgress) {
        var concurrency = 4;
        var index = 0;
        var results = [];

        function next() {
            if (index >= targets.length) return Promise.resolve();
            var src = targets[index++];
            return searchSingleSource(src, queryWord, 6000).then(function (items) {
                if (items.length > 0) {
                    results = results.concat(items);
                }
                if (onProgress) onProgress(results.slice(), index, targets.length, queryWord);
                return next();
            });
        }

        var workers = [];
        var count = Math.min(concurrency, targets.length);
        for (var i = 0; i < count; i++) {
            workers.push(next());
        }
        return Promise.all(workers).then(function () {
            return results;
        });
    }

    /**
     * Amendment 4 Anti-Rate-Limit Search:
     * - Converts Traditional / Taiwan alias query to Simplified for a SINGLE primary pass.
     * - Only runs a second fallback pass with raw keyword if primary returns 0 hits!
     */
    function searchAllSources(sources, keyword, maxSources, onProgress) {
        // Prioritize real .ts-verified & ad-free sources first when slicing target pool
        var ordered = (sources || []).slice().sort(function (a, b) {
            var aAds = a && a.has_ads ? 1 : 0;
            var bAds = b && b.has_ads ? 1 : 0;
            if (aAds !== bAds) return aAds - bAds;
            var aTs = a && a.ts_ok ? 0 : 1;
            var bTs = b && b.ts_ok ? 0 : 1;
            if (aTs !== bTs) return aTs - bTs;
            return ((b && b.quality_score) || 0) - ((a && a.quality_score) || 0);
        });
        var targets = ordered.slice(0, maxSources || 10);
        var plan = (window.WHTVZhConv && typeof window.WHTVZhConv.buildSearchPlan === 'function')
            ? window.WHTVZhConv.buildSearchPlan(keyword)
            : { primary: String(keyword || '').trim(), fallback: null, converted: false };

        if (!plan.primary) return Promise.resolve([]);

        return runSearchPass(targets, plan.primary, onProgress).then(function (primaryResults) {
            if (primaryResults.length > 0 || !plan.fallback || plan.fallback === plan.primary) {
                return primaryResults;
            }
            return runSearchPass(targets, plan.fallback, onProgress);
        });
    }

    function testSourceLatency(source) {
        var t0 = Date.now();
        var url = appendQuery(source.api, { ac: 'list', pg: 1 });
        return fetchJson(url, 5000).then(function (data) {
            var ok = data && Array.isArray(data.list);
            return {
                id: source.id,
                ok: ok,
                latency_ms: Date.now() - t0
            };
        }).catch(function () {
            return {
                id: source.id,
                ok: false,
                latency_ms: -1
            };
        });
    }

    window.WHTVApi = {
        fetchRawText: fetchRawText,
        fetchJson: fetchJson,
        preflightM3u8: preflightM3u8,
        probeStreamLive: probeStreamLive,
        racePreflightCandidates: racePreflightCandidates,
        createAbortController: createAbortController,
        parseM3u8Episodes: parseM3u8Episodes,
        fetchVodList: fetchVodList,
        fetchVodDetail: fetchVodDetail,
        searchSingleSource: searchSingleSource,
        searchAllSources: searchAllSources,
        testSourceLatency: testSourceLatency,
        isFiltered: isFiltered
    };
})(window);
