/* WebHomeTV v4 — Zero-Reflow 3-Layer Spatial Navigation Engine for Samsung Tizen TV (1920x1080)
 *
 * Layer 1: Layout Cache (builds bands[] once per view/overlay or after invalidateLayoutCache)
 *          -> Hot path (arrow keys): 0 querySelectorAll, 0 getBoundingClientRect()
 * Layer 2: O(1) Transition & Cinema Positioning (pure GPU track translate3d + visual slot align)
 * Layer 3: Single-Frame rAF Coalescing + Velocity Sensing (.nav-rapid, .is-translating, .no-anim)
 */
(function (window) {
    'use strict';

    // -------------------------------------------------------------------------
    // Constants (synchronized with css/app.css 1920x1080 geometry)
    // -------------------------------------------------------------------------
    var CARD_WIDTH = 268;
    var CARD_GAP = 20;
    var CARD_STRIDE = CARD_WIDTH + CARD_GAP; // 288px
    var VIEWPORT_W = 1824;                   // 1920 - 48*2

    var HOME_BAND_OFFSET = 130;              // vertical lead space above active home row
    var GRID_ROW_OFFSET = 170;               // vertical lead space above active grid row
    var DETAIL_SECTION_OFFSET = 140;

    var BROWSE_COLS = 6;
    var SEARCH_COLS = 6;
    var HISTORY_COLS = 6;
    var DETAIL_EP_COLS = 8;

    var DEFAULT_GRID_ROW_STRIDE = 476;
    var DEFAULT_EP_ROW_STRIDE = 72;

    var HERO_BUTTON_IDS = [
        'hero-play-btn',
        'hero-detail-btn',
        'hero-prev-btn',
        'hero-next-btn',
        'hero-pause-btn'
    ];

    var VIEW_SCOPES = ['home', 'browse', 'search', 'history', 'status'];
    var RAPID_RELEASE_MS = 90;
    var TRANSLATING_RELEASE_MS = 180;

    var DIR_MAP = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' };

    // -------------------------------------------------------------------------
    // State & Handlers
    // -------------------------------------------------------------------------
    var currentEl = null;       // Always updated synchronously
    var committedFocusEl = null; // Last element with .focused committed to DOM

    var handlers = {
        onBack: function () {},
        onMedia: function () {},
        onUserActivity: function () {},
        onFocusChange: null,
        onArrowOverride: null,
        onArrowUpOverride: null,
        onEnterOverride: null,
        onTopbarFocus: null,
        onBeforeEnterContent: null,
        onNavigationVelocity: null,
        onScrollChange: null
    };

    var perfStats = {
        keyCount: 0,
        totalKeyMs: 0,
        maxKeyMs: 0,
        rectCallsDuringKeyNav: 0,
        queryCallsDuringKeyNav: 0
    };

    var inKeyHotPath = false;

    // Layout cache dictionary keyed by scopeId:
    // 'topbar', 'home', 'browse', 'search', 'history', 'status', 'detail', 'player-osd', 'player-error'
    var layoutCache = {};

    // rAF coalescing buffer
    var pendingFrame = {
        scheduled: false,
        rafId: null,
        hasFocusUpdate: false,
        prevFocusEl: null,
        nextFocusEl: null,
        tracks: [],   // [{ rowEl, trackEl, txPx, immediate }]
        scroll: null  // { scroller, topPx, viewName }
    };

    // Velocity sensing state
    var isRapid = false;
    var rapidTimer = null;

    // Track per-row timer storage without mutating global maps
    // (stored on rowEl._whtvTransTimer and rowEl._whtvNoAnimTimer)

    // -------------------------------------------------------------------------
    // Environment & Utility Helpers
    // -------------------------------------------------------------------------
    function nowMs() {
        if (window.performance && typeof window.performance.now === 'function') {
            return window.performance.now();
        }
        if (typeof Date !== 'undefined' && typeof Date.now === 'function') {
            return Date.now();
        }
        return 0;
    }

    function hasRaf() {
        return typeof window.requestAnimationFrame === 'function';
    }

    function safeSetTimeout(fn, ms) {
        if (typeof setTimeout === 'function') {
            return setTimeout(fn, ms);
        }
        return null;
    }

    function safeClearTimeout(id) {
        if (id !== null && id !== undefined && typeof clearTimeout === 'function') {
            clearTimeout(id);
        }
    }

    function addClass(el, cls) {
        if (el && el.classList && typeof el.classList.add === 'function') {
            el.classList.add(cls);
        }
    }

    function removeClass(el, cls) {
        if (el && el.classList && typeof el.classList.remove === 'function') {
            el.classList.remove(cls);
        }
    }

    function hasClass(el, cls) {
        return !!(el && el.classList && typeof el.classList.contains === 'function' && el.classList.contains(cls));
    }

    function getAttr(el, name) {
        if (!el || typeof el.getAttribute !== 'function') return null;
        return el.getAttribute(name);
    }

    function isFastVisible(el) {
        if (!el || el.disabled) return false;
        if (el.offsetParent === null) return false;
        if (el.style && el.style.display === 'none') return false;
        return true;
    }

    function makeIndexMap() {
        if (typeof Map === 'function') {
            var map = new Map();
            return {
                set: function (k, v) { map.set(k, v); },
                get: function (k) { return map.get(k); },
                has: function (k) { return map.has(k); }
            };
        }
        var keys = [];
        var vals = [];
        return {
            set: function (k, v) {
                var i = keys.indexOf(k);
                if (i === -1) {
                    keys.push(k);
                    vals.push(v);
                } else {
                    vals[i] = v;
                }
            },
            get: function (k) {
                var i = keys.indexOf(k);
                return i === -1 ? undefined : vals[i];
            },
            has: function (k) {
                return keys.indexOf(k) !== -1;
            }
        };
    }

    function getOffsetTopIn(el, ancestor) {
        if (!el) return 0;
        var top = 0;
        var cur = el;
        var guard = 0;
        while (cur && cur !== ancestor && guard < 16) {
            if (typeof cur.offsetTop === 'number') {
                top += cur.offsetTop;
            }
            var nextParent = cur.offsetParent;
            if (!nextParent || nextParent === cur) break;
            if (ancestor && typeof ancestor.contains === 'function' && nextParent !== ancestor && !ancestor.contains(nextParent)) {
                break;
            }
            cur = nextParent;
            guard++;
        }
        return top;
    }

    function getRectCached(el) {
        if (!el || typeof el.getBoundingClientRect !== 'function') {
            return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        }
        if (inKeyHotPath) {
            perfStats.rectCallsDuringKeyNav++;
        }
        return el.getBoundingClientRect();
    }

    function queryAllForCache(root, selector) {
        if (!root || typeof root.querySelectorAll !== 'function') return [];
        if (inKeyHotPath) {
            perfStats.queryCallsDuringKeyNav++;
        }
        var nodeList = root.querySelectorAll(selector);
        return nodeList || [];
    }

    function queryOneForCache(root, selector) {
        if (!root || typeof root.querySelector !== 'function') return null;
        if (inKeyHotPath) {
            perfStats.queryCallsDuringKeyNav++;
        }
        return root.querySelector(selector);
    }

    function collectVisible(root, selector) {
        var raw = queryAllForCache(root, selector);
        var out = [];
        for (var i = 0; i < raw.length; i++) {
            if (isFastVisible(raw[i])) out.push(raw[i]);
        }
        return out;
    }

    function makeGeoItem(el, scrollerTop, scrollerScrollTop) {
        var r = getRectCached(el);
        var w = typeof r.width === 'number' ? r.width : (r.right - r.left);
        var h = typeof r.height === 'number' ? r.height : (r.bottom - r.top);
        return {
            el: el,
            left: r.left,
            right: typeof r.right === 'number' ? r.right : (r.left + w),
            top: r.top,
            bottom: typeof r.bottom === 'number' ? r.bottom : (r.top + h),
            cx: r.left + w / 2,
            cy: r.top + h / 2,
            docTop: (typeof scrollerTop === 'number' ? (r.top - scrollerTop + (scrollerScrollTop || 0)) : r.top)
        };
    }

    function computeGridRowStride(items, cols, defaultStride) {
        if (items.length > cols) {
            var t0 = items[0].offsetTop;
            var t1 = items[cols].offsetTop;
            if (typeof t0 === 'number' && typeof t1 === 'number' && t1 > t0) {
                return t1 - t0;
            }
        }
        return defaultStride;
    }

    // -------------------------------------------------------------------------
    // Tizen Hardware Key Registration
    // -------------------------------------------------------------------------
    function registerTvKeys() {
        try {
            if (window.tizen && window.tizen.tvinputdevice && window.tizen.tvinputdevice.registerKeyBatch) {
                window.tizen.tvinputdevice.registerKeyBatch([
                    'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop',
                    'MediaFastForward', 'MediaRewind',
                    'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue'
                ]);
            }
        } catch (e) {}
    }

    // -------------------------------------------------------------------------
    // Layer 1: DOM Resolution & Layout Cache Builders
    // -------------------------------------------------------------------------
    function getOverlayInfo() {
        var player = document.getElementById('player-view');
        if (player && (!player.style || player.style.display !== 'none')) {
            var errBox = document.getElementById('player-error');
            if (errBox && (!errBox.style || errBox.style.display !== 'none')) {
                return { mode: 'overlay', scopeId: 'player-error', root: errBox, scroller: null };
            }
            var osd = document.getElementById('player-osd') || player;
            return { mode: 'overlay', scopeId: 'player-osd', root: osd, scroller: null };
        }
        var modal = document.getElementById('detail-modal');
        if (modal && (!modal.style || modal.style.display !== 'none')) {
            return { mode: 'overlay', scopeId: 'detail', root: modal, scroller: modal };
        }
        return { mode: 'main', scopeId: null, root: null, scroller: null };
    }

    function getActiveViewInfo() {
        for (var i = 0; i < VIEW_SCOPES.length; i++) {
            var name = VIEW_SCOPES[i];
            var el = document.getElementById('view-' + name);
            if (el && hasClass(el, 'active')) {
                return { name: name, el: el };
            }
        }
        var active = typeof document.querySelector === 'function' ? queryOneForCache(document, '.view.active') : null;
        if (!active) return { name: null, el: null };
        var id = active.id || '';
        var derived = id.indexOf('view-') === 0 ? id.slice(5) : (id || 'custom');
        return { name: derived, el: active };
    }

    function indexBand(posMap, band, bandIdx) {
        var items = band.items;
        var cols = band.cols || 0;
        for (var i = 0; i < items.length; i++) {
            var row = (band.kind === 'grid' && cols > 0) ? Math.floor(i / cols) : 0;
            var col = (band.kind === 'grid' && cols > 0) ? (i % cols) : i;
            posMap.set(items[i], {
                bandIdx: bandIdx,
                itemIdx: i,
                row: row,
                col: col
            });
        }
    }

    function finalizeLayout(scopeId, viewName, root, scroller, bands, isFallback) {
        var posMap = makeIndexMap();
        var firstEl = null;
        for (var i = 0; i < bands.length; i++) {
            indexBand(posMap, bands[i], i);
            if (!firstEl && bands[i].items.length > 0) {
                firstEl = bands[i].items[0];
            }
        }
        return {
            scopeId: scopeId,
            viewName: viewName,
            root: root,
            scroller: scroller || null,
            bands: bands,
            posMap: posMap,
            firstEl: firstEl,
            isFallback: !!isFallback
        };
    }

    function buildGeoFallbackLayout(scopeId, viewName, root, scroller, items) {
        var scrollerTop = null;
        var scrollerScrollTop = 0;
        if (scroller) {
            scrollerTop = getRectCached(scroller).top;
            scrollerScrollTop = getScrollTop(scroller);
        }
        var geoItems = [];
        var cleanItems = [];
        for (var i = 0; i < items.length; i++) {
            var g = makeGeoItem(items[i], scrollerTop, scrollerScrollTop);
            geoItems.push(g);
            cleanItems.push(items[i]);
        }
        var bands = [];
        if (cleanItems.length > 0) {
            bands.push({
                kind: 'geo',
                items: cleanItems,
                geoItems: geoItems,
                top: 0,
                isFallback: true
            });
        }
        return finalizeLayout(scopeId, viewName, root, scroller, bands, true);
    }

    function buildTopbarLayout() {
        var topbar = document.getElementById('topbar');
        if (!topbar) return finalizeLayout('topbar', 'topbar', null, null, [], false);
        var btns = collectVisible(topbar, '.nav-btn');
        if (!btns.length) {
            btns = collectVisible(topbar, '.focusable');
        }
        var bands = [];
        if (btns.length) {
            bands.push({
                kind: 'row',
                items: btns,
                top: 0,
                isTopbar: true
            });
        }
        return finalizeLayout('topbar', 'topbar', topbar, null, bands, false);
    }

    function buildHomeLayout(viewEl) {
        var appMain = document.getElementById('app-main');
        var heroBanner = document.getElementById('hero-banner');
        var homeRows = document.getElementById('home-rows');

        // Generic geometric layout fallback for non-standard views
        if (!heroBanner && !homeRows) {
            var fallbackItems = collectVisible(viewEl, '.focusable');
            return buildGeoFallbackLayout('home', 'home', viewEl, appMain, fallbackItems);
        }

        var bands = [];

        // Band 0: Hero banner visible buttons
        if (heroBanner && isFastVisible(heroBanner)) {
            var heroBtns = [];
            for (var h = 0; h < HERO_BUTTON_IDS.length; h++) {
                var hb = document.getElementById(HERO_BUTTON_IDS[h]);
                if (hb && isFastVisible(hb)) {
                    heroBtns.push(hb);
                }
            }
            if (!heroBtns.length) {
                heroBtns = collectVisible(heroBanner, '.focusable');
            }
            if (heroBtns.length) {
                bands.push({
                    kind: 'row',
                    items: heroBtns,
                    top: 0,
                    sectionHeight: typeof heroBanner.offsetHeight === 'number' ? heroBanner.offsetHeight : 0,
                    isHero: true
                });
            }
        }

        // Bands 1..K: #home-rows .poster-row-section
        if (homeRows) {
            var sections = queryAllForCache(homeRows, '.poster-row-section');
            for (var s = 0; s < sections.length; s++) {
                var sectionEl = sections[s];
                var rowEl = queryOneForCache(sectionEl, '.poster-row');
                if (!rowEl) continue;

                var trackEl = queryOneForCache(rowEl, '.poster-row-track');
                var cardSource = trackEl || rowEl;
                var cards = collectVisible(cardSource, '.poster-card');
                if (!cards.length) {
                    cards = collectVisible(cardSource, '.focusable');
                }
                if (!cards.length) continue;

                // Cache track element reference for O(1) offset writes
                rowEl._trackEl = trackEl || rowEl;
                if (typeof rowEl._trackX !== 'number') {
                    rowEl._trackX = 0;
                }

                var sectionTop = getOffsetTopIn(sectionEl, appMain);
                var sectionHeight = typeof sectionEl.offsetHeight === 'number' ? sectionEl.offsetHeight : 0;

                bands.push({
                    kind: 'track-row',
                    items: cards,
                    rowEl: rowEl,
                    trackEl: trackEl || rowEl,
                    sectionEl: sectionEl,
                    top: sectionTop,
                    sectionHeight: sectionHeight
                });
            }
        }

        if (!bands.length) {
            var emptyFallback = collectVisible(viewEl, '.focusable');
            return buildGeoFallbackLayout('home', 'home', viewEl, appMain, emptyFallback);
        }

        return finalizeLayout('home', 'home', viewEl, appMain, bands, false);
    }

    function buildBrowseLayout(viewEl) {
        var appMain = document.getElementById('app-main');
        var filterMatrix = document.getElementById('filter-matrix');
        var browseGrid = document.getElementById('browse-grid');
        var loadMoreBtn = document.getElementById('browse-load-more');

        if (!filterMatrix && !browseGrid && !loadMoreBtn) {
            return buildGeoFallbackLayout('browse', 'browse', viewEl, appMain, collectVisible(viewEl, '.focusable'));
        }

        var bands = [];

        // Bands 0..4: 5 filter pill rows
        if (filterMatrix) {
            var pillRows = queryAllForCache(filterMatrix, '.filter-pills');
            for (var r = 0; r < pillRows.length; r++) {
                var pillsEl = pillRows[r];
                var pills = collectVisible(pillsEl, '.pill-btn');
                if (!pills.length) {
                    pills = collectVisible(pillsEl, '.focusable');
                }
                if (!pills.length) continue;
                var rowContainer = pillsEl.parentNode || pillsEl;
                bands.push({
                    kind: 'row',
                    items: pills,
                    top: getOffsetTopIn(rowContainer, appMain),
                    isFilter: true,
                    scrollRowEl: pillsEl
                });
            }
        }

        // Band 5: 6-column poster grid
        var gridTop = 0;
        var gridRowStride = DEFAULT_GRID_ROW_STRIDE;
        var gridCardCount = 0;
        if (browseGrid) {
            var cards = collectVisible(browseGrid, '.poster-card');
            if (!cards.length) {
                cards = collectVisible(browseGrid, '.focusable');
            }
            if (cards.length) {
                gridTop = getOffsetTopIn(browseGrid, appMain);
                gridRowStride = computeGridRowStride(cards, BROWSE_COLS, DEFAULT_GRID_ROW_STRIDE);
                gridCardCount = cards.length;
                bands.push({
                    kind: 'grid',
                    items: cards,
                    cols: BROWSE_COLS,
                    top: gridTop,
                    rowStride: gridRowStride
                });
            }
        }

        // Band 6: Load More button (if visible)
        if (loadMoreBtn && isFastVisible(loadMoreBtn)) {
            var lmTop = getOffsetTopIn(loadMoreBtn, appMain);
            if (!lmTop && gridCardCount > 0) {
                lmTop = gridTop + Math.ceil(gridCardCount / BROWSE_COLS) * gridRowStride;
            }
            bands.push({
                kind: 'single',
                items: [loadMoreBtn],
                top: lmTop
            });
        }

        return finalizeLayout('browse', 'browse', viewEl, appMain, bands, false);
    }

    function buildSearchLayout(viewEl) {
        var appMain = document.getElementById('app-main');
        var searchResults = document.getElementById('search-results');
        var barRow = queryOneForCache(viewEl, '.search-bar-row');
        var hotChips = document.getElementById('search-hot-chips');
        var recentChips = document.getElementById('search-recent-chips');

        if (!searchResults && !barRow && !hotChips && !recentChips) {
            return buildGeoFallbackLayout('search', 'search', viewEl, appMain, collectVisible(viewEl, '.focusable'));
        }

        var bands = [];

        // Upper half: geometric cache table built ONCE (0 live rect during arrow keys)
        var topFocusables = [];
        var topContainers = [barRow, hotChips, recentChips];
        for (var c = 0; c < topContainers.length; c++) {
            var box = topContainers[c];
            if (!box || !isFastVisible(box)) continue;
            var list = collectVisible(box, '.focusable');
            for (var j = 0; j < list.length; j++) {
                topFocusables.push(list[j]);
            }
        }
        if (topFocusables.length) {
            var scrollerTop = appMain ? getRectCached(appMain).top : null;
            var scrollerScrollTop = appMain ? getScrollTop(appMain) : 0;
            var geoItems = [];
            for (var g = 0; g < topFocusables.length; g++) {
                geoItems.push(makeGeoItem(topFocusables[g], scrollerTop, scrollerScrollTop));
            }
            bands.push({
                kind: 'geo',
                items: topFocusables,
                geoItems: geoItems,
                top: 0,
                isSearchHeader: true
            });
        }

        // Lower half: #search-results 6-column regular grid
        if (searchResults) {
            var cards = collectVisible(searchResults, '.poster-card');
            if (!cards.length) {
                cards = collectVisible(searchResults, '.focusable');
            }
            if (cards.length) {
                var gridTop = getOffsetTopIn(searchResults, appMain);
                var rowStride = computeGridRowStride(cards, SEARCH_COLS, DEFAULT_GRID_ROW_STRIDE);
                var colCenters = [];
                var sampleCols = Math.min(SEARCH_COLS, cards.length);
                for (var cc = 0; cc < sampleCols; cc++) {
                    var cr = getRectCached(cards[cc]);
                    colCenters.push(cr.left + ((typeof cr.width === 'number' ? cr.width : (cr.right - cr.left)) / 2));
                }
                bands.push({
                    kind: 'grid',
                    items: cards,
                    cols: SEARCH_COLS,
                    top: gridTop,
                    rowStride: rowStride,
                    colCenters: colCenters
                });
            }
        }

        return finalizeLayout('search', 'search', viewEl, appMain, bands, false);
    }

    function buildHistoryLayout(viewEl) {
        var appMain = document.getElementById('app-main');
        var clearBtn = document.getElementById('history-clear-btn');
        var historyGrid = document.getElementById('history-grid');

        if (!clearBtn && !historyGrid) {
            return buildGeoFallbackLayout('history', 'history', viewEl, appMain, collectVisible(viewEl, '.focusable'));
        }

        var bands = [];
        if (clearBtn && isFastVisible(clearBtn)) {
            bands.push({
                kind: 'single',
                items: [clearBtn],
                top: 0
            });
        }

        if (historyGrid) {
            var cards = collectVisible(historyGrid, '.poster-card');
            if (!cards.length) {
                cards = collectVisible(historyGrid, '.focusable');
            }
            if (cards.length) {
                bands.push({
                    kind: 'grid',
                    items: cards,
                    cols: HISTORY_COLS,
                    top: getOffsetTopIn(historyGrid, appMain),
                    rowStride: computeGridRowStride(cards, HISTORY_COLS, DEFAULT_GRID_ROW_STRIDE)
                });
            }
        }

        return finalizeLayout('history', 'history', viewEl, appMain, bands, false);
    }

    function buildStatusLayout(viewEl) {
        var appMain = document.getElementById('app-main');
        var items = collectVisible(viewEl, '.focusable');
        return buildGeoFallbackLayout('status', 'status', viewEl, appMain, items);
    }

    function buildDetailLayout(modalEl) {
        var actionsRow = queryOneForCache(modalEl, '.detail-actions');
        var sourcesWrap = document.getElementById('detail-sources');
        var epGrid = document.getElementById('detail-episodes');

        if (!actionsRow && !sourcesWrap && !epGrid) {
            return buildGeoFallbackLayout('detail', 'detail', modalEl, modalEl, collectVisible(modalEl, '.focusable'));
        }

        var bands = [];

        // Band 0: .detail-actions horizontal row
        if (actionsRow) {
            var actBtns = collectVisible(actionsRow, '.focusable');
            if (actBtns.length) {
                bands.push({
                    kind: 'row',
                    items: actBtns,
                    top: 0,
                    isDetailTop: true
                });
            }
        }

        // Band 1: #detail-sources wrapped .pill-btn (geo cache table)
        if (sourcesWrap) {
            var pills = collectVisible(sourcesWrap, '.pill-btn');
            if (!pills.length) {
                pills = collectVisible(sourcesWrap, '.focusable');
            }
            if (pills.length) {
                var modalTop = getRectCached(modalEl).top;
                var modalScroll = getScrollTop(modalEl);
                var geoItems = [];
                for (var i = 0; i < pills.length; i++) {
                    geoItems.push(makeGeoItem(pills[i], modalTop, modalScroll));
                }
                bands.push({
                    kind: 'geo',
                    items: pills,
                    geoItems: geoItems,
                    top: getOffsetTopIn(sourcesWrap, modalEl)
                });
            }
        }

        // Band 2: #detail-episodes 8-column regular grid
        if (epGrid) {
            var eps = collectVisible(epGrid, '.focusable');
            if (eps.length) {
                var epTop = getOffsetTopIn(epGrid, modalEl);
                var epStride = computeGridRowStride(eps, DETAIL_EP_COLS, DEFAULT_EP_ROW_STRIDE);
                var epColCenters = [];
                var sampleCols = Math.min(DETAIL_EP_COLS, eps.length);
                for (var ec = 0; ec < sampleCols; ec++) {
                    var er = getRectCached(eps[ec]);
                    epColCenters.push(er.left + ((typeof er.width === 'number' ? er.width : (er.right - er.left)) / 2));
                }
                bands.push({
                    kind: 'grid',
                    items: eps,
                    cols: DETAIL_EP_COLS,
                    top: epTop,
                    rowStride: epStride,
                    colCenters: epColCenters
                });
            }
        }

        return finalizeLayout('detail', 'detail', modalEl, modalEl, bands, false);
    }

    function buildPlayerLayout(scopeId, rootEl) {
        var isErr = scopeId === 'player-error';
        var container = isErr ? queryOneForCache(rootEl, '.error-actions') : document.getElementById('osd-controls');
        if (!container) {
            return buildGeoFallbackLayout(scopeId, scopeId, rootEl, null, collectVisible(rootEl, '.focusable'));
        }
        var items = collectVisible(container, '.focusable');
        if (!items.length) {
            return finalizeLayout(scopeId, scopeId, rootEl, null, [], false);
        }

        // Detect wrapping without live rect during key nav (check offsetTop once at cache build)
        var baseTop = items[0].offsetTop;
        var wrapped = false;
        if (typeof baseTop === 'number') {
            for (var i = 1; i < items.length; i++) {
                if (typeof items[i].offsetTop === 'number' && Math.abs(items[i].offsetTop - baseTop) > 24) {
                    wrapped = true;
                    break;
                }
            }
        }

        if (wrapped) {
            return buildGeoFallbackLayout(scopeId, scopeId, rootEl, null, items);
        }
        return finalizeLayout(scopeId, scopeId, rootEl, null, [{
            kind: 'row',
            items: items,
            top: 0
        }], false);
    }

    function buildLayout(scopeId, rootEl) {
        var prevHot = inKeyHotPath;
        inKeyHotPath = false; // Building a missing/invalidated cache is a cold-build, not a live scan
        var built;
        try {
            if (scopeId === 'topbar') {
                built = buildTopbarLayout();
            } else if (scopeId === 'home') {
                built = buildHomeLayout(rootEl);
            } else if (scopeId === 'browse') {
                built = buildBrowseLayout(rootEl);
            } else if (scopeId === 'search') {
                built = buildSearchLayout(rootEl);
            } else if (scopeId === 'history') {
                built = buildHistoryLayout(rootEl);
            } else if (scopeId === 'status') {
                built = buildStatusLayout(rootEl);
            } else if (scopeId === 'detail') {
                built = buildDetailLayout(rootEl);
            } else if (scopeId === 'player-osd' || scopeId === 'player-error') {
                built = buildPlayerLayout(scopeId, rootEl);
            } else {
                built = buildGeoFallbackLayout(scopeId, scopeId, rootEl, null, collectVisible(rootEl, '.focusable'));
            }
        } finally {
            inKeyHotPath = prevHot;
        }
        layoutCache[scopeId] = built;
        return built;
    }

    function getOrBuildLayout(scopeId, rootEl) {
        var cached = layoutCache[scopeId];
        if (cached && cached.root === rootEl) {
            return cached;
        }
        return buildLayout(scopeId, rootEl);
    }

    function invalidateLayoutCache(scopeId) {
        if (!scopeId) {
            layoutCache = {};
            return;
        }
        if (scopeId === 'player') {
            delete layoutCache['player-osd'];
            delete layoutCache['player-error'];
            return;
        }
        delete layoutCache[scopeId];
    }

    // -------------------------------------------------------------------------
    // Layer 2: O(1) Geometry, Track Offset & Cinema Scroll Calculation
    // -------------------------------------------------------------------------
    function computeTrackOffset(col, count) {
        if (count <= 0) return 0;
        var maxTx = Math.max(0, count * CARD_STRIDE - CARD_GAP - VIEWPORT_W);
        if (col <= 1) return 0;
        return Math.min(maxTx, (col - 1) * CARD_STRIDE);
    }

    function pickBestFromCache(fromGeo, geoItems, dir) {
        if (!fromGeo || !geoItems || !geoItems.length) return null;
        var fcX = fromGeo.cx;
        var fcY = fromGeo.cy;
        var best = null;
        var bestScore = Infinity;

        for (var i = 0; i < geoItems.length; i++) {
            var g = geoItems[i];
            if (g.el === fromGeo.el) continue;
            var dx = g.cx - fcX;
            var dy = g.cy - fcY;

            var valid = false;
            var primary = 0;
            var secondary = 0;

            if (dir === 'right') {
                valid = dx > 4;
                primary = dx;
                secondary = Math.abs(dy);
            } else if (dir === 'left') {
                valid = dx < -4;
                primary = -dx;
                secondary = Math.abs(dy);
            } else if (dir === 'down') {
                valid = dy > 10;
                primary = dy;
                secondary = Math.abs(dx);
            } else if (dir === 'up') {
                valid = dy < -10;
                primary = -dy;
                secondary = Math.abs(dx);
            }
            if (!valid) continue;

            var weight = (dir === 'left' || dir === 'right') ? 4.0 : 1.6;
            var score = primary + secondary * weight;
            if (score < bestScore) {
                bestScore = score;
                best = g.el;
            }
        }
        return best;
    }

    function pickClosestGeoToX(geoItems, targetX, preferBottom) {
        if (!geoItems || !geoItems.length) return null;
        var bestY = preferBottom ? -Infinity : Infinity;
        for (var i = 0; i < geoItems.length; i++) {
            if (preferBottom) {
                if (geoItems[i].cy > bestY) bestY = geoItems[i].cy;
            } else {
                if (geoItems[i].cy < bestY) bestY = geoItems[i].cy;
            }
        }
        var best = geoItems[0].el;
        var bestDx = Infinity;
        for (var j = 0; j < geoItems.length; j++) {
            if (Math.abs(geoItems[j].cy - bestY) <= 44) {
                var dx = Math.abs(geoItems[j].cx - targetX);
                if (dx < bestDx) {
                    bestDx = dx;
                    best = geoItems[j].el;
                }
            }
        }
        return best;
    }

    function pickClosestColForX(gridBand, targetX) {
        var cols = gridBand.cols || 1;
        var count = gridBand.items.length;
        var centers = gridBand.colCenters;
        if (!centers || !centers.length) return 0;
        var bestCol = 0;
        var bestDx = Infinity;
        for (var c = 0; c < centers.length && c < cols && c < count; c++) {
            var dx = Math.abs(centers[c] - targetX);
            if (dx < bestDx) {
                bestDx = dx;
                bestCol = c;
            }
        }
        return bestCol;
    }

    function computeBandScrollTop(layout, band, pos) {
        if (!layout || !layout.scroller || !band) return null;
        if (layout.isFallback || band.isFallback) return null;

        if (layout.scopeId === 'home') {
            if (band.isHero || pos.bandIdx === 0) return 0;
            return Math.max(0, band.top - HOME_BAND_OFFSET);
        }
        if (layout.scopeId === 'browse') {
            if (band.isFilter) return 0;
            if (band.kind === 'grid') {
                return Math.max(0, band.top + pos.row * band.rowStride - GRID_ROW_OFFSET);
            }
            return Math.max(0, band.top - GRID_ROW_OFFSET);
        }
        if (layout.scopeId === 'search') {
            if (band.isSearchHeader || band.kind === 'geo') return 0;
            if (band.kind === 'grid') {
                return Math.max(0, band.top + pos.row * band.rowStride - GRID_ROW_OFFSET);
            }
            return 0;
        }
        if (layout.scopeId === 'history') {
            if (band.kind === 'grid') {
                return Math.max(0, band.top + pos.row * band.rowStride - GRID_ROW_OFFSET);
            }
            return 0;
        }
        if (layout.scopeId === 'detail') {
            if (band.isDetailTop || pos.bandIdx === 0) return 0;
            if (band.kind === 'grid') {
                return Math.max(0, band.top + pos.row * band.rowStride - GRID_ROW_OFFSET);
            }
            return Math.max(0, band.top - DETAIL_SECTION_OFFSET);
        }
        if (layout.scopeId === 'status' && band.kind === 'geo') {
            var geo = band.geoItems[pos.itemIdx];
            if (!geo) return null;
            return geo.docTop < 160 ? 0 : Math.max(0, geo.docTop - GRID_ROW_OFFSET);
        }
        return null;
    }

    function clampScrollTopForScroller(scrollerEl, topPx, requireDimensions) {
        if (!scrollerEl) return null;
        var hasDims = (
            typeof scrollerEl.scrollHeight === 'number' &&
            typeof scrollerEl.clientHeight === 'number' &&
            scrollerEl.scrollHeight >= 0 &&
            scrollerEl.clientHeight >= 0
        );
        if (!hasDims) {
            if (requireDimensions) return null;
            return Math.max(0, Math.round(topPx));
        }
        var maxScroll = Math.max(0, scrollerEl.scrollHeight - scrollerEl.clientHeight);
        return Math.max(0, Math.min(maxScroll, Math.round(topPx)));
    }

    function getScrollTop(scrollerEl) {
        if (!scrollerEl) return 0;
        if (typeof scrollerEl._whtvScrollTop === 'number') {
            return scrollerEl._whtvScrollTop;
        }
        return typeof scrollerEl.scrollTop === 'number' ? scrollerEl.scrollTop : 0;
    }

    function inferViewNameForScroller(scrollerEl) {
        if (!scrollerEl) return null;
        if (scrollerEl.id === 'detail-modal') return 'detail';
        var active = getActiveViewInfo();
        return active.name;
    }

    function writeScrollTopImmediate(scrollerEl, topPx, viewName, requireDimensions) {
        var clamped = clampScrollTopForScroller(scrollerEl, topPx, requireDimensions);
        if (clamped === null) return;
        var prev = getScrollTop(scrollerEl);
        scrollerEl._whtvScrollTop = clamped;
        scrollerEl.scrollTop = clamped;
        if (prev !== clamped && handlers.onScrollChange) {
            try {
                handlers.onScrollChange(viewName || inferViewNameForScroller(scrollerEl), clamped);
            } catch (e) {}
        }
    }

    function setScrollTop(scrollerEl, topPx) {
        if (!scrollerEl) return;
        // Cancel any queued scroll targeting the same scroller
        if (pendingFrame.scroll && pendingFrame.scroll.scroller === scrollerEl) {
            pendingFrame.scroll = null;
        }
        writeScrollTopImmediate(scrollerEl, topPx, inferViewNameForScroller(scrollerEl), false);
    }

    function getRowTrackOffset(rowEl) {
        if (!rowEl) return 0;
        return typeof rowEl._trackX === 'number' ? rowEl._trackX : 0;
    }

    function applyTrackTransformImmediate(rowEl, trackEl, txPx, immediate) {
        if (!rowEl) return;
        var target = trackEl || rowEl._trackEl || rowEl;
        var clamped = Math.max(0, Math.round(txPx || 0));
        rowEl._trackX = clamped;

        if (immediate) {
            safeClearTimeout(target._whtvTransTimer);
            target._whtvTransTimer = null;
            removeClass(target, 'is-translating');
            addClass(target, 'no-anim');
            if (target.style) {
                target.style.transform = 'translate3d(' + (-clamped) + 'px, 0, 0)';
            }
            safeClearTimeout(target._whtvNoAnimTimer);
            if (hasRaf()) {
                window.requestAnimationFrame(function () {
                    removeClass(target, 'no-anim');
                });
            } else {
                target._whtvNoAnimTimer = safeSetTimeout(function () {
                    target._whtvNoAnimTimer = null;
                    removeClass(target, 'no-anim');
                }, 16);
            }
            return;
        }

        removeClass(target, 'no-anim');
        addClass(target, 'is-translating');
        if (target.style) {
            target.style.transform = 'translate3d(' + (-clamped) + 'px, 0, 0)';
        }
        safeClearTimeout(target._whtvTransTimer);
        target._whtvTransTimer = safeSetTimeout(function () {
            target._whtvTransTimer = null;
            removeClass(target, 'is-translating');
        }, TRANSLATING_RELEASE_MS);
    }

    function queueTrackOffset(rowEl, trackEl, txPx, immediate) {
        if (!rowEl) return;
        var target = trackEl || rowEl._trackEl || rowEl;
        var clamped = Math.max(0, Math.round(txPx || 0));
        rowEl._trackX = clamped;

        if (immediate) {
            // Remove any pending animated update for the same row
            for (var i = pendingFrame.tracks.length - 1; i >= 0; i--) {
                if (pendingFrame.tracks[i].rowEl === rowEl) {
                    pendingFrame.tracks.splice(i, 1);
                }
            }
            applyTrackTransformImmediate(rowEl, target, clamped, true);
            return;
        }

        for (var j = 0; j < pendingFrame.tracks.length; j++) {
            if (pendingFrame.tracks[j].rowEl === rowEl) {
                pendingFrame.tracks[j].trackEl = target;
                pendingFrame.tracks[j].txPx = clamped;
                pendingFrame.tracks[j].immediate = false;
                return;
            }
        }
        pendingFrame.tracks.push({
            rowEl: rowEl,
            trackEl: target,
            txPx: clamped,
            immediate: false
        });
    }

    function setRowTrackOffset(rowEl, txPx, immediate) {
        if (!rowEl) return;
        var trackEl = rowEl._trackEl;
        if (!trackEl && typeof rowEl.querySelector === 'function') {
            trackEl = rowEl.querySelector('.poster-row-track') || rowEl;
            rowEl._trackEl = trackEl;
        }
        if (!trackEl) trackEl = rowEl;

        if (immediate || !hasRaf()) {
            queueTrackOffset(rowEl, trackEl, txPx, !!immediate);
            if (!immediate) {
                commitPendingFrame();
            }
            return;
        }
        queueTrackOffset(rowEl, trackEl, txPx, false);
        schedulePendingFrame();
    }

    // -------------------------------------------------------------------------
    // Layer 3: Single-Frame rAF Coalescing & Velocity Sensing
    // -------------------------------------------------------------------------
    function commitPendingFrame() {
        pendingFrame.scheduled = false;
        pendingFrame.rafId = null;

        // 1. Apply .focused visual transition
        if (pendingFrame.hasFocusUpdate) {
            var prevEl = pendingFrame.prevFocusEl;
            var nextEl = pendingFrame.nextFocusEl;
            pendingFrame.hasFocusUpdate = false;
            pendingFrame.prevFocusEl = null;
            pendingFrame.nextFocusEl = null;

            if (prevEl && prevEl !== nextEl) {
                removeClass(prevEl, 'focused');
            }
            if (committedFocusEl && committedFocusEl !== nextEl && committedFocusEl !== prevEl) {
                removeClass(committedFocusEl, 'focused');
            }
            if (nextEl) {
                addClass(nextEl, 'focused');
            }
            committedFocusEl = nextEl || null;
        }

        // 2. Apply GPU track translate3d updates
        if (pendingFrame.tracks.length) {
            var tracks = pendingFrame.tracks;
            pendingFrame.tracks = [];
            for (var i = 0; i < tracks.length; i++) {
                applyTrackTransformImmediate(tracks[i].rowEl, tracks[i].trackEl, tracks[i].txPx, tracks[i].immediate);
            }
        }

        // 3. Apply vertical scroll position
        if (pendingFrame.scroll) {
            var s = pendingFrame.scroll;
            pendingFrame.scroll = null;
            writeScrollTopImmediate(s.scroller, s.topPx, s.viewName, true);
        }
    }

    function schedulePendingFrame() {
        if (!hasRaf()) {
            commitPendingFrame();
            return;
        }
        if (pendingFrame.scheduled) return;
        pendingFrame.scheduled = true;
        pendingFrame.rafId = window.requestAnimationFrame(commitPendingFrame);
    }

    function flushPendingFrame() {
        if (pendingFrame.rafId !== null && typeof window.cancelAnimationFrame === 'function') {
            window.cancelAnimationFrame(pendingFrame.rafId);
        }
        commitPendingFrame();
    }

    function markRapidNavigation() {
        if (!isRapid) {
            isRapid = true;
            if (document.body) addClass(document.body, 'nav-rapid');
            if (handlers.onNavigationVelocity) {
                try { handlers.onNavigationVelocity(true); } catch (e) {}
            }
        }
        safeClearTimeout(rapidTimer);
        rapidTimer = safeSetTimeout(function () {
            rapidTimer = null;
            isRapid = false;
            if (document.body) removeClass(document.body, 'nav-rapid');
            if (handlers.onNavigationVelocity) {
                try { handlers.onNavigationVelocity(false); } catch (e) {}
            }
        }, RAPID_RELEASE_MS);
    }

    function isRapidMoving() {
        return isRapid;
    }

    // -------------------------------------------------------------------------
    // Focus API
    // -------------------------------------------------------------------------
    function focusElementWithPlan(el, shouldScroll, layout, pos, trackTxOverride) {
        if (!el) return;
        var useRaf = hasRaf() && shouldScroll !== false;

        if (!pendingFrame.hasFocusUpdate) {
            pendingFrame.prevFocusEl = committedFocusEl || currentEl;
            pendingFrame.hasFocusUpdate = true;
        }
        pendingFrame.nextFocusEl = el;
        currentEl = el; // Always synchronous so getCurrent() is immediately fresh

        if (shouldScroll !== false) {
            if (!layout || !pos) {
                // Best-effort lookup in existing warm cache only (no DOM scan)
                var resolved = findInWarmCaches(el);
                if (resolved) {
                    layout = resolved.layout;
                    pos = resolved.pos;
                }
            }

            if (layout && pos) {
                var band = layout.bands[pos.bandIdx];
                if (band && band.kind === 'track-row') {
                    var tx = typeof trackTxOverride === 'number'
                        ? trackTxOverride
                        : computeTrackOffset(pos.col, band.items.length);
                    queueTrackOffset(band.rowEl, band.trackEl, tx, false);
                }
                var targetTop = computeBandScrollTop(layout, band, pos);
                if (targetTop !== null && layout.scroller) {
                    pendingFrame.scroll = {
                        scroller: layout.scroller,
                        topPx: targetTop,
                        viewName: layout.viewName
                    };
                }
            }
        }

        if (useRaf) {
            schedulePendingFrame();
        } else {
            commitPendingFrame();
        }

        if (handlers.onFocusChange) {
            try { handlers.onFocusChange(currentEl); } catch (e) {}
        }
    }

    function findInWarmCaches(el) {
        var ov = getOverlayInfo();
        if (ov.mode === 'overlay') {
            var ovLayout = layoutCache[ov.scopeId];
            if (ovLayout) {
                var ovPos = ovLayout.posMap.get(el);
                if (ovPos) return { layout: ovLayout, pos: ovPos };
            }
            return null;
        }
        var tb = layoutCache.topbar;
        if (tb) {
            var tbPos = tb.posMap.get(el);
            if (tbPos) return { layout: tb, pos: tbPos };
        }
        var av = getActiveViewInfo();
        if (av.name && layoutCache[av.name]) {
            var avLayout = layoutCache[av.name];
            var avPos = avLayout.posMap.get(el);
            if (avPos) return { layout: avLayout, pos: avPos };
        }
        return null;
    }

    function setFocus(el, shouldScroll) {
        if (!el) return;
        focusElementWithPlan(el, shouldScroll, null, null, null);
    }

    function clearFocusVisual() {
        if (pendingFrame.rafId !== null && typeof window.cancelAnimationFrame === 'function') {
            window.cancelAnimationFrame(pendingFrame.rafId);
            pendingFrame.rafId = null;
        }
        pendingFrame.scheduled = false;
        pendingFrame.hasFocusUpdate = false;
        pendingFrame.prevFocusEl = null;
        pendingFrame.nextFocusEl = null;

        if (committedFocusEl) {
            removeClass(committedFocusEl, 'focused');
            committedFocusEl = null;
        }
        if (currentEl) {
            removeClass(currentEl, 'focused');
            currentEl = null;
        }
        if (handlers.onFocusChange) {
            try { handlers.onFocusChange(null); } catch (e) {}
        }
    }

    function focusFirstIn(container) {
        if (!container) return null;
        var matchedScope = null;
        var id = container.id || '';
        if (id === 'topbar') matchedScope = 'topbar';
        else if (id === 'detail-modal') matchedScope = 'detail';
        else if (id === 'player-error') matchedScope = 'player-error';
        else if (id === 'player-osd') matchedScope = 'player-osd';
        else if (id.indexOf('view-') === 0) matchedScope = id.slice(5);

        if (matchedScope) {
            var layout = getOrBuildLayout(matchedScope, container);
            if (layout && layout.firstEl) {
                focusElementWithPlan(layout.firstEl, false, layout, layout.posMap.get(layout.firstEl), null);
                return layout.firstEl;
            }
            return null;
        }

        var list = collectVisible(container, '.focusable');
        if (list.length) {
            setFocus(list[0], false);
            return list[0];
        }
        return null;
    }

    function isInTopbar(el) {
        var target = arguments.length ? el : currentEl;
        if (!target) return false;
        var topbar = document.getElementById('topbar');
        return !!(topbar && typeof topbar.contains === 'function' && topbar.contains(target));
    }

    function focusTopbarActive(topbarLayout) {
        if (!topbarLayout || !topbarLayout.bands.length) return;
        var btns = topbarLayout.bands[0].items;
        var target = btns[0];
        for (var i = 0; i < btns.length; i++) {
            if (hasClass(btns[i], 'active')) {
                target = btns[i];
                break;
            }
        }
        focusElementWithPlan(target, false, topbarLayout, topbarLayout.posMap.get(target), null);
    }

    // -------------------------------------------------------------------------
    // Movement Logic (Zero live DOM scans / zero live getBoundingClientRect)
    // -------------------------------------------------------------------------
    function moveWithinBand(layout, band, pos, dir) {
        var items = band.items;
        var len = items.length;
        if (!len) return { moved: false, exit: null };

        if (band.kind === 'single') {
            if (dir === 'up') return { moved: false, exit: 'up' };
            if (dir === 'down') return { moved: false, exit: 'down' };
            return { moved: true, target: null };
        }

        if (band.kind === 'row' || band.kind === 'track-row') {
            if (dir === 'left' || dir === 'right') {
                var nextIdx = dir === 'right' ? pos.itemIdx + 1 : pos.itemIdx - 1;
                if (nextIdx >= 0 && nextIdx < len) {
                    var tx = band.kind === 'track-row' ? computeTrackOffset(nextIdx, len) : null;
                    focusElementWithPlan(items[nextIdx], true, layout, {
                        bandIdx: pos.bandIdx,
                        itemIdx: nextIdx,
                        row: 0,
                        col: nextIdx
                    }, tx);
                }
                return { moved: true };
            }
            return { moved: false, exit: dir };
        }

        if (band.kind === 'grid') {
            var cols = band.cols || 1;
            var curIdx = pos.itemIdx;
            var row = pos.row;
            var col = pos.col;

            if (dir === 'left') {
                if (col > 0) {
                    var lIdx = curIdx - 1;
                    focusElementWithPlan(items[lIdx], true, layout, { bandIdx: pos.bandIdx, itemIdx: lIdx, row: row, col: col - 1 }, null);
                }
                return { moved: true };
            }
            if (dir === 'right') {
                if (col < cols - 1 && curIdx + 1 < len) {
                    var rIdx = curIdx + 1;
                    focusElementWithPlan(items[rIdx], true, layout, { bandIdx: pos.bandIdx, itemIdx: rIdx, row: row, col: col + 1 }, null);
                }
                return { moved: true };
            }
            if (dir === 'up') {
                if (row > 0) {
                    var uIdx = curIdx - cols;
                    focusElementWithPlan(items[uIdx], true, layout, { bandIdx: pos.bandIdx, itemIdx: uIdx, row: row - 1, col: col }, null);
                    return { moved: true };
                }
                return { moved: false, exit: 'up' };
            }
            if (dir === 'down') {
                var totalRows = Math.ceil(len / cols);
                if (row < totalRows - 1) {
                    var dIdx = Math.min(len - 1, curIdx + cols);
                    var dRow = Math.floor(dIdx / cols);
                    var dCol = dIdx % cols;
                    focusElementWithPlan(items[dIdx], true, layout, { bandIdx: pos.bandIdx, itemIdx: dIdx, row: dRow, col: dCol }, null);
                    return { moved: true };
                }
                return { moved: false, exit: 'down' };
            }
        }

        if (band.kind === 'geo') {
            var fromGeo = band.geoItems[pos.itemIdx];
            var nextEl = pickBestFromCache(fromGeo, band.geoItems, dir);
            if (nextEl) {
                focusElementWithPlan(nextEl, true, layout, layout.posMap.get(nextEl), null);
                return { moved: true };
            }
            if (dir === 'up' || dir === 'down') {
                return { moved: false, exit: dir };
            }
            return { moved: true };
        }

        return { moved: false, exit: dir };
    }

    function moveBetweenBands(layout, curBand, curPos, dir) {
        var nextBandIdx = dir === 'down' ? curPos.bandIdx + 1 : curPos.bandIdx - 1;
        if (nextBandIdx < 0 || nextBandIdx >= layout.bands.length) {
            return false;
        }
        var nextBand = layout.bands[nextBandIdx];
        if (!nextBand.items.length) return false;

        var targetIdx = 0;
        var trackTx = null;

        if (nextBand.kind === 'track-row') {
            var nextTx = getRowTrackOffset(nextBand.rowEl);
            if (curBand.kind === 'track-row') {
                // Visual column slot preservation across home rows
                var curTx = getRowTrackOffset(curBand.rowEl);
                var visualSlot = Math.round((curPos.col * CARD_STRIDE - curTx) / CARD_STRIDE);
                if (visualSlot < 0) visualSlot = 0;
                targetIdx = Math.round(nextTx / CARD_STRIDE) + visualSlot;
            } else {
                targetIdx = nextTx > 0 ? Math.round(nextTx / CARD_STRIDE) : 0;
            }
            targetIdx = Math.max(0, Math.min(nextBand.items.length - 1, targetIdx));
            trackTx = computeTrackOffset(targetIdx, nextBand.items.length);
        } else if (nextBand.kind === 'grid') {
            var cols = nextBand.cols || 1;
            if (dir === 'down') {
                // Entering grid from above
                if (curBand.kind === 'geo' && curBand.geoItems[curPos.itemIdx]) {
                    targetIdx = pickClosestColForX(nextBand, curBand.geoItems[curPos.itemIdx].cx);
                } else {
                    targetIdx = Math.min(nextBand.items.length - 1, Math.min(cols - 1, curPos.col));
                }
            } else {
                // Entering grid from below (last row)
                var lastRowStart = Math.floor((nextBand.items.length - 1) / cols) * cols;
                targetIdx = Math.min(nextBand.items.length - 1, lastRowStart + Math.min(cols - 1, curPos.col));
            }
        } else if (nextBand.kind === 'geo') {
            var refX = 0;
            if (curBand.kind === 'grid' && curBand.colCenters && curBand.colCenters[curPos.col] !== undefined) {
                refX = curBand.colCenters[curPos.col];
            } else if (curBand.kind === 'geo' && curBand.geoItems[curPos.itemIdx]) {
                refX = curBand.geoItems[curPos.itemIdx].cx;
            }
            var chosen = refX > 0
                ? pickClosestGeoToX(nextBand.geoItems, refX, dir === 'up')
                : nextBand.items[0];
            targetIdx = Math.max(0, nextBand.items.indexOf(chosen));
        } else if (nextBand.kind === 'row') {
            if (curBand.kind === 'row') {
                targetIdx = Math.min(nextBand.items.length - 1, curPos.col);
            } else {
                targetIdx = 0;
            }
        } else {
            targetIdx = 0;
        }

        var targetEl = nextBand.items[targetIdx];
        focusElementWithPlan(targetEl, true, layout, layout.posMap.get(targetEl), trackTx);
        return true;
    }

    function moveMain(dir) {
        var topbar = document.getElementById('topbar');
        var active = getActiveViewInfo();
        var viewLayout = active.el ? getOrBuildLayout(active.name, active.el) : null;

        // 1. Inside #topbar
        if (currentEl && topbar && typeof topbar.contains === 'function' && topbar.contains(currentEl)) {
            var topbarLayout = getOrBuildLayout('topbar', topbar);
            if (!topbarLayout || !topbarLayout.bands.length) return;
            var tbPos = topbarLayout.posMap.get(currentEl);
            if (!tbPos) {
                topbarLayout = buildLayout('topbar', topbar);
                tbPos = topbarLayout.posMap.get(currentEl);
            }

            if (dir === 'left' || dir === 'right') {
                if (!tbPos) return;
                var btns = topbarLayout.bands[0].items;
                var nextIdx = dir === 'right' ? tbPos.itemIdx + 1 : tbPos.itemIdx - 1;
                if (nextIdx >= 0 && nextIdx < btns.length) {
                    var nextBtn = btns[nextIdx];
                    focusElementWithPlan(nextBtn, false, topbarLayout, { bandIdx: 0, itemIdx: nextIdx, row: 0, col: nextIdx }, null);
                    if (handlers.onTopbarFocus) {
                        try { handlers.onTopbarFocus(nextBtn, getAttr(nextBtn, 'data-view')); } catch (e) {}
                    }
                }
                return;
            }

            if (dir === 'down') {
                var activeViewName = active.name || (tbPos ? getAttr(currentEl, 'data-view') : null);
                var remembered = null;
                if (handlers.onBeforeEnterContent) {
                    try { remembered = handlers.onBeforeEnterContent(activeViewName); } catch (e) {}
                }
                if (remembered && active.el && typeof active.el.contains === 'function' && active.el.contains(remembered) && isFastVisible(remembered)) {
                    var remPos = viewLayout ? viewLayout.posMap.get(remembered) : null;
                    if (!remPos && viewLayout) {
                        viewLayout = buildLayout(active.name, active.el);
                        remPos = viewLayout.posMap.get(remembered);
                    }
                    // Never reset scrollTop to 0!
                    focusElementWithPlan(remembered, true, viewLayout, remPos, null);
                    return;
                }
                if (viewLayout && viewLayout.firstEl) {
                    focusElementWithPlan(viewLayout.firstEl, true, viewLayout, viewLayout.posMap.get(viewLayout.firstEl), null);
                }
                return;
            }
            return;
        }

        // 2. Inside active content view
        if (!currentEl || !active.el || (typeof active.el.contains === 'function' && !active.el.contains(currentEl))) {
            if (viewLayout && viewLayout.firstEl) {
                focusElementWithPlan(viewLayout.firstEl, true, viewLayout, viewLayout.posMap.get(viewLayout.firstEl), null);
            } else if (topbar) {
                focusTopbarActive(getOrBuildLayout('topbar', topbar));
            }
            return;
        }

        if (!viewLayout || !viewLayout.bands.length) return;
        var pos = viewLayout.posMap.get(currentEl);
        if (!pos) {
            // Safe recovery when an element was appended dynamically without invalidateLayoutCache
            viewLayout = buildLayout(active.name, active.el);
            pos = viewLayout.posMap.get(currentEl);
            if (!pos) {
                if (viewLayout.firstEl) {
                    focusElementWithPlan(viewLayout.firstEl, true, viewLayout, viewLayout.posMap.get(viewLayout.firstEl), null);
                }
                return;
            }
        }

        var band = viewLayout.bands[pos.bandIdx];
        var res = moveWithinBand(viewLayout, band, pos, dir);
        if (res.moved) return;

        if (moveBetweenBands(viewLayout, band, pos, dir)) {
            return;
        }

        // Pressing UP at the very top of activeView returns cleanly to #topbar active tab
        if (dir === 'up' && topbar) {
            focusTopbarActive(getOrBuildLayout('topbar', topbar));
        }
    }

    function moveOverlay(ov, dir) {
        var layout = getOrBuildLayout(ov.scopeId, ov.root);
        if (!layout || !layout.bands.length) return;

        if (!currentEl || (typeof ov.root.contains === 'function' && !ov.root.contains(currentEl))) {
            if (layout.firstEl) {
                focusElementWithPlan(layout.firstEl, true, layout, layout.posMap.get(layout.firstEl), null);
            }
            return;
        }

        var pos = layout.posMap.get(currentEl);
        if (!pos) {
            layout = buildLayout(ov.scopeId, ov.root);
            pos = layout.posMap.get(currentEl);
            if (!pos) {
                if (layout.firstEl) {
                    focusElementWithPlan(layout.firstEl, true, layout, layout.posMap.get(layout.firstEl), null);
                }
                return;
            }
        }

        var band = layout.bands[pos.bandIdx];
        var res = moveWithinBand(layout, band, pos, dir);
        if (res.moved) return;

        moveBetweenBands(layout, band, pos, dir);
    }

    // -------------------------------------------------------------------------
    // Keyboard Event Handlers
    // -------------------------------------------------------------------------
    function handleKeyDown(ev) {
        var code = ev.keyCode;
        var activeTag = document.activeElement ? document.activeElement.tagName : '';
        var isTyping = activeTag === 'INPUT' || activeTag === 'TEXTAREA';

        if (code === 10009 || code === 27 || (code === 8 && !isTyping)) {
            ev.preventDefault();
            if (isTyping && document.activeElement) {
                document.activeElement.blur();
            }
            handlers.onBack();
            return;
        }

        if (code === 10252 || code === 415 || code === 19 || code === 413 || code === 417 || code === 412) {
            ev.preventDefault();
            handlers.onMedia(code);
            return;
        }

        if (isTyping) {
            if (code === 13) {
                document.activeElement.blur();
                if (currentEl) {
                    var submitEv = new CustomEvent('whtv-input-enter', { bubbles: true });
                    currentEl.dispatchEvent(submitEv);
                }
            }
            return;
        }

        if (code === 37 || code === 38 || code === 39 || code === 40) {
            ev.preventDefault();
            var dir = DIR_MAP[code];

            if (handlers.onArrowOverride && handlers.onArrowOverride(dir, !!ev.repeat)) {
                return;
            }

            handlers.onUserActivity();
            markRapidNavigation();

            var t0 = nowMs();
            inKeyHotPath = true;
            try {
                var ov = getOverlayInfo();
                if (ov.mode === 'overlay') {
                    moveOverlay(ov, dir);
                } else {
                    moveMain(dir);
                }
            } finally {
                inKeyHotPath = false;
                var dt = Math.max(0, nowMs() - t0);
                perfStats.keyCount++;
                perfStats.totalKeyMs += dt;
                if (dt > perfStats.maxKeyMs) perfStats.maxKeyMs = dt;
            }
            return;
        }

        if (code === 13) {
            ev.preventDefault();
            if (handlers.onEnterOverride && handlers.onEnterOverride()) {
                return;
            }
            handlers.onUserActivity();
            if (currentEl) {
                if (currentEl.tagName === 'INPUT') {
                    currentEl.focus();
                } else {
                    currentEl.click();
                }
            }
        }
    }

    function handleKeyUp(ev) {
        var code = ev.keyCode;
        if (!handlers.onArrowUpOverride) return;
        if (code === 37 || code === 412) {
            handlers.onArrowUpOverride('left');
        } else if (code === 39 || code === 417) {
            handlers.onArrowUpOverride('right');
        }
    }

    function init(opts) {
        if (opts) {
            if (opts.onBack) handlers.onBack = opts.onBack;
            if (opts.onMedia) handlers.onMedia = opts.onMedia;
            if (opts.onUserActivity) handlers.onUserActivity = opts.onUserActivity;
            if (opts.onFocusChange) handlers.onFocusChange = opts.onFocusChange;
            if (opts.onArrowOverride) handlers.onArrowOverride = opts.onArrowOverride;
            if (opts.onArrowUpOverride) handlers.onArrowUpOverride = opts.onArrowUpOverride;
            if (opts.onEnterOverride) handlers.onEnterOverride = opts.onEnterOverride;
            if (opts.onTopbarFocus) handlers.onTopbarFocus = opts.onTopbarFocus;
            if (opts.onBeforeEnterContent) handlers.onBeforeEnterContent = opts.onBeforeEnterContent;
            if (opts.onNavigationVelocity) handlers.onNavigationVelocity = opts.onNavigationVelocity;
            if (opts.onScrollChange) handlers.onScrollChange = opts.onScrollChange;
        }
        registerTvKeys();
        document.addEventListener('keydown', handleKeyDown);
        document.addEventListener('keyup', handleKeyUp);
    }

    function exitApp() {
        try {
            if (window.tizen && window.tizen.application) {
                window.tizen.application.getCurrentApplication().exit();
            }
        } catch (e) {}
    }

    function getPerfStats() {
        return {
            keyCount: perfStats.keyCount,
            totalKeyMs: perfStats.totalKeyMs,
            maxKeyMs: perfStats.maxKeyMs,
            rectCallsDuringKeyNav: perfStats.rectCallsDuringKeyNav,
            queryCallsDuringKeyNav: perfStats.queryCallsDuringKeyNav
        };
    }

    function resetPerfStats() {
        perfStats.keyCount = 0;
        perfStats.totalKeyMs = 0;
        perfStats.maxKeyMs = 0;
        perfStats.rectCallsDuringKeyNav = 0;
        perfStats.queryCallsDuringKeyNav = 0;
    }

    window.WHTVNav = {
        init: init,
        setFocus: setFocus,
        clearFocusVisual: clearFocusVisual,
        getCurrent: function () { return currentEl; },
        focusFirstIn: focusFirstIn,
        exitApp: exitApp,
        invalidateLayoutCache: invalidateLayoutCache,
        setRowTrackOffset: setRowTrackOffset,
        getRowTrackOffset: getRowTrackOffset,
        getScrollTop: getScrollTop,
        setScrollTop: setScrollTop,
        isInTopbar: isInTopbar,
        isRapidMoving: isRapidMoving,
        flushPendingFrame: flushPendingFrame,
        getPerfStats: getPerfStats,
        resetPerfStats: resetPerfStats
    };
})(window);
