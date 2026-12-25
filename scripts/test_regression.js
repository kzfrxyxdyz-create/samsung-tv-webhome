#!/usr/bin/env node
/* WebHomeTV v3 — Comprehensive Automated Regression & Unit Test Suite
 * Covers:
 *   - All 8 Historical Hardware-Verified Bugs (v1 -> v2)
 *   - v3 Amendment 4A: Traditional/Simplified + Cross-Strait Alias + Single-Query Search Plan (zh-conv.js)
 *   - v3 Amendment 4B: Single-Card Aggregation + Season & Movie/Series Anti-Collision (aggregator.js)
 *   - v3 Amendment 3:  M3U8 Ad-Splice Cleaner + Absolute URL Rewriter + 85% Safety Valve (m3u8-cleaner.js)
 */
'use strict';

var fs = require('fs');
var path = require('path');
var vm = require('vm');
var assert = require('assert');

var ROOT = path.resolve(__dirname, '..');
var APP_DIR = path.join(ROOT, 'tizen-app');
var DIST_DIR = path.join(ROOT, 'dist');

var ZhConv = require(path.join(APP_DIR, 'js', 'zh-conv.js'));
var Aggregator = require(path.join(APP_DIR, 'js', 'aggregator.js'));
var M3u8Cleaner = require(path.join(APP_DIR, 'js', 'm3u8-cleaner.js'));

var passed = 0;
var failed = 0;

var testQueue = [];

function runTest(name, fn) {
    testQueue.push({ name: name, fn: fn });
}

function makeStorageMock() {
    var store = {};
    return {
        getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
        setItem: function (k, v) { store[k] = String(v); },
        removeItem: function (k) { delete store[k]; },
        _dump: function () { return store; }
    };
}

function loadConfigInVm(initialStore) {
    var storage = makeStorageMock();
    if (initialStore) {
        Object.keys(initialStore).forEach(function (k) {
            storage.setItem(k, JSON.stringify(initialStore[k]));
        });
    }
    var sandbox = {
        window: { localStorage: storage },
        Date: Date,
        Math: Math,
        JSON: JSON
    };
    sandbox.window.window = sandbox.window;
    var code = fs.readFileSync(path.join(APP_DIR, 'js', 'config.js'), 'utf8');
    vm.runInNewContext(code, sandbox);
    return { Config: sandbox.window.WHTVConfig, storage: storage };
}

function createFakeTimerEnv() {
    var now = 100000;
    var nextId = 1;
    var timers = {};
    var docListeners = {};
    var winListeners = {};
    var avCalls = [];
    var avState = 'IDLE';
    var avListener = null;

    var avplayMock = {
        open: function (u) { avCalls.push(['open', u]); avState = 'IDLE'; },
        close: function () { avCalls.push(['close']); avState = 'NONE'; },
        stop: function () { avCalls.push(['stop']); avState = 'IDLE'; },
        play: function () { avCalls.push(['play']); avState = 'PLAYING'; },
        pause: function () { avCalls.push(['pause']); avState = 'PAUSED'; },
        getState: function () { return avState; },
        getDuration: function () { return 2700000; }, // 45 min
        setDisplayRect: function () {},
        setDisplayMethod: function () {},
        setStreamingProperty: function (k, v) { avCalls.push(['prop', k, v]); },
        setBufferingParam: function (k, m, v) { avCalls.push(['buf', k, v]); },
        setListener: function (l) { avListener = l; },
        prepareAsync: function (ok) {
            avCalls.push(['prepareAsync']);
            avState = 'READY';
            if (ok) ok();
        },
        seekTo: function (ms, ok) {
            avCalls.push(['seekTo', ms, avState]);
            if (ok) ok();
        },
        getTotalTrackInfo: function () {
            return [{ type: 'VIDEO', extra_info: JSON.stringify({ Width: 1920, Height: 1080 }) }];
        }
    };

    var elements = {
        'av-player': { style: { display: 'none' } },
        'html5-player': {
            style: { display: 'none' },
            addEventListener: function () {},
            pause: function () {},
            removeAttribute: function () {},
            load: function () {}
        }
    };

    var documentMock = {
        hidden: false,
        getElementById: function (id) { return elements[id] || null; },
        addEventListener: function (ev, cb) {
            docListeners[ev] = docListeners[ev] || [];
            docListeners[ev].push(cb);
        }
    };

    var windowMock = {
        webapis: { avplay: avplayMock },
        document: documentMock,
        addEventListener: function (ev, cb) {
            winListeners[ev] = winListeners[ev] || [];
            winListeners[ev].push(cb);
        }
    };

    var sandbox = {
        window: windowMock,
        document: documentMock,
        Date: { now: function () { return now; } },
        Math: Math,
        JSON: JSON,
        parseInt: parseInt,
        isFinite: isFinite,
        String: String,
        Array: Array,
        setTimeout: function (fn, ms) {
            var id = nextId++;
            timers[id] = { fn: fn, due: now + (ms || 0) };
            return id;
        },
        clearTimeout: function (id) {
            delete timers[id];
        }
    };

    var code = fs.readFileSync(path.join(APP_DIR, 'js', 'player.js'), 'utf8');
    vm.runInNewContext(code, sandbox);

    function advanceTime(deltaMs) {
        var target = now + deltaMs;
        while (true) {
            var earliestId = null;
            var earliestDue = Infinity;
            Object.keys(timers).forEach(function (id) {
                if (timers[id].due <= target && timers[id].due < earliestDue) {
                    earliestDue = timers[id].due;
                    earliestId = id;
                }
            });
            if (!earliestId) break;
            now = earliestDue;
            var task = timers[earliestId];
            delete timers[earliestId];
            task.fn();
        }
        now = target;
    }

    return {
        Player: windowMock.WHTVPlayer,
        avCalls: avCalls,
        getAvListener: function () { return avListener; },
        advanceTime: advanceTime,
        documentMock: documentMock,
        triggerDoc: function (ev) { (docListeners[ev] || []).forEach(function (fn) { fn(); }); },
        triggerWin: function (ev) { (winListeners[ev] || []).forEach(function (fn) { fn(); }); }
    };
}

console.log('=== WebHomeTV v3 Automated Regression & Unit Test Suite ===');

// ---------------------------------------------------------------------------
// 1. Historical Bug 1: Douban Poster HTTP 418 Guard
// ---------------------------------------------------------------------------
runTest('Bug 1: dist/home.json contains 0 doubanio.com URLs & Config auto-purges Douban cache', function () {
    var homeRaw = fs.readFileSync(path.join(DIST_DIR, 'home.json'), 'utf8');
    assert.strictEqual(homeRaw.toLowerCase().indexOf('doubanio.com'), -1, 'home.json must have 0 doubanio.com URLs');
    var home = JSON.parse(homeRaw);
    assert.ok(Array.isArray(home.heroes) && home.heroes.length >= 4, 'home.json must provide hero carousel slides');
    assert.ok(Array.isArray(home.sections) && home.sections.length >= 7, 'home.json must provide all 7 poster sections');
    home.sections.forEach(function (sec) {
        assert.ok(
            Array.isArray(sec.items) && sec.items.length >= 10,
            'Home section "' + sec.title + '" (' + sec.id + ') must have >= 10 items, got ' + (sec.items ? sec.items.length : 0)
        );
    });

    var env = loadConfigInVm();
    env.Config.setHomeCache({ sections: [{ items: [{ title: 'Bad', pic: 'https://img9.doubanio.com/view/photo/1.jpg' }] }] });
    assert.strictEqual(env.Config.getHomeCache(), null, 'getHomeCache() must reject cached doubanio.com payloads');
});

// ---------------------------------------------------------------------------
// 2. Historical Bug 2: MacCMS Virtual Parent Category Resolution
// ---------------------------------------------------------------------------
runTest('Bug 2: Browse filter resolves strictly to MacCMS leaf child categories (never empty virtual parent IDs)', function () {
    var appJs = fs.readFileSync(path.join(APP_DIR, 'js', 'app.js'), 'utf8');
    assert.ok(appJs.indexOf('function resolveBrowseCategoryIds') !== -1, 'resolveBrowseCategoryIds must exist');

    var sourcesData = JSON.parse(fs.readFileSync(path.join(DIST_DIR, 'sources.json'), 'utf8'));
    var cleanSources = sourcesData.sources.filter(function (s) { return !s.has_ads && s.categories && s.categories.length > 5; });
    assert.ok(cleanSources.length >= 5, 'Expected >= 5 healthy categorized sources');

    var virtualParentNames = { '电视剧': true, '電視劇': true, '连续剧': true, '电影': true, '電影': true, '动漫': true, '動漫': true, '综艺': true, '綜藝': true };
    var sampleSrc = cleanSources[0];
    var catNameById = {};
    sampleSrc.categories.forEach(function (c) { catNameById[String(c.id)] = c.name; });

    // Extract pure category helpers from app.js to execute against real dist/sources.json
    var startIdx = appJs.indexOf('function findCategoryIdByKeywords');
    var endIdx = appJs.indexOf('function pickBestSourceForFilter');
    assert.ok(startIdx !== -1 && endIdx > startIdx, 'Category functions found in app.js');
    var helperSnippet = 'var FILTER_GENRES = [{ key: "action", kw: ["动作", "動作"] }];\n' + appJs.slice(startIdx, endIdx);
    var catSandbox = {};
    vm.runInNewContext(helperSnippet, catSandbox);

    var tvIds = catSandbox.resolveBrowseCategoryIds(sampleSrc, { type: 'tv', region: 'all', genre: 'all' });
    assert.ok(tvIds.length > 0 && tvIds[0] !== null, 'TV filter must resolve leaf category IDs');
    tvIds.forEach(function (id) {
        assert.ok(!virtualParentNames[catNameById[String(id)]], 'Resolved ID ' + id + ' (' + catNameById[String(id)] + ') must be a leaf category, not a virtual parent');
    });
});

// ---------------------------------------------------------------------------
// 3. Historical Bug 3: Topbar vs Content Focus Zone Isolation
// ---------------------------------------------------------------------------
runTest('Bug 3: Topbar is non-overlapping flex layout & spatial-nav isolates #topbar from #app-main', function () {
    var css = fs.readFileSync(path.join(APP_DIR, 'css', 'app.css'), 'utf8');
    var topbarBlockMatch = css.match(/\.topbar\s*\{[^}]+\}/);
    assert.ok(topbarBlockMatch, '.topbar CSS rule must exist');
    assert.ok(!/position\s*:\s*(fixed|absolute)/i.test(topbarBlockMatch[0]), '.topbar must NOT use fixed/absolute positioning');

    // Execute spatial-nav.js in VM and test pressing UP from row 2 -> row 1 -> topbar
    var keydownHandler = null;
    function makeEl(id, rect, cls) {
        var classes = (cls || '').split(/\s+/).filter(Boolean);
        return {
            id: id,
            tagName: 'BUTTON',
            disabled: false,
            offsetParent: {},
            style: { display: 'block' },
            classList: {
                add: function (c) { if (classes.indexOf(c) === -1) classes.push(c); },
                remove: function (c) { classes = classes.filter(function (x) { return x !== c; }); },
                contains: function (c) { return classes.indexOf(c) !== -1; }
            },
            getBoundingClientRect: function () { return rect; },
            closest: function () { return null; },
            contains: function (other) { return other === this || (this._children || []).indexOf(other) !== -1; },
            querySelectorAll: function () { return this._focusables || []; },
            querySelector: function () { return (this._focusables && this._focusables[0]) || null; }
        };
    }
    var navBtn = makeEl('nav-home', { left: 100, top: 20, right: 200, bottom: 60, width: 100, height: 40 }, 'nav-btn focusable active');
    var row1Card = makeEl('card-r1', { left: 100, top: 150, right: 300, bottom: 400, width: 200, height: 250 }, 'poster-card focusable');
    var row2Card = makeEl('card-r2', { left: 100, top: 500, right: 300, bottom: 750, width: 200, height: 250 }, 'poster-card focusable');
    var topbar = makeEl('topbar', { left: 0, top: 0, right: 1920, bottom: 82, width: 1920, height: 82 }, 'topbar');
    topbar._children = [navBtn];
    topbar._focusables = [navBtn];
    var activeView = makeEl('view-home', { left: 0, top: 82, right: 1920, bottom: 1080, width: 1920, height: 998 }, 'view active');
    activeView._children = [row1Card, row2Card];
    activeView._focusables = [row1Card, row2Card];

    var navDoc = {
        activeElement: { tagName: 'BODY' },
        getElementById: function (id) {
            if (id === 'topbar') return topbar;
            if (id === 'app-main') return { scrollTop: 0 };
            return null;
        },
        querySelector: function (sel) { return sel === '.view.active' ? activeView : null; },
        addEventListener: function (ev, fn) { if (ev === 'keydown') keydownHandler = fn; }
    };
    var navWin = { document: navDoc };
    vm.runInNewContext(fs.readFileSync(path.join(APP_DIR, 'js', 'spatial-nav.js'), 'utf8'), {
        window: navWin, document: navDoc, CustomEvent: function () {}, Math: Math, Infinity: Infinity
    });
    navWin.WHTVNav.init({});
    navWin.WHTVNav.setFocus(row2Card, false);
    assert.strictEqual(navWin.WHTVNav.getCurrent(), row2Card);

    // First UP from row 2 MUST land on row 1 (never fight/jump prematurely into topbar!)
    keydownHandler({ keyCode: 38, repeat: false, preventDefault: function () {} });
    assert.strictEqual(navWin.WHTVNav.getCurrent(), row1Card, 'Pressing UP from row 2 must focus row 1 first');

    // Second UP from top row (nothing above in activeView) jumps cleanly to topbar
    keydownHandler({ keyCode: 38, repeat: false, preventDefault: function () {} });
    assert.strictEqual(navWin.WHTVNav.getCurrent(), navBtn, 'Pressing UP at top of activeView must focus active topbar button');
});

// ---------------------------------------------------------------------------
// 4. Historical Bug 4 + Infuse Zero-Latency Seek: 0ms First-Tap + In-Flight Coalescing + 0ms Hold-Release
// ---------------------------------------------------------------------------
runTest('Bug 4 (Infuse Seek): Single tap seeks at 0ms immediately, rapid burst coalesces without locking AVPlay, and hold-release commits at 0ms', function () {
    // Make seekTo asynchronous (realistic Tizen 9.0 behavior where seekTo callback does not fire synchronously)
    var env = createFakeTimerEnv();
    var origAv = env.Player;
    assert.ok(origAv);
    // Override mock seekTo in avCalls so it doesn't synchronously settle flight lock on the same tick
    var asyncSeekCalls = [];
    var avMockWin = {
        webapis: {
            avplay: {
                open: function () {},
                close: function () {},
                stop: function () {},
                play: function () {},
                pause: function () {},
                getState: function () { return 'PLAYING'; },
                getDuration: function () { return 2700000; },
                setDisplayRect: function () {},
                setDisplayMethod: function () {},
                setStreamingProperty: function () {},
                setBufferingParam: function () {},
                setListener: function () {},
                prepareAsync: function (ok) { if (ok) ok(); },
                seekTo: function (ms) { asyncSeekCalls.push(ms); }
            }
        },
        document: {
            hidden: false,
            getElementById: function () { return { style: { display: 'none' }, addEventListener: function () {}, pause: function () {}, removeAttribute: function () {}, load: function () {} }; },
            addEventListener: function () {}
        },
        addEventListener: function () {}
    };
    var now2 = 500000;
    var nextId2 = 1;
    var timers2 = {};
    vm.runInNewContext(fs.readFileSync(path.join(APP_DIR, 'js', 'player.js'), 'utf8'), {
        window: avMockWin,
        document: avMockWin.document,
        Date: { now: function () { return now2; } },
        Math: Math,
        JSON: JSON,
        parseInt: parseInt,
        isFinite: isFinite,
        String: String,
        Array: Array,
        setTimeout: function (fn, ms) { var id = nextId2++; timers2[id] = { fn: fn, due: now2 + (ms || 0) }; return id; },
        clearTimeout: function (id) { delete timers2[id]; }
    });
    function adv2(ms) {
        var target = now2 + ms;
        while (true) {
            var eid = null, edue = Infinity;
            Object.keys(timers2).forEach(function (id) {
                if (timers2[id].due <= target && timers2[id].due < edue) { edue = timers2[id].due; eid = id; }
            });
            if (!eid) break;
            now2 = edue;
            var t = timers2[eid];
            delete timers2[eid];
            t.fn();
        }
        now2 = target;
    }

    var P2 = avMockWin.WHTVPlayer;
    P2.play('https://example.com/live/index.m3u8', 0, {});
    assert.strictEqual(asyncSeekCalls.length, 0);

    // 1st tap -> MUST dispatch seekTo(10000) IMMEDIATELY at 0ms (zero 260ms artificial hesitation!)
    P2.scrubStep(1, false); // +10s -> 10,000ms
    assert.strictEqual(asyncSeekCalls.length, 1, '1st tap must seek immediately at 0ms');
    assert.strictEqual(asyncSeekCalls[0], 10000);

    // 3 more rapid taps within 180ms while 1st seek is in-flight -> MUST NOT spam AVPlay mid-burst!
    adv2(60);
    P2.scrubStep(1, false); // +10s -> 20,000ms
    adv2(60);
    P2.scrubStep(1, false); // +15s -> 35,000ms
    adv2(60);
    P2.scrubStep(1, false); // +15s -> 50,000ms

    assert.strictEqual(P2.getState().scrubTargetMs, 50000, 'Virtual target must advance immediately to 50s');
    assert.strictEqual(asyncSeekCalls.length, 1, 'Must NOT fire concurrent seeks while user is rapidly tapping');

    // Settle 160ms -> fires ONE single coalesced seekTo(50000)
    adv2(180);
    assert.strictEqual(asyncSeekCalls.length, 2, 'Rapid burst of 4 taps must coalesce into 1 follow-up seek');
    assert.strictEqual(asyncSeekCalls[1], 50000);

    // Long-press hold (isRepeat = true) + keyup -> 0ms instant commit on release!
    P2.scrubStep(1, true); // +10s -> 60,000ms
    P2.scrubStep(1, true); // +10s -> 70,000ms
    assert.strictEqual(asyncSeekCalls.length, 2, 'Must not thrash hardware seeks while button is held down');
    P2.onScrubKeyUp(); // 0ms elapsed!
    assert.strictEqual(asyncSeekCalls.length, 3, 'Long-press key release must commit seek immediately at 0ms');
    assert.strictEqual(asyncSeekCalls[2], 70000);

    // Also verify app.js has completely eliminated the freezing "⏭ 跳轉中…" step
    var appJs = fs.readFileSync(path.join(APP_DIR, 'js', 'app.js'), 'utf8');
    assert.strictEqual(appJs.indexOf('跳轉中'), -1, 'app.js must NOT contain the old blocking "跳轉中" OSD step');
});

// ---------------------------------------------------------------------------
// 5. Historical Bug 5: History Cross-Source Dedupe & Post-PLAYING HLS Resume
// ---------------------------------------------------------------------------
runTest('Bug 5: Watch history deduplicates across sources & AVPlay seeks AFTER entering PLAYING state', function () {
    var cfgEnv = loadConfigInVm();
    cfgEnv.Config.saveHistoryItem({ title: '慶餘年', sourceId: 'snzy', vodId: '101', episodeIndex: 2, positionSec: 120, durationSec: 2700 });
    cfgEnv.Config.saveHistoryItem({ title: '  慶餘年  ', sourceId: 'mtzy', vodId: '998', episodeIndex: 2, positionSec: 645, durationSec: 2700 });
    cfgEnv.Config.saveHistoryItem({ title: '慶餘年', sourceId: 'hhzy', vodId: '552', episodeIndex: 3, positionSec: 88, durationSec: 2700 });

    var hist = cfgEnv.Config.getHistory();
    assert.strictEqual(hist.length, 1, 'Same title across 3 sources must be deduplicated to 1 Continue Watching card');
    assert.strictEqual(hist[0].episodeIndex, 3);
    assert.strictEqual(hist[0].positionSec, 88);
    assert.ok(cfgEnv.Config.findHistoryForTitle('慶餘年', 'other_src'), 'Must find resume point even after switching source');

    // Verify AVPlay HLS resume runs AFTER avplay.play() enters PLAYING state
    var pEnv = createFakeTimerEnv();
    var resumedAt = 0;
    pEnv.Player.play('https://example.com/ep4.m3u8', 325, {
        onResumed: function (ms) { resumedAt = ms; }
    });
    // Immediately after prepareAsync -> play() called, seekTo NOT called before PLAYING
    var playIdx = -1;
    pEnv.avCalls.forEach(function (c, idx) { if (c[0] === 'play') playIdx = idx; });
    assert.ok(playIdx !== -1, 'avplay.play() must be called on prepareAsync success');
    pEnv.advanceTime(600);
    var seekEntry = pEnv.avCalls.filter(function (c) { return c[0] === 'seekTo'; })[0];
    assert.ok(seekEntry, 'applyPendingResume must trigger seekTo');
    assert.strictEqual(seekEntry[1], 325000, 'Must seek to exact saved millisecond (325000ms)');
    assert.strictEqual(seekEntry[2], 'PLAYING', 'Tizen HLS seekTo must execute while AVPlay is in PLAYING state');
    assert.strictEqual(resumedAt, 325000);
});

// ---------------------------------------------------------------------------
// 6. Historical Bug 6: Silent Retry + Auto-Failover + SpeedGuard Cooldown
// ---------------------------------------------------------------------------
runTest('Bug 6: Web SpeedGuard enforces 30-min failure cooldown & app.js preserves silent retry + 5-source auto-failover', function () {
    var cfgEnv = loadConfigInVm();
    cfgEnv.Config.recordSourceFailure('unstable_src');
    var remain = cfgEnv.Config.getCooldownRemainMin('unstable_src');
    assert.ok(remain >= 29 && remain <= 30, 'Failed source must enter 30-minute cooldown');

    cfgEnv.Config.recordSourceSuccess('unstable_src', 420);
    assert.strictEqual(cfgEnv.Config.getCooldownRemainMin('unstable_src'), 0, 'Successful playback must clear cooldown');

    var appJs = fs.readFileSync(path.join(APP_DIR, 'js', 'app.js'), 'utf8');
    assert.ok(appJs.indexOf('fs.sameSourceRetries < 1') !== -1, 'Must preserve 1-time silent retry on transient network hiccup');
    assert.ok(appJs.indexOf('fs.totalSwitches >= 5') !== -1, 'Must preserve up to 5 automatic source switches before showing final error');
    assert.ok(appJs.indexOf("$('player-error').style.display = 'none'") !== -1, 'Must keep scary error popup hidden during silent recovery');
});

// ---------------------------------------------------------------------------
// 7. Historical Bug 7: Ad-Heavy Source Demotion (-1000) & Smart Next Episode
// ---------------------------------------------------------------------------
runTest('Bug 7: Ad-heavy source (U酷) is demoted last (-1000), excluded from home.json, and next episode re-picks best quality', function () {
    var sources = JSON.parse(fs.readFileSync(path.join(DIST_DIR, 'sources.json'), 'utf8')).sources;
    var ukuIdx = -1;
    sources.forEach(function (s, idx) { if (s.id === 'uku' || s.has_ads) ukuIdx = idx; });
    if (ukuIdx !== -1) {
        assert.strictEqual(ukuIdx, sources.length - 1, 'has_ads source (uku) must rank at the very bottom of sources.json');
        assert.ok(sources[ukuIdx].quality_score < 0, 'has_ads source must have negative quality_score (-1000 penalty)');
    }

    var home = JSON.parse(fs.readFileSync(path.join(DIST_DIR, 'home.json'), 'utf8'));
    home.sections.forEach(function (sec) {
        sec.items.forEach(function (it) {
            assert.notStrictEqual(it.source_id, 'uku', 'home.json must never showcase ad-heavy source uku');
        });
    });

    var appJs = fs.readFileSync(path.join(APP_DIR, 'js', 'app.js'), 'utf8');
    assert.ok(appJs.indexOf('base -= 1000') !== -1, 'app.js must penalize has_ads/uku by -1000');
    assert.ok(appJs.indexOf('function playNextEpisodeSmart') !== -1, 'app.js must preserve playNextEpisodeSmart quality re-selection');
});

// ---------------------------------------------------------------------------
// 8. Historical Bug 8: Zero GPU Blur Lag & Immediate Buffer Cleanup on Exit
// ---------------------------------------------------------------------------
runTest('Bug 8: app.css has 0 GPU-laggy blur filters & player.js releases AVPlay buffer on visibilitychange/pagehide/beforeunload', function () {
    var css = fs.readFileSync(path.join(APP_DIR, 'css', 'app.css'), 'utf8');
    assert.ok(!/filter\s*:\s*blur\s*\(/i.test(css), 'app.css must contain 0 filter: blur() rules');
    assert.ok(!/backdrop-filter\s*:\s*blur\s*\(/i.test(css), 'app.css must contain 0 backdrop-filter: blur() rules');

    var pEnv = createFakeTimerEnv();
    var savedSec = -1;
    pEnv.Player.play('https://example.com/movie.m3u8', 0, {
        onBeforeUnloadSave: function (curMs) { savedSec = Math.floor(curMs / 1000); }
    });
    pEnv.getAvListener().oncurrentplaytime(185000);
    pEnv.documentMock.hidden = true;
    pEnv.triggerDoc('visibilitychange');

    assert.strictEqual(savedSec, 185, 'Leaving app must persist latest playback timestamp');
    var tailCalls = pEnv.avCalls.slice(-2).map(function (c) { return c[0]; });
    assert.deepStrictEqual(tailCalls, ['stop', 'close'], 'Leaving app must immediately stop() and close() AVPlay RAM buffer');

    // Guardrail: Hls.js maxBufferLength must remain a low baseline (30s) so maxBufferSize (90MB) truly caps high-bitrate streams
    var playerJs = fs.readFileSync(path.join(APP_DIR, 'js', 'player.js'), 'utf8');
    assert.ok(/maxBufferLength\s*:\s*30\b/.test(playerJs), 'maxBufferLength must stay 30s so 90MB maxBufferSize shield protects high-bitrate streams');
    assert.ok(/maxMaxBufferLength\s*:\s*240\b/.test(playerJs), 'maxMaxBufferLength must allow 240s (4-min) read-ahead on normal bitrates');
    assert.ok(/backBufferLength\s*:\s*30\b/.test(playerJs), 'backBufferLength must cap backward retention at 30s');
});

// ---------------------------------------------------------------------------
// 9. v3 Amendment 4A: Traditional/Simplified + Cross-Strait Alias + Anti-Rate-Limit Search Plan
// ---------------------------------------------------------------------------
runTest('v3 ZhConv: Converts Taiwan Traditional & Cross-Strait aliases accurately with single-query-first search plan', function () {
    assert.ok(ZhConv.MAPPED_CHAR_COUNT >= 2800, 'Expected >= 2800 BMP Traditional->Simplified chars');
    assert.ok(ZhConv.S2T_CHAR_COUNT >= 2500, 'Expected >= 2500 BMP Simplified->Traditional chars');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('黑暗榮耀'), '黑暗荣耀');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('後宮甄嬛傳'), '甄嬛传');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('慶餘年'), '庆余年');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('鬼滅之刃'), '鬼灭之刃');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('不可能的任務'), '碟中谍');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('不可能的任務7'), '碟中谍7');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('玩命關頭10'), '速度与激情10');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('神鬼奇航'), '加勒比海盗');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('瑯琊榜'), '琅琊榜');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('墨雨雲間'), '墨雨云间');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('腦筋急轉彎2'), '头脑特工队2');
    assert.strictEqual(ZhConv.resolveAliasToSimplified('動物方城市'), '疯狂动物城');

    // Full-UI Taiwan Traditional Chinese Auto-Display (toTraditional) disambiguation checks
    assert.strictEqual(
        ZhConv.toTraditional('明日乐园：全球范围爆发高温，钟楚曦饰演主角'),
        '明日樂園：全球範圍爆發高溫，鍾楚曦飾演主角'
    );
    assert.strictEqual(
        ZhConv.toTraditional('后宫甄嬛传：皇后与太后在宫里争斗，最后恢复地位'),
        '後宮甄嬛傳：皇后與太后在宮裡爭鬥，最後恢復地位'
    );
    assert.strictEqual(
        ZhConv.toTraditional('庆余年第二季：范闲一头白发面对复杂的局势'),
        '慶餘年第二季：范閒一頭白髮面對複雜的局勢'
    );
    assert.strictEqual(
        ZhConv.toTraditional('更新至第04集 / 完结 / HD国语中字 / 中国台湾'),
        '更新至第04集 / 完結 / HD國語中字 / 台灣'
    );

    // Anti-rate-limit search plan check
    var twPlan = ZhConv.buildSearchPlan('不可能的任務');
    assert.strictEqual(twPlan.primary, '碟中谍', 'Primary single query must be Simplified/alias');
    assert.strictEqual(twPlan.fallback, '不可能的任務', 'Fallback raw query only used if primary returns 0 hits');
    assert.strictEqual(twPlan.converted, true);

    var cnPlan = ZhConv.buildSearchPlan('庆余年');
    assert.strictEqual(cnPlan.primary, '庆余年');
    assert.strictEqual(cnPlan.fallback, null, 'Already-simplified query must NOT schedule redundant fallback');
    assert.strictEqual(cnPlan.converted, false);
});

// ---------------------------------------------------------------------------
// 10. v3 Amendment 4B: Single-Card Aggregation + Anti-Collision (Season & Movie/Series)
// ---------------------------------------------------------------------------
runTest('v3 Aggregator: Merges multi-source duplicates into 1 card while NEVER merging different seasons or Movie vs Series', function () {
    var scoreMap = { 'uku': -800, 'low_src': 200, 'top_clean': 580, 'mid_clean': 430 };
    var scoreFn = function (sid) { return scoreMap[sid] || 100; };

    var rawResults = [
        // Season 2 of 慶餘年 across 4 sources with noisy tags & Douban broken pic on top_clean
        { title: '慶餘年 第二季 [HD國語中字]', type_name: '國產劇', remarks: '全36集', pic: 'https://img1.doubanio.com/broken.jpg', blurb: '', source_id: 'top_clean', source_name: '頂級源', vod_id: '1', episodes: new Array(36) },
        { title: '庆余年第二季', type_name: '内地剧', remarks: '完结', pic: 'https://cdn.valid.com/qyn2.jpg', blurb: '范閑歸來', score: '8.9', year: '2024', source_id: 'mid_clean', source_name: '中堅源', vod_id: '2', episodes: new Array(36) },
        { title: '庆余年(第二季) 1080P未删减版', type_name: '国产剧', remarks: '36集全', pic: '', source_id: 'low_src', source_name: '普通源', vod_id: '3', episodes: new Array(36) },
        { title: '庆余年 Season 2', type_name: '大陆剧', remarks: '全36集', pic: '', source_id: 'uku', source_name: 'U酷資源', vod_id: '4', episodes: new Array(36) },

        // Season 1 of 慶餘年 (MUST NOT merge with Season 2!)
        { title: '慶餘年 第一季', type_name: '國產劇', remarks: '全46集', pic: 'https://cdn.valid.com/qyn1.jpg', source_id: 'top_clean', vod_id: '10', episodes: new Array(46) },
        { title: '庆余年 HD国语', type_name: '内地剧', remarks: '46集全', pic: 'https://cdn.valid.com/qyn1b.jpg', source_id: 'mid_clean', vod_id: '11', episodes: new Array(46) },

        // Same-name Movie vs TV Series: 三大隊 (note MacCMS '剧情片' contains '剧' + '片'!)
        { title: '三大隊 HD中字', type_name: '劇情片', remarks: 'HD', pic: 'https://cdn.valid.com/sdd_movie.jpg', source_id: 'top_clean', vod_id: '20', episodes: [{ name: '正片', url: 'https://a/1.m3u8' }] },
        { title: '三大队 (2023) 1080P国语', type_name: '剧情片', remarks: '超清', pic: 'https://cdn.valid.com/sdd_movie2.jpg', source_id: 'mid_clean', vod_id: '21', episodes: [{ name: 'HD', url: 'https://b/1.m3u8' }] }
    ];
    // Fix second movie title without year if year is separate field, test pure title + tag
    rawResults[7].title = '三大队 1080P国语';

    // Add TV Series 三大隊 (24 episodes)
    rawResults.push(
        { title: '三大隊', type_name: '國產劇', remarks: '全24集', pic: 'https://cdn.valid.com/sdd_tv.jpg', source_id: 'top_clean', vod_id: '30', episodes: new Array(24) },
        { title: '三大队 [全集]', type_name: '内地剧', remarks: '更新至24集', pic: 'https://cdn.valid.com/sdd_tv2.jpg', source_id: 'mid_clean', vod_id: '31', episodes: new Array(24) }
    );

    var cards = Aggregator.aggregateVodItems(rawResults, scoreFn, ZhConv);
    assert.strictEqual(cards.length, 4, 'Must produce exactly 4 cards: QYN S2, QYN S1, SDD Movie, SDD Series');

    var qynS2 = cards.filter(function (c) { return c.agg_key === '庆余年::s2::series'; })[0];
    var qynS1 = cards.filter(function (c) { return c.agg_key === '庆余年::s1::series'; })[0];
    var sddMovie = cards.filter(function (c) { return c.agg_key === '三大队::s1::movie'; })[0];
    var sddSeries = cards.filter(function (c) { return c.agg_key === '三大队::s1::series'; })[0];

    assert.ok(qynS2 && qynS1 && sddMovie && sddSeries, 'All 4 distinct canonical keys must exist without collision');
    assert.strictEqual(qynS2.source_count, 4, 'All 4 Season 2 sources must merge into 1 card');
    assert.strictEqual(qynS2.source_id, 'top_clean', 'Highest-scoring clean source must win master card');
    assert.strictEqual(qynS2.groupedSources[3].source_id, 'uku', 'Ad-heavy uku must sort last inside groupedSources');
    assert.strictEqual(qynS2.pic, 'https://cdn.valid.com/qyn2.jpg', 'Master card must heal broken Douban poster from clean sibling');
    assert.strictEqual(qynS1.source_count, 2, 'Season 1 (with and without 第一季) must merge separately from Season 2');
    assert.strictEqual(sddMovie.source_count, 2, 'Movie 三大隊 (剧情片) must merge into 1 movie card');
    assert.strictEqual(sddSeries.source_count, 2, 'Series 三大隊 (国产剧) must merge into 1 series card separate from movie');
});

// ---------------------------------------------------------------------------
// 11. v3 Amendment 3: M3U8 Ad Cleaner + Absolute URL Rewriter + 85% Safety Valve
// ---------------------------------------------------------------------------
runTest('v3 M3u8Cleaner: Strips real mid-roll/pre-roll ad splices, rewrites relative .ts & #EXT-X-KEY to absolute URLs, ignores legitimate FFmpeg discontinuities, and enforces 85% safety valve', function () {
    // Case A: Real 360資源 style AES-128 mid-roll ad splice (17.5s ad with METHOD=NONE & mutated path)
    var mainLines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-KEY:METHOD=AES-128,URI="/20260725/KRxJwzz4/2080kb/hls/key.key",IV=0x00000000000000000000000000000000'
    ];
    for (var i = 0; i < 60; i++) {
        mainLines.push('#EXTINF:4.0,');
        mainLines.push('/20260725/KRxJwzz4/2080kb/hls/segA' + (1000 + i) + '.ts');
    }
    // Injected 17.5s ad block
    mainLines.push('#EXT-X-DISCONTINUITY');
    mainLines.push('#EXT-X-KEY:METHOD=NONE');
    mainLines.push('#EXTINF:5.0,');
    mainLines.push('https://vod.360zyx.vip/20261216/6QMSajwo/hls/jubNruHZ.ts');
    mainLines.push('#EXTINF:5.0,');
    mainLines.push('https://vod.360zyx.vip/20261216/6QMSajwo/hls/K999lVtY.ts');
    mainLines.push('#EXTINF:5.0,');
    mainLines.push('https://vod.360zyx.vip/20261216/6QMSajwo/hls/0DU2bUSO.ts');
    mainLines.push('#EXTINF:2.5,');
    mainLines.push('https://vod.360zyx.vip/20261216/6QMSajwo/hls/ecD9Rdm6.ts');
    // Resume main content with relative key & relative .ts
    mainLines.push('#EXT-X-DISCONTINUITY');
    mainLines.push('#EXT-X-KEY:METHOD=AES-128,URI="key.key",IV=0x00000000000000000000000000000000');
    for (var j = 0; j < 60; j++) {
        mainLines.push('#EXTINF:4.0,');
        mainLines.push('segB' + (2000 + j) + '.ts');
    }
    mainLines.push('#EXT-X-ENDLIST');

    var baseUrl = 'https://cdn.mainvod.com/20260725/KRxJwzz4/2080kb/hls/index.m3u8';
    var resA = M3u8Cleaner.cleanM3u8Manifest(mainLines.join('\n'), baseUrl);
    assert.strictEqual(resA.ok, true);
    assert.strictEqual(resA.usedFallback, false);
    assert.strictEqual(resA.removedBlocks, 1, 'Must strip the 1 injected mid-roll ad block');
    assert.strictEqual(resA.removedSegments, 4, 'Must remove all 4 ad segments');
    assert.strictEqual(resA.cleanedTotalSec, 480, 'All 120x4s = 480s of main movie must remain intact');
    assert.strictEqual(resA.cleanedText.indexOf('6QMSajwo'), -1, 'Cleaned playlist must contain 0 ad URLs');
    assert.ok(resA.cleanedText.indexOf('URI="https://cdn.mainvod.com/20260725/KRxJwzz4/2080kb/hls/key.key"') !== -1, 'Relative #EXT-X-KEY URI must become full absolute URL');
    assert.ok(resA.cleanedText.indexOf('https://cdn.mainvod.com/20260725/KRxJwzz4/2080kb/hls/segA1000.ts') !== -1, 'Root-relative .ts must become full absolute URL');
    assert.ok(resA.cleanedText.indexOf('https://cdn.mainvod.com/20260725/KRxJwzz4/2080kb/hls/segB2000.ts') !== -1, 'Dir-relative .ts must become full absolute URL');

    // Case B: Real 魔都/牛牛 style legitimate FFmpeg discontinuities (same host/dir/pattern, short 12s blocks) -> 0 removed!
    var legitLines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:4'];
    for (var b = 0; b < 20; b++) {
        if (b > 0) legitLines.push('#EXT-X-DISCONTINUITY');
        for (var s = 0; s < 4; s++) {
            legitLines.push('#EXTINF:3.0,');
            legitLines.push('https://bf.modujx11.com/20260513/FtsDJS7y/748kb/hls/chunk' + (1000 + b * 10 + s) + '.ts');
        }
    }
    legitLines.push('#EXT-X-ENDLIST');
    var resB = M3u8Cleaner.cleanM3u8Manifest(legitLines.join('\n'), 'https://bf.modujx11.com/20260513/FtsDJS7y/748kb/hls/index.m3u8');
    assert.strictEqual(resB.removedBlocks, 0, 'Must NEVER blindly delete legitimate #EXT-X-DISCONTINUITY blocks with same host/dir/pattern');
    assert.strictEqual(resB.removedSegments, 0);

    // Case C: 85% Duration Safety Valve (if >= 15% would be cut, immediately abort & return full unmodified absolute playlist!)
    var unsafeLines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:10'];
    // 70s main + two 15s anomalous blocks = 100s total; removing 30s leaves 70% (< 85% safety threshold!)
    for (var m = 0; m < 14; m++) {
        unsafeLines.push('#EXTINF:5.0,');
        unsafeLines.push('/main/00' + (10 + m) + '.ts');
    }
    unsafeLines.push('#EXT-X-DISCONTINUITY', '#EXTINF:15.0,', 'https://other1.com/ad/x1.ts');
    unsafeLines.push('#EXT-X-DISCONTINUITY', '#EXTINF:15.0,', 'https://other2.com/ad/x2.ts');
    unsafeLines.push('#EXT-X-ENDLIST');

    var resC = M3u8Cleaner.cleanM3u8Manifest(unsafeLines.join('\n'), 'https://main.com/main/index.m3u8');
    assert.strictEqual(resC.usedFallback, true, 'Must trigger 85% duration safety valve when cleaned duration < 85%');
    assert.strictEqual(resC.removedSegments, 0, 'Safety valve fallback must preserve 100% of segments');
    assert.ok(resC.cleanedText.indexOf('https://other1.com/ad/x1.ts') !== -1, 'Original segments must remain intact on safety fallback');
    assert.ok(resC.cleanedText.indexOf('https://main.com/main/0010.ts') !== -1, 'Relative URLs must still be normalized to absolute URLs');
});

// ---------------------------------------------------------------------------
// 12. v3 Amendment 2 & Full-UI Traditional Display: Api AbortController + Single-Pass Search + zh-TW VOD Normalization
// ---------------------------------------------------------------------------
runTest('v3 Api & Prewarm: AbortController cancels in-flight XHR immediately, searchAllSources queries once on hit, and normalizeVod outputs 100% Traditional Chinese', function () {
    var abortedCount = 0;
    var requestedUrls = [];

    function MockXHR() {
        this.readyState = 0;
        this.status = 0;
        this.responseText = '';
        this._url = '';
        this._aborted = false;
    }
    MockXHR.prototype.open = function (method, url) {
        this._url = url;
        requestedUrls.push(url);
    };
    MockXHR.prototype.send = function () {
        var self = this;
        if (self._url.indexOf('slow=1') !== -1) {
            return; // hangs until aborted
        }
        self.readyState = 4;
        self.status = 200;
        self.responseText = JSON.stringify({
            list: [{
                vod_id: '888',
                vod_name: '庆余年第二季',
                type_name: '内地剧',
                vod_remarks: '更新至36集完结',
                vod_area: '中国大陆',
                vod_actor: '张若昀,钟楚曦',
                vod_blurb: '范闲一头白发回到宫里，面对复杂的局势',
                vod_play_from: 'wjm3u8',
                vod_play_url: '第01集国语$https://cdn.example.com/1.m3u8'
            }]
        });
        if (self.onreadystatechange) self.onreadystatechange();
    };
    MockXHR.prototype.abort = function () {
        this._aborted = true;
        abortedCount++;
    };

    var apiWin = { WHTVZhConv: ZhConv };
    vm.runInNewContext(fs.readFileSync(path.join(APP_DIR, 'js', 'api.js'), 'utf8'), {
        window: apiWin,
        XMLHttpRequest: MockXHR,
        Promise: Promise,
        JSON: JSON,
        Math: Math,
        Date: Date,
        Number: Number,
        String: String,
        Array: Array,
        Object: Object,
        Error: Error,
        encodeURIComponent: encodeURIComponent,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout
    });

    var Api = apiWin.WHTVApi;

    // Test AbortController immediate XHR abort (Amendment 2 focus move cancellation)
    var ctrl = Api.createAbortController();
    var abortedRejected = false;
    var pSlow = Api.fetchJson('https://api.example.com/vod?slow=1', 5000, ctrl.signal).catch(function (err) {
        if (err && err.name === 'AbortError') abortedRejected = true;
    });
    ctrl.abort();
    assert.strictEqual(abortedCount, 1, 'AbortController.abort() must immediately invoke xhr.abort()');

    // Verify app.js enforces 550ms poster focus pre-warm delay & concurrency cap = 1
    var appJs = fs.readFileSync(path.join(APP_DIR, 'js', 'app.js'), 'utf8');
    assert.ok(appJs.indexOf('POSTER_PREWARM_DELAY_MS = 550') !== -1, 'Poster pre-warm delay must be 550ms');
    assert.ok(appJs.indexOf('cancelPosterPrewarm()') !== -1, 'Focus change must immediately cancel previous pre-warm timer & XHR');

    // Verify fetchVodDetail converts Simplified API fields & episode labels into Taiwan Traditional Chinese
    requestedUrls = [];
    return Promise.all([
        pSlow,
        Api.fetchVodDetail({ id: 'gszy', name: '光速资源', api: 'https://api.example.com/vod/' }, '888').then(function (detail) {
            assert.strictEqual(abortedRejected, true, 'Aborted promise must reject with AbortError');
            assert.strictEqual(detail.title, '慶餘年第二季');
            assert.strictEqual(detail.type_name, '內地劇');
            assert.strictEqual(detail.remarks, '更新至36集完結');
            assert.strictEqual(detail.area, '中國大陸');
            assert.strictEqual(detail.actor, '張若昀,鍾楚曦');
            assert.strictEqual(detail.blurb, '范閒一頭白髮回到宮裡，面對複雜的局勢');
            assert.strictEqual(detail.source_name, '光速資源');
            assert.strictEqual(detail.episodes[0].name, '第01集國語');
        }),
        Api.searchAllSources(
            [{ id: 's1', name: '源1', api: 'https://api.example.com/s1/' }, { id: 's2', name: '源2', api: 'https://api.example.com/s2/' }],
            '慶餘年',
            2
        ).then(function (res) {
            assert.strictEqual(res.length, 2);
            var searchReqs = requestedUrls.filter(function (u) { return u.indexOf('wd=') !== -1; });
            assert.strictEqual(searchReqs.length, 2, 'Must query each source ONLY ONCE (Simplified primary) when primary hits > 0');
            assert.ok(searchReqs[0].indexOf(encodeURIComponent('庆余年')) !== -1, 'Primary query must use Simplified keyword');
        })
    ]);
});

// ---------------------------------------------------------------------------
// 13. v3.1 Fast 1.5s Dead-Link Preflight Check (404/Soft-404/Master->Variant/Timeout)
// ---------------------------------------------------------------------------
runTest('v3.1 Preflight: 1.5s preflightM3u8 catches HTTP 404, soft-404 HTML, dead variant .m3u8, and 1.5s timeout while passing healthy #EXTM3U instantly', function () {
    function PreflightMockXHR() {
        this.readyState = 0;
        this.status = 0;
        this.responseText = '';
        this._url = '';
    }
    PreflightMockXHR.prototype.open = function (method, url) {
        this._url = url;
    };
    PreflightMockXHR.prototype.send = function () {
        var self = this;
        if (self._url.indexOf('hang.m3u8') !== -1) {
            return; // simulates stalled mainland IP > budget
        }
        if (self._url.indexOf('dead404.m3u8') !== -1) {
            self.readyState = 2;
            self.status = 404;
            if (self.onreadystatechange) self.onreadystatechange();
            return;
        }
        if (self._url.indexOf('soft404.m3u8') !== -1) {
            self.readyState = 4;
            self.status = 200;
            self.responseText = '<html><body>404 Not Found</body></html>';
            if (self.onreadystatechange) self.onreadystatechange();
            return;
        }
        if (self._url.indexOf('master_bad_variant.m3u8') !== -1) {
            self.readyState = 4;
            self.status = 200;
            self.responseText = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/sub/dead404.m3u8\n';
            if (self.onreadystatechange) self.onreadystatechange();
            return;
        }
        // Healthy streaming media playlist >= 128B (triggers readyState 3 early-exit + synchronous xhr.abort() re-entrancy!)
        self.readyState = 3;
        self.status = 200;
        self.responseText = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXTINF:4.0,\nhttps://cdn.test.com/20261225/segment_00001.ts\n#EXTINF:4.0,\nhttps://cdn.test.com/20261225/segment_00002.ts\n';
        if (self.onreadystatechange) self.onreadystatechange();
        if (!self._aborted) {
            self.readyState = 4;
            if (self.onreadystatechange) self.onreadystatechange();
        }
    };
    // Faithfully replicate Chromium WHATWG XHR spec: xhr.abort() synchronously sets readyState=4, status=0 and fires onreadystatechange!
    PreflightMockXHR.prototype.abort = function () {
        this._aborted = true;
        this.readyState = 4;
        this.status = 0;
        if (this.onreadystatechange) this.onreadystatechange();
    };

    var pfWin = { WHTVZhConv: ZhConv, WHTVM3u8Cleaner: M3u8Cleaner };
    vm.runInNewContext(fs.readFileSync(path.join(APP_DIR, 'js', 'api.js'), 'utf8'), {
        window: pfWin,
        XMLHttpRequest: PreflightMockXHR,
        Promise: Promise,
        JSON: JSON,
        Math: Math,
        Date: Date,
        Number: Number,
        String: String,
        Array: Array,
        Object: Object,
        Error: Error,
        encodeURIComponent: encodeURIComponent,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout
    });
    var PfApi = pfWin.WHTVApi;

    return Promise.all([
        PfApi.preflightM3u8('https://cdn.test.com/ok.m3u8', 1500).then(function (r) {
            assert.strictEqual(r.ok, true, 'Healthy #EXTM3U must pass preflight');
        }),
        PfApi.preflightM3u8('https://cdn.test.com/dead404.m3u8', 1500).then(function (r) {
            assert.strictEqual(r.ok, false);
            assert.strictEqual(r.definiteDead, true, 'HTTP 404 must be flagged definiteDead immediately at readyState 2');
            assert.strictEqual(r.status, 404);
        }),
        PfApi.preflightM3u8('https://cdn.test.com/soft404.m3u8', 1500).then(function (r) {
            assert.strictEqual(r.ok, false);
            assert.strictEqual(r.definiteDead, true, 'HTTP 200 HTML page without #EXTM3U must be flagged definiteDead');
        }),
        PfApi.preflightM3u8('https://cdn.test.com/master_bad_variant.m3u8', 1500).then(function (r) {
            assert.strictEqual(r.ok, false);
            assert.strictEqual(r.definiteDead, true, 'Master playlist pointing to 404 variant must be flagged definiteDead');
            assert.strictEqual(r.status, 404);
        }),
        PfApi.preflightM3u8('https://cdn.test.com/hang.m3u8', 320).then(function (r) {
            assert.strictEqual(r.ok, false);
            assert.strictEqual(r.timedOut, true, 'Stalled stream must time out cleanly within preflight budget');
        })
    ]);
});

(async function executeAll() {
    for (var i = 0; i < testQueue.length; i++) {
        var t = testQueue[i];
        try {
            await Promise.resolve(t.fn());
            passed++;
            console.log('  [PASS] ' + t.name);
        } catch (err) {
            failed++;
            console.error('  [FAIL] ' + t.name + '\n         -> ' + (err && err.stack ? err.stack : err));
        }
    }
    console.log('------------------------------------------------------------');
    console.log('Total: ' + (passed + failed) + ' | Passed: ' + passed + ' | Failed: ' + failed);
    if (failed > 0) {
        process.exit(1);
    }
    console.log('REGRESSION_SUITE_GREEN=1');
})();
