/* WebHomeTV Lite v2 — Configuration & localStorage persistence */
(function (window) {
    'use strict';

    var CACHE_VERSION = 11;
    var REPO_RAW_BASE = 'https://raw.githubusercontent.com/kzfrxyxdyz-create/samsung-tv-webhome/main/dist';
    var DEFAULT_SOURCES_URL = REPO_RAW_BASE + '/sources.json';
    var DEFAULT_HOME_URL = REPO_RAW_BASE + '/home.json';

    var KEYS = {
        CACHE_VER: 'whtv_cache_ver',
        SOURCES_URL: 'whtv_sources_url',
        HOME_URL: 'whtv_home_url',
        SOURCES_CACHE: 'whtv_sources_cache',
        HOME_CACHE: 'whtv_home_cache',
        HISTORY: 'whtv_history',
        RECENT_SEARCHES: 'whtv_recent_searches',
        SKIP_GLOBAL: 'whtv_skip_global',
        SKIP_SHOWS: 'whtv_skip_shows',
        SPEEDGUARD: 'whtv_speedguard'
    };

    var MAX_HISTORY = 40;
    var MAX_RECENT_SEARCHES = 10;

    function safeGet(key, fallback) {
        try {
            var raw = window.localStorage.getItem(key);
            if (!raw) return fallback;
            return JSON.parse(raw);
        } catch (e) {
            return fallback;
        }
    }

    function safeSet(key, value) {
        try {
            window.localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch (e) {
            return false;
        }
    }

    // Purge old cache & reset poisoned SpeedGuard stats automatically on version upgrade
    (function migrateCache() {
        var ver = safeGet(KEYS.CACHE_VER, 0);
        if (ver < CACHE_VERSION) {
            try {
                window.localStorage.removeItem(KEYS.HOME_CACHE);
                window.localStorage.removeItem(KEYS.SOURCES_CACHE);
                window.localStorage.removeItem(KEYS.SPEEDGUARD);
            } catch (e) {}
            safeSet(KEYS.CACHE_VER, CACHE_VERSION);
        }
    })();

    function getSourcesUrl() {
        var val = safeGet(KEYS.SOURCES_URL, '');
        return (typeof val === 'string' && val.indexOf('http') === 0) ? val : DEFAULT_SOURCES_URL;
    }

    function getHomeUrl() {
        var val = safeGet(KEYS.HOME_URL, '');
        if (typeof val === 'string' && val.indexOf('http') === 0) return val;
        var sUrl = getSourcesUrl();
        if (sUrl.indexOf('sources.json') !== -1) {
            return sUrl.replace('sources.json', 'home.json');
        }
        return DEFAULT_HOME_URL;
    }

    function setFeedUrls(sourcesUrl) {
        var clean = (sourcesUrl || '').trim();
        if (!clean) {
            try {
                window.localStorage.removeItem(KEYS.SOURCES_URL);
                window.localStorage.removeItem(KEYS.HOME_URL);
            } catch (e) {}
            return;
        }
        safeSet(KEYS.SOURCES_URL, clean);
        if (clean.indexOf('sources.json') !== -1) {
            safeSet(KEYS.HOME_URL, clean.replace('sources.json', 'home.json'));
        }
    }

    function toTradText(s) {
        if (!s) return '';
        if (window.WHTVZhConv && typeof window.WHTVZhConv.toTraditional === 'function') {
            return window.WHTVZhConv.toTraditional(s);
        }
        return String(s);
    }

    function normalizeTitleKey(title) {
        var raw = String(title || '').replace(/[\s\u3000·•・:：\-_]+/g, '').trim();
        if (!raw) return '';
        if (window.WHTVZhConv && typeof window.WHTVZhConv.canonicalTitleKey === 'function') {
            return window.WHTVZhConv.canonicalTitleKey(raw).replace(/[\s\u3000·•・:：\-_]+/g, '');
        }
        return raw.toLowerCase();
    }

    function dedupeHistory(list) {
        if (!Array.isArray(list)) return [];
        var seen = {};
        var out = [];
        for (var i = 0; i < list.length; i++) {
            var item = list[i];
            if (!item || !item.title) continue;
            var key = normalizeTitleKey(item.title);
            if (!key || seen[key]) continue;
            seen[key] = true;
            item.title = toTradText(item.title);
            if (item.episodeName) item.episodeName = toTradText(item.episodeName);
            if (item.sourceName) item.sourceName = toTradText(item.sourceName);
            out.push(item);
        }
        return out;
    }

    function getHistory() {
        var raw = safeGet(KEYS.HISTORY, []);
        var deduped = dedupeHistory(raw);
        if (Array.isArray(raw) && deduped.length !== raw.length) {
            safeSet(KEYS.HISTORY, deduped);
        }
        return deduped;
    }

    function saveHistoryItem(entry) {
        if (!entry || !entry.title) return;
        var key = normalizeTitleKey(entry.title);
        var list = getHistory().filter(function (x) {
            return normalizeTitleKey(x.title) !== key;
        });
        entry.updatedAt = Date.now();
        list.unshift(entry);
        if (list.length > MAX_HISTORY) {
            list = list.slice(0, MAX_HISTORY);
        }
        safeSet(KEYS.HISTORY, list);
    }

    function findHistoryForTitle(title, sourceId) {
        var key = normalizeTitleKey(title);
        if (!key) return null;
        var list = getHistory();
        var fallback = null;
        for (var i = 0; i < list.length; i++) {
            if (normalizeTitleKey(list[i].title) === key) {
                if (!sourceId || list[i].sourceId === sourceId) return list[i];
                if (!fallback) fallback = list[i];
            }
        }
        return fallback;
    }

    function clearHistory() {
        safeSet(KEYS.HISTORY, []);
    }

    function getRecentSearches() {
        var list = safeGet(KEYS.RECENT_SEARCHES, []);
        return Array.isArray(list) ? list : [];
    }

    function addRecentSearch(keyword) {
        var kw = (keyword || '').trim();
        if (!kw) return;
        var list = getRecentSearches().filter(function (x) { return x !== kw; });
        list.unshift(kw);
        if (list.length > MAX_RECENT_SEARCHES) {
            list = list.slice(0, MAX_RECENT_SEARCHES);
        }
        safeSet(KEYS.RECENT_SEARCHES, list);
    }

    function getGlobalSkip() {
        var def = { enabled: true, autoNext: true, introSec: 90, outroSec: 90 };
        var saved = safeGet(KEYS.SKIP_GLOBAL, null);
        if (!saved || typeof saved !== 'object') return def;
        return {
            enabled: saved.enabled !== false,
            autoNext: saved.autoNext !== false,
            introSec: typeof saved.introSec === 'number' ? saved.introSec : 90,
            outroSec: typeof saved.outroSec === 'number' ? saved.outroSec : 90
        };
    }

    function setGlobalSkip(cfg) {
        safeSet(KEYS.SKIP_GLOBAL, cfg);
    }

    function getSkipConfigForTitle(title) {
        var g = getGlobalSkip();
        var shows = safeGet(KEYS.SKIP_SHOWS, {});
        var key = normalizeTitleKey(title);
        var override = (shows && key && shows[key]) ? shows[key] : {};
        return {
            enabled: g.enabled,
            autoNext: g.autoNext,
            introSec: (typeof override.introSec === 'number') ? override.introSec : g.introSec,
            outroSec: (typeof override.outroSec === 'number') ? override.outroSec : g.outroSec,
            isCustomIntro: typeof override.introSec === 'number',
            isCustomOutro: typeof override.outroSec === 'number',
            globalIntroSec: g.introSec,
            globalOutroSec: g.outroSec
        };
    }

    function setShowSkipOverride(title, patch) {
        var key = normalizeTitleKey(title);
        if (!key) return;
        var shows = safeGet(KEYS.SKIP_SHOWS, {});
        if (!shows || typeof shows !== 'object') shows = {};
        var cur = shows[key] || {};
        if (typeof patch.introSec === 'number') cur.introSec = Math.max(0, Math.floor(patch.introSec));
        if (typeof patch.outroSec === 'number') cur.outroSec = Math.max(0, Math.floor(patch.outroSec));
        shows[key] = cur;
        safeSet(KEYS.SKIP_SHOWS, shows);
    }

    // Web SpeedGuard — local TV-side EWMA latency + 30-minute failure cooldown (adapted for Beijian ISP)
    var COOLDOWN_MS = 30 * 60 * 1000;

    function getSpeedGuardMap() {
        var map = safeGet(KEYS.SPEEDGUARD, {});
        return (map && typeof map === 'object') ? map : {};
    }

    function createDefaultSpeedGuardEntry() {
        return {
            ewmaMs: 0,
            successes: 0,
            failures: 0,
            adHits: 0,
            adSecTotal: 0,
            preflightFails: 0,
            corsBlocked: false,
            cooldownUntil: 0,
            lastUpdated: 0
        };
    }

    function recordSourceSuccess(sourceId, startupMs) {
        if (!sourceId) return;
        var map = getSpeedGuardMap();
        var cur = map[sourceId] || createDefaultSpeedGuardEntry();
        var sample = Math.max(50, Math.min(20000, Math.round(startupMs || 500)));
        cur.ewmaMs = cur.ewmaMs > 0 ? Math.round(cur.ewmaMs * 0.65 + sample * 0.35) : sample;
        cur.successes = (cur.successes || 0) + 1;
        cur.preflightFails = 0;
        cur.corsBlocked = false;
        cur.cooldownUntil = 0;
        cur.lastUpdated = Date.now();
        map[sourceId] = cur;
        safeSet(KEYS.SPEEDGUARD, map);
    }

    function recordSourceFailure(sourceId) {
        if (!sourceId) return;
        var map = getSpeedGuardMap();
        var cur = map[sourceId] || createDefaultSpeedGuardEntry();
        cur.failures = (cur.failures || 0) + 1;
        cur.ewmaMs = cur.ewmaMs > 0 ? Math.round(cur.ewmaMs * 1.5) : 5000;
        cur.cooldownUntil = Date.now() + COOLDOWN_MS;
        cur.lastUpdated = Date.now();
        map[sourceId] = cur;
        safeSet(KEYS.SPEEDGUARD, map);
    }

    function recordSourceAds(sourceId, removedSec) {
        if (!sourceId) return;
        var map = getSpeedGuardMap();
        var cur = map[sourceId] || createDefaultSpeedGuardEntry();
        cur.adHits = (cur.adHits || 0) + 1;
        cur.adSecTotal = (cur.adSecTotal || 0) + Math.max(0, Math.round(removedSec || 0));
        cur.lastUpdated = Date.now();
        map[sourceId] = cur;
        safeSet(KEYS.SPEEDGUARD, map);
    }

    function recordSourcePreflightFail(sourceId, reason) {
        if (!sourceId) return;
        var map = getSpeedGuardMap();
        var cur = map[sourceId] || createDefaultSpeedGuardEntry();
        cur.preflightFails = (cur.preflightFails || 0) + 1;
        if (reason === 'cors') {
            cur.corsBlocked = true;
        }
        if (reason === 'dead' || cur.preflightFails >= 2) {
            cur.cooldownUntil = Date.now() + COOLDOWN_MS;
        }
        cur.lastUpdated = Date.now();
        map[sourceId] = cur;
        safeSet(KEYS.SPEEDGUARD, map);
    }

    function getCooldownRemainMin(sourceId) {
        var map = getSpeedGuardMap();
        var entry = map[sourceId];
        if (!entry || !entry.cooldownUntil) return 0;
        var diff = entry.cooldownUntil - Date.now();
        return diff > 0 ? Math.ceil(diff / 60000) : 0;
    }

    function clearSpeedGuard() {
        safeSet(KEYS.SPEEDGUARD, {});
    }

    window.WHTVConfig = {
        DEFAULT_SOURCES_URL: DEFAULT_SOURCES_URL,
        DEFAULT_HOME_URL: DEFAULT_HOME_URL,
        KEYS: KEYS,
        getSourcesUrl: getSourcesUrl,
        getHomeUrl: getHomeUrl,
        setFeedUrls: setFeedUrls,
        getSourcesCache: function () { return safeGet(KEYS.SOURCES_CACHE, null); },
        setSourcesCache: function (data) { safeSet(KEYS.SOURCES_CACHE, data); },
        getHomeCache: function () {
            var c = safeGet(KEYS.HOME_CACHE, null);
            if (c && JSON.stringify(c).indexOf('doubanio.com') !== -1) return null;
            return c;
        },
        setHomeCache: function (data) { safeSet(KEYS.HOME_CACHE, data); },
        getHistory: getHistory,
        saveHistoryItem: saveHistoryItem,
        findHistoryForTitle: findHistoryForTitle,
        clearHistory: clearHistory,
        getRecentSearches: getRecentSearches,
        addRecentSearch: addRecentSearch,
        getGlobalSkip: getGlobalSkip,
        setGlobalSkip: setGlobalSkip,
        getSkipConfigForTitle: getSkipConfigForTitle,
        setShowSkipOverride: setShowSkipOverride,
        getSpeedGuardMap: getSpeedGuardMap,
        recordSourceSuccess: recordSourceSuccess,
        recordSourceFailure: recordSourceFailure,
        recordSourceAds: recordSourceAds,
        recordSourcePreflightFail: recordSourcePreflightFail,
        getCooldownRemainMin: getCooldownRemainMin,
        clearSpeedGuard: clearSpeedGuard
    };
})(window);
