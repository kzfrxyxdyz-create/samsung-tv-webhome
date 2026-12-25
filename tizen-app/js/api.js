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
        return fetchJson(url, 8000).then(function (data) {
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
