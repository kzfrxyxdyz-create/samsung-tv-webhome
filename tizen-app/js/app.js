/* WebHomeTV Lite v2 — Main Application Controller */
(function (window) {
    'use strict';

    var Config = window.WHTVConfig;
    var Api = window.WHTVApi;
    var Player = window.WHTVPlayer;
    var Nav = window.WHTVNav;
    var ZhConv = window.WHTVZhConv;
    var Aggregator = window.WHTVAggregator;
    var RACE_CACHE_TTL_MS = 60 * 1000;

    function toTrad(str) {
        if (!str) return '';
        return (ZhConv && typeof ZhConv.toTraditional === 'function')
            ? ZhConv.toTraditional(str)
            : String(str);
    }

    function ensureTradVodItem(it) {
        if (!it) return it;
        if (it.title) it.title = toTrad(it.title);
        if (it.remarks) it.remarks = toTrad(it.remarks);
        if (it.area) it.area = toTrad(it.area);
        if (it.type_name) it.type_name = toTrad(it.type_name);
        if (it.blurb) it.blurb = toTrad(it.blurb);
        if (it.actor) it.actor = toTrad(it.actor);
        if (it.director) it.director = toTrad(it.director);
        if (it.source_name) it.source_name = toTrad(it.source_name);
        return it;
    }

    function ensureTradHomeData(home) {
        if (!home || typeof home !== 'object') return home;
        if (home.hero) ensureTradVodItem(home.hero);
        if (Array.isArray(home.heroes)) {
            for (var i = 0; i < home.heroes.length; i++) ensureTradVodItem(home.heroes[i]);
        }
        if (Array.isArray(home.sections)) {
            for (var s = 0; s < home.sections.length; s++) {
                var sec = home.sections[s];
                if (sec && sec.title) sec.title = toTrad(sec.title);
                if (sec && Array.isArray(sec.items)) {
                    for (var j = 0; j < sec.items.length; j++) ensureTradVodItem(sec.items[j]);
                }
            }
        }
        return home;
    }

    // MyRenren-inspired clean Taiwan filter matrix definitions
    var FILTER_TYPES = [
        { key: 'all', label: '全部' },
        { key: 'tv', label: '電視劇' },
        { key: 'movie', label: '電影' },
        { key: 'anime', label: '動漫' },
        { key: 'variety', label: '綜藝' },
        { key: 'doc', label: '紀錄片' }
    ];

    var FILTER_REGIONS = [
        { key: 'all', label: '全部' },
        { key: 'cn', label: '大陸', areaMatch: ['大陆', '大陸', '内地', '內地', '中国', '中國', '国产', '國產'] },
        { key: 'tw', label: '台灣', areaMatch: ['台湾', '台灣', '中国台湾', '中國台灣'] },
        { key: 'kr', label: '韓國', areaMatch: ['韩国', '韓國', '韩', '韓'] },
        { key: 'jp', label: '日本', areaMatch: ['日本', '日'] },
        { key: 'hk', label: '香港', areaMatch: ['香港', '港澳', '中国香港', '中國香港'] },
        { key: 'us', label: '歐美', areaMatch: ['美国', '美國', '英国', '英國', '法国', '法國', '德国', '德國', '欧美', '歐美', '加拿大', '西班牙', '澳大利亚'] },
        { key: 'th', label: '泰國', areaMatch: ['泰国', '泰國', '泰', '马泰'] }
    ];

    var FILTER_GENRES = [
        { key: 'all', label: '全部' },
        { key: 'action', label: '動作', kw: ['动作', '動作'] },
        { key: 'comedy', label: '喜劇', kw: ['喜剧', '喜劇'] },
        { key: 'romance', label: '愛情', kw: ['爱情', '愛情'] },
        { key: 'scifi', label: '科幻', kw: ['科幻'] },
        { key: 'horror', label: '恐怖', kw: ['恐怖', '惊悚', '驚悚'] },
        { key: 'drama', label: '劇情', kw: ['剧情', '劇情'] },
        { key: 'war', label: '戰爭', kw: ['战争', '戰爭'] },
        { key: 'crime', label: '犯罪', kw: ['犯罪'] },
        { key: 'mystery', label: '懸疑', kw: ['悬疑', '懸疑'] },
        { key: 'fantasy', label: '奇幻', kw: ['奇幻'] }
    ];

    var FILTER_YEARS = [
        { key: 'all', label: '全部' },
        { key: '2026', label: '2026' },
        { key: '2025', label: '2025' },
        { key: '2024', label: '2024' },
        { key: '2023', label: '2023' },
        { key: '2022', label: '2022' },
        { key: '2021', label: '2021' },
        { key: '2020', label: '2020' },
        { key: 'older', label: '2019以前' }
    ];

    var appState = {
        sources: [],
        sourcesMeta: null,
        homeData: null,
        heroSlides: [],
        heroIndex: 0,
        heroPaused: false,
        heroTimer: null,
        activeView: 'home',
        browseFilter: {
            type: 'tv',
            region: 'all',
            genre: 'all',
            year: 'all',
            sourceId: ''
        },
        browseInitialized: false,
        browsePage: 1,
        browsePageCount: 1,
        browseItems: [],
        browseToken: 0,
        detailItem: null,
        detailAlternates: [],
        detailEpisodes: [],
        detailSearchTimer: null,
        playerEpIndex: 0,
        lastSavedSec: -1,
        osdTimer: null,
        osdVisible: true,
        playerToolbarMode: false,
        scrubHudTimer: null,
        rebufferUiTimer: null,
        deferredSaveTimer: null,
        failoverTimer: null,
        preflightAbortCtrl: null,
        raceAbortCtrl: null,
        raceCache: {},
        detailPreferredEp: 0,
        outroCountdownTimer: null,
        outroCountdownSec: 0,
        outroDismissedForEp: -1,
        nextEpPrewarmedFor: -1,
        failoverState: {
            triedKeys: {},
            sameSourceRetries: 0,
            totalSwitches: 0,
            searchAttempted: false,
            healthySinceMs: 0
        },
        playbackStartAt: 0,
        playbackSuccessRecorded: false,
        startupProbeDone: false,
        backExitArmed: false,
        backExitTimer: null,
        toastTimer: null,
        homeRendered: false,
        homeDataSig: '',
        heroSlidesSig: '',
        heroSlidesRendered: false,
        continueRowSig: '',
        browseFiltersRendered: false,
        browseSourceIdsSig: '',
        browseDebounceTimer: null,
        browseAbortCtrl: null,
        historySig: '',
        searchChipsSig: '',
        sourcesSig: '',
        imageWindowTimer: null,
        savedMainScrollBeforePlayer: 0,
        detailReturnCtx: null,
        detailItemKey: '',
        detailItemKeyBeforePlayer: '',
        playerReturnEpIdx: 0,
        playerReturnElId: '',
        viewMemory: {
            home: { itemKey: '', sectionId: '', rowIdx: -1, colIdx: -1, elId: '', mainScrollTop: 0, rowTrackX: {} },
            browse: { itemKey: '', sectionId: '', rowIdx: -1, colIdx: -1, elId: '', mainScrollTop: 0, rowTrackX: {} },
            search: { itemKey: '', sectionId: '', rowIdx: -1, colIdx: -1, elId: '', mainScrollTop: 0, rowTrackX: {} },
            history: { itemKey: '', sectionId: '', rowIdx: -1, colIdx: -1, elId: '', mainScrollTop: 0, rowTrackX: {} },
            status: { itemKey: '', sectionId: '', rowIdx: -1, colIdx: -1, elId: '', mainScrollTop: 0, rowTrackX: {} }
        }
    };

    // Amendment 2: 550ms Debounced + AbortController Poster Focus Pre-Warm (strict concurrency cap = 1)
    var POSTER_PREWARM_DELAY_MS = 550;
    var MAX_PREWARM_CACHE = 24;
    var prewarmState = {
        timer: null,
        abortCtrl: null,
        activeKey: '',
        cache: {},
        order: []
    };

    function putPrewarmCache(key, detail) {
        if (!key || !detail) return;
        if (!prewarmState.cache[key]) {
            prewarmState.order.push(key);
            while (prewarmState.order.length > MAX_PREWARM_CACHE) {
                var oldest = prewarmState.order.shift();
                delete prewarmState.cache[oldest];
            }
        }
        prewarmState.cache[key] = detail;
    }

    function cancelDetailRace() {
        if (appState.raceAbortCtrl) {
            try { appState.raceAbortCtrl.abort(); } catch (e) {}
            appState.raceAbortCtrl = null;
        }
    }

    function cancelPosterPrewarm() {
        if (prewarmState.timer) {
            clearTimeout(prewarmState.timer);
            prewarmState.timer = null;
        }
        if (prewarmState.abortCtrl) {
            try { prewarmState.abortCtrl.abort(); } catch (e) {}
            prewarmState.abortCtrl = null;
        }
        prewarmState.activeKey = '';
        if (!$('detail-modal') || $('detail-modal').style.display === 'none') {
            cancelDetailRace();
        }
    }

    function handleFocusPrewarm(el) {
        // Immediately cancel any pending timer and abort any in-flight request when focus moves!
        cancelPosterPrewarm();
        if (!el || !el._vodItem) return;
        if ($('player-view').style.display !== 'none' || $('detail-modal').style.display !== 'none') return;
        var item = el._vodItem;
        if (!item.source_id || !item.vod_id) return;
        if (item.episodes && item.episodes.length > 0) return;
        var key = item.source_id + ':' + item.vod_id;
        if (prewarmState.cache[key]) return;

        prewarmState.timer = setTimeout(function () {
            prewarmState.timer = null;
            if (Nav.getCurrent() !== el) return;
            var src = getSourceById(item.source_id);
            if (!src) return;
            var ctrl = Api.createAbortController();
            prewarmState.abortCtrl = ctrl;
            prewarmState.activeKey = key;
            Api.fetchVodDetail(src, item.vod_id, ctrl.signal).then(function (detail) {
                if (prewarmState.abortCtrl === ctrl) {
                    prewarmState.abortCtrl = null;
                    prewarmState.activeKey = '';
                }
                putPrewarmCache(key, detail);
            }).catch(function () {
                if (prewarmState.abortCtrl === ctrl) {
                    prewarmState.abortCtrl = null;
                    prewarmState.activeKey = '';
                }
            });
        }, POSTER_PREWARM_DELAY_MS);
    }

    function $(id) { return document.getElementById(id); }

    function showToast(msg, ms) {
        var el = $('toast');
        if (!el) return;
        el.textContent = msg;
        el.style.display = 'block';
        clearTimeout(appState.toastTimer);
        appState.toastTimer = setTimeout(function () {
            el.style.display = 'none';
        }, ms || 2400);
    }

    function getSourceById(id) {
        for (var i = 0; i < appState.sources.length; i++) {
            if (appState.sources[i].id === id) return appState.sources[i];
        }
        return appState.sources[0] || null;
    }

    function updateFeedBadge() {
        var dot = $('feed-status-dot');
        var text = $('feed-badge-text');
        if (!appState.sources.length) {
            dot.className = 'status-dot err';
            text.textContent = '尚無可用片源';
            return;
        }
        dot.className = 'status-dot ok';
        var upd = (appState.sourcesMeta && appState.sourcesMeta.updated_at_tw) || '';
        text.textContent = '可用線路 ' + appState.sources.length + ' 條' + (upd ? ' · ' + upd.slice(5, 16) : '');
    }

    /* ---------------- MODULE 1: ImageWindowManager ---------------- */
    function buildItemKey(item) {
        if (!item) return '';
        return (item.source_id || '') + ':' + (item.vod_id || item.title || '');
    }

    function getCardImageSrc(img) {
        if (!img) return '';
        return (img.dataset && img.dataset.src) || img.getAttribute('data-src') || '';
    }

    function loadCardImage(img) {
        if (!img) return;
        var dataSrc = getCardImageSrc(img);
        if (!dataSrc) return;
        if (!img.getAttribute('src')) {
            img.style.display = '';
            img.src = dataSrc;
        }
        if (img.complete && img.naturalWidth > 0) {
            img.classList.add('img-loaded');
        }
    }

    function unloadCardImage(img) {
        if (!img) return;
        if (img.getAttribute('src') || img.src) {
            img.removeAttribute('src');
            img.classList.remove('img-loaded');
            img.style.display = '';
        }
    }

    function isPlayerSleeping() {
        var mainEl = $('app-main');
        return !!(mainEl && mainEl.classList.contains('player-sleeping'));
    }

    function setImagesInContainer(container, shouldLoad) {
        if (!container) return;
        var imgs = container.querySelectorAll('.poster-img');
        for (var i = 0; i < imgs.length; i++) {
            if (shouldLoad) loadCardImage(imgs[i]);
            else unloadCardImage(imgs[i]);
        }
    }

    function getGridContainerIdForView(viewName) {
        if (viewName === 'browse') return 'browse-grid';
        if (viewName === 'search') return 'search-results';
        if (viewName === 'history') return 'history-grid';
        return '';
    }

    function suspendViewImages(viewName) {
        if (!viewName) return;
        var viewEl = $('view-' + viewName);
        if (!viewEl) return;
        setImagesInContainer(viewEl, false);
    }

    function updateImageWindow(viewName, force) {
        viewName = viewName || appState.activeView;
        if (isPlayerSleeping()) return;
        if (!force && Nav.isRapidMoving && Nav.isRapidMoving()) return;

        var scroller = $('app-main');
        var scrollTop = (Nav.getScrollTop ? Nav.getScrollTop(scroller) : (scroller ? scroller.scrollTop : 0)) || 0;
        var viewH = 1000;

        if (viewName === 'home') {
            var rowsWrap = $('home-rows');
            if (!rowsWrap) return;
            var sections = rowsWrap.querySelectorAll('.poster-row-section');
            if (!sections.length) return;

            var visStart = -1;
            var visEnd = -1;
            var hasMetrics = false;

            for (var i = 0; i < sections.length; i++) {
                var sec = sections[i];
                var sTop = sec.offsetTop || 0;
                var sHeight = sec.offsetHeight || 0;
                if (sHeight > 0 || sTop > 0) hasMetrics = true;
                var sBot = sTop + (sHeight || 460);
                if (sBot >= scrollTop && sTop <= scrollTop + viewH) {
                    if (visStart === -1) visStart = i;
                    visEnd = i;
                }
            }

            if (visStart === -1) {
                var memHome = ensureViewMemory('home');
                if (!hasMetrics && memHome.rowIdx >= 0) {
                    visStart = Math.max(0, memHome.rowIdx);
                    visEnd = Math.min(sections.length - 1, memHome.rowIdx + 1);
                } else if (scrollTop <= 560) {
                    visStart = 0;
                    visEnd = Math.min(sections.length - 1, 1);
                } else {
                    var est = Math.floor(Math.max(0, scrollTop - 420) / 460);
                    visStart = Math.max(0, Math.min(sections.length - 1, est));
                    visEnd = Math.min(sections.length - 1, visStart + 2);
                }
            }

            var loadStart = Math.max(0, visStart - 2);
            var loadEnd = Math.min(sections.length - 1, visEnd + 2);
            for (var sIdx = 0; sIdx < sections.length; sIdx++) {
                setImagesInContainer(sections[sIdx], sIdx >= loadStart && sIdx <= loadEnd);
            }
            return;
        }

        var gridId = getGridContainerIdForView(viewName);
        if (!gridId) return;
        var grid = $(gridId);
        if (!grid) return;
        var cards = grid.querySelectorAll('.poster-card');
        if (!cards.length) return;

        var cols = 6;
        var rowStride = 476;
        if (cards.length > cols && cards[cols].offsetTop > cards[0].offsetTop + 100) {
            rowStride = cards[cols].offsetTop - cards[0].offsetTop;
        }
        var gridTop = grid.offsetTop || 0;
        var relTop = Math.max(0, scrollTop - gridTop);
        var relBot = Math.max(0, scrollTop + viewH - gridTop);
        var visRowStart = Math.floor(relTop / rowStride);
        var visRowEnd = Math.floor(relBot / rowStride);

        var loadRowMin = visRowStart - 2;
        var loadRowMax = visRowEnd + 2;
        var unloadRowMin = visRowStart - 4;
        var unloadRowMax = visRowEnd + 4;

        for (var c = 0; c < cards.length; c++) {
            var rIdx = Math.floor(c / cols);
            var img = cards[c].querySelector('.poster-img');
            if (!img) continue;
            if (rIdx >= loadRowMin && rIdx <= loadRowMax) {
                loadCardImage(img);
            } else if (rIdx < unloadRowMin || rIdx > unloadRowMax) {
                unloadCardImage(img);
            }
        }
    }

    function scheduleImageWindowUpdate(viewName) {
        if (appState.imageWindowTimer) return;
        appState.imageWindowTimer = setTimeout(function () {
            appState.imageWindowTimer = null;
            updateImageWindow(viewName || appState.activeView, false);
        }, 80);
    }

    /* ---------------- MODULE 2: ViewMemoryStore ---------------- */
    function createEmptyViewMemory() {
        return {
            itemKey: '',
            sectionId: '',
            rowIdx: -1,
            colIdx: -1,
            elId: '',
            mainScrollTop: 0,
            rowTrackX: {}
        };
    }

    function ensureViewMemory(viewName) {
        if (!appState.viewMemory[viewName]) {
            appState.viewMemory[viewName] = createEmptyViewMemory();
        }
        return appState.viewMemory[viewName];
    }

    function cloneViewMemory(mem) {
        var src = mem || createEmptyViewMemory();
        var trackCopy = {};
        if (src.rowTrackX) {
            Object.keys(src.rowTrackX).forEach(function (k) {
                trackCopy[k] = src.rowTrackX[k];
            });
        }
        return {
            itemKey: src.itemKey || '',
            sectionId: src.sectionId || '',
            rowIdx: typeof src.rowIdx === 'number' ? src.rowIdx : -1,
            colIdx: typeof src.colIdx === 'number' ? src.colIdx : -1,
            elId: src.elId || '',
            mainScrollTop: typeof src.mainScrollTop === 'number' ? src.mainScrollTop : 0,
            rowTrackX: trackCopy
        };
    }

    function snapshotViewMemory(viewName) {
        return cloneViewMemory(ensureViewMemory(viewName));
    }

    function findHomeSectionEl(sectionId) {
        if (!sectionId) return null;
        var rowsWrap = $('home-rows');
        if (!rowsWrap) return null;
        var sections = rowsWrap.querySelectorAll('.poster-row-section');
        for (var i = 0; i < sections.length; i++) {
            if (sections[i].getAttribute('data-section-id') === sectionId) return sections[i];
        }
        return null;
    }

    function hasOtherUntriedCorsCandidate(currentKey) {
        var alts = appState.detailAlternates || [];
        for (var i = 0; i < alts.length; i++) {
            var alt = alts[i];
            if (!alt || !alt.episodes || !alt.episodes.length) continue;
            var k = alt.source_id + ':' + alt.vod_id;
            if (k === currentKey || appState.failoverState.triedKeys[k]) continue;
            var sObj = getSourceById(alt.source_id);
            if (!sObj || sObj.cors_ok !== false) return true;
        }
        return false;
    }

    function captureAllHomeRowTracks(mem) {
        var rowsWrap = $('home-rows');
        if (!rowsWrap || !Nav.getRowTrackOffset) return;
        mem.rowTrackX = mem.rowTrackX || {};
        var sections = rowsWrap.querySelectorAll('.poster-row-section');
        for (var i = 0; i < sections.length; i++) {
            var sid = sections[i].getAttribute('data-section-id');
            var rowEl = sections[i].querySelector('.poster-row');
            if (sid && rowEl) {
                var tx = Nav.getRowTrackOffset(rowEl);
                if (tx > 0 || Object.prototype.hasOwnProperty.call(mem.rowTrackX, sid)) {
                    mem.rowTrackX[sid] = tx;
                }
            }
        }
    }

    function getIndexInList(list, target) {
        for (var i = 0; i < list.length; i++) {
            if (list[i] === target) return i;
        }
        return -1;
    }

    function recordFocusMemory(el) {
        if (!el) return;
        var modal = $('detail-modal');
        var player = $('player-view');
        if ((modal && modal.style.display !== 'none') || (player && player.style.display !== 'none')) return;
        if (Nav.isInTopbar && Nav.isInTopbar(el)) return;

        var viewName = appState.activeView;
        var viewEl = $('view-' + viewName);
        if (!viewEl || !viewEl.contains(el)) return;

        var mem = ensureViewMemory(viewName);
        mem.elId = el.id || '';
        mem.itemKey = el.getAttribute('data-item-key') || (el._vodItem ? buildItemKey(el._vodItem) : '');
        mem.mainScrollTop = (Nav.getScrollTop ? Nav.getScrollTop($('app-main')) : $('app-main').scrollTop) || 0;

        if (viewName === 'home') {
            var sec = el.closest ? el.closest('.poster-row-section') : null;
            if (sec) {
                mem.sectionId = sec.getAttribute('data-section-id') || '';
                var rIdx = parseInt(sec.getAttribute('data-row-index'), 10);
                mem.rowIdx = isNaN(rIdx) ? -1 : rIdx;
                var rowEl = el.closest ? el.closest('.poster-row') : null;
                if (rowEl) {
                    mem.colIdx = getIndexInList(rowEl.querySelectorAll('.poster-card'), el);
                    if (mem.sectionId && Nav.getRowTrackOffset) {
                        mem.rowTrackX[mem.sectionId] = Nav.getRowTrackOffset(rowEl);
                    }
                } else {
                    mem.colIdx = -1;
                }
            } else {
                mem.sectionId = 'hero';
                mem.rowIdx = -1;
                mem.colIdx = -1;
            }
            return;
        }

        var gridId = getGridContainerIdForView(viewName);
        var grid = gridId ? $(gridId) : null;
        if (grid && grid.contains(el)) {
            mem.sectionId = gridId;
            mem.colIdx = getIndexInList(grid.querySelectorAll('.poster-card'), el);
            mem.rowIdx = mem.colIdx >= 0 ? Math.floor(mem.colIdx / 6) : -1;
        } else {
            mem.sectionId = '';
            mem.rowIdx = -1;
            mem.colIdx = -1;
        }
    }

    function resolveMemoryElement(viewName, mem) {
        if (!mem) return null;
        var viewEl = $('view-' + viewName);
        if (!viewEl) return null;

        if (mem.elId) {
            var byId = $(mem.elId);
            if (byId && viewEl.contains(byId) && byId.style.display !== 'none' && !byId.disabled) {
                return byId;
            }
        }

        if (viewName === 'home') {
            if (mem.sectionId === 'hero') {
                return $('hero-play-btn');
            }
            var targetSec = mem.sectionId ? findHomeSectionEl(mem.sectionId) : null;
            if (targetSec) {
                var secCards = targetSec.querySelectorAll('.poster-card');
                if (mem.itemKey) {
                    for (var i = 0; i < secCards.length; i++) {
                        if (secCards[i].getAttribute('data-item-key') === mem.itemKey) return secCards[i];
                    }
                }
                if (mem.colIdx >= 0 && secCards.length > 0) {
                    return secCards[Math.min(mem.colIdx, secCards.length - 1)];
                }
            }
        }

        if (mem.itemKey) {
            var allCards = viewEl.querySelectorAll('.poster-card');
            for (var j = 0; j < allCards.length; j++) {
                if (allCards[j].getAttribute('data-item-key') === mem.itemKey) return allCards[j];
            }
        }

        var gridId = getGridContainerIdForView(viewName);
        if (gridId && mem.colIdx >= 0) {
            var grid = $(gridId);
            if (grid) {
                var gCards = grid.querySelectorAll('.poster-card');
                if (gCards.length > 0) {
                    return gCards[Math.min(mem.colIdx, gCards.length - 1)];
                }
            }
        }

        return null;
    }

    function hasOtherUntriedCorsCandidate(currentKey) {
        var alts = appState.detailAlternates || [];
        for (var i = 0; i < alts.length; i++) {
            var alt = alts[i];
            if (!alt || !alt.episodes || !alt.episodes.length) continue;
            var k = alt.source_id + ':' + alt.vod_id;
            if (k === currentKey || appState.failoverState.triedKeys[k]) continue;
            var sObj = getSourceById(alt.source_id);
            if (!sObj || sObj.cors_ok !== false) return true;
        }
        return false;
    }

    function restoreViewRowTracks(viewName, mem) {
        if (viewName !== 'home' || !mem || !mem.rowTrackX || !Nav.setRowTrackOffset) return;
        var rowsWrap = $('home-rows');
        if (!rowsWrap) return;
        var sections = rowsWrap.querySelectorAll('.poster-row-section');
        for (var i = 0; i < sections.length; i++) {
            var sid = sections[i].getAttribute('data-section-id');
            if (sid && Object.prototype.hasOwnProperty.call(mem.rowTrackX, sid)) {
                var rowEl = sections[i].querySelector('.poster-row');
                if (rowEl) {
                    Nav.setRowTrackOffset(rowEl, mem.rowTrackX[sid], true);
                }
            }
        }
    }

    function restoreViewMemory(viewName, mem, options) {
        options = options || {};
        var targetMem = mem ? cloneViewMemory(mem) : snapshotViewMemory(viewName);
        appState.viewMemory[viewName] = targetMem;

        restoreViewRowTracks(viewName, targetMem);

        var targetScroll = Math.max(0, targetMem.mainScrollTop || 0);
        if (Nav.setScrollTop) {
            Nav.setScrollTop($('app-main'), targetScroll);
        } else {
            $('app-main').scrollTop = targetScroll;
        }

        if (options.focus === false) return null;
        var el = resolveMemoryElement(viewName, targetMem);
        if (el) {
            Nav.setFocus(el, false);
            return el;
        }
        return Nav.focusFirstIn($('view-' + viewName));
    }

    function createPosterCard(item, opts) {
        opts = opts || {};
        var btn = document.createElement('button');
        btn.className = 'poster-card focusable';
        btn.setAttribute('data-item-key', buildItemKey(item));
        btn._vodItem = item;

        var imgWrap = document.createElement('div');
        imgWrap.className = 'poster-img-wrap';

        // Always render a clean centered fallback title behind <img> so cards never look blank
        var fallback = document.createElement('div');
        fallback.className = 'poster-fallback';
        fallback.textContent = item.title || '未命名';
        imgWrap.appendChild(fallback);

        if (item.pic && item.pic.indexOf('doubanio.com') === -1) {
            var img = document.createElement('img');
            img.className = 'poster-img';
            img.alt = '';
            img.decoding = 'async';
            if (img.dataset) img.dataset.src = item.pic;
            img.setAttribute('data-src', item.pic);
            img.onload = function () { img.classList.add('img-loaded'); };
            img.onerror = function () { img.style.display = 'none'; };
            imgWrap.appendChild(img);
        }

        if (item.remarks) {
            var topBadge = document.createElement('div');
            topBadge.className = 'card-badge-top';
            topBadge.textContent = item.remarks;
            imgWrap.appendChild(topBadge);
        }

        if (opts.showSource && (item.source_name || item.source_count > 1)) {
            var leftBadge = document.createElement('div');
            leftBadge.className = 'card-badge-left';
            leftBadge.textContent = (item.source_count && item.source_count > 1)
                ? ((item.source_name ? item.source_name + ' · ' : '') + '共 ' + item.source_count + ' 線')
                : item.source_name;
            imgWrap.appendChild(leftBadge);
        }

        var bottomOverlay = document.createElement('div');
        bottomOverlay.className = 'poster-overlay-bottom';
        var tagEl = document.createElement('span');
        tagEl.className = 'overlay-tag';
        tagEl.textContent = item.type_name || item.area || item.source_name || '';
        var scoreEl = document.createElement('span');
        scoreEl.className = 'overlay-score';
        scoreEl.textContent = item.score ? ('★ ' + item.score) : (item.year && item.year !== '0' ? item.year : '');
        if (tagEl.textContent || scoreEl.textContent) {
            bottomOverlay.appendChild(tagEl);
            bottomOverlay.appendChild(scoreEl);
            imgWrap.appendChild(bottomOverlay);
        }

        if (opts.progressRatio && opts.progressRatio > 0) {
            var bar = document.createElement('div');
            bar.className = 'card-progress-bar';
            var fill = document.createElement('div');
            fill.className = 'card-progress-fill';
            fill.style.width = Math.min(100, Math.round(opts.progressRatio * 100)) + '%';
            bar.appendChild(fill);
            imgWrap.appendChild(bar);
        }

        var body = document.createElement('div');
        body.className = 'card-body';

        var title = document.createElement('div');
        title.className = 'card-title';
        title.textContent = item.title || '未命名';

        var sub = document.createElement('div');
        sub.className = 'card-sub';
        sub.textContent = opts.subtitle || [item.year && item.year !== '0' ? item.year : '', item.area, item.source_name].filter(Boolean).join(' · ') || '點擊觀看';

        body.appendChild(title);
        body.appendChild(sub);
        btn.appendChild(imgWrap);
        btn.appendChild(body);

        btn.addEventListener('click', function () {
            if (opts.onClick) {
                opts.onClick(item);
            } else {
                openDetail(item);
            }
        });
        return btn;
    }

    /* ---------------- MODULE 3: KeepAliveViewRouter ---------------- */
    function cancelBrowseDebounce() {
        if (appState.browseDebounceTimer) {
            clearTimeout(appState.browseDebounceTimer);
            appState.browseDebounceTimer = null;
        }
    }

    function abortBrowseRequest() {
        if (appState.browseAbortCtrl) {
            try { appState.browseAbortCtrl.abort(); } catch (e) {}
            appState.browseAbortCtrl = null;
        }
    }

    function switchView(viewName, opts) {
        opts = opts || {};
        var prevView = appState.activeView;
        if (prevView === viewName) {
            if (viewName === 'browse' && !appState.browseInitialized && !opts.fromTopbar) {
                cancelBrowseDebounce();
                initBrowseIfNeeded();
            }
            return;
        }

        var prevMem = ensureViewMemory(prevView);
        prevMem.mainScrollTop = (Nav.getScrollTop ? Nav.getScrollTop($('app-main')) : $('app-main').scrollTop) || 0;
        if (prevView === 'home') {
            captureAllHomeRowTracks(prevMem);
        }
        suspendViewImages(prevView);

        if (prevView === 'browse') {
            cancelBrowseDebounce();
            abortBrowseRequest();
        }

        appState.activeView = viewName;
        var views = document.querySelectorAll('.view');
        for (var i = 0; i < views.length; i++) {
            views[i].classList.toggle('active', views[i].id === 'view-' + viewName);
        }
        var navBtns = document.querySelectorAll('.nav-btn');
        for (var j = 0; j < navBtns.length; j++) {
            navBtns[j].classList.toggle('active', navBtns[j].getAttribute('data-view') === viewName);
        }

        var nextMem = ensureViewMemory(viewName);
        var restoreTop = Math.max(0, nextMem.mainScrollTop || 0);
        if (Nav.setScrollTop) {
            Nav.setScrollTop($('app-main'), restoreTop);
        } else {
            $('app-main').scrollTop = restoreTop;
        }
        if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache(viewName);

        if (viewName === 'home') {
            if (!appState.homeRendered && appState.homeData) {
                renderHomeFull(true);
            }
            if (restoreTop <= 220 && $('detail-modal').style.display === 'none' && $('player-view').style.display === 'none' && !isPlayerSleeping()) {
                startHeroAutoRotate();
            } else {
                stopHeroAutoRotate();
            }
        } else {
            stopHeroAutoRotate();
        }

        if (viewName === 'browse') {
            cancelBrowseDebounce();
            if (!appState.browseInitialized) {
                if (opts.fromTopbar) {
                    appState.browseDebounceTimer = setTimeout(function () {
                        appState.browseDebounceTimer = null;
                        if (appState.activeView === 'browse' && !appState.browseInitialized) {
                            initBrowseIfNeeded();
                        }
                    }, 180);
                } else {
                    initBrowseIfNeeded();
                }
            }
        }
        if (viewName === 'search') renderSearchChips();
        if (viewName === 'history') renderHistory();
        if (viewName === 'status') renderStatus();

        updateImageWindow(viewName, false);
    }

    /* ---------------- HOME & HERO CAROUSEL ---------------- */
    function getTimeGreeting() {
        var h = new Date().getHours();
        if (h >= 5 && h < 11) return '早安！';
        if (h >= 11 && h < 18) return '午安！';
        return '晚安！';
    }

    function buildHeroSlides(home) {
        if (home && Array.isArray(home.heroes) && home.heroes.length >= 2) {
            return home.heroes.slice(0, 8);
        }
        var slides = [];
        var seen = {};
        if (home && Array.isArray(home.sections)) {
            home.sections.forEach(function (sec) {
                (sec.items || []).slice(0, 2).forEach(function (item) {
                    if (item.pic && !seen[item.title] && slides.length < 8) {
                        seen[item.title] = true;
                        slides.push(item);
                    }
                });
            });
        }
        if (!slides.length && home && home.hero) {
            slides.push(home.hero);
        }
        return slides;
    }

    function renderHeroDots() {
        var wrap = $('hero-dots');
        if (!wrap) return;
        wrap.innerHTML = '';
        appState.heroSlides.forEach(function (_, idx) {
            var dot = document.createElement('span');
            dot.className = 'hero-dot' + (idx === appState.heroIndex ? ' active' : '');
            dot.onclick = function () {
                renderHeroSlide(idx);
                startHeroAutoRotate();
            };
            wrap.appendChild(dot);
        });
    }

    function renderHeroSlide(idx) {
        var slides = appState.heroSlides;
        if (!slides.length) return;
        appState.heroIndex = ((idx % slides.length) + slides.length) % slides.length;
        var hero = slides[appState.heroIndex];

        $('hero-greeting').textContent = getTimeGreeting() + ' · ' + (hero.source_name ? ('最近更新 · ' + hero.source_name) : '精選推薦');
        $('hero-title').textContent = hero.title || '精選推薦';

        var metaEl = $('hero-meta');
        metaEl.innerHTML = '';
        var parts = [];
        if (hero.score) parts.push({ text: hero.score + '/10', isScore: true });
        if (hero.year && hero.year !== '0') parts.push({ text: hero.year });
        if (hero.type_name) parts.push({ text: hero.type_name });
        if (hero.remarks) parts.push({ text: hero.remarks });
        parts.forEach(function (p, i) {
            if (i > 0) {
                var sep = document.createElement('span');
                sep.textContent = '·';
                metaEl.appendChild(sep);
            }
            var sp = document.createElement('span');
            if (p.isScore) sp.className = 'hero-meta-score';
            sp.textContent = p.text;
            metaEl.appendChild(sp);
        });

        $('hero-blurb').textContent = hero.blurb || '點擊立即播放或查看詳情，遇到線路波動時會自動為你無縫切換。';

        var artImg = $('hero-art-img');
        if (hero.pic && hero.pic.indexOf('doubanio.com') === -1) {
            artImg.style.visibility = 'visible';
            artImg.onerror = function () { artImg.style.visibility = 'hidden'; };
            artImg.src = hero.pic;
        } else {
            artImg.style.visibility = 'hidden';
        }

        $('hero-play-btn').onclick = function () { openDetail(hero, true); };
        $('hero-detail-btn').onclick = function () { openDetail(hero, false); };
        $('hero-pause-btn').textContent = appState.heroPaused ? '▶' : '⏸';
        renderHeroDots();
    }

    function stopHeroAutoRotate() {
        if (appState.heroTimer) {
            clearInterval(appState.heroTimer);
            appState.heroTimer = null;
        }
    }

    function startHeroAutoRotate() {
        stopHeroAutoRotate();
        if (appState.heroPaused || appState.heroSlides.length <= 1) return;
        appState.heroTimer = setInterval(function () {
            if (appState.activeView !== 'home') return;
            if ($('detail-modal').style.display !== 'none') return;
            if ($('player-view').style.display !== 'none') return;
            renderHeroSlide(appState.heroIndex + 1);
        }, 7000);
    }

    /* ---------------- MODULE 4: IncrementalHomeAndFilterRenderer ---------------- */
    function computeHomeDataSig(home) {
        if (!home || !Array.isArray(home.sections)) return '';
        var parts = [];
        var slides = buildHeroSlides(home);
        parts.push('H:' + slides.map(function (h) { return (h.source_id || '') + ':' + (h.vod_id || h.title || ''); }).join(','));
        for (var i = 0; i < home.sections.length; i++) {
            var sec = home.sections[i];
            var items = Array.isArray(sec.items) ? sec.items : [];
            var headIds = items.slice(0, 3).map(function (it) { return it.vod_id || it.title || ''; }).join(',');
            parts.push((sec.id || '') + '|' + (sec.title || '') + '|' + items.length + '|' + headIds);
        }
        return parts.join(';');
    }

    function computeContinueSig(history) {
        if (!history || !history.length) return 'EMPTY';
        return history.slice(0, 10).map(function (e) {
            return (e.title || '') + '|' + (e.episodeIndex || 0) + '|' + Math.floor((e.positionSec || 0) / 5);
        }).join(';');
    }

    function buildHomeSectionEl(sec, rowIdx) {
        var sEl = document.createElement('div');
        sEl.className = 'poster-row-section';
        sEl.setAttribute('data-section-id', sec.id || ('sec-' + rowIdx));
        sEl.setAttribute('data-row-index', String(rowIdx));

        var titleEl = document.createElement('div');
        titleEl.className = 'row-title';
        titleEl.textContent = sec.title;

        var rowEl = document.createElement('div');
        rowEl.className = 'poster-row';

        var trackEl = document.createElement('div');
        trackEl.className = 'poster-row-track';

        (sec.items || []).forEach(function (item) {
            trackEl.appendChild(createPosterCard(item, { showSource: false }));
        });

        rowEl.appendChild(trackEl);
        sEl.appendChild(titleEl);
        sEl.appendChild(rowEl);
        return sEl;
    }

    function reindexHomeSections() {
        var rowsWrap = $('home-rows');
        if (!rowsWrap) return;
        var sections = rowsWrap.querySelectorAll('.poster-row-section');
        for (var i = 0; i < sections.length; i++) {
            sections[i].setAttribute('data-row-index', String(i));
        }
    }

    function updateContinueWatchingRowOnly() {
        var rowsWrap = $('home-rows');
        if (!rowsWrap) return;
        var history = Config.getHistory();
        var sig = computeContinueSig(history);
        if (sig === appState.continueRowSig) return;
        appState.continueRowSig = sig;

        var existing = $('home-row-continue');
        if (!history.length) {
            if (existing && existing.parentNode) {
                existing.parentNode.removeChild(existing);
            }
            reindexHomeSections();
            return;
        }

        var hSec = document.createElement('div');
        hSec.id = 'home-row-continue';
        hSec.className = 'poster-row-section';
        hSec.setAttribute('data-section-id', 'continue');
        hSec.setAttribute('data-row-index', '0');

        var hTitle = document.createElement('div');
        hTitle.className = 'row-title';
        hTitle.textContent = '繼續觀看';

        var hRow = document.createElement('div');
        hRow.className = 'poster-row';

        var hTrack = document.createElement('div');
        hTrack.className = 'poster-row-track';

        history.slice(0, 10).forEach(function (entry) {
            var ratio = entry.durationSec > 0 ? (entry.positionSec / entry.durationSec) : 0;
            hTrack.appendChild(createPosterCard({
                title: entry.title,
                pic: entry.pic,
                remarks: entry.episodeName || '',
                source_id: entry.sourceId,
                source_name: entry.sourceName || '',
                vod_id: entry.vodId
            }, {
                progressRatio: ratio,
                subtitle: (entry.episodeName || '第 1 集') + (entry.positionSec > 10 ? (' · 看到 ' + Player.formatTime(entry.positionSec * 1000)) : ''),
                onClick: function () {
                    openDetail({
                        title: entry.title,
                        pic: entry.pic,
                        source_id: entry.sourceId,
                        vod_id: entry.vodId,
                        source_name: entry.sourceName
                    }, true, entry.episodeIndex, entry.positionSec);
                }
            }));
        });

        hRow.appendChild(hTrack);
        hSec.appendChild(hTitle);
        hSec.appendChild(hRow);

        if (existing && existing.parentNode) {
            existing.parentNode.replaceChild(hSec, existing);
        } else if (rowsWrap.firstChild) {
            rowsWrap.insertBefore(hSec, rowsWrap.firstChild);
        } else {
            rowsWrap.appendChild(hSec);
        }
        reindexHomeSections();
    }

    function renderHomeFull(force) {
        var home = appState.homeData;
        var newSig = computeHomeDataSig(home);
        if (!force && appState.homeRendered && newSig === appState.homeDataSig) {
            updateContinueWatchingRowOnly();
            updateImageWindow('home', false);
            return;
        }

        var slides = buildHeroSlides(home);
        var slidesSig = slides.map(function (h) { return (h.source_id || '') + ':' + (h.vod_id || h.title || ''); }).join(',');
        if (slides.length > 0 && (slidesSig !== appState.heroSlidesSig || !appState.heroSlidesRendered)) {
            appState.heroSlides = slides;
            appState.heroSlidesSig = slidesSig;
            appState.heroSlidesRendered = true;
            renderHeroSlide(appState.heroIndex);
            var homeScroll = (Nav.getScrollTop ? Nav.getScrollTop($('app-main')) : $('app-main').scrollTop) || 0;
            if (appState.activeView === 'home' && homeScroll <= 220 && !isPlayerSleeping() && $('detail-modal').style.display === 'none') {
                startHeroAutoRotate();
            }
        }

        var rowsWrap = $('home-rows');
        rowsWrap.innerHTML = '';
        appState.continueRowSig = '';

        var sections = (home && Array.isArray(home.sections)) ? home.sections : [];
        var builtCount = 0;
        sections.forEach(function (sec) {
            if (!sec.items || !sec.items.length) return;
            rowsWrap.appendChild(buildHomeSectionEl(sec, builtCount++));
        });

        appState.homeRendered = true;
        appState.homeDataSig = newSig;

        updateContinueWatchingRowOnly();
        if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('home');
        if (appState.activeView === 'home' && !isPlayerSleeping()) {
            updateImageWindow('home', true);
        }
    }

    /* ---------------- BROWSE (MyRenren-style Multi-Row Filter Matrix) ---------------- */
    function findCategoryIdByKeywords(source, exactList, partialList) {
        if (!source || !Array.isArray(source.categories)) return null;
        var i, j, name;
        for (i = 0; i < exactList.length; i++) {
            for (j = 0; j < source.categories.length; j++) {
                name = source.categories[j].name || '';
                if (name === exactList[i]) return source.categories[j].id;
            }
        }
        if (partialList && partialList.length) {
            for (i = 0; i < partialList.length; i++) {
                for (j = 0; j < source.categories.length; j++) {
                    name = source.categories[j].name || '';
                    if (name.indexOf(partialList[i]) !== -1) return source.categories[j].id;
                }
            }
        }
        return null;
    }

    function hasOtherUntriedCorsCandidate(currentKey) {
        var alts = appState.detailAlternates || [];
        for (var i = 0; i < alts.length; i++) {
            var alt = alts[i];
            if (!alt || !alt.episodes || !alt.episodes.length) continue;
            var k = alt.source_id + ':' + alt.vod_id;
            if (k === currentKey || appState.failoverState.triedKeys[k]) continue;
            var sObj = getSourceById(alt.source_id);
            if (!sObj || sObj.cors_ok !== false) return true;
        }
        return false;
    }

    function collectLeafIds(source, listOfSpecs) {
        var ids = [];
        for (var i = 0; i < listOfSpecs.length; i++) {
            var spec = listOfSpecs[i];
            var found = findCategoryIdByKeywords(source, spec[0], spec[1]);
            if (found !== null && ids.indexOf(found) === -1) {
                ids.push(found);
            }
        }
        return ids;
    }

    /**
     * Resolve user filters strictly to MacCMS v10 LEAF category IDs!
     * Top-level parent IDs (电视剧 / 电影 / 动漫 / 综艺) are virtual folders
     * that return total=0 on most MacCMS resource sites.
     */
    function resolveBrowseCategoryIds(source, filter) {
        var t = filter.type;
        var r = filter.region;
        var g = filter.genre;

        // 1. TV Dramas
        if (t === 'tv' || (t === 'all' && r !== 'all')) {
            if (r === 'tw') return collectLeafIds(source, [[['台湾剧', '台灣劇', '台剧', '台劇'], ['台湾剧', '台灣劇', '台剧', '台劇']]]);
            if (r === 'kr') return collectLeafIds(source, [[['韩剧', '韓劇', '韩国剧', '韓國劇'], ['韩剧', '韓劇', '韩国剧']]]);
            if (r === 'jp') return collectLeafIds(source, [[['日剧', '日劇', '日本剧', '日本劇'], ['日剧', '日劇', '日本剧']]]);
            if (r === 'cn') return collectLeafIds(source, [[['内地剧', '內地劇', '大陆剧', '大陸劇', '国产剧', '國產劇'], ['内地剧', '大陆剧', '国产剧']]]);
            if (r === 'hk') return collectLeafIds(source, [[['香港剧', '香港劇', '港澳剧', '港澳劇', '港剧', '港劇'], ['香港剧', '港澳剧', '港剧']]]);
            if (r === 'us') return collectLeafIds(source, [[['欧美剧', '歐美劇'], ['欧美剧', '歐美劇']]]);
            if (r === 'th') return collectLeafIds(source, [[['泰剧', '泰劇', '马泰剧', '馬泰劇'], ['泰剧', '马泰']]]);
            return collectLeafIds(source, [
                [['内地剧', '內地劇', '大陆剧', '大陸劇', '国产剧', '國產劇'], []],
                [['韩剧', '韓劇', '韩国剧', '韓國劇'], []],
                [['欧美剧', '歐美劇'], []],
                [['台湾剧', '台灣劇', '台剧', '台劇'], []],
                [['日剧', '日劇', '日本剧', '日本劇'], []]
            ]).slice(0, 4);
        }

        // 2. Movies
        if (t === 'movie') {
            if (g === 'action') return collectLeafIds(source, [[['动作片', '動作片'], ['动作片', '動作片']]]);
            if (g === 'comedy') return collectLeafIds(source, [[['喜剧片', '喜劇片'], ['喜剧片', '喜劇片']]]);
            if (g === 'romance') return collectLeafIds(source, [[['爱情片', '愛情片'], ['爱情片', '愛情片']]]);
            if (g === 'scifi') return collectLeafIds(source, [[['科幻片'], ['科幻片']]]);
            if (g === 'horror') return collectLeafIds(source, [[['恐怖片', '惊悚片'], ['恐怖片', '惊悚片']]]);
            if (g === 'drama') return collectLeafIds(source, [[['剧情片', '劇情片'], ['剧情片', '劇情片']]]);
            if (g === 'war') return collectLeafIds(source, [[['战争片', '戰爭片'], ['战争片', '戰爭片']]]);
            if (g === 'crime') return collectLeafIds(source, [[['犯罪片'], ['犯罪片']]]);
            if (g === 'mystery') return collectLeafIds(source, [[['悬疑片', '懸疑片'], ['悬疑片', '懸疑片']]]);
            if (g === 'fantasy') return collectLeafIds(source, [[['奇幻片'], ['奇幻片']]]);
            return collectLeafIds(source, [
                [['动作片', '動作片'], []],
                [['剧情片', '劇情片'], []],
                [['喜剧片', '喜劇片'], []],
                [['科幻片'], []]
            ]);
        }

        // 3. Anime
        if (t === 'anime') {
            if (r === 'jp') return collectLeafIds(source, [[['日本动漫', '日本動漫', '日韩动漫'], ['日本动漫', '日韩动漫']]]);
            if (r === 'cn') return collectLeafIds(source, [[['中国动漫', '中國動漫', '国产动漫', '國產動漫'], ['中国动漫', '国产动漫']]]);
            if (r === 'us') return collectLeafIds(source, [[['欧美动漫', '歐美動漫'], ['欧美动漫']]]);
            return collectLeafIds(source, [
                [['日本动漫', '日本動漫', '日韩动漫'], []],
                [['中国动漫', '中國動漫', '国产动漫', '國產動漫'], []],
                [['欧美动漫', '歐美動漫'], []],
                [['动画片', '動畫片', '动漫电影'], []]
            ]).slice(0, 3);
        }

        // 4. Variety Shows
        if (t === 'variety') {
            if (r === 'cn') return collectLeafIds(source, [[['大陆综艺', '大陸綜藝'], ['大陆综艺']]]);
            if (r === 'kr' || r === 'jp') return collectLeafIds(source, [[['日韩综艺', '日韓綜藝'], ['日韩综艺']]]);
            if (r === 'tw' || r === 'hk') return collectLeafIds(source, [[['港台综艺', '港台綜藝'], ['港台综艺']]]);
            if (r === 'us') return collectLeafIds(source, [[['欧美综艺', '歐美綜藝'], ['欧美综艺']]]);
            return collectLeafIds(source, [
                [['大陆综艺', '大陸綜藝'], []],
                [['日韩综艺', '日韓綜藝'], []],
                [['港台综艺', '港台綜藝'], []]
            ]);
        }

        // 5. Documentary (already a leaf on MacCMS)
        if (t === 'doc') {
            return collectLeafIds(source, [[['纪录片', '紀錄片', '记录片', '記錄片'], ['纪录', '记录', '紀錄']]]);
        }

        // 6. All types + specific genre -> search movie leaf category for that genre
        if (g !== 'all') {
            var gObj = FILTER_GENRES.filter(function (x) { return x.key === g; })[0];
            if (gObj && gObj.kw) {
                var gid = findCategoryIdByKeywords(source, [], gObj.kw);
                if (gid !== null) return [gid];
            }
        }

        return [null];
    }

    function pickBestSourceForFilter(filter) {
        var current = getSourceById(filter.sourceId);
        if (current && !(current.has_ads || current.id === 'uku') && filter.type === 'all' && filter.region === 'all' && filter.genre === 'all') {
            return { source: current, catIds: [null] };
        }
        if (current && !(current.has_ads || current.id === 'uku')) {
            var curCats = resolveBrowseCategoryIds(current, filter);
            if (curCats.length > 0 && curCats[0] !== null) return { source: current, catIds: curCats };
        }
        // Prefer clean ad-free sources first!
        for (var i = 0; i < appState.sources.length; i++) {
            var cand = appState.sources[i];
            if (cand.has_ads || cand.id === 'uku') continue;
            var candCats = resolveBrowseCategoryIds(cand, filter);
            if (candCats.length > 0 && candCats[0] !== null) {
                return { source: cand, catIds: candCats };
            }
        }
        // Fallback to any source if no clean source has the category
        for (var j = 0; j < appState.sources.length; j++) {
            var fb = appState.sources[j];
            var fbCats = resolveBrowseCategoryIds(fb, filter);
            if (fbCats.length > 0 && fbCats[0] !== null) {
                return { source: fb, catIds: fbCats };
            }
        }
        return { source: current || appState.sources[0], catIds: [null] };
    }

    function matchesClientFilter(item, filter) {
        // Year filter
        if (filter.year !== 'all') {
            var yr = parseInt(item.year, 10);
            if (filter.year === 'older') {
                if (!yr || yr > 2019) return false;
            } else {
                if (String(item.year || '').indexOf(filter.year) !== 0) return false;
            }
        }
        // Region filter (when server category isn't region-specific, e.g., movie)
        if (filter.region !== 'all' && (filter.type === 'movie' || filter.type === 'doc')) {
            var rObj = FILTER_REGIONS.filter(function (x) { return x.key === filter.region; })[0];
            if (rObj && rObj.areaMatch) {
                var areaText = String(item.area || '') + ' ' + String(item.type_name || '');
                var matched = rObj.areaMatch.some(function (k) { return areaText.indexOf(k) !== -1; });
                if (!matched) return false;
            }
        }
        // Genre filter (when combined with tv/anime/etc.)
        if (filter.genre !== 'all' && filter.type !== 'movie') {
            var gObj = FILTER_GENRES.filter(function (x) { return x.key === filter.genre; })[0];
            if (gObj && gObj.kw) {
                var gText = String(item.type_name || '') + ' ' + String(item.blurb || '') + ' ' + String(item.title || '');
                var gMatched = gObj.kw.some(function (k) { return gText.indexOf(k) !== -1; });
                if (!gMatched) return false;
            }
        }
        return true;
    }

    function renderFilterRow(containerId, items, activeKey, onSelect) {
        var wrap = $(containerId);
        wrap.innerHTML = '';
        items.forEach(function (it) {
            var btn = document.createElement('button');
            btn.className = 'pill-btn focusable' + (String(it.key) === String(activeKey) ? ' active' : '');
            btn.textContent = it.label;
            btn.setAttribute('data-filter-key', it.key);
            btn.onclick = function () {
                onSelect(it.key, btn);
            };
            wrap.appendChild(btn);
        });
        if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('detail');
    }

    function getSourceScore(srcObjOrId) {
        var s = (typeof srcObjOrId === 'string') ? getSourceById(srcObjOrId) : srcObjOrId;
        if (!s) return 0;
        var base = 0;
        if (typeof s.quality_score === 'number') {
            base = s.quality_score;
        } else {
            var tier = s.quality_tier || 0;
            var qPts = tier >= 1080 ? 300 : (tier === 0 ? 150 : (tier >= 720 ? 50 : 10));
            var ovPts = s.is_overseas ? 120 : 0;
            var tsPts = s.ts_ok ? 150 : 0;
            var latPen = Math.floor((s.latency_ms || 0) / 40);
            base = qPts + ovPts + tsPts - latPen;
        }
        if (s.cors_ok === true) {
            base += 80;
        } else if (s.cors_ok === false) {
            base -= 200;
        }
        if (s.standard_port === false) {
            if (!(s.ts_ok && s.strict_ssl_ok && s.cors_ok)) {
                base -= 450;
            } else {
                base -= 25;
            }
        }
        if (s.strict_ssl_ok === false) {
            base -= 600;
        }
        if (s.has_ads || s.id === 'uku') {
            base -= 1000;
        }
        // Apply TV-side Web SpeedGuard (Beijian ISP reality: EWMA latency + ads + preflight + 30m failure cooldown!)
        var sgMap = Config.getSpeedGuardMap();
        var sg = sgMap[s.id];
        if (sg) {
            if (sg.cooldownUntil && sg.cooldownUntil > Date.now()) {
                base -= 500;
            }
            if (sg.ewmaMs > 0) {
                base -= Math.min(Math.floor(sg.ewmaMs / 25), 160);
            }
            if (sg.adHits > 0) {
                base -= Math.min(sg.adHits * 180, 540);
            }
            if (sg.preflightFails > 0) {
                base -= Math.min(sg.preflightFails * 120, 360);
            }
            if (sg.corsBlocked) {
                base -= 220;
            }
            base += Math.min((sg.successes || 0) * 15, 60);
            base -= Math.min((sg.failures || 0) * 30, 120);
        }
        return base;
    }

    function filterHealthySources(list) {
        if (!Array.isArray(list)) return [];
        var tsOkCount = 0;
        for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].ts_ok === true) tsOkCount++;
        }
        if (tsOkCount >= 3) {
            return list.filter(function (s) { return s && s.ts_ok !== false; });
        }
        return list.slice();
    }

    function sortSourcesWithSpeedGuard() {
        appState.sources.sort(function (a, b) {
            return getSourceScore(b) - getSourceScore(a);
        });
    }

    function runGentleStartupProbe() {
        if (appState.startupProbeDone || !appState.sources.length) return;
        appState.startupProbeDone = true;
        // Wait 2.5s after boot, then gently probe top 6 sources (2 at a time) for real Beijian ISP latency
        setTimeout(function () {
            var targets = appState.sources.slice(0, 6);
            var idx = 0;
            function next() {
                if (idx >= targets.length) {
                    sortSourcesWithSpeedGuard();
                    if (appState.activeView === 'status') renderSourcesGrid();
                    return;
                }
                var src = targets[idx++];
                Api.testSourceLatency(src).then(function (res) {
                    if (res.ok && res.latency_ms > 0) {
                        src.latency_ms = res.latency_ms;
                        Config.recordSourceSuccess(src.id, res.latency_ms);
                    }
                    return next();
                });
            }
            next();
            next();
        }, 2500);
    }

    function formatSourceBadge(srcObjOrId) {
        var s = (typeof srcObjOrId === 'string') ? getSourceById(srcObjOrId) : srcObjOrId;
        if (!s) return '';
        var parts = [toTrad(s.name)];
        if (s.quality_label) parts.push(s.quality_label);
        if (s.measured_mbps && s.measured_mbps > 0) parts.push(s.measured_mbps.toFixed(1) + 'M');
        if (s.has_ads || s.id === 'uku') parts.push('備援');
        else if (s.ad_clean) parts.push('無插播');
        else if (s.is_overseas) parts.push('海外');
        else if (s.cdn_country === 'CN') parts.push('內地');
        return parts.join(' · ');
    }

    function syncRowActiveClass(containerId, activeKey) {
        var wrap = $(containerId);
        if (!wrap) return;
        var btns = wrap.querySelectorAll('.pill-btn');
        var target = String(activeKey);
        for (var i = 0; i < btns.length; i++) {
            btns[i].classList.toggle('active', btns[i].getAttribute('data-filter-key') === target);
        }
    }

    function syncBrowseFilterActiveClasses() {
        var f = appState.browseFilter;
        syncRowActiveClass('filter-type', f.type);
        syncRowActiveClass('filter-region', f.region);
        syncRowActiveClass('filter-genre', f.genre);
        syncRowActiveClass('filter-year', f.year);
        syncRowActiveClass('filter-source', f.sourceId);
    }

    function renderBrowseFilters() {
        var f = appState.browseFilter;
        var srcPills = appState.sources.slice(0, 6).map(function (s) {
            return { key: s.id, label: formatSourceBadge(s) };
        });
        var srcSig = srcPills.map(function (p) { return p.key + ':' + p.label; }).join('|');

        if (!appState.browseFiltersRendered) {
            renderFilterRow('filter-type', FILTER_TYPES, f.type, function (k) {
                f.type = k;
                syncBrowseFilterActiveClasses();
                loadBrowse(true);
                focusFilterPill('filter-type', k);
            });
            renderFilterRow('filter-region', FILTER_REGIONS, f.region, function (k) {
                f.region = k;
                syncBrowseFilterActiveClasses();
                loadBrowse(true);
                focusFilterPill('filter-region', k);
            });
            renderFilterRow('filter-genre', FILTER_GENRES, f.genre, function (k) {
                f.genre = k;
                syncBrowseFilterActiveClasses();
                loadBrowse(true);
                focusFilterPill('filter-genre', k);
            });
            renderFilterRow('filter-year', FILTER_YEARS, f.year, function (k) {
                f.year = k;
                syncBrowseFilterActiveClasses();
                loadBrowse(true);
                focusFilterPill('filter-year', k);
            });
            renderFilterRow('filter-source', srcPills, f.sourceId, function (k) {
                f.sourceId = k;
                syncBrowseFilterActiveClasses();
                loadBrowse(true);
                focusFilterPill('filter-source', k);
            });
            appState.browseFiltersRendered = true;
            appState.browseSourceIdsSig = srcSig;
            if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('browse');
            return;
        }

        if (srcSig !== appState.browseSourceIdsSig) {
            renderFilterRow('filter-source', srcPills, f.sourceId, function (k) {
                f.sourceId = k;
                syncBrowseFilterActiveClasses();
                loadBrowse(true);
                focusFilterPill('filter-source', k);
            });
            appState.browseSourceIdsSig = srcSig;
            if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('browse');
        }
        syncBrowseFilterActiveClasses();
    }

    function focusFilterPill(containerId, key) {
        var btns = $(containerId).querySelectorAll('.pill-btn');
        for (var i = 0; i < btns.length; i++) {
            if (btns[i].getAttribute('data-filter-key') === String(key)) {
                Nav.setFocus(btns[i], false);
                break;
            }
        }
    }

    function initBrowseIfNeeded() {
        if (!appState.sources.length) {
            $('browse-summary').textContent = '目前沒有可用片源，請到「來源狀態」重新抓取。';
            return;
        }
        if (!appState.browseFilter.sourceId) {
            appState.browseFilter.sourceId = appState.sources[0].id;
        }
        if (!appState.browseInitialized) {
            appState.browseInitialized = true;
            renderBrowseFilters();
            loadBrowse(true);
        }
    }

    function interleaveLists(lists) {
        var out = [];
        var maxLen = 0;
        var i, j;
        for (i = 0; i < lists.length; i++) {
            if (lists[i].length > maxLen) maxLen = lists[i].length;
        }
        for (j = 0; j < maxLen; j++) {
            for (i = 0; i < lists.length; i++) {
                if (j < lists[i].length) out.push(lists[i][j]);
            }
        }
        return out;
    }

    function loadBrowse(reset) {
        if (!appState.sources.length) return;
        abortBrowseRequest();
        var ctrl = Api.createAbortController();
        appState.browseAbortCtrl = ctrl;

        var token = ++appState.browseToken;
        var f = appState.browseFilter;
        var picked = pickBestSourceForFilter(f);
        var src = picked.source;
        var catIds = (picked.catIds && picked.catIds.length) ? picked.catIds : [null];

        if (src && src.id !== f.sourceId) {
            f.sourceId = src.id;
            renderBrowseFilters();
        }

        var grid = $('browse-grid');
        if (reset) {
            appState.browsePage = 1;
            appState.browseItems = [];
            grid.innerHTML = '';
            if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('browse');
        }

        var seenIds = {};
        appState.browseItems.forEach(function (x) { seenIds[x.source_id + ':' + x.vod_id] = true; });

        var hasClientRefine = (f.year !== 'all') ||
            (f.region !== 'all' && (f.type === 'movie' || f.type === 'doc')) ||
            (f.genre !== 'all' && f.type !== 'movie');
        var maxPagesPerBatch = hasClientRefine ? 3 : 1;
        var pagesFetched = 0;
        var addedCount = 0;

        var typeLabel = (FILTER_TYPES.filter(function (x) { return x.key === f.type; })[0] || {}).label || '';
        var regionLabel = (FILTER_REGIONS.filter(function (x) { return x.key === f.region; })[0] || {}).label || '';
        var genreLabel = (FILTER_GENRES.filter(function (x) { return x.key === f.genre; })[0] || {}).label || '';
        var yearLabel = (FILTER_YEARS.filter(function (x) { return x.key === f.year; })[0] || {}).label || '';

        $('browse-summary').textContent = '正在載入「' + src.name + '」' + [typeLabel, regionLabel !== '全部' ? regionLabel : '', genreLabel !== '全部' ? genreLabel : '', yearLabel !== '全部' ? yearLabel : ''].filter(Boolean).join(' · ') + '…';

        function fetchNextBatchPage() {
            if (token !== appState.browseToken) return Promise.resolve();
            var pg = appState.browsePage;
            var jobs = catIds.map(function (cid) {
                return Api.fetchVodList(src, { pg: pg, t: cid !== null ? cid : '', signal: ctrl.signal }).catch(function (err) {
                    if (err && err.name === 'AbortError') throw err;
                    return { page: pg, pagecount: 1, items: [] };
                });
            });

            return Promise.all(jobs).then(function (responses) {
                if (token !== appState.browseToken) return;
                var maxPgCount = 1;
                var lists = responses.map(function (r) {
                    if ((r.pagecount || 1) > maxPgCount) maxPgCount = r.pagecount || 1;
                    return r.items || [];
                });
                appState.browsePageCount = maxPgCount;
                pagesFetched++;

                var combined = interleaveLists(lists);
                combined.forEach(function (item) {
                    var key = item.source_id + ':' + item.vod_id;
                    if (seenIds[key]) return;
                    if (matchesClientFilter(item, f)) {
                        seenIds[key] = true;
                        appState.browseItems.push(item);
                        grid.appendChild(createPosterCard(item, { showSource: false }));
                        addedCount++;
                    }
                });

                appState.browsePage++;
                if (pagesFetched < maxPagesPerBatch && addedCount < 12 && appState.browsePage <= appState.browsePageCount) {
                    return fetchNextBatchPage();
                }

                if (appState.browseAbortCtrl === ctrl) {
                    appState.browseAbortCtrl = null;
                }

                $('browse-summary').textContent =
                    src.name + ' · 已顯示 ' + appState.browseItems.length + ' 部' +
                    (hasClientRefine && pagesFetched > 1 ? '（已自動翻閱 ' + pagesFetched + ' 頁）' : '') +
                    ' · 第 ' + Math.min(appState.browsePage - 1, appState.browsePageCount) + '/' + appState.browsePageCount + ' 頁';
                $('browse-load-more').style.display = appState.browsePage <= appState.browsePageCount ? 'inline-flex' : 'none';

                if (appState.browseItems.length === 0) {
                    var hint = document.createElement('div');
                    hint.className = 'empty-state';
                    hint.style.gridColumn = '1 / -1';
                    hint.textContent = '這個篩選組合前幾頁暫無影片，可按「載入更多」或切換其他年份／線路。';
                    grid.appendChild(hint);
                }

                if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('browse');
                if (appState.activeView === 'browse' && !isPlayerSleeping()) {
                    updateImageWindow('browse', true);
                }
            }).catch(function (err) {
                if (appState.browseAbortCtrl === ctrl) {
                    appState.browseAbortCtrl = null;
                }
                if (token !== appState.browseToken || (err && err.name === 'AbortError')) return;
                $('browse-summary').textContent = '載入失敗：' + err.message + '，請點擊其他線路試試。';
            });
        }

        fetchNextBatchPage();
    }

    /* ---------------- SEARCH ---------------- */
    function renderSearchChips() {
        var titles = [];
        if (appState.homeData && appState.homeData.sections) {
            appState.homeData.sections.slice(0, 3).forEach(function (sec) {
                (sec.items || []).slice(0, 4).forEach(function (x) {
                    if (titles.indexOf(x.title) === -1 && titles.length < 10) titles.push(x.title);
                });
            });
        }
        var recent = Config.getRecentSearches();
        var sig = titles.join('|') + '||' + recent.join('|');
        if (sig === appState.searchChipsSig) return;
        appState.searchChipsSig = sig;

        var hotWrap = $('search-hot-chips');
        hotWrap.innerHTML = '';
        titles.forEach(function (kw) {
            var disp = toTrad(kw);
            var btn = document.createElement('button');
            btn.className = 'pill-btn focusable';
            btn.textContent = disp;
            btn.onclick = function () {
                $('search-input').value = disp;
                runSearch(disp);
            };
            hotWrap.appendChild(btn);
        });

        var recentWrap = $('search-recent-wrap');
        var recentChips = $('search-recent-chips');
        recentChips.innerHTML = '';
        if (recent.length > 0) {
            recentWrap.style.display = 'block';
            recent.forEach(function (kw) {
                var dispR = toTrad(kw);
                var btn = document.createElement('button');
                btn.className = 'pill-btn focusable';
                btn.textContent = dispR;
                btn.onclick = function () {
                    $('search-input').value = dispR;
                    runSearch(dispR);
                };
                recentChips.appendChild(btn);
            });
        } else {
            recentWrap.style.display = 'none';
        }
        if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('search');
    }

    function runSearch(keyword) {
        var kw = (keyword || '').trim();
        if (!kw) {
            showToast('請先輸入片名關鍵字');
            return;
        }
        if (!appState.sources.length) {
            showToast('目前沒有可用片源');
            return;
        }
        Config.addRecentSearch(toTrad(kw));
        renderSearchChips();

        var grid = $('search-results');
        grid.innerHTML = '';
        var dispKw = toTrad(kw);
        $('search-status').textContent = '正在多源搜尋「' + dispKw + '」…';

        function renderAggregatedCards(rawList) {
            var cards = (Aggregator && typeof Aggregator.aggregateVodItems === 'function')
                ? Aggregator.aggregateVodItems(rawList, getSourceScore, ZhConv, kw)
                : rawList;
            grid.innerHTML = '';
            cards.slice(0, 36).forEach(function (card) {
                grid.appendChild(createPosterCard(card, { showSource: true }));
            });
            if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('search');
            if (appState.activeView === 'search' && !isPlayerSleeping()) {
                updateImageWindow('search', true);
            }
            return cards;
        }

        Api.searchAllSources(appState.sources, kw, 10, function (partial, done, total) {
            var cards = renderAggregatedCards(partial);
            $('search-status').textContent = '已搜尋 ' + done + '/' + total + ' 條線路，合併為 ' + cards.length + ' 部作品（共 ' + partial.length + ' 條片源）…';
        }).then(function (all) {
            if (!all.length) {
                $('search-status').textContent = '找不到「' + dispKw + '」相關影片，建議縮短關鍵字再試一次。';
            } else {
                var finalCards = renderAggregatedCards(all);
                $('search-status').textContent = '搜尋完成：共 ' + finalCards.length + ' 部作品（已自動從 ' + all.length + ' 條線路單卡聚合，點擊即可切換線路）';
            }
        });
    }

    /* ---------------- HISTORY ---------------- */
    function renderHistory() {
        var list = Config.getHistory();
        var sig = list.length ? list.map(function (e) {
            return (e.title || '') + '|' + (e.sourceId || '') + '|' + (e.episodeIndex || 0) + '|' + Math.floor((e.positionSec || 0) / 5);
        }).join(';') : 'EMPTY';
        var grid = $('history-grid');
        if (sig === appState.historySig && grid.querySelectorAll('.poster-card').length === list.length) {
            return;
        }
        appState.historySig = sig;
        grid.innerHTML = '';
        $('history-empty').style.display = list.length ? 'none' : 'block';
        list.forEach(function (entry) {
            var ratio = entry.durationSec > 0 ? (entry.positionSec / entry.durationSec) : 0;
            grid.appendChild(createPosterCard({
                title: entry.title,
                pic: entry.pic,
                remarks: entry.episodeName || '',
                source_id: entry.sourceId,
                source_name: entry.sourceName || '',
                vod_id: entry.vodId
            }, {
                showSource: true,
                progressRatio: ratio,
                subtitle: (entry.episodeName || '第 1 集') + (entry.positionSec > 10 ? (' · ' + Player.formatTime(entry.positionSec * 1000)) : ''),
                onClick: function () {
                    openDetail({
                        title: entry.title,
                        pic: entry.pic,
                        source_id: entry.sourceId,
                        vod_id: entry.vodId,
                        source_name: entry.sourceName
                    }, true, entry.episodeIndex, entry.positionSec);
                }
            }));
        });
        if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('history');
        if (appState.activeView === 'history' && !isPlayerSleeping()) {
            updateImageWindow('history', true);
        }
    }

    /* ---------------- STATUS / SETTINGS ---------------- */
    function renderStatus(force) {
        $('feed-url-input').value = Config.getSourcesUrl();
        var upd = (appState.sourcesMeta && appState.sourcesMeta.updated_at_tw) || '—';
        var total = (appState.sourcesMeta && appState.sourcesMeta.total_checked) || appState.sources.length;
        $('status-updated-at').textContent = '最後測速：' + upd + '（' + appState.sources.length + '/' + total + ' 可用）';
        renderSourcesGrid(force);
    }

    function computeSourcesSig() {
        var sgMap = Config.getSpeedGuardMap();
        return appState.sources.map(function (src) {
            var sg = sgMap[src.id];
            return src.id + '|' + src.latency_ms + '|' + Config.getCooldownRemainMin(src.id) + '|' +
                (sg ? ((sg.ewmaMs || 0) + '/' + (sg.successes || 0) + '/' + (sg.failures || 0)) : '');
        }).join(';');
    }

    function renderSourcesGrid(force) {
        var grid = $('sources-list');
        var sig = computeSourcesSig();
        if (!force && sig === appState.sourcesSig && grid.children && grid.children.length === appState.sources.length) {
            return;
        }
        appState.sourcesSig = sig;
        grid.innerHTML = '';
        appState.sources.forEach(function (src) {
            var card = document.createElement('div');
            card.className = 'source-card';
            var top = document.createElement('div');
            top.className = 'source-card-top';
            var name = document.createElement('div');
            name.className = 'source-name';
            name.textContent = src.name;
            var lat = document.createElement('div');
            var ms = src.latency_ms;
            var cdMin = Config.getCooldownRemainMin(src.id);
            lat.className = 'latency-pill' + ((ms < 0 || cdMin > 0) ? ' bad' : (ms > 1000 ? ' warn' : ''));
            var qTag = src.quality_label ? (' · ' + src.quality_label) : '';
            var mbpsTag = (src.measured_mbps && src.measured_mbps > 0) ? (' · ' + src.measured_mbps.toFixed(2) + 'Mbps') : '';
            var regTag = src.is_overseas ? (' · 海外(' + (src.cdn_country || '外網') + ')') : (src.cdn_country === 'CN' ? ' · 內地' : '');
            var adTag = (src.has_ads || src.id === 'uku') ? ' · 含廣告備援' : (src.ad_clean ? ' · 無插播✓' : (src.ad_splices ? (' · 插播×' + src.ad_splices) : ''));
            var tsTag = src.ts_ok ? ' · 切片✓' : '';
            if (cdMin > 0) {
                lat.textContent = '冷卻中 ' + cdMin + '分' + qTag;
            } else {
                lat.textContent = ms < 0 ? '連線失敗' : (ms + 'ms' + qTag + mbpsTag + regTag + adTag + tsTag);
            }
            top.appendChild(name);
            top.appendChild(lat);
            var sgEntry = Config.getSpeedGuardMap()[src.id];
            var sgMeta = sgEntry
                ? ('　|　本機均速 ' + (sgEntry.ewmaMs || '—') + 'ms · 成功 ' + (sgEntry.successes || 0) + ' / 失敗 ' + (sgEntry.failures || 0) +
                    (sgEntry.adHits > 0 ? (' · 擋廣告 ' + sgEntry.adHits) : '') +
                    (sgEntry.preflightFails > 0 ? (' · 預檢敗 ' + sgEntry.preflightFails) : '') +
                    (sgEntry.corsBlocked ? ' · CORS阻擋' : ''))
                : '';
            var meta = document.createElement('div');
            meta.className = 'source-meta';
            meta.textContent = src.api + sgMeta;
            card.appendChild(top);
            card.appendChild(meta);
            grid.appendChild(card);
        });
        if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('status');
    }

    function retestSourcesLocally() {
        if (!appState.sources.length) return;
        $('status-message').textContent = '正在從這台電視即時測速所有線路…';
        var jobs = appState.sources.map(function (src) {
            return Api.testSourceLatency(src).then(function (res) {
                src.latency_ms = res.ok ? res.latency_ms : -1;
            });
        });
        Promise.all(jobs).then(function () {
            appState.sources.sort(function (a, b) {
                var la = a.latency_ms < 0 ? 99999 : a.latency_ms;
                var lb = b.latency_ms < 0 ? 99999 : b.latency_ms;
                return la - lb;
            });
            renderSourcesGrid();
            $('status-message').textContent = '本機測速完成，已依電視實際連線速度重新排序。';
        });
    }

    /* ---------------- DETAIL OVERLAY ---------------- */
    function renderDetailUI(detail, autoPlay, preferredEpIndex, preferredPosSec) {
        appState.detailItem = detail;
        appState.detailEpisodes = detail.episodes || [];

        $('detail-title').textContent = detail.title || '未命名';
        var dPoster = $('detail-poster');
        if (detail.pic && detail.pic.indexOf('doubanio.com') === -1) {
            dPoster.style.visibility = 'visible';
            dPoster.onerror = function () { dPoster.style.visibility = 'hidden'; };
            dPoster.src = detail.pic;
        } else {
            dPoster.style.visibility = 'hidden';
        }
        $('detail-blurb').textContent = detail.blurb || '暫無簡介。';

        var badges = $('detail-badges');
        badges.innerHTML = '';
        [detail.source_name, detail.score ? ('評分 ' + detail.score) : '', detail.year, detail.area, detail.type_name, detail.remarks].filter(Boolean).forEach(function (txt) {
            var b = document.createElement('span');
            b.className = 'detail-badge';
            b.textContent = txt;
            badges.appendChild(b);
        });

        $('detail-credits').textContent = [
            detail.director ? ('導演：' + detail.director) : '',
            detail.actor ? ('主演：' + detail.actor) : ''
        ].filter(Boolean).join('　|　');

        var hist = Config.findHistoryForTitle(detail.title, detail.source_id);
        var playEp = (preferredEpIndex !== undefined && preferredEpIndex !== null)
            ? preferredEpIndex
            : (hist ? hist.episodeIndex : 0);
        if (playEp < 0 || playEp >= appState.detailEpisodes.length) playEp = 0;
        appState.detailPreferredEp = playEp;
        var playPos = (preferredPosSec !== undefined && preferredPosSec !== null)
            ? preferredPosSec
            : (hist && hist.episodeIndex === playEp ? hist.positionSec : 0);

        $('detail-play-btn').textContent = (playPos > 10 && appState.detailEpisodes[playEp])
            ? ('▶ 繼續播放（' + appState.detailEpisodes[playEp].name + ' ' + Player.formatTime(playPos * 1000) + '）')
            : '▶ 立即播放';
        $('detail-play-btn').onclick = function () {
            if (!appState.detailEpisodes.length) {
                showToast('此線路目前無可播放的 m3u8 集數，請切換其他片源');
                return;
            }
            startPlayback(playEp, playPos);
        };

        renderDetailEpisodes(playEp);
        renderDetailSourceSwitcher();
        if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('detail');

        if (autoPlay && appState.detailEpisodes.length > 0) {
            startPlayback(playEp, playPos);
        }
    }

    function updateDetailPlayStateInPlace(activeEpIdx) {
        var detail = appState.detailItem;
        if (!detail) return;
        var hist = Config.findHistoryForTitle(detail.title, detail.source_id);
        var playEp = (typeof activeEpIdx === 'number' && activeEpIdx >= 0 && activeEpIdx < appState.detailEpisodes.length)
            ? activeEpIdx
            : (hist ? hist.episodeIndex : 0);
        if (playEp < 0 || playEp >= appState.detailEpisodes.length) playEp = 0;
        var playPos = (hist && hist.episodeIndex === playEp) ? hist.positionSec : 0;

        $('detail-play-btn').textContent = (playPos > 10 && appState.detailEpisodes[playEp])
            ? ('▶ 繼續播放（' + appState.detailEpisodes[playEp].name + ' ' + Player.formatTime(playPos * 1000) + '）')
            : '▶ 立即播放';
        $('detail-play-btn').onclick = function () {
            if (!appState.detailEpisodes.length) {
                showToast('此線路目前無可播放的 m3u8 集數，請切換其他片源');
                return;
            }
            startPlayback(playEp, playPos);
        };

        var epBtns = $('detail-episodes').querySelectorAll('.ep-btn');
        for (var i = 0; i < epBtns.length; i++) {
            epBtns[i].classList.toggle('active', i === playEp);
        }
    }

    function renderDetailEpisodes(activeIdx) {
        var wrap = $('detail-episodes');
        wrap.innerHTML = '';
        $('detail-ep-label').textContent = '選集（共 ' + appState.detailEpisodes.length + ' 集）';
        var hist = appState.detailItem ? Config.findHistoryForTitle(appState.detailItem.title, appState.detailItem.source_id) : null;
        appState.detailEpisodes.forEach(function (ep, idx) {
            var btn = document.createElement('button');
            btn.className = 'ep-btn focusable' + (idx === activeIdx ? ' active' : '');
            btn.textContent = ep.name;
            btn.onclick = function () {
                var resumePos = (hist && hist.episodeIndex === idx && hist.positionSec > 10) ? hist.positionSec : 0;
                startPlayback(idx, resumePos);
            };
            wrap.appendChild(btn);
        });
        if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('detail');
    }

    function renderDetailSourceSwitcher() {
        var wrap = $('detail-sources');
        wrap.innerHTML = '';
        if (!appState.detailAlternates.length) {
            var p = document.createElement('span');
            p.className = 'muted-text';
            p.textContent = '背景搜尋備援線路中…';
            wrap.appendChild(p);
            return;
        }
        appState.detailAlternates.forEach(function (alt) {
            var btn = document.createElement('button');
            var active = appState.detailItem && alt.source_id === appState.detailItem.source_id && alt.vod_id === appState.detailItem.vod_id;
            btn.className = 'pill-btn focusable' + (active ? ' active' : '');
            btn.textContent = formatSourceBadge(alt.source_id) + ' · ' + alt.episodes.length + '集';
            btn.onclick = function () {
                renderDetailUI(alt, false);
                showToast('已切換至：' + formatSourceBadge(alt.source_id));
            };
            wrap.appendChild(btn);
        });
        if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('detail');
    }

    function searchAlternatesFor(item, maxSources) {
        var targetAggKey = (Aggregator && typeof Aggregator.buildAggregationKey === 'function')
            ? Aggregator.buildAggregationKey(item, ZhConv)
            : '';
        var targetCanon = (ZhConv && typeof ZhConv.canonicalTitleKey === 'function')
            ? ZhConv.canonicalTitleKey(item.title || '')
            : (item.title || '').toLowerCase().trim();

        return Api.searchAllSources(appState.sources, item.title, maxSources || 6).then(function (matches) {
            var filtered = matches.filter(function (m) {
                if (targetAggKey && Aggregator) {
                    var mKey = Aggregator.buildAggregationKey(m, ZhConv);
                    if (mKey === targetAggKey) return true;
                    // Never cross-merge different seasons or movie vs series!
                    var tParts = targetAggKey.split('::');
                    var mParts = mKey.split('::');
                    if (tParts[1] !== mParts[1] || tParts[2] !== mParts[2]) return false;
                }
                var mc = (ZhConv && typeof ZhConv.canonicalTitleKey === 'function')
                    ? ZhConv.canonicalTitleKey(m.title || '')
                    : (m.title || '').toLowerCase().trim();
                return mc === targetCanon || mc.indexOf(targetCanon) !== -1 || targetCanon.indexOf(mc) !== -1;
            });
            filtered.sort(function (a, b) {
                var aExact = (targetAggKey && Aggregator && Aggregator.buildAggregationKey(a, ZhConv) === targetAggKey) ? 0 : 1;
                var bExact = (targetAggKey && Aggregator && Aggregator.buildAggregationKey(b, ZhConv) === targetAggKey) ? 0 : 1;
                if (aExact !== bExact) return aExact - bExact;
                // Strictly Quality-First + 0-Ad + Overseas-CDN-First!
                return getSourceScore(b.source_id) - getSourceScore(a.source_id);
            });
            // Merge without losing current item, keeping 1 best entry per source_id (no duplicate station pills!)
            var seenSource = {};
            var merged = [];
            (filtered || []).concat(appState.detailAlternates || []).sort(function (a, b) {
                var sd = getSourceScore(b.source_id) - getSourceScore(a.source_id);
                if (sd !== 0) return sd;
                return ((b.episodes && b.episodes.length) || 0) - ((a.episodes && a.episodes.length) || 0);
            }).forEach(function (alt) {
                var sKey = alt.source_id || (alt.source_id + ':' + alt.vod_id);
                if (!seenSource[sKey]) {
                    seenSource[sKey] = true;
                    merged.push(alt);
                }
            });
            appState.detailAlternates = merged;
            renderDetailSourceSwitcher();
            if ($('detail-modal').style.display !== 'none' && $('player-view').style.display === 'none') {
                runDetailRacePreflight(appState.detailPreferredEp || 0);
            }
            return merged;
        });
    }

    function updateDetailBadgesInPlace(detail) {
        var badges = $('detail-badges');
        if (!badges || !detail) return;
        badges.innerHTML = '';
        [detail.source_name, detail.score ? ('評分 ' + detail.score) : '', detail.year, detail.area, detail.type_name, detail.remarks].filter(Boolean).forEach(function (txt) {
            var b = document.createElement('span');
            b.className = 'detail-badge';
            b.textContent = txt;
            badges.appendChild(b);
        });
    }

    function runDetailRacePreflight(playEp) {
        if (typeof Api.racePreflightCandidates !== 'function') return;
        if (!$('detail-modal') || $('detail-modal').style.display === 'none') return;
        if ($('player-view') && $('player-view').style.display !== 'none') return;

        var candidates = (appState.detailAlternates && appState.detailAlternates.length > 0)
            ? appState.detailAlternates.slice()
            : (appState.detailItem ? [appState.detailItem] : []);
        if (!candidates.length) return;

        cancelDetailRace();
        var epIdx = (typeof playEp === 'number' && playEp >= 0) ? playEp : 0;
        var targetItemKey = appState.detailItemKey;
        var ctrl = Api.createAbortController();
        appState.raceAbortCtrl = ctrl;

        Api.racePreflightCandidates(candidates, epIdx, {
            maxParallel: 3,
            timeoutMs: 2200,
            signal: ctrl.signal
        }).then(function (res) {
            if (appState.raceAbortCtrl === ctrl) {
                appState.raceAbortCtrl = null;
            }
            if (!res) return;
            var changedScore = false;
            var list = res.results || [];
            for (var i = 0; i < list.length; i++) {
                var entry = list[i];
                if (!entry || !entry.probe || entry.probe.aborted) continue;
                appState.raceCache[entry.url] = { ts: Date.now(), probe: entry.probe };
                var srcId = entry.candidate && entry.candidate.source_id;
                if (!srcId) continue;
                if (!entry.probe.ok) {
                    var failReason = entry.probe.definiteDead ? 'dead' : (entry.probe.timedOut ? 'timeout' : 'cors');
                    if (typeof Config.recordSourcePreflightFail === 'function') {
                        Config.recordSourcePreflightFail(srcId, failReason);
                        changedScore = true;
                    }
                } else if (entry.probe.adSplices > 0) {
                    if (typeof Config.recordSourceAds === 'function') {
                        Config.recordSourceAds(srcId, entry.probe.removedSec || 0);
                        changedScore = true;
                    }
                }
            }
            if (changedScore) sortSourcesWithSpeedGuard();

            if (res.aborted) return;
            if (!$('detail-modal') || $('detail-modal').style.display === 'none') return;
            if ($('player-view') && $('player-view').style.display !== 'none') return;
            if (appState.detailItemKey !== targetItemKey) return;

            var winner = res.winner && res.winner.candidate;
            if (winner && appState.detailAlternates.length > 1) {
                var curFirst = appState.detailAlternates[0];
                if (!curFirst || winner.source_id !== curFirst.source_id || winner.vod_id !== curFirst.vod_id) {
                    var reordered = [winner];
                    for (var j = 0; j < appState.detailAlternates.length; j++) {
                        var alt = appState.detailAlternates[j];
                        if (alt && (alt.source_id !== winner.source_id || alt.vod_id !== winner.vod_id)) {
                            reordered.push(alt);
                        }
                    }
                    appState.detailAlternates = reordered;
                    appState.detailItem = winner;
                    appState.detailEpisodes = winner.episodes || [];
                    updateDetailBadgesInPlace(winner);
                    updateDetailPlayStateInPlace(Math.min(epIdx, Math.max(0, appState.detailEpisodes.length - 1)));
                    renderDetailSourceSwitcher();
                }
            }
        }).catch(function () {
            if (appState.raceAbortCtrl === ctrl) {
                appState.raceAbortCtrl = null;
            }
        });
    }

    function openDetail(item, autoPlay, preferredEpIndex, preferredPosSec) {
        if (!item) return;
        cancelPosterPrewarm();
        clearTimeout(appState.detailSearchTimer);
        if (Nav.flushPendingFrame) Nav.flushPendingFrame();

        var curView = appState.activeView;
        if (curView === 'home') {
            captureAllHomeRowTracks(ensureViewMemory('home'));
        }
        var memSnap = snapshotViewMemory(curView);
        var targetSec = (curView === 'home' && memSnap.sectionId && memSnap.sectionId !== 'hero')
            ? findHomeSectionEl(memSnap.sectionId)
            : null;
        appState.detailReturnCtx = {
            view: curView,
            mem: memSnap,
            hadContinueRow: !!$('home-row-continue'),
            targetSectionOldTop: targetSec ? (targetSec.offsetTop || 0) : 0,
            playedVideo: false
        };
        appState.detailItemKey = buildItemKey(item);
        stopHeroAutoRotate();

        appState.detailAlternates = (Array.isArray(item.groupedSources) && item.groupedSources.length > 0)
            ? item.groupedSources.slice()
            : [];
        $('detail-modal').style.display = 'block';
        $('detail-modal').scrollTop = 0;
        ensureTradVodItem(item);
        $('detail-title').textContent = item.title || '載入中…';
        var dPoster = $('detail-poster');
        if (item.pic && item.pic.indexOf('doubanio.com') === -1) {
            dPoster.style.visibility = 'visible';
            dPoster.src = item.pic;
        } else {
            dPoster.style.visibility = 'hidden';
        }
        $('detail-blurb').textContent = item.blurb || '載入影片資訊中…';
        $('detail-badges').innerHTML = '';
        $('detail-credits').textContent = '';
        $('detail-sources').innerHTML = '<span class="muted-text">即將載入備援線路…</span>';
        $('detail-episodes').innerHTML = '';
        if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('detail');
        Nav.setFocus($('detail-play-btn'), false);

        if (item.episodes && item.episodes.length > 0) {
            renderDetailUI(item, autoPlay, preferredEpIndex, preferredPosSec);
            if (appState.detailAlternates.length <= 1) {
                appState.detailSearchTimer = setTimeout(function () { searchAlternatesFor(item); }, 350);
            } else if (!autoPlay) {
                runDetailRacePreflight(appState.detailPreferredEp || 0);
            }
            return;
        }

        if (item.source_id && item.vod_id) {
            var prewarmKey = item.source_id + ':' + item.vod_id;
            var cachedDetail = prewarmState.cache[prewarmKey];
            if (cachedDetail && cachedDetail.episodes && cachedDetail.episodes.length > 0) {
                renderDetailUI(cachedDetail, autoPlay, preferredEpIndex, preferredPosSec);
                if (appState.detailAlternates.length <= 1) {
                    appState.detailSearchTimer = setTimeout(function () { searchAlternatesFor(cachedDetail); }, 350);
                } else if (!autoPlay) {
                    runDetailRacePreflight(appState.detailPreferredEp || 0);
                }
                return;
            }
            var src = getSourceById(item.source_id);
            if (src) {
                Api.fetchVodDetail(src, item.vod_id).then(function (detail) {
                    putPrewarmCache(prewarmKey, detail);
                    renderDetailUI(detail, autoPlay, preferredEpIndex, preferredPosSec);
                    // Defer background multi-source search so opening detail is instantaneous!
                    if (appState.detailAlternates.length <= 1) {
                        appState.detailSearchTimer = setTimeout(function () { searchAlternatesFor(detail); }, 350);
                    } else if (!autoPlay) {
                        runDetailRacePreflight(appState.detailPreferredEp || 0);
                    }
                }).catch(function () {
                    searchAlternatesFor(item).then(function (alts) {
                        if (alts.length > 0) {
                            renderDetailUI(alts[0], autoPlay, preferredEpIndex, preferredPosSec);
                        } else {
                            $('detail-blurb').textContent = '目前找不到可播放的線路，請稍後再試或改用搜尋功能。';
                        }
                    });
                });
                return;
            }
        }

        searchAlternatesFor(item).then(function (alts) {
            if (alts.length > 0) {
                renderDetailUI(alts[0], autoPlay, preferredEpIndex, preferredPosSec);
            } else {
                $('detail-blurb').textContent = '目前公開片源尚未收錄「' + item.title + '」，可以回搜尋頁試試簡體關鍵字。';
                showToast('尚未找到此片的可用線路');
            }
        });
    }

    function closeDetail() {
        clearTimeout(appState.detailSearchTimer);
        cancelDetailRace();
        $('detail-modal').style.display = 'none';
        if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('detail');

        var ctx = appState.detailReturnCtx;
        appState.detailReturnCtx = null;
        var targetView = (ctx && ctx.view) || appState.activeView;
        var mem = (ctx && ctx.mem) ? ctx.mem : snapshotViewMemory(targetView);

        if (!ctx || !ctx.playedVideo) {
            restoreViewMemory(targetView, mem);
            updateImageWindow(targetView, true);
        } else if (targetView === 'home') {
            updateContinueWatchingRowOnly();
            if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('home');
            if (mem.sectionId && mem.sectionId !== 'continue' && mem.sectionId !== 'hero') {
                var newTargetSec = findHomeSectionEl(mem.sectionId);
                if (newTargetSec) {
                    var newTop = newTargetSec.offsetTop || 0;
                    var deltaH = newTop - (ctx.targetSectionOldTop || 0);
                    if (deltaH !== 0) {
                        mem.mainScrollTop = Math.max(0, (mem.mainScrollTop || 0) + deltaH);
                    }
                }
            } else if (mem.sectionId === 'continue') {
                mem.rowTrackX = mem.rowTrackX || {};
                mem.rowTrackX['continue'] = 0;
                mem.colIdx = 0;
            }
            restoreViewMemory('home', mem);
            updateImageWindow('home', true);
        } else if (targetView === 'history') {
            renderHistory();
            if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('history');
            restoreViewMemory('history', mem);
            updateImageWindow('history', true);
        } else {
            restoreViewMemory(targetView, mem);
            updateImageWindow(targetView, true);
        }

        if (targetView === 'home' && !isPlayerSleeping()) {
            var curTop = (Nav.getScrollTop ? Nav.getScrollTop($('app-main')) : $('app-main').scrollTop) || 0;
            if (curTop <= 220) startHeroAutoRotate();
        }
    }

    /* ---------------- PLAYER (Infuse Cinema Experience) ---------------- */
    function formatClockAndFinish(curMs, durMs) {
        var now = new Date();
        var hh = (now.getHours() < 10 ? '0' : '') + now.getHours();
        var mm = (now.getMinutes() < 10 ? '0' : '') + now.getMinutes();
        var base = hh + ':' + mm;
        if (durMs > 0 && durMs > curMs + 30000) {
            var end = new Date(now.getTime() + (durMs - curMs));
            var ehh = (end.getHours() < 10 ? '0' : '') + end.getHours();
            var emm = (end.getMinutes() < 10 ? '0' : '') + end.getMinutes();
            return base + ' · 預計 ' + ehh + ':' + emm + ' 播完';
        }
        return base;
    }

    function updateProgressBarUI(curMs, durMs, bufMs) {
        $('osd-time-cur').textContent = Player.formatTime(curMs);
        if (durMs > 0) {
            var remainMs = Math.max(0, durMs - curMs);
            $('osd-time-total').textContent = '-' + Player.formatTime(remainMs);
        } else {
            $('osd-time-total').textContent = '--:--';
        }
        var pct = durMs > 0 ? Math.min(100, Math.max(0, (curMs / durMs) * 100)) : 0;
        $('osd-progress-fill').style.width = pct + '%';
        var thumb = $('osd-progress-thumb');
        if (thumb) thumb.style.left = pct + '%';

        var liveBufMs = (typeof bufMs === 'number') ? bufMs : (Player.getState().bufferedMs || 0);
        var bufFill = $('osd-buffer-fill');
        if (bufFill) {
            var bufPct = (durMs > 0 && liveBufMs > 0)
                ? Math.min(100, Math.max(pct, (liveBufMs / durMs) * 100))
                : 0;
            bufFill.style.width = bufPct + '%';
        }
        var cacheBadge = $('osd-cache-badge');
        if (cacheBadge) {
            var aheadSec = Math.floor((liveBufMs - curMs) / 1000);
            if (aheadSec >= 4) {
                cacheBadge.textContent = '預讀 +' + aheadSec + '秒';
                cacheBadge.style.display = 'inline-block';
            } else if (Player.getState().mode === 'avplay') {
                cacheBadge.style.display = 'none';
            }
        }
        var clockEl = $('osd-clock-meta');
        if (clockEl) {
            clockEl.textContent = formatClockAndFinish(curMs, durMs);
        }
    }

    function clearMidStreamBufferUI() {
        if (appState.rebufferUiTimer) {
            clearTimeout(appState.rebufferUiTimer);
            appState.rebufferUiTimer = null;
        }
        var mini = $('osd-mini-buffer');
        if (mini) mini.style.display = 'none';
    }

    function showSmartBufferingStart() {
        if (!appState.playbackSuccessRecorded) {
            $('player-spinner').style.display = 'flex';
            $('player-spinner-text').textContent = '正在載入影片…';
            return;
        }
        // Infuse Silent Micro-Seek Guard: NEVER flash a center spinner during skips/playback!
        $('player-spinner').style.display = 'none';
        if (appState.rebufferUiTimer) return;
        appState.rebufferUiTimer = setTimeout(function () {
            appState.rebufferUiTimer = null;
            if ($('player-view').style.display === 'none' || $('player-error').style.display !== 'none') return;
            var mini = $('osd-mini-buffer');
            if (mini) mini.style.display = 'inline-flex';
        }, 650);
    }

    function flashCenterHud(topText, subText, autoHideMs) {
        $('scrub-hud-delta').textContent = topText;
        $('scrub-hud-time').textContent = subText || '';
        $('player-scrub-hud').style.display = 'inline-flex';
        clearTimeout(appState.scrubHudTimer);
        if (autoHideMs !== 0) {
            appState.scrubHudTimer = setTimeout(function () {
                $('player-scrub-hud').style.display = 'none';
            }, autoHideMs || 950);
        }
    }

    function hideOsdNow() {
        clearTimeout(appState.osdTimer);
        appState.osdVisible = false;
        var osd = $('player-osd');
        if (osd) {
            osd.classList.add('hidden');
            osd.classList.remove('minimal-timeline');
            osd.classList.remove('is-scrubbing');
        }
        if (appState.playerToolbarMode) {
            appState.playerToolbarMode = false;
            var controls = $('osd-controls');
            if (controls) controls.classList.remove('toolbar-active');
            Nav.clearFocusVisual();
        }
    }

    function setToolbarMode(enabled) {
        appState.playerToolbarMode = !!enabled;
        var controls = $('osd-controls');
        if (controls) controls.classList.toggle('toolbar-active', appState.playerToolbarMode);
        if (appState.playerToolbarMode) {
            showOsd(true, false, 5500);
            Nav.setFocus($('ctrl-toggle'), false);
        } else {
            Nav.clearFocusVisual();
        }
    }

    function showOsd(autoHide, minimalTimelineOnly, customHideMs) {
        appState.osdVisible = true;
        var osd = $('player-osd');
        osd.classList.remove('hidden');
        osd.classList.toggle('minimal-timeline', !!minimalTimelineOnly && !appState.playerToolbarMode);
        var st = Player.getState();
        var clockEl = $('osd-clock-meta');
        if (clockEl) clockEl.textContent = formatClockAndFinish(st.currentMs, st.durationMs);

        clearTimeout(appState.osdTimer);
        if (autoHide !== false) {
            var waitMs = customHideMs || (minimalTimelineOnly ? 1350 : 3800);
            appState.osdTimer = setTimeout(function () {
                if (Player.getState().isPlaying && $('player-error').style.display === 'none' && !Player.getState().scrubbing) {
                    hideOsdNow();
                }
            }, waitMs);
        }
    }

    function formatDeltaSec(sec) {
        var abs = Math.abs(sec);
        var sign = sec >= 0 ? '+' : '-';
        if (abs < 60) {
            return sign + abs + '秒';
        }
        return sign + Player.formatTime(abs * 1000);
    }

    function handleDirectPlayPause() {
        if (Player.commitScrubNow()) {
            return;
        }
        var nowPlaying = Player.togglePlayPause();
        var st = Player.getState();
        flashCenterHud(nowPlaying ? '▶ 播放' : '⏸ 暫停', Player.formatTime(st.currentMs), nowPlaying ? 750 : 1200);
        if (!nowPlaying) {
            showOsd(false, false);
        } else {
            showOsd(true, false, 2200);
        }
    }

    function scheduleDeferredProgressSave(posSec, durSec) {
        if (appState.deferredSaveTimer) {
            clearTimeout(appState.deferredSaveTimer);
        }
        appState.deferredSaveTimer = setTimeout(function () {
            appState.deferredSaveTimer = null;
            persistCurrentPlaybackProgress(posSec, durSec);
        }, 700);
    }

    function persistCurrentPlaybackProgress(posSecOverride, durSecOverride) {
        var detail = appState.detailItem;
        var ep = appState.detailEpisodes[appState.playerEpIndex];
        if (!detail || !ep) return;
        var st = Player.getState();
        var rawPosMs = (posSecOverride !== undefined && posSecOverride !== null)
            ? posSecOverride * 1000
            : (st.lastKnownMs || st.currentMs || 0);
        var posSec = Math.max(0, Math.floor(rawPosMs / 1000));
        var durSec = (durSecOverride !== undefined && durSecOverride !== null)
            ? Math.max(0, Math.floor(durSecOverride))
            : Math.max(0, Math.floor((st.durationMs || 0) / 1000));
        Config.saveHistoryItem({
            title: detail.title,
            pic: detail.pic,
            sourceId: detail.source_id,
            sourceName: detail.source_name,
            vodId: detail.vod_id,
            episodeIndex: appState.playerEpIndex,
            episodeName: ep.name,
            positionSec: posSec,
            durationSec: durSec
        });
    }

    function resetFailoverSession() {
        clearTimeout(appState.failoverTimer);
        appState.failoverState = {
            triedKeys: {},
            sameSourceRetries: 0,
            totalSwitches: 0,
            searchAttempted: false,
            healthySinceMs: 0
        };
    }

    function pickNextUntriedAlternate(currentKey) {
        var alts = appState.detailAlternates || [];
        for (var i = 0; i < alts.length; i++) {
            var k = alts[i].source_id + ':' + alts[i].vod_id;
            if (k !== currentKey && !appState.failoverState.triedKeys[k] && alts[i].episodes && alts[i].episodes.length > 0) {
                return alts[i];
            }
        }
        return null;
    }

    function hasOtherUntriedCorsCandidate(currentKey) {
        var alts = appState.detailAlternates || [];
        for (var i = 0; i < alts.length; i++) {
            var alt = alts[i];
            if (!alt || !alt.episodes || !alt.episodes.length) continue;
            var k = alt.source_id + ':' + alt.vod_id;
            if (k === currentKey || appState.failoverState.triedKeys[k]) continue;
            var sObj = getSourceById(alt.source_id);
            if (!sObj || sObj.cors_ok !== false) return true;
        }
        return false;
    }

    function showFinalPlaybackError() {
        $('player-spinner').style.display = 'none';
        $('player-scrub-hud').style.display = 'none';
        var errTitle = document.querySelector('#player-error .error-title');
        if (errTitle) errTitle.textContent = '暫時連不上影片線路';
        $('player-error-msg').textContent = '已自動嘗試重新連線並切換其他來源，請按「確定鍵」再試一次或返回換部片看';
        $('player-error').style.display = 'block';
        showOsd(false);
        setToolbarMode(true);
        Nav.setFocus($('player-retry-btn'), false);
    }

    function cancelPlaybackPreflight() {
        if (appState.preflightAbortCtrl) {
            try { appState.preflightAbortCtrl.abort(); } catch (e) {}
            appState.preflightAbortCtrl = null;
        }
    }

    function handleAutoPlaybackRecovery(epIdx, preflightFastFail) {
        var detail = appState.detailItem;
        if (!detail || $('player-view').style.display === 'none') return;

        cancelPlaybackPreflight();
        cancelDetailRace();
        clearTimeout(appState.failoverTimer);
        var fs = appState.failoverState;
        var st = Player.getState();
        var keepSec = Math.max(0, Math.floor((st.lastKnownMs || st.currentMs || 0) / 1000));
        var curKey = detail.source_id + ':' + detail.vod_id;

        // Keep UI calm (loading spinner only, NO scary red error dialog yet!)
        $('player-error').style.display = 'none';
        $('player-scrub-hud').style.display = 'none';
        $('player-spinner').style.display = 'flex';

        // Step A: Silent 1-time quick retry on current line ONLY for mid-stream hiccups (when stream had already been playing)
        // or when no alternate sources exist; skip redundant same-source retry if initial connection failed!
        var hasAltCandidate = !!pickNextUntriedAlternate(curKey) || (!fs.searchAttempted && fs.totalSwitches < 5);
        var allowSameRetry = !preflightFastFail && (fs.healthySinceMs > 0 || !hasAltCandidate);
        if (allowSameRetry && fs.sameSourceRetries < 1) {
            fs.sameSourceRetries++;
            $('player-spinner-text').textContent = '網路稍微波動，正在自動重新連線…';
            appState.failoverTimer = setTimeout(function () {
                if ($('player-view').style.display === 'none') return;
                startPlayback(epIdx, keepSec, true);
            }, 1000);
            return;
        }

        // Step B: Mark current line tried, place in 30-min Web SpeedGuard cooldown, and auto-failover
        fs.triedKeys[curKey] = true;
        Config.recordSourceFailure(detail.source_id);
        sortSourcesWithSpeedGuard();

        if (fs.totalSwitches >= 5) {
            showFinalPlaybackError();
            return;
        }

        function switchToAlt(nextAlt) {
            if ($('player-view').style.display === 'none') return;
            fs.totalSwitches++;
            fs.sameSourceRetries = 0;
            fs.triedKeys[nextAlt.source_id + ':' + nextAlt.vod_id] = true;
            var keepEp = Math.min(epIdx, nextAlt.episodes.length - 1);
            $('player-spinner-text').textContent = '正在自動切換至「' + nextAlt.source_name + '」繼續播放…';
            showToast('已自動切換線路：' + nextAlt.source_name, 2600);
            appState.failoverTimer = setTimeout(function () {
                if ($('player-view').style.display === 'none') return;
                renderDetailUI(nextAlt, false);
                startPlayback(keepEp, keepSec, true);
            }, preflightFastFail ? 60 : 500);
        }

        var nextAlt = pickNextUntriedAlternate(curKey);
        if (nextAlt) {
            switchToAlt(nextAlt);
            return;
        }

        // Search up to 8 fastest healthy sources on-demand if alternates aren't loaded yet
        if (!fs.searchAttempted) {
            fs.searchAttempted = true;
            $('player-spinner-text').textContent = '正在自動尋找其他順暢線路…';
            searchAlternatesFor(detail, 8).then(function () {
                if ($('player-view').style.display === 'none') return;
                var found = pickNextUntriedAlternate(curKey);
                if (found) {
                    switchToAlt(found);
                } else {
                    showFinalPlaybackError();
                }
            }).catch(function () {
                showFinalPlaybackError();
            });
            return;
        }

        showFinalPlaybackError();
    }

    function clearOutroCountdown(markDismissed) {
        if (appState.outroCountdownTimer) {
            clearInterval(appState.outroCountdownTimer);
            appState.outroCountdownTimer = null;
        }
        appState.outroCountdownSec = 0;
        var el = $('next-ep-banner');
        if (el) el.style.display = 'none';
        if (markDismissed) {
            appState.outroDismissedForEp = appState.playerEpIndex;
        }
    }

    function updateSkipModeButtonLabel() {
        var btn = $('ctrl-skip-mode');
        if (!btn) return;
        var g = Config.getGlobalSkip();
        if (!g.enabled) {
            btn.textContent = '跳片頭尾：關';
        } else {
            btn.textContent = '跳片頭尾：' + g.introSec + '秒';
        }
    }

    function cycleSkipModePreset() {
        var g = Config.getGlobalSkip();
        var next;
        if (g.enabled && g.introSec === 90) next = { enabled: true, autoNext: true, introSec: 120, outroSec: 120 };
        else if (g.enabled && g.introSec === 120) next = { enabled: true, autoNext: true, introSec: 60, outroSec: 60 };
        else if (g.enabled) next = { enabled: false, autoNext: true, introSec: 0, outroSec: 0 };
        else next = { enabled: true, autoNext: true, introSec: 90, outroSec: 90 };
        Config.setGlobalSkip(next);
        updateSkipModeButtonLabel();
        showToast(next.enabled ? ('已設為自動跳片頭／片尾：' + next.introSec + ' 秒') : '已關閉自動跳片頭／片尾');
    }

    /**
     * Always re-pick the HIGHEST-QUALITY, ad-free, non-cooldown source when
     * advancing to the next episode (never stay stuck on a fallback/720P line!).
     */
    function playNextEpisodeSmart(nextEpIdx) {
        var cur = appState.detailItem;
        var alts = (appState.detailAlternates || []).slice();
        if (cur) {
            var hasCur = alts.some(function (a) {
                return a.source_id === cur.source_id && a.vod_id === cur.vod_id;
            });
            if (!hasCur) alts.push(cur);
        }
        // Only candidates that actually have nextEpIdx
        var eligible = alts.filter(function (a) {
            return a.episodes && a.episodes.length > nextEpIdx;
        });
        if (!eligible.length) {
            showToast('已播放完畢');
            closePlayer();
            return;
        }
        eligible.sort(function (a, b) {
            return getSourceScore(b.source_id) - getSourceScore(a.source_id);
        });
        var best = eligible[0];
        if (cur && (best.source_id !== cur.source_id || best.vod_id !== cur.vod_id)) {
            renderDetailUI(best, false);
            showToast('下一集已自動選用最佳畫質線路：' + formatSourceBadge(best.source_id), 2800);
        }
        startPlayback(nextEpIdx, 0);
    }

    function startOutroCountdown(nextEpIdx) {
        if (appState.outroCountdownTimer) return;
        var nextEp = appState.detailEpisodes[nextEpIdx];
        if (!nextEp) return;
        appState.outroCountdownSec = 5;
        var el = $('next-ep-banner');
        var titleEl = $('next-ep-title');
        if (titleEl) {
            titleEl.textContent = '即將跳過片尾 · ' + appState.outroCountdownSec + ' 秒後播放「' + nextEp.name + '」';
        }
        if (el) el.style.display = 'block';

        appState.outroCountdownTimer = setInterval(function () {
            if ($('player-view').style.display === 'none') {
                clearOutroCountdown(false);
                return;
            }
            appState.outroCountdownSec--;
            if (appState.outroCountdownSec <= 0) {
                clearOutroCountdown(false);
                playNextEpisodeSmart(nextEpIdx);
            } else if (titleEl) {
                titleEl.textContent = '即將跳過片尾 · ' + appState.outroCountdownSec + ' 秒後播放「' + nextEp.name + '」';
            }
        }, 1000);
    }

    function formatQualityBadge(w, h) {
        var el = $('osd-quality-badge');
        if (!el) return;
        var label = w + '×' + h;
        el.className = 'osd-quality-badge';
        if (h >= 2000 || w >= 3600) {
            el.textContent = '4K · ' + label;
        } else if (h >= 800 || w >= 1800) {
            el.textContent = '1080P · ' + label;
        } else if (h >= 600 || w >= 1200) {
            el.textContent = '720P · ' + label;
            el.className = 'osd-quality-badge hd720';
        } else {
            el.textContent = h + 'P · ' + label;
            el.className = 'osd-quality-badge hd720';
        }
        el.style.display = 'inline-block';
    }

    function startPlayback(epIdx, resumeSec, isAutoRecovery) {
        var ep = appState.detailEpisodes[epIdx];
        var detail = appState.detailItem;
        if (!ep || !detail) return;

        if (appState.detailReturnCtx) {
            appState.detailReturnCtx.playedVideo = true;
        }
        if (!isAutoRecovery) {
            resetFailoverSession();
            appState.playerReturnEpIdx = epIdx;
            var curFocusEl = Nav.getCurrent();
            appState.playerReturnElId = (curFocusEl && curFocusEl.id) ? curFocusEl.id : '';
            appState.detailItemKeyBeforePlayer = buildItemKey(detail);
            if (!isPlayerSleeping()) {
                appState.savedMainScrollBeforePlayer = (Nav.getScrollTop ? Nav.getScrollTop($('app-main')) : $('app-main').scrollTop) || 0;
            }
        }
        cancelPlaybackPreflight();
        cancelDetailRace();
        clearTimeout(appState.failoverTimer);
        clearOutroCountdown(false);
        appState.outroDismissedForEp = -1;
        appState.nextEpPrewarmedFor = -1;
        appState.playerEpIndex = epIdx;
        appState.lastSavedSec = -1;
        appState.failoverState.healthySinceMs = 0;
        appState.playbackStartAt = Date.now();
        appState.playbackSuccessRecorded = false;

        var startPos = Math.max(0, Math.floor(resumeSec || 0));
        var isMultiEp = appState.detailEpisodes.length > 1;
        var skipCfg = Config.getSkipConfigForTitle(detail.title);
        var autoIntroSec = (isMultiEp && skipCfg.enabled && startPos <= 5 && skipCfg.introSec > 5)
            ? skipCfg.introSec
            : 0;

        stopHeroAutoRotate();
        if (!isPlayerSleeping()) {
            $('app-main').classList.add('player-sleeping');
            suspendViewImages(appState.activeView);
        }
        $('player-view').style.display = 'block';
        $('player-error').style.display = 'none';
        $('player-scrub-hud').style.display = 'none';
        clearMidStreamBufferUI();
        $('player-spinner').style.display = 'flex';
        var qBadge = $('osd-quality-badge');
        if (qBadge) qBadge.style.display = 'none';
        var cBadge = $('osd-cache-badge');
        if (cBadge) cBadge.style.display = 'none';
        var bFill = $('osd-buffer-fill');
        if (bFill) bFill.style.width = '0%';
        updateSkipModeButtonLabel();
        if (!isAutoRecovery) {
            $('player-spinner-text').textContent = startPos > 5
                ? ('正在從 ' + Player.formatTime(startPos * 1000) + ' 續播…')
                : ('正在連線 ' + (detail.source_name || '') + '…');
        }
        $('osd-title').textContent = detail.title;
        $('osd-subtitle').textContent = (detail.source_name || '') + ' · ' + ep.name;
        $('ctrl-toggle').textContent = '⏸ 暫停';
        updateProgressBarUI(startPos * 1000, 0, 0);

        // Start in direct-control mode: Left/Right immediately skips, Enter immediately pauses!
        setToolbarMode(false);
        showOsd(true, false, 3500);

        // Save immediately (preserving resumeSec > 0 if resuming!)
        persistCurrentPlaybackProgress(startPos, 0);

        var playbackSessionToken = appState.playbackStartAt;
        var cachedRace = appState.raceCache[ep.url];
        var raceFreshOk = !!(cachedRace && cachedRace.probe && cachedRace.probe.ok === true && (Date.now() - cachedRace.ts) < RACE_CACHE_TTL_MS);
        var pfCtrl = null;
        var preflightPromise;

        if (raceFreshOk) {
            preflightPromise = Promise.resolve({ ok: true, fromRaceCache: true });
        } else if (typeof Api.probeStreamLive === 'function') {
            pfCtrl = Api.createAbortController();
            appState.preflightAbortCtrl = pfCtrl;
            preflightPromise = Api.probeStreamLive(ep.url, 2000, pfCtrl.signal);
        } else if (typeof Api.preflightM3u8 === 'function') {
            pfCtrl = Api.createAbortController();
            appState.preflightAbortCtrl = pfCtrl;
            preflightPromise = Api.preflightM3u8(ep.url, 1500, pfCtrl.signal);
        } else {
            preflightPromise = Promise.resolve({ ok: true });
        }

        preflightPromise.then(function (pfRes) {
            if (pfCtrl && appState.preflightAbortCtrl === pfCtrl) {
                appState.preflightAbortCtrl = null;
            }
            if ((pfRes && pfRes.aborted) || $('player-view').style.display === 'none' || appState.playbackStartAt !== playbackSessionToken) {
                return;
            }
            if (pfRes && pfRes.ok && !pfRes.fromRaceCache) {
                appState.raceCache[ep.url] = { ts: Date.now(), probe: pfRes };
                if (pfRes.adSplices > 0 && typeof Config.recordSourceAds === 'function') {
                    Config.recordSourceAds(detail.source_id, pfRes.removedSec || 0);
                    sortSourcesWithSpeedGuard();
                }
            }
            if (pfRes && !pfRes.ok) {
                var failReason = pfRes.definiteDead ? 'dead' : (pfRes.timedOut ? 'timeout' : 'cors');
                if (typeof Config.recordSourcePreflightFail === 'function') {
                    Config.recordSourcePreflightFail(detail.source_id, failReason);
                    sortSourcesWithSpeedGuard();
                }
                var curKey = detail.source_id + ':' + detail.vod_id;
                var hasAnotherCandidate = hasOtherUntriedCorsCandidate(curKey) ||
                    (!appState.failoverState.searchAttempted && appState.failoverState.totalSwitches < 5);
                if (pfRes.definiteDead || (hasAnotherCandidate && (pfRes.timedOut || pfRes.networkError))) {
                    handleAutoPlaybackRecovery(epIdx, true);
                    return;
                }
            }

            if ($('player-view').style.display === 'none' || appState.playbackStartAt !== playbackSessionToken) return;
            launchDirectPlayer();
        });

        function launchDirectPlayer() {
            var curKeyNow = detail.source_id + ':' + detail.vod_id;
            var hasOtherCorsCandidate = hasOtherUntriedCorsCandidate(curKeyNow);

            Player.play(ep.url, startPos, {
                introSkipSec: autoIntroSec,
                allowAvPlayFallback: !hasOtherCorsCandidate,
                onAdsRemoved: function (info) {
                    if (info && info.removedSec > 0) {
                        showToast('已自動拔除 ' + Math.round(info.removedSec) + ' 秒插播廣告', 2600);
                        if (typeof Config.recordSourceAds === 'function') {
                            Config.recordSourceAds(detail.source_id, info.removedSec);
                        }
                        sortSourcesWithSpeedGuard();
                    }
                },
                onBufferingStart: function () {
                    showSmartBufferingStart();
                },
                onBufferingProgress: function (pct) {
                    if (!appState.playbackSuccessRecorded) {
                        $('player-spinner-text').textContent = '正在載入 ' + pct + '%';
                    }
                },
                onBufferingComplete: function () {
                    $('player-spinner').style.display = 'none';
                    clearMidStreamBufferUI();
                    if (!appState.playbackSuccessRecorded && appState.playbackStartAt > 0) {
                        appState.playbackSuccessRecorded = true;
                        Config.recordSourceSuccess(detail.source_id, Date.now() - appState.playbackStartAt);
                        sortSourcesWithSpeedGuard();
                    }
                },
                onBufferRangeUpdate: function (bufMs, durMs) {
                    var st = Player.getState();
                    if (!st.scrubbing) {
                        updateProgressBarUI(st.currentMs, durMs || st.durationMs, bufMs);
                    }
                },
                onResolutionDetected: function (w, h) {
                    formatQualityBadge(w, h);
                },
                onIntroSkipped: function (sec) {
                    flashCenterHud('已跳過片頭', Player.formatTime(sec * 1000), 1200);
                },
                onResumed: function (targetMs, durMs) {
                    updateProgressBarUI(targetMs, durMs);
                    flashCenterHud('已續播', Player.formatTime(targetMs), 1100);
                },
                onBeforeUnloadSave: function (curMs, durMs) {
                    persistCurrentPlaybackProgress(Math.floor((curMs || 0) / 1000), Math.floor((durMs || 0) / 1000));
                },
                onStateChange: function (isPlaying) {
                    $('ctrl-toggle').textContent = isPlaying ? '⏸ 暫停' : '▶ 播放';
                    if (!isPlaying) {
                        showOsd(false, false);
                    }
                },
                onScrubUpdate: function (targetMs, durMs, deltaSec, bufMs) {
                    $('player-osd').classList.add('is-scrubbing');
                    updateProgressBarUI(targetMs, durMs, bufMs);
                    // Infuse clean background skip: show ONLY minimal bottom timeline, never top bar or 10 buttons!
                    showOsd(false, !appState.playerToolbarMode);
                    var icon = deltaSec >= 0 ? '↻ ' : '↺ ';
                    flashCenterHud(
                        icon + formatDeltaSec(deltaSec),
                        Player.formatTime(targetMs),
                        0
                    );
                },
                onScrubCommit: function (targetMs, durMs, bufMs) {
                    $('player-osd').classList.remove('is-scrubbing');
                    updateProgressBarUI(targetMs, durMs, bufMs);
                    // Infuse seamless commit: gently fade out the skip pill & minimal timeline, save progress asynchronously
                    clearTimeout(appState.scrubHudTimer);
                    appState.scrubHudTimer = setTimeout(function () {
                        $('player-scrub-hud').style.display = 'none';
                    }, 800);
                    showOsd(true, !appState.playerToolbarMode, 1350);
                    scheduleDeferredProgressSave(Math.floor(targetMs / 1000), Math.floor((durMs || 0) / 1000));
                },
                onTimeUpdate: function (curMs, durMs, bufMs) {
                    clearMidStreamBufferUI();
                    updateProgressBarUI(curMs, durMs, bufMs);

                    // Reset retry allowance after 15s of healthy continuous playback
                    var now = Date.now();
                    if (!appState.failoverState.healthySinceMs) {
                        appState.failoverState.healthySinceMs = now;
                    } else if (now - appState.failoverState.healthySinceMs > 15000) {
                        appState.failoverState.sameSourceRetries = 0;
                    }

                    var sec = Math.floor(curMs / 1000);
                    var durSec = Math.floor((durMs || 0) / 1000);
                    if (sec > 3 && Math.abs(sec - appState.lastSavedSec) >= 5) {
                        appState.lastSavedSec = sec;
                        persistCurrentPlaybackProgress(sec, durSec);
                    }

                    // Amendment 2: Background pre-warm next episode's best high-bitrate source 60s before end
                    if (isMultiEp &&
                        appState.playerEpIndex + 1 < appState.detailEpisodes.length &&
                        appState.nextEpPrewarmedFor !== appState.playerEpIndex &&
                        durSec >= 180) {
                        var preSkip = Config.getSkipConfigForTitle(detail.title);
                        var preWindowSec = Math.max(60, (preSkip.enabled && preSkip.outroSec > 0 ? preSkip.outroSec + 15 : 60));
                        var preRemain = durSec - sec;
                        if (preRemain > 0 && preRemain <= preWindowSec) {
                            appState.nextEpPrewarmedFor = appState.playerEpIndex;
                            if (appState.detailAlternates.length <= 1) {
                                searchAlternatesFor(detail, 6).catch(function () {});
                            }
                        }
                    }

                    // Smart auto-skip outro -> 5s countdown into next episode (multi-episode 20+ min dramas only)
                    if (isMultiEp &&
                        appState.playerEpIndex + 1 < appState.detailEpisodes.length &&
                        appState.outroDismissedForEp !== appState.playerEpIndex &&
                        durSec >= 1200) {
                        var liveSkip = Config.getSkipConfigForTitle(detail.title);
                        if (liveSkip.enabled && liveSkip.autoNext && liveSkip.outroSec > 0) {
                            var remain = durSec - sec;
                            if (remain > 0 && remain <= liveSkip.outroSec && !appState.outroCountdownTimer) {
                                startOutroCountdown(appState.playerEpIndex + 1);
                            }
                        }
                    }
                },
                onEnded: function () {
                    if (appState.playerEpIndex + 1 < appState.detailEpisodes.length) {
                        showToast('正在為下一集自動挑選最佳畫質線路…');
                        playNextEpisodeSmart(appState.playerEpIndex + 1);
                    } else {
                        showToast('已播放完畢');
                        closePlayer();
                    }
                },
                onError: function () {
                    handleAutoPlaybackRecovery(epIdx);
                }
            });
        }
    }

    function switchToNextAlternateSource() {
        var alts = appState.detailAlternates || [];
        var cur = appState.detailItem;
        if (alts.length <= 1) {
            showToast('目前沒有其他備援線路');
            return;
        }
        var idx = -1;
        for (var i = 0; i < alts.length; i++) {
            if (cur && alts[i].source_id === cur.source_id && alts[i].vod_id === cur.vod_id) {
                idx = i;
                break;
            }
        }
        var nextAlt = alts[(idx + 1) % alts.length];
        var keepEp = Math.min(appState.playerEpIndex, nextAlt.episodes.length - 1);
        var keepSec = Math.floor((Player.getState().currentMs || 0) / 1000);
        showToast('切換至：' + nextAlt.source_name);
        renderDetailUI(nextAlt, false);
        startPlayback(keepEp, keepSec);
    }

    function closePlayer() {
        if (appState.deferredSaveTimer) {
            clearTimeout(appState.deferredSaveTimer);
            appState.deferredSaveTimer = null;
        }
        // Save the EXACT latest playback second BEFORE stopping player & wiping RAM cache!
        persistCurrentPlaybackProgress();
        cancelPlaybackPreflight();
        clearMidStreamBufferUI();
        clearTimeout(appState.osdTimer);
        clearTimeout(appState.scrubHudTimer);
        clearTimeout(appState.failoverTimer);
        clearOutroCountdown(false);
        setToolbarMode(false);
        Player.stop();
        $('player-view').style.display = 'none';
        $('player-error').style.display = 'none';
        $('player-scrub-hud').style.display = 'none';

        $('app-main').classList.remove('player-sleeping');
        var restoreScroll = Math.max(0, appState.savedMainScrollBeforePlayer || 0);
        if (Nav.setScrollTop) {
            Nav.setScrollTop($('app-main'), restoreScroll);
        } else {
            $('app-main').scrollTop = restoreScroll;
        }

        if (appState.detailItem) {
            var curDetailKey = buildItemKey(appState.detailItem);
            if (curDetailKey && curDetailKey === appState.detailItemKeyBeforePlayer) {
                updateDetailPlayStateInPlace(appState.playerEpIndex);
            } else {
                renderDetailUI(appState.detailItem, false);
            }
        }

        var returnTarget = null;
        var modal = $('detail-modal');
        if (appState.playerReturnElId) {
            var byId = $(appState.playerReturnElId);
            if (byId && (!modal || modal.style.display === 'none' || modal.contains(byId))) {
                returnTarget = byId;
            }
        }
        if (!returnTarget) {
            var epBtns = $('detail-episodes') ? $('detail-episodes').querySelectorAll('.ep-btn') : [];
            if (epBtns.length > 0 && appState.playerReturnEpIdx >= 0 && appState.playerReturnEpIdx < epBtns.length) {
                returnTarget = epBtns[appState.playerReturnEpIdx];
            }
        }
        Nav.setFocus(returnTarget || $('detail-play-btn'), false);

        if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(function () {
                updateImageWindow(appState.activeView, true);
            });
        } else {
            updateImageWindow(appState.activeView, true);
        }
    }

    /* ---------------- FEED LOADER ---------------- */
    function loadFeeds(forceNetwork) {
        var cachedSources = Config.getSourcesCache();
        var cachedHome = Config.getHomeCache();

        if (!forceNetwork && cachedSources && Array.isArray(cachedSources.sources) && cachedSources.sources.length) {
            appState.sourcesMeta = cachedSources;
            appState.sources = filterHealthySources(cachedSources.sources);
            sortSourcesWithSpeedGuard();
            updateFeedBadge();
        }
        if (!forceNetwork && cachedHome && cachedHome.sections) {
            appState.homeData = ensureTradHomeData(cachedHome);
            renderHomeFull(false);
        }

        var sUrl = Config.getSourcesUrl() + '?t=' + Date.now();
        var hUrl = Config.getHomeUrl() + '?t=' + Date.now();

        return Promise.all([
            Api.fetchJson(sUrl, 10000).then(function (data) {
                if (data && Array.isArray(data.sources) && data.sources.length) {
                    appState.sourcesMeta = data;
                    appState.sources = filterHealthySources(data.sources);
                    sortSourcesWithSpeedGuard();
                    Config.setSourcesCache(data);
                    updateFeedBadge();
                }
            }).catch(function () {}),
            Api.fetchJson(hUrl, 10000).then(function (data) {
                if (data && Array.isArray(data.sections)) {
                    appState.homeData = ensureTradHomeData(data);
                    Config.setHomeCache(appState.homeData);
                    if (appState.activeView === 'home') renderHomeFull(false);
                }
            }).catch(function () {})
        ]).then(function () {
            updateFeedBadge();
            runGentleStartupProbe();
            if (appState.activeView === 'status') renderStatus();
            if (appState.activeView === 'browse' && !appState.browseInitialized) initBrowseIfNeeded();
            if (forceNetwork) {
                showToast('已更新：' + appState.sources.length + ' 條可用線路');
            }
        });
    }

    /* ---------------- INIT ---------------- */
    function bindUI() {
        var navBtns = document.querySelectorAll('.nav-btn');
        for (var i = 0; i < navBtns.length; i++) {
            (function (btn) {
                btn.addEventListener('click', function () {
                    switchView(btn.getAttribute('data-view'));
                });
            })(navBtns[i]);
        }

        $('hero-prev-btn').addEventListener('click', function () {
            renderHeroSlide(appState.heroIndex - 1);
            startHeroAutoRotate();
        });
        $('hero-next-btn').addEventListener('click', function () {
            renderHeroSlide(appState.heroIndex + 1);
            startHeroAutoRotate();
        });
        $('hero-pause-btn').addEventListener('click', function () {
            appState.heroPaused = !appState.heroPaused;
            $('hero-pause-btn').textContent = appState.heroPaused ? '▶' : '⏸';
            if (appState.heroPaused) stopHeroAutoRotate();
            else startHeroAutoRotate();
        });

        $('browse-load-more').addEventListener('click', function () {
            loadBrowse(false);
        });

        $('search-submit-btn').addEventListener('click', function () {
            runSearch($('search-input').value);
        });
        $('search-input').addEventListener('whtv-input-enter', function () {
            runSearch($('search-input').value);
        });
        $('search-clear-btn').addEventListener('click', function () {
            $('search-input').value = '';
            $('search-results').innerHTML = '';
            $('search-status').textContent = '';
            if (Nav.invalidateLayoutCache) Nav.invalidateLayoutCache('search');
            Nav.setFocus($('search-input'), false);
        });

        $('history-clear-btn').addEventListener('click', function () {
            Config.clearHistory();
            renderHistory();
            showToast('已清空觀看紀錄');
        });

        $('btn-refresh-feed').addEventListener('click', function () {
            $('status-message').textContent = '正在向 GitHub 抓取最新自動測速清單…';
            loadFeeds(true).then(function () {
                $('status-message').textContent = '更新完成，目前共 ' + appState.sources.length + ' 條健康線路。';
            });
        });
        $('btn-retest-sources').addEventListener('click', retestSourcesLocally);
        $('btn-reset-speedguard').addEventListener('click', function () {
            Config.clearSpeedGuard();
            sortSourcesWithSpeedGuard();
            renderSourcesGrid();
            showToast('已重置本機智慧選路紀錄');
        });
        $('btn-save-feed-url').addEventListener('click', function () {
            Config.setFeedUrls($('feed-url-input').value);
            showToast('已儲存自訂清單網址');
            loadFeeds(true);
        });
        $('btn-reset-feed-url').addEventListener('click', function () {
            Config.setFeedUrls('');
            $('feed-url-input').value = Config.DEFAULT_SOURCES_URL;
            showToast('已恢復預設 GitHub 清單網址');
            loadFeeds(true);
        });

        $('detail-back-btn').addEventListener('click', closeDetail);

        $('ctrl-toggle').addEventListener('click', function () { handleDirectPlayPause(); });
        $('ctrl-rew').addEventListener('click', function () { Player.scrubStep(-1); });
        $('ctrl-fwd').addEventListener('click', function () { Player.scrubStep(1); });
        $('ctrl-prev').addEventListener('click', function () {
            if (appState.playerEpIndex > 0) startPlayback(appState.playerEpIndex - 1, 0);
            else showToast('已經是第 1 集了');
        });
        $('ctrl-next').addEventListener('click', function () {
            if (appState.playerEpIndex + 1 < appState.detailEpisodes.length) playNextEpisodeSmart(appState.playerEpIndex + 1);
            else showToast('已經是最後一集了');
        });
        $('ctrl-skip-mode').addEventListener('click', cycleSkipModePreset);
        $('ctrl-set-intro').addEventListener('click', function () {
            var d = appState.detailItem;
            if (!d) return;
            var sec = Math.floor((Player.getState().lastKnownMs || Player.getState().currentMs || 0) / 1000);
            Config.setShowSkipOverride(d.title, { introSec: sec });
            showToast('已記住本劇片頭：' + Player.formatTime(sec * 1000) + '（下集自動跳過）', 2600);
        });
        $('ctrl-set-outro').addEventListener('click', function () {
            var d = appState.detailItem;
            if (!d) return;
            var st = Player.getState();
            var curSec = Math.floor((st.lastKnownMs || st.currentMs || 0) / 1000);
            var durSec = Math.floor((st.durationMs || 0) / 1000);
            if (durSec <= curSec) {
                showToast('請等影片長度讀取完成再設定片尾');
                return;
            }
            var remSec = durSec - curSec;
            Config.setShowSkipOverride(d.title, { outroSec: remSec });
            showToast('已記住本劇片尾：剩餘 ' + Player.formatTime(remSec * 1000) + ' 時自動下一集', 2600);
        });
        $('ctrl-switch').addEventListener('click', switchToNextAlternateSource);
        $('ctrl-exit').addEventListener('click', closePlayer);

        $('player-failover-btn').addEventListener('click', switchToNextAlternateSource);
        $('player-retry-btn').addEventListener('click', function () {
            startPlayback(appState.playerEpIndex, Math.floor((Player.getState().currentMs || 0) / 1000));
        });
        $('player-err-back-btn').addEventListener('click', closePlayer);
    }

    function initNav() {
        Nav.init({
            onFocusChange: function (el) {
                recordFocusMemory(el);
                handleFocusPrewarm(el);
            },
            onTopbarFocus: function (navBtn, viewName) {
                if (viewName) {
                    switchView(viewName, { fromTopbar: true });
                }
            },
            onBeforeEnterContent: function (viewName) {
                if (viewName === 'browse' && !appState.browseInitialized) {
                    cancelBrowseDebounce();
                    initBrowseIfNeeded();
                }
                var mem = snapshotViewMemory(viewName);
                restoreViewRowTracks(viewName, mem);
                var targetScroll = Math.max(0, mem.mainScrollTop || 0);
                if (Nav.setScrollTop) {
                    Nav.setScrollTop($('app-main'), targetScroll);
                } else {
                    $('app-main').scrollTop = targetScroll;
                }
                return resolveMemoryElement(viewName, mem);
            },
            onNavigationVelocity: function (isRapid) {
                if (isRapid) {
                    cancelPosterPrewarm();
                    if (appState.imageWindowTimer) {
                        clearTimeout(appState.imageWindowTimer);
                        appState.imageWindowTimer = null;
                    }
                } else {
                    updateImageWindow(appState.activeView, true);
                }
            },
            onScrollChange: function (viewName, scrollTop) {
                viewName = viewName || appState.activeView;
                var mem = ensureViewMemory(viewName);
                mem.mainScrollTop = Math.max(0, scrollTop || 0);
                if (viewName === 'home') {
                    if (mem.mainScrollTop > 220) {
                        stopHeroAutoRotate();
                    } else if (!isPlayerSleeping() && $('detail-modal').style.display === 'none' && $('player-view').style.display === 'none') {
                        startHeroAutoRotate();
                    }
                }
                if (!(Nav.isRapidMoving && Nav.isRapidMoving())) {
                    scheduleImageWindowUpdate(viewName);
                }
            },
            onUserActivity: function () {
                if ($('player-view').style.display !== 'none' && appState.playerToolbarMode) {
                    showOsd(true);
                }
            },
            onArrowOverride: function (dir, isRepeat) {
                var playerVisible = $('player-view').style.display !== 'none';
                var hasErr = $('player-error').style.display !== 'none';
                if (!playerVisible || hasErr) return false;

                if (!appState.playerToolbarMode) {
                    if (dir === 'left' || dir === 'right') {
                        Player.scrubStep(dir === 'right' ? 1 : -1, isRepeat);
                        return true;
                    }
                    if (dir === 'down') {
                        setToolbarMode(true);
                        return true;
                    }
                    if (dir === 'up') {
                        // Infuse-style Info & Clock/Finish-Time Toggle
                        var osdEl = $('player-osd');
                        var fullInfoVisible = appState.osdVisible && osdEl && !osdEl.classList.contains('hidden') && !osdEl.classList.contains('minimal-timeline');
                        if (fullInfoVisible) {
                            hideOsdNow();
                        } else {
                            showOsd(true, false, 4000);
                        }
                        return true;
                    }
                } else {
                    if (dir === 'up') {
                        setToolbarMode(false);
                        hideOsdNow();
                        return true;
                    }
                }
                return false;
            },
            onArrowUpOverride: function () {
                if ($('player-view').style.display !== 'none' && !appState.playerToolbarMode) {
                    Player.onScrubKeyUp();
                }
            },
            onEnterOverride: function () {
                var playerVisible = $('player-view').style.display !== 'none';
                var hasErr = $('player-error').style.display !== 'none';
                if (!playerVisible || hasErr) return false;
                if (appState.outroCountdownTimer) {
                    var nextIdx = appState.playerEpIndex + 1;
                    clearOutroCountdown(false);
                    if (nextIdx < appState.detailEpisodes.length) {
                        playNextEpisodeSmart(nextIdx);
                    }
                    return true;
                }
                if (!appState.playerToolbarMode) {
                    handleDirectPlayPause();
                    return true;
                }
                return false;
            },
            onMedia: function (code) {
                if ($('player-view').style.display === 'none') return;
                if (code === 10252 || code === 415 || code === 19) handleDirectPlayPause();
                if (code === 413) closePlayer();
                if (code === 417) Player.scrubStep(1);
                if (code === 412) Player.scrubStep(-1);
            },
            onBack: function () {
                if ($('player-view').style.display !== 'none') {
                    if (appState.outroCountdownTimer) {
                        clearOutroCountdown(true);
                        showToast('已取消自動跳下一集');
                        return;
                    }
                    if (appState.playerToolbarMode && $('player-error').style.display === 'none') {
                        setToolbarMode(false);
                        hideOsdNow();
                        return;
                    }
                    closePlayer();
                    return;
                }
                if ($('detail-modal').style.display !== 'none') {
                    closeDetail();
                    return;
                }
                // Two-stage Back Elevator: content -> active topbar tab -> home tab -> double-tap exit
                var inTopbar = (Nav.isInTopbar && Nav.isInTopbar());
                if (!inTopbar) {
                    var curFocus = Nav.getCurrent();
                    if (curFocus) recordFocusMemory(curFocus);
                    var activeTab = document.querySelector('#topbar .nav-btn.active') ||
                        document.querySelector('.nav-btn[data-view="' + appState.activeView + '"]') ||
                        document.querySelector('.nav-btn');
                    if (activeTab) {
                        Nav.setFocus(activeTab, false);
                    }
                    return;
                }
                if (appState.activeView !== 'home') {
                    switchView('home', { fromTopbar: true });
                    var homeTab = document.querySelector('.nav-btn[data-view="home"]');
                    if (homeTab) {
                        Nav.setFocus(homeTab, false);
                    }
                    return;
                }
                if (appState.backExitArmed) {
                    Nav.exitApp();
                } else {
                    appState.backExitArmed = true;
                    showToast('再按一次返回鍵離開 WebHomeTV', 2200);
                    clearTimeout(appState.backExitTimer);
                    appState.backExitTimer = setTimeout(function () {
                        appState.backExitArmed = false;
                    }, 2200);
                }
            }
        });
    }

    window.WHTVAppDebug = {
        getViewMemory: function (v) {
            if (v) return snapshotViewMemory(v);
            return {
                home: snapshotViewMemory('home'),
                browse: snapshotViewMemory('browse'),
                search: snapshotViewMemory('search'),
                history: snapshotViewMemory('history'),
                status: snapshotViewMemory('status')
            };
        },
        getActiveView: function () { return appState.activeView; },
        getLoadedImageCount: function () {
            var imgs = document.querySelectorAll('.poster-img');
            var count = 0;
            for (var i = 0; i < imgs.length; i++) {
                if (imgs[i].getAttribute('src')) count++;
            }
            return count;
        },
        getTotalImageCount: function () {
            return document.querySelectorAll('.poster-img').length;
        },
        isPlayerSleeping: function () {
            var m = $('app-main');
            return !!(m && m.classList.contains('player-sleeping'));
        }
    };

    document.addEventListener('DOMContentLoaded', function () {
        bindUI();
        initNav();
        Nav.setFocus($('hero-play-btn'), false);
        loadFeeds(false).then(function () {
            if (!appState.homeData && appState.sources.length) {
                Api.fetchVodList(appState.sources[0], { pg: 1 }).then(function (res) {
                    appState.homeData = ensureTradHomeData({
                        hero: res.items[0] || null,
                        sections: [{ id: 'latest', title: '最新更新', items: res.items }]
                    });
                    renderHomeFull(true);
                });
            }
        });
    });
})(window);
