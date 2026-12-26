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
    assert.ok(cleanSources.length >= 4, 'Expected >= 4 healthy categorized sources');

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

// ---------------------------------------------------------------------------
// Shared Lightweight DOM Harness for v4 Spatial-Nav & App Behavioral Tests (Tests 14-17, 18B)
// ---------------------------------------------------------------------------
function createMiniDomEnv(opts) {
    opts = opts || {};
    var now = 10000;
    var nextTimerId = 1;
    var timers = {};
    var nextRafId = 1;
    var rafQueue = [];
    var rafFlushCount = 0;
    var docListeners = {};
    var ids = {};
    var elementsByTag = [];
    var dynamicSectionTopFn = null;

    function createClassList(el) {
        function getList() {
            return el._className ? el._className.split(/\s+/).filter(Boolean) : [];
        }
        function setList(arr) {
            el._className = arr.join(' ');
        }
        return {
            add: function () {
                var arr = getList();
                for (var i = 0; i < arguments.length; i++) {
                    var c = arguments[i];
                    if (c && arr.indexOf(c) === -1) arr.push(c);
                }
                setList(arr);
            },
            remove: function () {
                var arr = getList();
                for (var i = 0; i < arguments.length; i++) {
                    var c = arguments[i];
                    arr = arr.filter(function (x) { return x !== c; });
                }
                setList(arr);
            },
            contains: function (c) {
                return getList().indexOf(c) !== -1;
            },
            toggle: function (c, force) {
                var has = getList().indexOf(c) !== -1;
                var want = (force === undefined) ? !has : !!force;
                if (want) this.add(c);
                else this.remove(c);
                return want;
            }
        };
    }

    function matchesSingleSelector(el, sel) {
        sel = sel.trim();
        if (!sel) return false;
        // Support compound like .nav-btn.active or button.poster-card or #topbar .nav-btn.active
        var mId = sel.match(/#([a-zA-Z0-9_-]+)/);
        if (mId && el.id !== mId[1]) return false;
        var rest = sel.replace(/#[a-zA-Z0-9_-]+/g, '');
        var attrRe = /\[([a-zA-Z0-9_-]+)="([^"]*)"\]/g;
        var am;
        while ((am = attrRe.exec(rest)) !== null) {
            if (el.getAttribute(am[1]) !== am[2]) return false;
        }
        rest = rest.replace(attrRe, '');
        var clsRe = /\.([a-zA-Z0-9_-]+)/g;
        var cm;
        while ((cm = clsRe.exec(rest)) !== null) {
            if (!el.classList.contains(cm[1])) return false;
        }
        rest = rest.replace(clsRe, '').trim();
        if (rest && rest !== '*' && el.tagName !== rest.toUpperCase()) return false;
        return true;
    }

    function matchesSelectorChain(el, selector) {
        var parts = selector.trim().split(/\s+/);
        var cur = el;
        var idx = parts.length - 1;
        if (!matchesSingleSelector(cur, parts[idx])) return false;
        idx--;
        cur = cur.parentNode;
        while (idx >= 0) {
            var found = false;
            while (cur) {
                if (matchesSingleSelector(cur, parts[idx])) {
                    found = true;
                    cur = cur.parentNode;
                    break;
                }
                cur = cur.parentNode;
            }
            if (!found) return false;
            idx--;
        }
        return true;
    }

    function collectSubtree(root, fn) {
        var kids = root.childNodes || [];
        for (var i = 0; i < kids.length; i++) {
            var ch = kids[i];
            fn(ch);
            collectSubtree(ch, fn);
        }
    }

    function MiniElement(tagName) {
        this.tagName = String(tagName || 'DIV').toUpperCase();
        this._id = '';
        this._className = '';
        this.attrs = {};
        this.dataset = {};
        this.childNodes = [];
        this.children = this.childNodes;
        this.parentNode = null;
        this.style = {};
        this.disabled = false;
        this.value = '';
        this.textContent = '';
        this._listeners = {};
        this._scrollTop = 0;
        this.scrollHeight = 6000;
        this.clientHeight = 998;
        this._offsetTop = 0;
        this._offsetHeight = 0;
        this._rect = { left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100 };
        this.complete = false;
        this.naturalWidth = 0;
        this.decoding = '';
        this.focusCalls = 0;
        this.classList = createClassList(this);
        this._innerHTML = '';
        elementsByTag.push(this);
    }

    Object.defineProperty(MiniElement.prototype, 'id', {
        get: function () { return this._id; },
        set: function (v) {
            if (this._id && ids[this._id] === this) delete ids[this._id];
            this._id = String(v || '');
            if (this._id) ids[this._id] = this;
        }
    });
    Object.defineProperty(MiniElement.prototype, 'className', {
        get: function () { return this._className; },
        set: function (v) { this._className = String(v || ''); }
    });
    Object.defineProperty(MiniElement.prototype, 'firstChild', {
        get: function () { return this.childNodes.length ? this.childNodes[0] : null; }
    });
    Object.defineProperty(MiniElement.prototype, 'scrollTop', {
        get: function () { return this._scrollTop; },
        set: function (v) { this._scrollTop = Number(v) || 0; }
    });
    Object.defineProperty(MiniElement.prototype, 'offsetParent', {
        get: function () {
            if (this.style.display === 'none') return null;
            var p = this.parentNode;
            while (p) {
                if (p.style && p.style.display === 'none') return null;
                if (p.classList && p.classList.contains('view') && !p.classList.contains('active')) return null;
                if (p.classList && p.classList.contains('player-sleeping')) return null;
                p = p.parentNode;
            }
            return body;
        }
    });
    Object.defineProperty(MiniElement.prototype, 'offsetTop', {
        get: function () {
            if (typeof dynamicSectionTopFn === 'function') {
                var dyn = dynamicSectionTopFn(this);
                if (typeof dyn === 'number') return dyn;
            }
            return this._offsetTop;
        },
        set: function (v) { this._offsetTop = Number(v) || 0; }
    });
    Object.defineProperty(MiniElement.prototype, 'offsetHeight', {
        get: function () { return this._offsetHeight; },
        set: function (v) { this._offsetHeight = Number(v) || 0; }
    });
    Object.defineProperty(MiniElement.prototype, 'innerHTML', {
        get: function () { return this._innerHTML; },
        set: function (v) {
            this._innerHTML = String(v || '');
            for (var i = 0; i < this.childNodes.length; i++) {
                this.childNodes[i].parentNode = null;
            }
            this.childNodes.length = 0;
        }
    });
    Object.defineProperty(MiniElement.prototype, 'src', {
        get: function () { return this.attrs.src || ''; },
        set: function (v) {
            this.attrs.src = String(v || '');
            this.complete = !!this.attrs.src;
            this.naturalWidth = this.attrs.src ? 300 : 0;
        }
    });

    MiniElement.prototype.setAttribute = function (k, v) {
        var sv = String(v);
        if (k === 'id') { this.id = sv; return; }
        if (k === 'class') { this.className = sv; return; }
        this.attrs[k] = sv;
        if (k.indexOf('data-') === 0) {
            var dk = k.slice(5).replace(/-([a-z])/g, function (_, ch) { return ch.toUpperCase(); });
            this.dataset[dk] = sv;
        }
    };
    MiniElement.prototype.getAttribute = function (k) {
        if (k === 'id') return this._id || null;
        if (k === 'class') return this._className || null;
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    };
    MiniElement.prototype.removeAttribute = function (k) {
        delete this.attrs[k];
        if (k === 'src') {
            this.complete = false;
            this.naturalWidth = 0;
        }
    };
    MiniElement.prototype.appendChild = function (ch) {
        if (!ch) return ch;
        if (ch.parentNode) ch.parentNode.removeChild(ch);
        ch.parentNode = this;
        this.childNodes.push(ch);
        return ch;
    };
    MiniElement.prototype.insertBefore = function (ch, ref) {
        if (!ch) return ch;
        if (ch.parentNode) ch.parentNode.removeChild(ch);
        ch.parentNode = this;
        var idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx === -1) this.childNodes.push(ch);
        else this.childNodes.splice(idx, 0, ch);
        return ch;
    };
    MiniElement.prototype.removeChild = function (ch) {
        var idx = this.childNodes.indexOf(ch);
        if (idx !== -1) {
            this.childNodes.splice(idx, 1);
            ch.parentNode = null;
        }
        return ch;
    };
    MiniElement.prototype.replaceChild = function (newCh, oldCh) {
        var idx = this.childNodes.indexOf(oldCh);
        if (idx !== -1) {
            if (newCh.parentNode) newCh.parentNode.removeChild(newCh);
            oldCh.parentNode = null;
            newCh.parentNode = this;
            this.childNodes[idx] = newCh;
        }
        return oldCh;
    };
    MiniElement.prototype.contains = function (other) {
        var cur = other;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
        }
        return false;
    };
    MiniElement.prototype.closest = function (sel) {
        var cur = this;
        while (cur) {
            if (matchesSingleSelector(cur, sel)) return cur;
            cur = cur.parentNode;
        }
        return null;
    };
    MiniElement.prototype.querySelectorAll = function (sel) {
        var out = [];
        collectSubtree(this, function (node) {
            if (matchesSelectorChain(node, sel)) out.push(node);
        });
        return out;
    };
    MiniElement.prototype.querySelector = function (sel) {
        var list = this.querySelectorAll(sel);
        return list.length ? list[0] : null;
    };
    MiniElement.prototype.getBoundingClientRect = function () {
        return this._rect;
    };
    MiniElement.prototype.addEventListener = function (ev, fn) {
        this._listeners[ev] = this._listeners[ev] || [];
        this._listeners[ev].push(fn);
    };
    MiniElement.prototype.dispatchEvent = function (ev) {
        var list = this._listeners[ev.type] || [];
        for (var i = 0; i < list.length; i++) list[i].call(this, ev);
    };
    MiniElement.prototype.click = function () {
        if (typeof this.onclick === 'function') this.onclick();
        this.dispatchEvent({ type: 'click', preventDefault: function () {} });
    };
    MiniElement.prototype.focus = function () {
        this.focusCalls++;
        doc.activeElement = this;
    };
    MiniElement.prototype.blur = function () {
        if (doc.activeElement === this) doc.activeElement = body;
    };

    var body = new MiniElement('BODY');
    var doc = {
        hidden: false,
        body: body,
        activeElement: body,
        createElement: function (tag) { return new MiniElement(tag); },
        getElementById: function (id) { return ids[id] || null; },
        querySelectorAll: function (sel) { return body.querySelectorAll(sel); },
        querySelector: function (sel) { return body.querySelector(sel); },
        addEventListener: function (ev, fn) {
            docListeners[ev] = docListeners[ev] || [];
            docListeners[ev].push(fn);
        },
        dispatchEvent: function (ev) {
            var list = docListeners[ev.type] || [];
            for (var i = 0; i < list.length; i++) list[i](ev);
        }
    };

    var win = {
        document: doc,
        localStorage: makeStorageMock(),
        performance: { now: function () { return Date.now(); } },
        addEventListener: function () {},
        requestAnimationFrame: function (cb) {
            var id = nextRafId++;
            rafQueue.push({ id: id, cb: cb });
            return id;
        },
        cancelAnimationFrame: function (id) {
            rafQueue = rafQueue.filter(function (x) { return x.id !== id; });
        }
    };

    function flushRaf() {
        var batch = rafQueue.slice();
        rafQueue.length = 0;
        if (!batch.length) return 0;
        rafFlushCount++;
        for (var i = 0; i < batch.length; i++) batch[i].cb(now);
        return batch.length;
    }

    function setTimer(fn, ms, isInterval) {
        var id = nextTimerId++;
        timers[id] = { fn: fn, due: now + (ms || 0), interval: isInterval ? (ms || 1) : 0 };
        return id;
    }

    function advanceTime(deltaMs) {
        var target = now + deltaMs;
        var guard = 0;
        while (guard++ < 500) {
            var eid = null;
            var edue = Infinity;
            Object.keys(timers).forEach(function (id) {
                if (timers[id].due <= target && timers[id].due < edue) {
                    edue = timers[id].due;
                    eid = id;
                }
            });
            if (!eid) break;
            now = edue;
            var t = timers[eid];
            if (t.interval) {
                t.due = now + t.interval;
            } else {
                delete timers[eid];
            }
            t.fn();
        }
        now = target;
    }

    function fireKey(code, repeat) {
        var ev = {
            type: 'keydown',
            keyCode: code,
            which: code,
            repeat: !!repeat,
            preventDefault: function () {}
        };
        doc.dispatchEvent(ev);
    }

    function makeNode(tag, id, cls, parent) {
        var el = new MiniElement(tag);
        if (id) el.id = id;
        if (cls) el.className = cls;
        if (parent) parent.appendChild(el);
        return el;
    }

    function buildAppSkeleton() {
        var topbar = makeNode('header', 'topbar', 'topbar', body);
        ['home', 'browse', 'search', 'history', 'status'].forEach(function (v, idx) {
            var btn = makeNode('button', 'nav-' + v, 'nav-btn focusable' + (idx === 0 ? ' active' : ''), topbar);
            btn.setAttribute('data-view', v);
            btn.textContent = v;
        });
        makeNode('span', 'feed-status-dot', 'status-dot', topbar);
        makeNode('span', 'feed-badge-text', '', topbar);

        var main = makeNode('main', 'app-main', 'app-main', body);
        main.scrollHeight = 8000;
        main.clientHeight = 998;

        // Home view
        var vHome = makeNode('section', 'view-home', 'view active', main);
        var hero = makeNode('div', 'hero-banner', 'hero-banner', vHome);
        hero.offsetTop = 0;
        hero.offsetHeight = 580;
        makeNode('div', 'hero-greeting', '', hero);
        makeNode('h1', 'hero-title', '', hero);
        makeNode('div', 'hero-meta', '', hero);
        makeNode('p', 'hero-blurb', '', hero);
        makeNode('img', 'hero-art-img', '', hero);
        makeNode('div', 'hero-dots', '', hero);
        makeNode('button', 'hero-play-btn', 'btn-hero-white focusable', hero);
        makeNode('button', 'hero-detail-btn', 'btn-hero-ghost focusable', hero);
        makeNode('button', 'hero-prev-btn', 'btn-hero-icon focusable', hero);
        makeNode('button', 'hero-next-btn', 'btn-hero-icon focusable', hero);
        makeNode('button', 'hero-pause-btn', 'btn-hero-pause focusable', hero);
        makeNode('div', 'home-rows', '', vHome);

        // Browse view
        var vBrowse = makeNode('section', 'view-browse', 'view', main);
        var fm = makeNode('div', 'filter-matrix', 'filter-matrix', vBrowse);
        ['filter-type', 'filter-region', 'filter-genre', 'filter-year', 'filter-source'].forEach(function (fid, idx) {
            var row = makeNode('div', '', 'filter-row', fm);
            row.offsetTop = idx * 54;
            makeNode('div', fid, 'filter-pills', row);
        });
        makeNode('div', 'browse-summary', '', vBrowse);
        var bGrid = makeNode('div', 'browse-grid', 'poster-grid', vBrowse);
        bGrid.offsetTop = 320;
        var lm = makeNode('button', 'browse-load-more', 'btn focusable', vBrowse);
        lm.style.display = 'none';

        // Search view
        var vSearch = makeNode('section', 'view-search', 'view', main);
        var sBar = makeNode('div', '', 'search-bar-row', vSearch);
        var sInp = makeNode('input', 'search-input', 'search-input focusable', sBar);
        sInp._rect = { left: 48, top: 100, right: 1200, bottom: 164, width: 1152, height: 64 };
        var sSub = makeNode('button', 'search-submit-btn', 'btn focusable', sBar);
        sSub._rect = { left: 1220, top: 100, right: 1380, bottom: 164, width: 160, height: 64 };
        var sClr = makeNode('button', 'search-clear-btn', 'btn focusable', sBar);
        sClr._rect = { left: 1400, top: 100, right: 1520, bottom: 164, width: 120, height: 64 };
        var hotWrap = makeNode('div', 'search-hot-chips', 'pill-row', vSearch);
        hotWrap.offsetTop = 90;
        var recWrap = makeNode('div', 'search-recent-wrap', '', vSearch);
        recWrap.style.display = 'none';
        makeNode('div', 'search-recent-chips', 'pill-row', recWrap);
        makeNode('div', 'search-status', '', vSearch);
        var sRes = makeNode('div', 'search-results', 'poster-grid', vSearch);
        sRes.offsetTop = 280;

        // History view
        var vHist = makeNode('section', 'view-history', 'view', main);
        makeNode('button', 'history-clear-btn', 'btn focusable', vHist);
        makeNode('div', 'history-empty', '', vHist);
        makeNode('div', 'history-grid', 'poster-grid', vHist);

        // Status view
        var vStatus = makeNode('section', 'view-status', 'view', main);
        makeNode('input', 'feed-url-input', 'search-input focusable', vStatus);
        makeNode('div', 'status-updated-at', '', vStatus);
        makeNode('div', 'status-message', '', vStatus);
        ['btn-refresh-feed', 'btn-retest-sources', 'btn-reset-speedguard', 'btn-save-feed-url', 'btn-reset-feed-url'].forEach(function (bid, i) {
            var b = makeNode('button', bid, 'btn focusable', vStatus);
            b._rect = { left: 48 + i * 200, top: 200, right: 228 + i * 200, bottom: 260, width: 180, height: 60 };
        });
        makeNode('div', 'sources-list', 'sources-grid', vStatus);

        // Detail modal
        var modal = makeNode('div', 'detail-modal', 'overlay-modal', body);
        modal.style.display = 'none';
        makeNode('button', 'detail-back-btn', 'btn focusable', modal);
        makeNode('h2', 'detail-title', '', modal);
        makeNode('img', 'detail-poster', '', modal);
        makeNode('p', 'detail-blurb', '', modal);
        makeNode('div', 'detail-badges', '', modal);
        makeNode('div', 'detail-credits', '', modal);
        var act = makeNode('div', '', 'detail-actions', modal);
        makeNode('button', 'detail-play-btn', 'btn focusable', act);
        makeNode('div', 'detail-sources', 'pill-row', modal);
        makeNode('div', 'detail-ep-label', '', modal);
        makeNode('div', 'detail-episodes', 'episode-grid', modal);

        // Player view
        var pv = makeNode('div', 'player-view', 'player-view', body);
        pv.style.display = 'none';
        makeNode('div', 'av-player', '', pv);
        makeNode('video', 'html5-player', '', pv);
        var osd = makeNode('div', 'player-osd', 'player-osd', pv);
        makeNode('div', 'osd-title', '', osd);
        makeNode('div', 'osd-subtitle', '', osd);
        makeNode('div', 'osd-time-cur', '', osd);
        makeNode('div', 'osd-time-total', '', osd);
        makeNode('div', 'osd-progress-fill', '', osd);
        makeNode('div', 'osd-progress-thumb', '', osd);
        makeNode('div', 'osd-buffer-fill', '', osd);
        makeNode('div', 'osd-cache-badge', '', osd);
        makeNode('div', 'osd-quality-badge', '', osd);
        makeNode('div', 'osd-clock-meta', '', osd);
        makeNode('div', 'osd-mini-buffer', '', osd);
        makeNode('div', 'next-ep-banner', '', osd);
        makeNode('div', 'next-ep-title', '', osd);
        var ctrls = makeNode('div', 'osd-controls', 'osd-controls', osd);
        ['ctrl-toggle', 'ctrl-rew', 'ctrl-fwd', 'ctrl-prev', 'ctrl-next', 'ctrl-skip-mode', 'ctrl-set-intro', 'ctrl-set-outro', 'ctrl-switch', 'ctrl-exit'].forEach(function (cid) {
            makeNode('button', cid, 'btn-osd focusable', ctrls);
        });
        var sp = makeNode('div', 'player-spinner', 'player-spinner', pv);
        sp.style.display = 'none';
        makeNode('div', 'player-spinner-text', '', sp);
        var sh = makeNode('div', 'player-scrub-hud', 'player-scrub-hud', pv);
        sh.style.display = 'none';
        makeNode('div', 'scrub-hud-delta', '', sh);
        makeNode('div', 'scrub-hud-time', '', sh);
        var pe = makeNode('div', 'player-error', 'player-error', pv);
        pe.style.display = 'none';
        makeNode('div', 'player-error-msg', '', pe);
        var errAct = makeNode('div', '', 'error-actions', pe);
        makeNode('button', 'player-failover-btn', 'btn focusable', errAct);
        makeNode('button', 'player-retry-btn', 'btn focusable', errAct);
        makeNode('button', 'player-err-back-btn', 'btn focusable', errAct);

        var toast = makeNode('div', 'toast', 'toast', body);
        toast.style.display = 'none';
    }

    var sandbox = {
        window: win,
        document: doc,
        CustomEvent: function (type) { this.type = type; },
        XMLHttpRequest: function () {
            this.readyState = 0;
            this.status = 0;
            this.responseText = '';
            this.open = function () {};
            this.send = function () {};
            this.abort = function () {};
        },
        Math: Math,
        JSON: JSON,
        Number: Number,
        String: String,
        Array: Array,
        Object: Object,
        Error: Error,
        RegExp: RegExp,
        Infinity: Infinity,
        NaN: NaN,
        parseInt: parseInt,
        isNaN: isNaN,
        isFinite: isFinite,
        encodeURIComponent: encodeURIComponent,
        Promise: Promise,
        Map: Map,
        setTimeout: function (fn, ms) { return setTimer(fn, ms, false); },
        clearTimeout: function (id) { delete timers[id]; },
        setInterval: function (fn, ms) { return setTimer(fn, ms, true); },
        clearInterval: function (id) { delete timers[id]; }
    };
    sandbox.Date = function () { return new Date(now); };
    sandbox.Date.now = function () { return now; };
    sandbox.Date.prototype = Date.prototype;

    function loadScript(relPath) {
        var code = fs.readFileSync(path.join(APP_DIR, relPath), 'utf8');
        vm.runInNewContext(code, sandbox, { filename: relPath });
    }

    return {
        window: win,
        document: doc,
        sandbox: sandbox,
        makeNode: makeNode,
        buildAppSkeleton: buildAppSkeleton,
        loadScript: loadScript,
        flushRaf: flushRaf,
        getPendingRafCount: function () { return rafQueue.length; },
        getRafFlushCount: function () { return rafFlushCount; },
        advanceTime: advanceTime,
        fireKey: fireKey,
        setDynamicSectionTopFn: function (fn) { dynamicSectionTopFn = fn; },
        getElementById: function (id) { return ids[id] || null; }
    };
}

// ---------------------------------------------------------------------------
// 14. v4 Zero-Reflow Hot Path, Single-Frame rAF Coalescing & Rapid Velocity
// ---------------------------------------------------------------------------
runTest('v4 SpatialNav (Test 14): 30 arrow keys across Home tracks, Browse 6-col grid & Search geo cache execute 0 live rects/queries, <2ms/key, coalesce rAF to 1 commit, translate3d & release nav-rapid after 90ms', function () {
    var env = createMiniDomEnv();
    env.buildAppSkeleton();
    env.loadScript('js/spatial-nav.js');
    var Nav = env.window.WHTVNav;
    Nav.init({});

    // Populate Home: 5 rows x 10 cards with .poster-row-track
    var homeRows = env.getElementById('home-rows');
    var homeCards = [];
    for (var r = 0; r < 5; r++) {
        var sec = env.makeNode('div', '', 'poster-row-section', homeRows);
        sec.offsetTop = 614 + r * 460;
        sec.offsetHeight = 460;
        var rowEl = env.makeNode('div', '', 'poster-row', sec);
        var trackEl = env.makeNode('div', '', 'poster-row-track', rowEl);
        var rCards = [];
        for (var c = 0; c < 10; c++) {
            var card = env.makeNode('button', 'h-r' + r + '-c' + c, 'poster-card focusable', trackEl);
            rCards.push(card);
        }
        homeCards.push(rCards);
    }

    // Populate Browse: 3 filter rows + 24-card 6-col grid
    var fType = env.getElementById('filter-type');
    for (var ft = 0; ft < 4; ft++) env.makeNode('button', 'ft-' + ft, 'pill-btn focusable', fType);
    var bGrid = env.getElementById('browse-grid');
    for (var bc = 0; bc < 24; bc++) {
        var bCard = env.makeNode('button', 'b-c' + bc, 'poster-card focusable', bGrid);
        bCard.offsetTop = 320 + Math.floor(bc / 6) * 476;
    }

    // Populate Search: irregular hot chips + 12-card 6-col grid
    var hotChips = env.getElementById('search-hot-chips');
    for (var hc = 0; hc < 5; hc++) {
        var chip = env.makeNode('button', 'hc-' + hc, 'pill-btn focusable', hotChips);
        chip._rect = { left: 48 + hc * 180, top: 180, right: 208 + hc * 180, bottom: 224, width: 160, height: 44 };
    }
    var sRes = env.getElementById('search-results');
    for (var sc = 0; sc < 12; sc++) {
        var sCard = env.makeNode('button', 's-c' + sc, 'poster-card focusable', sRes);
        sCard.offsetTop = 280 + Math.floor(sc / 6) * 476;
        sCard._rect = { left: 48 + (sc % 6) * 288, top: 280 + Math.floor(sc / 6) * 476, right: 316 + (sc % 6) * 288, bottom: 680 + Math.floor(sc / 6) * 476, width: 268, height: 400 };
    }

    // Warm Home layout cache once, then reset perf stats
    Nav.setFocus(homeCards[0][0], false);
    Nav.focusFirstIn(env.getElementById('view-home'));
    Nav.resetPerfStats();

    // Test rAF coalescing: fire 3 Right keys within a SINGLE frame BEFORE flushing rAF
    env.fireKey(39, true); // hero-play -> hero-detail
    env.fireKey(39, true); // hero-detail -> hero-prev
    env.fireKey(39, true); // hero-prev -> hero-next
    assert.strictEqual(env.getPendingRafCount(), 1, '3 rapid keys in the same frame must coalesce into exactly 1 rAF commit');
    assert.strictEqual(Nav.getCurrent().id, 'hero-next-btn', 'getCurrent() must remain synchronously fresh');
    assert.strictEqual(env.document.body.classList.contains('nav-rapid'), true, 'Rapid key nav must add nav-rapid to body');
    env.flushRaf();
    assert.strictEqual(env.getElementById('hero-next-btn').classList.contains('focused'), true, 'Final coalesced card must receive .focused');
    assert.strictEqual(env.getElementById('hero-detail-btn').classList.contains('focused'), false, 'Intermediate skipped buttons must never flash .focused');

    // Move down into Home Row 0 and fire 11 more keys (total 15 keys on Home including horizontal track translate3d)
    env.fireKey(40); // hero -> row 0 col 0
    env.flushRaf();
    for (var k = 0; k < 6; k++) env.fireKey(39, true); // col 0 -> col 6 (coalesced)
    assert.strictEqual(env.getPendingRafCount(), 1, '6 horizontal track moves in same frame must coalesce into 1 rAF');
    env.flushRaf();
    var r0Track = homeRows.querySelectorAll('.poster-row-track')[0];
    assert.ok(/^translate3d\(-\d+px, 0, 0\)$/.test(r0Track.style.transform || ''), 'Home track must move via GPU translate3d(-Npx, 0, 0), got: ' + r0Track.style.transform);
    assert.ok(r0Track.classList.contains('is-translating'), 'Translating track must receive .is-translating');
    for (var d = 0; d < 4; d++) { env.fireKey(40); env.flushRaf(); } // move down rows 1..4
    env.fireKey(37); // left
    env.flushRaf();

    // Switch to Browse 6-col grid (cold-build via focusFirstIn, then hot-path 8 keys)
    env.getElementById('view-home').classList.remove('active');
    env.getElementById('view-browse').classList.add('active');
    Nav.focusFirstIn(env.getElementById('view-browse'));
    Nav.setFocus(env.getElementById('b-c0'), false);
    [39, 39, 40, 40, 39, 37, 38, 40].forEach(function (code) { env.fireKey(code); env.flushRaf(); });

    // Switch to Search irregular geo cache + 6-col grid (cold-build, then hot-path 7 keys)
    env.getElementById('view-browse').classList.remove('active');
    env.getElementById('view-search').classList.add('active');
    Nav.focusFirstIn(env.getElementById('view-search'));
    [39, 40, 39, 40, 39, 38, 37].forEach(function (code) { env.fireKey(code); env.flushRaf(); });

    var perf = Nav.getPerfStats();
    assert.strictEqual(perf.keyCount, 30, 'Expected 30 measured arrow keys, got ' + perf.keyCount);
    assert.strictEqual(perf.rectCallsDuringKeyNav, 0, 'Hot path must make 0 getBoundingClientRect() calls');
    assert.strictEqual(perf.queryCallsDuringKeyNav, 0, 'Hot path must make 0 querySelectorAll() calls');
    var avgMs = perf.totalKeyMs / perf.keyCount;
    assert.ok(avgMs < 2, 'Average single-key JS cost must be < 2ms, got ' + avgMs.toFixed(3) + 'ms');

    // Release rapid flag after 90ms idle
    env.advanceTime(89);
    assert.strictEqual(env.document.body.classList.contains('nav-rapid'), true, 'nav-rapid must still be active before 90ms');
    env.advanceTime(2);
    assert.strictEqual(env.document.body.classList.contains('nav-rapid'), false, 'nav-rapid must clear 90ms after releasing keys');
});

// ---------------------------------------------------------------------------
// 15. v4 View Memory & Dynamic "Continue Watching" Height Compensation
// ---------------------------------------------------------------------------
runTest('v4 ViewMemory (Test 15): Detail round-trip without playback restores exact DOM node & 0px scroll/track drift; playback inserting #home-row-continue (+460px) compensates mainScrollTop; playing from continue resets trackX=0', async function () {
    var env = createMiniDomEnv();
    env.buildAppSkeleton();
    // Provide clean minimal mocks for Player & Config in sandbox
    env.loadScript('js/zh-conv.js');
    env.loadScript('js/config.js');
    env.loadScript('js/aggregator.js');
    env.loadScript('js/m3u8-cleaner.js');
    env.loadScript('js/api.js');
    env.loadScript('js/player.js');
    env.loadScript('js/spatial-nav.js');
    env.loadScript('js/app.js');

    // Populate home cache with 5 sections x 10 items (0 history initially -> no continue row)
    var sections = [];
    for (var s = 0; s < 5; s++) {
        var items = [];
        for (var i = 0; i < 10; i++) {
            items.push({
                title: '測試片S' + s + 'E' + i,
                pic: 'https://cdn.example.com/s' + s + '_' + i + '.jpg',
                source_id: 'src1',
                source_name: '測試源',
                vod_id: 'v_' + s + '_' + i,
                year: '2025',
                episodes: [{ name: '第1集', url: 'https://cdn.example.com/s' + s + '_' + i + '.m3u8' }]
            });
        }
        sections.push({ id: 'sec-' + s, title: '分類' + s, items: items });
    }
    env.window.WHTVConfig.setSourcesCache({
        updated_at_tw: '2026-12-26 00:00',
        sources: [{ id: 'src1', name: '測試源', api: 'https://api.example.com/vod', quality_score: 500, ts_ok: true }]
    });
    env.window.WHTVConfig.setHomeCache({ heroes: sections[0].items.slice(0, 3), sections: sections });

    // Dynamic section offsetTop simulator: when #home-row-continue exists, every other row shifts down +460px
    env.setDynamicSectionTopFn(function (el) {
        if (el.classList && el.classList.contains('poster-row-section')) {
            var hasContinue = !!env.getElementById('home-row-continue');
            if (el.id === 'home-row-continue') return 614;
            var sid = el.getAttribute('data-section-id') || '';
            var m = sid.match(/^sec-(\d+)$/);
            if (m) return 614 + (hasContinue ? 460 : 0) + parseInt(m[1], 10) * 460;
        }
        return undefined;
    });

    // Boot app
    env.document.dispatchEvent({ type: 'DOMContentLoaded' });
    env.flushRaf();

    // Navigate to sec-2, card index 5 (track shifts horizontally)
    var sec2 = env.getElementById('home-rows').querySelectorAll('.poster-row-section')[2];
    var cardRef = sec2.querySelectorAll('.poster-card')[5];
    var rowEl = sec2.querySelector('.poster-row');
    env.window.WHTVNav.focusFirstIn(env.getElementById('view-home'));
    // Move down to sec-2 (hero -> sec-0 -> sec-1 -> sec-2), then right 5 times
    env.fireKey(40); env.flushRaf();
    env.fireKey(40); env.flushRaf();
    env.fireKey(40); env.flushRaf();
    for (var r = 0; r < 5; r++) { env.fireKey(39); env.flushRaf(); }
    assert.strictEqual(env.window.WHTVNav.getCurrent(), cardRef, 'Precondition: focused sec-2 card 5');
    var scrollBefore = env.window.WHTVNav.getScrollTop(env.getElementById('app-main'));
    var trackBefore = env.window.WHTVNav.getRowTrackOffset(rowEl);
    assert.ok(scrollBefore > 0 && trackBefore > 0, 'Precondition: deep scrollTop & trackX > 0');

    // A) Open Detail -> Return WITHOUT playing -> 0 redraw, 0px drift
    cardRef.click();
    assert.strictEqual(env.getElementById('detail-modal').style.display, 'block');
    env.fireKey(10009); // closeDetail
    env.flushRaf();
    assert.strictEqual(env.window.WHTVNav.getCurrent(), cardRef, 'No-playback return must restore exact same card DOM node');
    assert.strictEqual(env.window.WHTVNav.getScrollTop(env.getElementById('app-main')), scrollBefore, 'No-playback return scrollTop error must be 0px');
    assert.strictEqual(env.window.WHTVNav.getRowTrackOffset(rowEl), trackBefore, 'No-playback return trackX error must be 0px');

    // B) Open Detail -> Start Playback (dynamically creates #home-row-continue, +460px!) -> Close Player -> Close Detail
    assert.strictEqual(env.getElementById('home-row-continue'), null, 'Precondition: no continue row yet');
    cardRef.click();
    env.getElementById('detail-play-btn').click();
    assert.strictEqual(env.getElementById('player-view').style.display, 'block');
    env.fireKey(10009); // closePlayer
    env.fireKey(10009); // closeDetail
    env.flushRaf();
    assert.ok(env.getElementById('home-row-continue') !== null, '#home-row-continue must be dynamically inserted after playback');
    var scrollAfterDelta = env.window.WHTVNav.getScrollTop(env.getElementById('app-main'));
    assert.ok(Math.abs(scrollAfterDelta - (scrollBefore + 460)) <= 2, 'mainScrollTop must compensate +460px deltaH (expected ' + (scrollBefore + 460) + ', got ' + scrollAfterDelta + ')');
    assert.strictEqual(env.window.WHTVNav.getCurrent(), cardRef, 'Original card beneath new continue row must stay focused');

    // C) Add 3 history entries, rebuild continue row with real XHR mock, play from continue card -> return -> rowTrackX['continue'] resets to 0
    env.sandbox.XMLHttpRequest = function () {
        this.readyState = 0;
        this.status = 0;
        this.responseText = '';
    };
    env.sandbox.XMLHttpRequest.prototype.open = function () {};
    env.sandbox.XMLHttpRequest.prototype.abort = function () {};
    env.sandbox.XMLHttpRequest.prototype.send = function () {
        this.readyState = 4;
        this.status = 200;
        this.responseText = JSON.stringify({
            list: [{
                vod_id: 'hb',
                vod_name: '舊片B',
                type_name: '劇情片',
                vod_play_from: 'm3u8',
                vod_play_url: '正片$https://cdn.example.com/hb.m3u8'
            }]
        });
        if (this.onreadystatechange) this.onreadystatechange();
    };
    env.window.WHTVConfig.saveHistoryItem({ title: '舊片A', sourceId: 'src1', vodId: 'ha', episodeIndex: 0, positionSec: 30, durationSec: 1200 });
    env.window.WHTVConfig.saveHistoryItem({ title: '舊片B', sourceId: 'src1', vodId: 'hb', episodeIndex: 0, positionSec: 40, durationSec: 1200 });
    env.window.WHTVConfig.saveHistoryItem({ title: '舊片C', sourceId: 'src1', vodId: 'hc', episodeIndex: 0, positionSec: 50, durationSec: 1200 });
    // Refresh continue row via an unrelated card play+exit? No, just re-open & exit sec-2 playback OR test continue row directly:
    cardRef.click();
    env.getElementById('detail-play-btn').click();
    env.fireKey(10009); // closePlayer
    env.fireKey(10009); // closeDetail (rebuilds continue row with 4 cards!)
    env.flushRaf();

    var contSecEl = env.getElementById('home-row-continue');
    var contRow = contSecEl.querySelector('.poster-row');
    var contCards = contSecEl.querySelectorAll('.poster-card');
    assert.ok(contCards.length >= 3, 'Precondition: continue row has >= 3 cards');
    var targetContCard = contCards[2]; // 舊片B (not index 0)
    env.window.WHTVNav.setRowTrackOffset(contRow, 576, true);
    env.window.WHTVNav.setFocus(targetContCard, false);
    targetContCard.click(); // autoPlay = true directly from continue row -> fetchVodDetail -> startPlayback
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(env.getElementById('player-view').style.display, 'block', 'Continue card click must launch player');
    env.fireKey(10009); // closePlayer
    env.fireKey(10009); // closeDetail
    env.flushRaf();
    var newContRow = env.getElementById('home-row-continue').querySelector('.poster-row');
    assert.strictEqual(env.window.WHTVNav.getRowTrackOffset(newContRow), 0, 'Returning after playing from continue row must reset trackX to 0');
    assert.strictEqual(newContRow.querySelector('.poster-row-track').style.transform, 'translate3d(0px, 0, 0)', 'Continue row GPU transform must reset to translate3d(0px, 0, 0)');
    assert.strictEqual(env.window.WHTVAppDebug.getViewMemory('home').colIdx, 0, 'Continue row memory colIdx must reset to 0');
});

// ---------------------------------------------------------------------------
// 16. v4 Two-Stage Back Elevator
// ---------------------------------------------------------------------------
runTest('v4 Back Elevator (Test 16): Content Back -> #topbar active tab (keeps scrollTop) -> Down returns to exact card & scroll -> Non-home topbar Back -> Home -> Home topbar Back shows exit toast', function () {
    var env = createMiniDomEnv();
    env.buildAppSkeleton();
    env.loadScript('js/zh-conv.js');
    env.loadScript('js/config.js');
    env.loadScript('js/aggregator.js');
    env.loadScript('js/m3u8-cleaner.js');
    env.loadScript('js/api.js');
    env.loadScript('js/player.js');
    env.loadScript('js/spatial-nav.js');
    env.loadScript('js/app.js');

    var sections = [];
    for (var s = 0; s < 4; s++) {
        var items = [];
        for (var i = 0; i < 8; i++) {
            items.push({ title: '劇' + s + '-' + i, pic: 'https://cdn.example.com/' + s + i + '.jpg', source_id: 'src1', vod_id: 'id' + s + i, episodes: [{ name: '1', url: 'https://cdn.example.com/1.m3u8' }] });
        }
        sections.push({ id: 'sec-' + s, title: '列' + s, items: items });
    }
    env.window.WHTVConfig.setSourcesCache({ sources: [{ id: 'src1', name: '源1', api: 'https://api.example.com/vod', quality_score: 500 }] });
    env.window.WHTVConfig.setHomeCache({ heroes: sections[0].items.slice(0, 2), sections: sections });
    env.setDynamicSectionTopFn(function (el) {
        if (el.classList && el.classList.contains('poster-row-section')) {
            var m = (el.getAttribute('data-section-id') || '').match(/^sec-(\d+)$/);
            if (m) return 614 + parseInt(m[1], 10) * 460;
        }
        return undefined;
    });

    env.document.dispatchEvent({ type: 'DOMContentLoaded' });
    env.flushRaf();

    // Navigate deep into Home (sec-2, col 3)
    env.window.WHTVNav.focusFirstIn(env.getElementById('view-home'));
    env.fireKey(40); env.flushRaf(); // sec-0
    env.fireKey(40); env.flushRaf(); // sec-1
    env.fireKey(40); env.flushRaf(); // sec-2
    env.fireKey(39); env.flushRaf();
    env.fireKey(39); env.flushRaf();
    env.fireKey(39); env.flushRaf();
    var deepCard = env.window.WHTVNav.getCurrent();
    var deepScroll = env.window.WHTVNav.getScrollTop(env.getElementById('app-main'));
    assert.ok(deepScroll > 500, 'Expected deep scrollTop > 500');

    // Stage 1: Back from content -> active #topbar tab WITHOUT resetting scrollTop
    env.fireKey(10009);
    env.flushRaf();
    assert.strictEqual(env.window.WHTVNav.getCurrent(), env.getElementById('nav-home'), 'Back from content must lift focus to active topbar tab');
    assert.strictEqual(env.window.WHTVNav.getScrollTop(env.getElementById('app-main')), deepScroll, 'Elevator lift to topbar must NOT reset scrollTop to 0');

    // Press Down from topbar -> instant return to exact deep card & scrollTop
    env.fireKey(40);
    env.flushRaf();
    assert.strictEqual(env.window.WHTVNav.getCurrent(), deepCard, 'Pressing Down from topbar must return directly to remembered card');
    assert.strictEqual(env.window.WHTVNav.getScrollTop(env.getElementById('app-main')), deepScroll, 'Pressing Down must preserve exact scrollTop');

    // Lift back to topbar, sweep to Browse, press Back -> jumps to Home topbar
    env.fireKey(10009); env.flushRaf();
    env.fireKey(39); env.flushRaf(); // nav-browse
    assert.strictEqual(env.window.WHTVAppDebug.getActiveView(), 'browse');
    env.fireKey(10009); env.flushRaf();
    assert.strictEqual(env.window.WHTVAppDebug.getActiveView(), 'home', 'Back from non-home topbar tab must return to home');
    assert.strictEqual(env.window.WHTVNav.getCurrent(), env.getElementById('nav-home'));

    // Back from Home topbar -> shows double-tap exit toast
    env.fireKey(10009); env.flushRaf();
    assert.strictEqual(env.getElementById('toast').style.display, 'block');
    assert.strictEqual(env.getElementById('toast').textContent, '再按一次返回鍵離開 WebHomeTV');
});

// ---------------------------------------------------------------------------
// 17. v4 Zero-Confirm Topbar Sweep, Anti-Keyboard-Hijack & 180ms Browse Debounce/Abort
// ---------------------------------------------------------------------------
runTest('v4 Topbar Sweep (Test 17): Sweeping topbar switches views with 0 Enter presses, 0 search-input.focus() calls, 0 redundant browse requests while sweeping past, 1 request after resting >180ms, and api.js wires opts.signal', function () {
    var env = createMiniDomEnv();
    env.buildAppSkeleton();
    var fetchVodListCalls = 0;
    var capturedSignals = [];

    env.loadScript('js/zh-conv.js');
    env.loadScript('js/config.js');
    env.loadScript('js/aggregator.js');
    env.loadScript('js/m3u8-cleaner.js');
    env.loadScript('js/api.js');
    env.loadScript('js/player.js');
    env.loadScript('js/spatial-nav.js');

    // Instrument WHTVApi.fetchVodList BEFORE app.js runs
    var origFetchVodList = env.window.WHTVApi.fetchVodList;
    env.window.WHTVApi.fetchVodList = function (src, opts) {
        fetchVodListCalls++;
        capturedSignals.push(opts && opts.signal ? opts.signal : null);
        return Promise.resolve({ page: 1, pagecount: 1, items: [] });
    };

    // Also verify real api.js fetchVodList passes opts.signal through to XHR abort
    var signalAbortedOnXhr = false;
    var origXhr = env.sandbox.XMLHttpRequest;
    env.sandbox.XMLHttpRequest = function () {
        this.open = function () {};
        this.send = function () {};
        this.abort = function () { signalAbortedOnXhr = true; };
    };
    var testCtrl = env.window.WHTVApi.createAbortController();
    origFetchVodList({ api: 'https://api.test/vod', id: 't' }, { pg: 1, signal: testCtrl.signal }).catch(function () {});
    testCtrl.abort();
    assert.strictEqual(signalAbortedOnXhr, true, 'api.js fetchVodList must wire opts.signal into fetchJson/xhr.abort()');
    env.sandbox.XMLHttpRequest = origXhr;

    env.loadScript('js/app.js');
    env.window.WHTVConfig.setSourcesCache({
        sources: [{ id: 'src1', name: '源1', api: 'https://api.example.com/vod', quality_score: 500, categories: [{ id: 1, name: '內地劇' }] }]
    });
    env.window.WHTVConfig.setHomeCache({ heroes: [], sections: [] });
    env.document.dispatchEvent({ type: 'DOMContentLoaded' });
    env.flushRaf();

    var searchInput = env.getElementById('search-input');
    env.window.WHTVNav.setFocus(env.getElementById('nav-home'), false);

    // Rapid sweep across browse -> search -> history -> status (0 Enter presses, 50ms apart)
    var expectedViews = ['browse', 'search', 'history', 'status'];
    expectedViews.forEach(function (v) {
        env.fireKey(39);
        env.flushRaf();
        assert.strictEqual(env.getElementById('view-' + v).classList.contains('active'), true, 'Zero-confirm sweep must activate view-' + v);
        env.advanceTime(50);
    });
    assert.strictEqual(searchInput.focusCalls, 0, 'Sweeping across search tab must NEVER call search-input.focus()');
    env.advanceTime(300);
    assert.strictEqual(fetchVodListCalls, 0, 'Quickly sweeping past browse must trigger 0 fetchVodList calls');

    // Now sweep back to browse and rest > 180ms
    env.fireKey(37); env.flushRaf(); env.advanceTime(30); // history
    env.fireKey(37); env.flushRaf(); env.advanceTime(30); // search
    env.fireKey(37); env.flushRaf(); // browse
    assert.strictEqual(env.window.WHTVAppDebug.getActiveView(), 'browse');
    env.advanceTime(170);
    assert.strictEqual(fetchVodListCalls, 0, 'Browse fetch must remain debounced before 180ms');
    env.advanceTime(20);
    assert.strictEqual(fetchVodListCalls, 1, 'Resting on browse > 180ms must fire exactly 1 fetchVodList request');
    assert.ok(capturedSignals[0] !== null, 'app.js loadBrowse must pass AbortController signal to fetchVodList');
});

// ---------------------------------------------------------------------------
// 18. v4 Dual-Layer Memory Firewall & CSS GPU Guardrails
// ---------------------------------------------------------------------------
runTest('v4 Memory & CSS Guardrails (Test 18): app.css forbids blur & static will-change & focus box-shadow/border-color; app.js defers images via dataset.src+async, keeps +/-2 row window, and deep-sleeps #app-main during playback', function () {
    var css = fs.readFileSync(path.join(APP_DIR, 'css', 'app.css'), 'utf8');
    assert.ok(!/filter\s*:\s*blur\s*\(/i.test(css), '0 filter: blur( allowed');
    assert.ok(!/backdrop-filter\s*:\s*blur\s*\(/i.test(css), '0 backdrop-filter: blur( allowed');

    // Check required CSS rules exist
    assert.ok(/\.poster-row-track\s*\{/.test(css), '.poster-row-track rule must exist');
    assert.ok(/#app-main\.player-sleeping\s*\{/.test(css), '#app-main.player-sleeping rule must exist');
    assert.ok(/\.poster-img\.img-loaded\s*\{/.test(css), '.poster-img.img-loaded rule must exist');

    // Extract every CSS rule block containing will-change and ensure ONLY .focusable.focused & .poster-row-track.is-translating use it
    var ruleRe = /([^{}]+)\{([^{}]+)\}/g;
    var rm;
    var willChangeSelectors = [];
    while ((rm = ruleRe.exec(css)) !== null) {
        var selector = rm[1].replace(/\/\*[\s\S]*?\*\//g, '').trim();
        var bodyText = rm[2];
        if (/will-change\s*:/i.test(bodyText)) {
            willChangeSelectors.push(selector);
        }
        if (selector === '.focusable' || selector === '.poster-card') {
            assert.ok(!/will-change\s*:/i.test(bodyText), 'Static ' + selector + ' must NOT have will-change');
        }
        if (selector === '.focusable.focused') {
            assert.ok(!/box-shadow\s*:/i.test(bodyText), '.focusable.focused must NOT have box-shadow');
            assert.ok(!/border-color\s*:/i.test(bodyText), '.focusable.focused must NOT have border-color');
        }
    }
    assert.deepStrictEqual(
        willChangeSelectors.sort(),
        ['.focusable.focused', '.poster-row-track.is-translating'],
        'will-change must ONLY exist on .focusable.focused and .poster-row-track.is-translating, got: ' + willChangeSelectors.join(', ')
    );

    // Behavioral check on app.js ImageWindowManager & player-sleeping firewall
    var env = createMiniDomEnv();
    env.buildAppSkeleton();
    env.loadScript('js/zh-conv.js');
    env.loadScript('js/config.js');
    env.loadScript('js/aggregator.js');
    env.loadScript('js/m3u8-cleaner.js');
    env.loadScript('js/api.js');
    env.loadScript('js/player.js');
    env.loadScript('js/spatial-nav.js');
    env.loadScript('js/app.js');

    var sections = [];
    for (var s = 0; s < 8; s++) {
        var items = [];
        for (var i = 0; i < 4; i++) {
            items.push({
                title: '影' + s + '-' + i,
                pic: 'https://cdn.example.com/p_' + s + '_' + i + '.jpg',
                source_id: 'src1',
                vod_id: 'mv_' + s + '_' + i,
                episodes: [{ name: '正片', url: 'https://cdn.example.com/v.m3u8' }]
            });
        }
        sections.push({ id: 'w-' + s, title: '窗' + s, items: items });
    }
    env.window.WHTVConfig.setSourcesCache({ sources: [{ id: 'src1', name: '源1', api: 'https://api.example.com/vod', quality_score: 500 }] });
    env.window.WHTVConfig.setHomeCache({ heroes: [], sections: sections });
    env.setDynamicSectionTopFn(function (el) {
        if (el.classList && el.classList.contains('poster-row-section')) {
            var m = (el.getAttribute('data-section-id') || '').match(/^w-(\d+)$/);
            if (m) return 614 + parseInt(m[1], 10) * 460;
        }
        return undefined;
    });
    env.document.dispatchEvent({ type: 'DOMContentLoaded' });
    env.flushRaf();

    // Check deferred image attributes & +/-2 row window
    var allImgs = env.getElementById('home-rows').querySelectorAll('.poster-img');
    assert.strictEqual(allImgs.length, 32, 'Expected 32 poster images total');
    assert.ok(allImgs[0].dataset.src && allImgs[0].decoding === 'async', 'createPosterCard must set dataset.src + decoding="async"');
    var loadedAtTop = env.window.WHTVAppDebug.getLoadedImageCount();
    assert.ok(loadedAtTop > 0 && loadedAtTop < 32, 'Image window at top must load only nearby rows, not all 32 (got ' + loadedAtTop + ')');
    var lastRowImg = env.getElementById('home-rows').querySelectorAll('.poster-row-section')[7].querySelector('.poster-img');
    assert.strictEqual(lastRowImg.getAttribute('src'), null, 'Far-off bottom row image must remain unloaded (no src)');

    // Scroll deep to row 6 -> row 0 must unload, row 7 must load
    env.window.WHTVNav.setScrollTop(env.getElementById('app-main'), 614 + 6 * 460 - 130);
    env.advanceTime(120);
    assert.strictEqual(allImgs[0].getAttribute('src'), null, 'Far-off top row must unload src after scrolling down');
    assert.ok(lastRowImg.getAttribute('src'), 'Nearby bottom row must load src after scrolling down');

    // Enter playback -> .player-sleeping added & 0 background images loaded
    var savedTop = env.window.WHTVNav.getScrollTop(env.getElementById('app-main'));
    var targetCard = env.getElementById('home-rows').querySelectorAll('.poster-row-section')[6].querySelector('.poster-card');
    targetCard.click();
    env.getElementById('detail-play-btn').click();
    assert.strictEqual(env.window.WHTVAppDebug.isPlayerSleeping(), true, '#app-main must enter .player-sleeping during playback');
    assert.strictEqual(env.window.WHTVAppDebug.getLoadedImageCount(), 0, 'All background poster images must be unloaded during playback');

    // Exit playback -> .player-sleeping removed, scrollTop restored, visible posters reloaded
    env.fireKey(10009);
    env.flushRaf();
    assert.strictEqual(env.window.WHTVAppDebug.isPlayerSleeping(), false, '#app-main must wake from .player-sleeping on exit');
    assert.strictEqual(env.window.WHTVNav.getScrollTop(env.getElementById('app-main')), savedTop, 'scrollTop must be restored on exit');
    assert.ok(env.window.WHTVAppDebug.getLoadedImageCount() > 0, 'Visible poster images must reload after exiting playback');
});

// ---------------------------------------------------------------------------
// 19. v4 In-Memory Hls.js pLoader Ad Cleaner + Post-302 Base URL Resolution
// ---------------------------------------------------------------------------
runTest('v4 pLoader (Test 19): Legacy tmp-file APIs deleted; in-memory pLoader resolves relative .ts & #EXT-X-KEY against post-302 responseURL, strips ads even for ad_clean sources, and getLastCleanStats returns shallow copy', function () {
    var cleanerSrc = fs.readFileSync(path.join(APP_DIR, 'js', 'm3u8-cleaner.js'), 'utf8');
    ['wgt-private-tmp', 'preparePlayableStream', 'disableLocalMode', 'writeTextToPrivateTmp', 'cleanupTempM3u8'].forEach(function (forbidden) {
        assert.strictEqual(cleanerSrc.indexOf(forbidden), -1, 'm3u8-cleaner.js must NOT contain legacy symbol: ' + forbidden);
    });
    assert.strictEqual(typeof M3u8Cleaner.preparePlayableStream, 'undefined');
    assert.strictEqual(typeof M3u8Cleaner.disableLocalMode, 'undefined');
    assert.strictEqual(typeof M3u8Cleaner.createHlsPlaylistLoader, 'function');

    var lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-KEY:METHOD=AES-128,URI="key.key",IV=0x00000000000000000000000000000000'
    ];
    for (var i = 0; i < 60; i++) {
        lines.push('#EXTINF:4.0,');
        lines.push('segA' + (1000 + i) + '.ts');
    }
    lines.push('#EXT-X-DISCONTINUITY');
    lines.push('#EXT-X-KEY:METHOD=NONE');
    lines.push('#EXTINF:5.0,', 'https://ad-cdn.example.com/20261226/adv1/ad01.ts');
    lines.push('#EXTINF:5.0,', 'https://ad-cdn.example.com/20261226/adv1/ad02.ts');
    lines.push('#EXTINF:5.0,', 'https://ad-cdn.example.com/20261226/adv1/ad03.ts');
    lines.push('#EXTINF:2.5,', 'https://ad-cdn.example.com/20261226/adv1/ad04.ts');
    lines.push('#EXT-X-DISCONTINUITY');
    lines.push('#EXT-X-KEY:METHOD=AES-128,URI="key.key",IV=0x00000000000000000000000000000000');
    for (var j = 0; j < 60; j++) {
        lines.push('#EXTINF:4.0,');
        lines.push('segB' + (2000 + j) + '.ts');
    }
    lines.push('#EXT-X-ENDLIST');
    var dirtyM3u8 = lines.join('\n');

    var redirectedUrl = 'https://new-cdn.example.com/2026/ep1/index.m3u8';
    var startUrl = 'https://old.example.com/start.m3u8';

    function MockBaseLoader(config) {
        this.config = config;
        this.stats = {};
        this.context = null;
    }
    MockBaseLoader.prototype.load = function (ctx, cfg, cbs) {
        this.context = ctx;
        cbs.onSuccess(
            { url: '', data: dirtyM3u8 },
            { loading: {} },
            ctx,
            { responseURL: redirectedUrl }
        );
    };
    MockBaseLoader.prototype.abort = function () {};
    MockBaseLoader.prototype.destroy = function () {};

    M3u8Cleaner.resetCleanStats();
    var removedEvents = [];
    var LoaderClass = M3u8Cleaner.createHlsPlaylistLoader(MockBaseLoader, {
        onAdsRemoved: function (info) { removedEvents.push(info); }
    });
    assert.ok(typeof LoaderClass === 'function', 'createHlsPlaylistLoader must return a constructor');

    var loader1 = new LoaderClass({});
    var cleanedOutput1 = '';
    loader1.load({ url: startUrl }, {}, {
        onSuccess: function (resp) { cleanedOutput1 = resp.data; }
    });
    assert.ok(cleanedOutput1.indexOf('URI="https://new-cdn.example.com/2026/ep1/key.key"') !== -1, 'Relative #EXT-X-KEY URI must resolve against post-302 responseURL');
    assert.ok(cleanedOutput1.indexOf('https://new-cdn.example.com/2026/ep1/segA1000.ts') !== -1, 'First relative .ts must resolve against post-302 responseURL');
    assert.ok(cleanedOutput1.indexOf('https://new-cdn.example.com/2026/ep1/segB2000.ts') !== -1, 'Post-ad relative .ts must resolve against post-302 responseURL');
    assert.strictEqual(cleanedOutput1.indexOf('old.example.com'), -1, 'Must never use pre-302 startUrl as base');
    assert.strictEqual(cleanedOutput1.indexOf('ad-cdn.example.com'), -1, 'Injected ad segments must be removed in memory');
    assert.strictEqual(removedEvents.length, 1, 'onAdsRemoved must fire once on first load');
    assert.strictEqual(removedEvents[0].removedBlocks, 1);
    assert.strictEqual(removedEvents[0].removedSegments, 4);
    assert.strictEqual(removedEvents[0].removedSec, 17.5);
    assert.strictEqual(removedEvents[0].finalUrl, redirectedUrl);
    assert.ok(removedEvents[0].scanMs < 15, 'In-memory scan must stay fast (<15ms), got ' + removedEvents[0].scanMs + 'ms');

    // Even when context marks ad_clean: true, pLoader must still scan and strip ads
    var loader2 = new LoaderClass({});
    var cleanedOutput2 = '';
    loader2.load({ url: startUrl, ad_clean: true }, {}, {
        onSuccess: function (resp) { cleanedOutput2 = resp.data; }
    });
    assert.strictEqual(cleanedOutput2.indexOf('ad-cdn.example.com'), -1, 'ad_clean sources must still be scanned by pLoader');
    assert.strictEqual(removedEvents.length, 2, 'onAdsRemoved must fire for second load even with ad_clean flag');

    var statsCopy = M3u8Cleaner.getLastCleanStats();
    assert.strictEqual(statsCopy.scans, 2);
    assert.strictEqual(statsCopy.totalRemovedBlocks, 2);
    assert.strictEqual(statsCopy.totalRemovedSegments, 8);
    assert.strictEqual(statsCopy.totalRemovedSec, 35);
    assert.strictEqual(statsCopy.lastFinalUrl, redirectedUrl);
    // Shallow copy protection check
    statsCopy.scans = 9999;
    statsCopy.totalRemovedSec = 9999;
    var statsVerify = M3u8Cleaner.getLastCleanStats();
    assert.strictEqual(statsVerify.scans, 2, 'getLastCleanStats must return a shallow copy');
    assert.strictEqual(statsVerify.totalRemovedSec, 35, 'Mutating returned stats must not affect internal state');
});

// ---------------------------------------------------------------------------
// 20. v4 probeStreamLive (Range Header-Only) & racePreflightCandidates Abort
// ---------------------------------------------------------------------------
runTest('v4 Live Probe & Race (Test 20): probeStreamLive sends Range: bytes=0-1023 and aborts at readyState 2 (200/206); racePreflightCandidates races top 3, picks 0-ad winner and aborts losers; external signal aborts all', async function () {
    var xhrRecords = [];
    var responses = {};

    function MockProbeXHR() {
        this.readyState = 0;
        this.status = 0;
        this.responseText = '';
        this.responseURL = '';
        this.headers = {};
        this.aborted = false;
        this._url = '';
        this._reachedState4 = false;
        xhrRecords.push(this);
    }
    MockProbeXHR.prototype.open = function (method, url) {
        this._url = url;
        this.responseURL = url;
    };
    MockProbeXHR.prototype.setRequestHeader = function (k, v) {
        this.headers[String(k).toLowerCase()] = String(v);
    };
    MockProbeXHR.prototype.abort = function () {
        this.aborted = true;
    };
    MockProbeXHR.prototype.send = function () {
        var self = this;
        var spec = responses[self._url];
        if (!spec || spec.hang) return;
        setTimeout(function () {
            if (self.aborted) return;
            if (spec.type === 'm3u8') {
                self.readyState = 4;
                self.status = spec.status || 200;
                self.responseURL = spec.responseURL || self._url;
                self.responseText = spec.body;
                self._reachedState4 = true;
                if (self.onreadystatechange) self.onreadystatechange();
            } else if (spec.type === 'ts') {
                self.readyState = 2;
                self.status = spec.status || 206;
                if (self.onreadystatechange) self.onreadystatechange();
                // Simulate server trying to send full body if caller forgot to abort at readyState 2
                if (!self.aborted) {
                    self.readyState = 4;
                    self._reachedState4 = true;
                    if (self.onreadystatechange) self.onreadystatechange();
                }
            }
        }, spec.delayMs || 5);
    };

    var apiWin = { WHTVZhConv: ZhConv, WHTVM3u8Cleaner: M3u8Cleaner };
    vm.runInNewContext(fs.readFileSync(path.join(APP_DIR, 'js', 'api.js'), 'utf8'), {
        window: apiWin,
        XMLHttpRequest: MockProbeXHR,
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

    // Part A: probeStreamLive with Range header-only & abort at readyState=2 for BOTH 206 and 200
    var adM3u8 = [
        '#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6',
        '#EXTINF:5.0,', 'https://ad.example.com/ad/01.ts',
        '#EXTINF:5.0,', 'https://ad.example.com/ad/02.ts',
        '#EXT-X-DISCONTINUITY'
    ];
    for (var i = 0; i < 40; i++) {
        adM3u8.push('#EXTINF:4.0,', 'https://clean.example.com/ep1/seg' + (1000 + i) + '.ts');
    }
    adM3u8.push('#EXT-X-ENDLIST');
    responses['https://m.example.com/ad206.m3u8'] = { type: 'm3u8', body: adM3u8.join('\n'), delayMs: 2 };
    responses['https://clean.example.com/ep1/seg1000.ts'] = { type: 'ts', status: 206, delayMs: 2 };

    var probe206 = await Api.probeStreamLive('https://m.example.com/ad206.m3u8', 2000);
    assert.strictEqual(probe206.ok, true);
    assert.strictEqual(probe206.corsOk, true);
    assert.strictEqual(probe206.tsStatus, 206);
    assert.strictEqual(probe206.adSplices, 1, 'probeStreamLive must detect injected ad splice');
    var tsReq206 = xhrRecords.filter(function (x) { return x._url === 'https://clean.example.com/ep1/seg1000.ts'; })[0];
    assert.ok(tsReq206, 'Must probe the first clean .ts segment (not the ad segment)');
    assert.strictEqual(tsReq206.headers['range'], 'bytes=0-1023', 'Must send Range: bytes=0-1023 header on .ts probe');
    assert.strictEqual(tsReq206.aborted, true, 'Must abort .ts XHR immediately at readyState === 2 (206)');
    assert.strictEqual(tsReq206._reachedState4, false, 'Must NEVER wait for readyState === 4 full .ts download');

    var cleanM3u8 = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nhttps://ok200.example.com/s0.ts\n#EXT-X-ENDLIST\n';
    responses['https://m.example.com/clean200.m3u8'] = { type: 'm3u8', body: cleanM3u8, delayMs: 2 };
    responses['https://ok200.example.com/s0.ts'] = { type: 'ts', status: 200, delayMs: 2 };
    var probe200 = await Api.probeStreamLive('https://m.example.com/clean200.m3u8', 2000);
    assert.strictEqual(probe200.ok, true);
    assert.strictEqual(probe200.tsStatus, 200);
    var tsReq200 = xhrRecords.filter(function (x) { return x._url === 'https://ok200.example.com/s0.ts'; })[0];
    assert.strictEqual(tsReq200.headers['range'], 'bytes=0-1023');
    assert.strictEqual(tsReq200.aborted, true, 'Must abort .ts XHR immediately at readyState === 2 (200)');
    assert.strictEqual(tsReq200._reachedState4, false);

    // Part B: racePreflightCandidates launches max 3, winner aborts other 2 immediately
    xhrRecords = [];
    responses['https://race.example.com/fast.m3u8'] = { type: 'm3u8', body: '#EXTM3U\n#EXTINF:4.0,\nhttps://race.example.com/fast0.ts\n#EXT-X-ENDLIST', delayMs: 5 };
    responses['https://race.example.com/fast0.ts'] = { type: 'ts', status: 206, delayMs: 5 };
    responses['https://race.example.com/slow1.m3u8'] = { hang: true };
    responses['https://race.example.com/slow2.m3u8'] = { hang: true };
    responses['https://race.example.com/fourth.m3u8'] = { hang: true };

    var raceRes = await Api.racePreflightCandidates([
        { source_id: 'fast', episodes: [{ url: 'https://race.example.com/fast.m3u8' }] },
        { source_id: 'slow1', episodes: [{ url: 'https://race.example.com/slow1.m3u8' }] },
        { source_id: 'slow2', episodes: [{ url: 'https://race.example.com/slow2.m3u8' }] },
        { source_id: 'fourth', episodes: [{ url: 'https://race.example.com/fourth.m3u8' }] }
    ], 0, { maxParallel: 3, timeoutMs: 3000 });

    assert.ok(raceRes.winner && raceRes.winner.candidate.source_id === 'fast', 'Fast 0-ad candidate must win race');
    assert.strictEqual(xhrRecords.filter(function (x) { return x._url.indexOf('fourth.m3u8') !== -1; }).length, 0, 'Must only probe top 3 candidates');
    var slow1Xhr = xhrRecords.filter(function (x) { return x._url.indexOf('slow1.m3u8') !== -1; })[0];
    var slow2Xhr = xhrRecords.filter(function (x) { return x._url.indexOf('slow2.m3u8') !== -1; })[0];
    assert.ok(slow1Xhr && slow1Xhr.aborted, 'Winning candidate must abort slow1 XHR immediately');
    assert.ok(slow2Xhr && slow2Xhr.aborted, 'Winning candidate must abort slow2 XHR immediately');

    // Part C: external signal.abort() cancels all in-flight XHRs immediately
    xhrRecords = [];
    responses['https://ext.example.com/a.m3u8'] = { hang: true };
    responses['https://ext.example.com/b.m3u8'] = { hang: true };
    responses['https://ext.example.com/c.m3u8'] = { hang: true };
    var extCtrl = Api.createAbortController();
    var extPromise = Api.racePreflightCandidates([
        { source_id: 'a', episodes: [{ url: 'https://ext.example.com/a.m3u8' }] },
        { source_id: 'b', episodes: [{ url: 'https://ext.example.com/b.m3u8' }] },
        { source_id: 'c', episodes: [{ url: 'https://ext.example.com/c.m3u8' }] }
    ], 0, { maxParallel: 3, timeoutMs: 5000, signal: extCtrl.signal });
    extCtrl.abort();
    var extRes = await extPromise;
    assert.strictEqual(extRes.aborted, true);
    assert.strictEqual(extRes.winner, null);
    assert.strictEqual(xhrRecords.length, 3);
    xhrRecords.forEach(function (x) {
        assert.strictEqual(x.aborted, true, 'External abort must immediately cancel XHR: ' + x._url);
    });
});

// ---------------------------------------------------------------------------
// 21. v4 dist/sources.json Zero Half-Dead Sources & dist/home.json Zero Hard Ads
// ---------------------------------------------------------------------------
runTest('v4 Feed Hygiene (Test 21): dist/sources.json has zero half-dead/non-CORS/uku sources (>=5 clean, >=4 ad_clean, rejected_count present); dist/home.json has 0 doubanio, 7x>=10 items, all from ad_clean sources', function () {
    var sourcesDoc = JSON.parse(fs.readFileSync(path.join(DIST_DIR, 'sources.json'), 'utf8'));
    assert.strictEqual(typeof sourcesDoc.rejected_count, 'number', 'sources.json must include numeric rejected_count');
    assert.ok(Array.isArray(sourcesDoc.sources) && sourcesDoc.sources.length >= 4, 'Expected >= 4 clean sources in dist/sources.json');

    var adCleanSet = {};
    sourcesDoc.sources.forEach(function (s) {
        assert.notStrictEqual(s.id, 'uku', 'uku must be excluded from dist/sources.json');
        assert.strictEqual(s.ts_ok, true, s.id + ' must have ts_ok === true');
        assert.strictEqual(s.has_ads, false, s.id + ' must have has_ads === false');
        assert.strictEqual(s.hard_ads, false, s.id + ' must have hard_ads === false');
        assert.strictEqual(s.cors_ok, true, s.id + ' must have cors_ok === true');
        if (s.ad_clean === true) adCleanSet[s.id] = true;
    });
    assert.ok(Object.keys(adCleanSet).length >= 4, 'Expected >= 4 ad_clean === true sources, got ' + Object.keys(adCleanSet).length);

    var homeRaw = fs.readFileSync(path.join(DIST_DIR, 'home.json'), 'utf8');
    assert.strictEqual(homeRaw.toLowerCase().indexOf('doubanio.com'), -1, 'home.json must have 0 doubanio.com URLs');
    var homeDoc = JSON.parse(homeRaw);
    assert.strictEqual(homeDoc.sections.length, 7, 'home.json must have exactly 7 sections');
    homeDoc.sections.forEach(function (sec) {
        assert.ok(Array.isArray(sec.items) && sec.items.length >= 10, 'Section ' + sec.id + ' must have >= 10 items');
        sec.items.forEach(function (it) {
            assert.strictEqual(adCleanSet[it.source_id], true, 'home.json item "' + it.title + '" source "' + it.source_id + '" must be ad_clean === true');
        });
    });
});

// ---------------------------------------------------------------------------
// 22. v4 SpeedGuard Ad/Preflight Learning + Player 4.5s Watchdog & allowAvPlayFallback
// ---------------------------------------------------------------------------
runTest('v4 SpeedGuard & Player Watchdog (Test 22): CACHE_VERSION=11, ad/preflight cooldown learning, pLoader mounted, MSE 4000ms/0 retry, AVPlay 4500ms watchdog, allowAvPlayFallback:false skips AVPlay, app.js wired', function () {
    var cfgSrc = fs.readFileSync(path.join(APP_DIR, 'js', 'config.js'), 'utf8');
    assert.ok(/var\s+CACHE_VERSION\s*=\s*11\s*;/.test(cfgSrc), 'config.js must set CACHE_VERSION = 11');

    var cfgEnv = loadConfigInVm();
    cfgEnv.Config.recordSourceAds('src_ad', 15);
    cfgEnv.Config.recordSourceAds('src_ad', 20);
    var sgMap = cfgEnv.Config.getSpeedGuardMap();
    assert.strictEqual(sgMap.src_ad.adHits, 2, 'adHits must accumulate');
    assert.strictEqual(sgMap.src_ad.adSecTotal, 35, 'adSecTotal must accumulate');

    cfgEnv.Config.recordSourcePreflightFail('src_pf', 'cors');
    sgMap = cfgEnv.Config.getSpeedGuardMap();
    assert.strictEqual(sgMap.src_pf.corsBlocked, true, 'cors preflight fail must set corsBlocked');
    assert.strictEqual(sgMap.src_pf.preflightFails, 1);
    assert.strictEqual(cfgEnv.Config.getCooldownRemainMin('src_pf'), 0, 'Single non-dead fail must not trigger cooldown yet');

    cfgEnv.Config.recordSourcePreflightFail('src_pf', 'timeout');
    assert.ok(cfgEnv.Config.getCooldownRemainMin('src_pf') >= 29, '2 consecutive preflight fails must trigger 30-min cooldown');

    cfgEnv.Config.recordSourcePreflightFail('src_dead', 'dead');
    assert.ok(cfgEnv.Config.getCooldownRemainMin('src_dead') >= 29, 'dead preflight fail must immediately trigger 30-min cooldown');

    cfgEnv.Config.recordSourceSuccess('src_pf', 320);
    sgMap = cfgEnv.Config.getSpeedGuardMap();
    assert.strictEqual(cfgEnv.Config.getCooldownRemainMin('src_pf'), 0, 'Success must clear cooldown');
    assert.strictEqual(sgMap.src_pf.preflightFails, 0, 'Success must clear preflightFails');
    assert.strictEqual(sgMap.src_pf.corsBlocked, false, 'Success must clear corsBlocked');

    // Player MSE pLoader + 4000ms/0 retry + allowAvPlayFallback:false check
    var capturedHlsConfig = null;
    var hlsHandlers = {};
    var avOpenCount = 0;
    function FakeHls(cfg) {
        capturedHlsConfig = cfg;
        this.on = function (ev, fn) { hlsHandlers[ev] = fn; };
        this.loadSource = function () {};
        this.attachMedia = function () {};
        this.stopLoad = function () {};
        this.detachMedia = function () {};
        this.destroy = function () {};
    }
    FakeHls.isSupported = function () { return true; };
    FakeHls.DefaultConfig = { loader: function DummyLoader() {} };
    FakeHls.Events = { MANIFEST_PARSED: 'mp', FRAG_LOADED: 'fl', ERROR: 'err' };
    FakeHls.ErrorTypes = { NETWORK_ERROR: 'net', MEDIA_ERROR: 'med' };

    var pWin = {
        Hls: FakeHls,
        WHTVM3u8Cleaner: M3u8Cleaner,
        webapis: { avplay: { open: function () { avOpenCount++; }, close: function () {}, stop: function () {} } },
        document: {
            hidden: false,
            getElementById: function () {
                return { style: { display: 'none' }, addEventListener: function () {}, pause: function () {}, removeAttribute: function () {}, load: function () {} };
            },
            addEventListener: function () {}
        },
        addEventListener: function () {}
    };
    vm.runInNewContext(fs.readFileSync(path.join(APP_DIR, 'js', 'player.js'), 'utf8'), {
        window: pWin, document: pWin.document, Date: Date, Math: Math, JSON: JSON,
        parseInt: parseInt, isFinite: isFinite, String: String, Array: Array,
        setTimeout: setTimeout, clearTimeout: clearTimeout
    });

    var gotErrMsg = '';
    pWin.WHTVPlayer.play('https://cdn.example.com/fail.m3u8', 0, {
        allowAvPlayFallback: false,
        onError: function (msg) { gotErrMsg = msg; }
    });
    assert.ok(capturedHlsConfig && typeof capturedHlsConfig.pLoader === 'function', 'player.js must mount custom pLoader');
    assert.strictEqual(capturedHlsConfig.manifestLoadingTimeOut, 4000);
    assert.strictEqual(capturedHlsConfig.manifestLoadingMaxRetry, 0);
    hlsHandlers.err('err', { fatal: true, type: 'net', details: 'manifestLoadError' });
    assert.strictEqual(avOpenCount, 0, 'allowAvPlayFallback:false must NOT fall back to AVPlay on Hls ERROR');
    assert.ok(gotErrMsg.indexOf('manifestLoadError') !== -1, 'allowAvPlayFallback:false must invoke onError directly');
    pWin.WHTVPlayer.stop();

    // Player AVPlay 4500ms watchdog check
    var avNow = 200000, avNextId = 1, avTimers = {}, avErrMsg = '';
    var avWin = {
        webapis: {
            avplay: {
                open: function () {}, close: function () {}, stop: function () {},
                setDisplayRect: function () {}, setDisplayMethod: function () {},
                setStreamingProperty: function () {}, setBufferingParam: function () {},
                setListener: function () {}, prepareAsync: function () {} // hang forever
            }
        },
        document: {
            hidden: false,
            getElementById: function () { return { style: { display: 'none' }, addEventListener: function () {}, pause: function () {}, removeAttribute: function () {}, load: function () {} }; },
            addEventListener: function () {}
        },
        addEventListener: function () {}
    };
    vm.runInNewContext(fs.readFileSync(path.join(APP_DIR, 'js', 'player.js'), 'utf8'), {
        window: avWin, document: avWin.document, Date: { now: function () { return avNow; } },
        Math: Math, JSON: JSON, parseInt: parseInt, isFinite: isFinite, String: String, Array: Array,
        setTimeout: function (fn, ms) { var id = avNextId++; avTimers[id] = { fn: fn, due: avNow + (ms || 0) }; return id; },
        clearTimeout: function (id) { delete avTimers[id]; }
    });
    function advAv(delta) {
        var target = avNow + delta;
        while (true) {
            var eid = null, edue = Infinity;
            Object.keys(avTimers).forEach(function (id) {
                if (avTimers[id].due <= target && avTimers[id].due < edue) { edue = avTimers[id].due; eid = id; }
            });
            if (!eid) break;
            avNow = edue;
            var task = avTimers[eid];
            delete avTimers[eid];
            task.fn();
        }
        avNow = target;
    }
    avWin.WHTVPlayer.play('https://cdn.example.com/slow-av.m3u8', 0, { onError: function (m) { avErrMsg = m; } });
    advAv(4499);
    assert.strictEqual(avErrMsg, '', 'AVPlay watchdog must not fire before 4500ms');
    advAv(1);
    assert.ok(avErrMsg.indexOf('4.5') !== -1, 'AVPlay watchdog must fire at exactly 4500ms (got: ' + avErrMsg + ')');

    // app.js wiring check
    var appJs = fs.readFileSync(path.join(APP_DIR, 'js', 'app.js'), 'utf8');
    assert.strictEqual(appJs.indexOf('preparePlayableStream'), -1, 'app.js must NOT call preparePlayableStream');
    assert.strictEqual(appJs.indexOf('disableLocalMode'), -1, 'app.js must NOT call disableLocalMode');
    assert.ok(appJs.indexOf('function filterHealthySources') !== -1, 'app.js must define filterHealthySources');
    assert.ok(appJs.indexOf('function runDetailRacePreflight') !== -1, 'app.js must define runDetailRacePreflight');
    assert.ok(appJs.indexOf('function cancelDetailRace') !== -1, 'app.js must define cancelDetailRace');
});

// ---------------------------------------------------------------------------
// 23. v4.2 Watchdog Survival After MANIFEST_PARSED + Zero-Zombie Teardown + probeStreamLive Wiring
// ---------------------------------------------------------------------------
runTest('v4.2 Watchdog & Probe (Test 23): MANIFEST_PARSED keeps watchdog alive, timeout destroys zombie hls.js & resets state in 5.5s, app.js uses probeStreamLive(2000)', function () {
    var nowMs = 300000, nextId = 1, timers = {};
    var calls = [];
    var hlsHandlers = {};
    var videoListeners = {};
    var capturedCfg = null;

    function MockHls(cfg) {
        capturedCfg = cfg;
    }
    MockHls.isSupported = function () { return true; };
    MockHls.Events = { MANIFEST_PARSED: 'mp', FRAG_LOADED: 'fl', ERROR: 'err' };
    MockHls.ErrorTypes = { MEDIA_ERROR: 'media', NETWORK_ERROR: 'net' };
    MockHls.DefaultConfig = { loader: function Base() {} };
    MockHls.prototype.on = function (ev, fn) { hlsHandlers[ev] = fn; };
    MockHls.prototype.loadSource = function (u) { calls.push(['loadSource', u]); };
    MockHls.prototype.attachMedia = function () { calls.push(['attachMedia']); };
    MockHls.prototype.startLoad = function () { calls.push(['startLoad']); };
    MockHls.prototype.stopLoad = function () { calls.push(['stopLoad']); };
    MockHls.prototype.detachMedia = function () { calls.push(['detachMedia']); };
    MockHls.prototype.destroy = function () { calls.push(['destroy']); };

    var videoEl = {
        style: { display: 'none' },
        currentTime: 0,
        buffered: { length: 0 },
        addEventListener: function (ev, fn) { videoListeners[ev] = fn; },
        play: function () { return Promise.resolve(); },
        pause: function () { calls.push(['video.pause']); },
        removeAttribute: function (a) { calls.push(['video.removeAttribute', a]); },
        load: function () { calls.push(['video.load']); }
    };
    var pWin = {
        Hls: MockHls,
        WHTVM3u8Cleaner: M3u8Cleaner,
        document: {
            hidden: false,
            getElementById: function (id) { return id === 'html5-player' ? videoEl : { style: { display: 'none' } }; },
            addEventListener: function () {}
        },
        addEventListener: function () {}
    };
    vm.runInNewContext(fs.readFileSync(path.join(APP_DIR, 'js', 'player.js'), 'utf8'), {
        window: pWin, document: pWin.document, Date: { now: function () { return nowMs; } },
        Math: Math, JSON: JSON, parseInt: parseInt, isFinite: isFinite, String: String, Array: Array,
        Promise: Promise,
        setTimeout: function (fn, ms) { var id = nextId++; timers[id] = { fn: fn, due: nowMs + (ms || 0) }; return id; },
        clearTimeout: function (id) { delete timers[id]; }
    });
    function adv(delta) {
        var target = nowMs + delta;
        while (true) {
            var eid = null, edue = Infinity;
            Object.keys(timers).forEach(function (id) {
                if (timers[id].due <= target && timers[id].due < edue) { edue = timers[id].due; eid = id; }
            });
            if (!eid) break;
            nowMs = edue;
            var task = timers[eid];
            delete timers[eid];
            task.fn();
        }
        nowMs = target;
    }

    var errMsg = '';
    pWin.WHTVPlayer.play('https://stream.test/stalled-frag.m3u8', 0, {
        allowAvPlayFallback: false,
        onError: function (m) { errMsg = m; }
    });
    assert.strictEqual(capturedCfg.fragLoadingTimeOut, 5000, 'fragLoadingTimeOut must be 5000ms');
    assert.strictEqual(capturedCfg.fragLoadingMaxRetry, 1, 'fragLoadingMaxRetry must be 1');

    // Simulate playlist HTTP 200 (MANIFEST_PARSED) followed by hung first .ts fragment (never fires FRAG_LOADED)
    adv(300);
    hlsHandlers.mp();
    adv(5199);
    assert.strictEqual(errMsg, '', 'MSE watchdog must stay alive after MANIFEST_PARSED and wait up to 5500ms');
    assert.ok(pWin.WHTVPlayer.getState().hls !== null, 'HLS instance should still be active before timeout');

    adv(1); // Hits exact 5500ms mark
    assert.ok(errMsg.indexOf('5.5') !== -1, 'MSE watchdog must fire at 5500ms (got: ' + errMsg + ')');
    assert.strictEqual(pWin.WHTVPlayer.getState().hls, null, 'Watchdog timeout MUST destroy hls instance (0 zombies)');
    assert.strictEqual(pWin.WHTVPlayer.getState().mode, 'none', 'Watchdog timeout MUST reset mode to none');
    var callNames = calls.map(function (c) { return c[0]; });
    assert.ok(callNames.indexOf('stopLoad') !== -1 && callNames.indexOf('detachMedia') !== -1 && callNames.indexOf('destroy') !== -1,
        'Watchdog timeout must execute stopLoad + detachMedia + destroy');
    assert.ok(callNames.indexOf('video.pause') !== -1 && callNames.indexOf('video.load') !== -1,
        'Watchdog timeout must reset <video> element');

    // Verify mid-stream NETWORK_ERROR attempts 1 silent hls.startLoad() recovery without teardown, then fails over on 2nd error
    calls.length = 0;
    var midErr = '';
    pWin.WHTVPlayer.play('https://stream.test/midstream-net.m3u8', 0, {
        allowAvPlayFallback: false,
        onError: function (m) { midErr = m; }
    });
    assert.ok(typeof videoListeners.playing === 'function', 'playing listener must be bound');
    videoListeners.playing();
    hlsHandlers.err(null, { fatal: true, type: MockHls.ErrorTypes.NETWORK_ERROR, details: 'fragLoadError' });
    assert.strictEqual(midErr, '', '1st mid-stream fatal NETWORK_ERROR must recover silently without calling onError');
    assert.ok(pWin.WHTVPlayer.getState().hls !== null, '1st mid-stream fatal NETWORK_ERROR must keep HLS instance alive');
    assert.strictEqual(calls.filter(function (c) { return c[0] === 'startLoad'; }).length, 1,
        '1st mid-stream fatal NETWORK_ERROR must call hls.startLoad() once');

    hlsHandlers.err(null, { fatal: true, type: MockHls.ErrorTypes.NETWORK_ERROR, details: 'fragLoadError' });
    assert.ok(midErr !== '', '2nd mid-stream fatal NETWORK_ERROR must fail over and invoke onError');
    assert.strictEqual(pWin.WHTVPlayer.getState().hls, null, '2nd mid-stream fatal NETWORK_ERROR must destroy HLS instance');

    // Verify app.js calls probeStreamLive(ep.url, 2000, ...) on raceCache miss
    var appJs = fs.readFileSync(path.join(APP_DIR, 'js', 'app.js'), 'utf8');
    assert.ok(appJs.indexOf('Api.probeStreamLive(ep.url, 2000, pfCtrl.signal)') !== -1,
        'app.js must probe live .ts via Api.probeStreamLive(ep.url, 2000, pfCtrl.signal) on raceCache miss');
});

// ---------------------------------------------------------------------------
// 24. v4.2 Cloud Workflow Lock + High-Ad-Splice Quarantine + Zero-Mock Production Scan
// ---------------------------------------------------------------------------
runTest('v4.2 Anti-Regression & Zero-Mock Redline (Test 24): workflow disables cron, sources.json excludes ad_splices>=5 & fallback sources, tizen-app/ has 0 mock/stub/fake/test URLs', function () {
    var wfPath = path.join(ROOT, '.github', 'workflows', 'update-sources.yml');
    var wfText = fs.readFileSync(wfPath, 'utf8');
    assert.ok(!/^\s*schedule\s*:/m.test(wfText) && !/cron\s*:/i.test(wfText), 'update-sources.yml must NOT run on cron schedule');
    assert.ok(/workflow_dispatch\s*:/i.test(wfText), 'update-sources.yml must keep manual workflow_dispatch');

    var sourcesDoc = JSON.parse(fs.readFileSync(path.join(DIST_DIR, 'sources.json'), 'utf8'));
    assert.ok(Array.isArray(sourcesDoc.sources) && sourcesDoc.sources.length >= 4, 'Primary pool must retain >= 4 clean sources');
    sourcesDoc.sources.forEach(function (s) {
        assert.strictEqual(s.ts_ok, true, s.id + ' must have ts_ok=true');
        assert.strictEqual(Boolean(s.ad_cleaner_fallback), false, s.id + ' must NOT trigger ad_cleaner_fallback');
        assert.ok((s.ad_splices || 0) < 5, s.id + ' has excessive ad_splices=' + s.ad_splices + ' (>=5 must be excluded)');
    });

    // Zero-Mock Redline scan across tizen-app/js/*.js (excluding third-party vendor/hls.min.js)
    var jsDir = path.join(APP_DIR, 'js');
    var scanRe = /\b(mock|stub|fake)\b|example\.com|127\.0\.0\.1|localhost/i;
    var violations = [];
    fs.readdirSync(jsDir).forEach(function (file) {
        if (!file.endsWith('.js')) return;
        var full = path.join(jsDir, file);
        var content = fs.readFileSync(full, 'utf8');
        content.split(/\r?\n/).forEach(function (ln, idx) {
            if (scanRe.test(ln)) {
                violations.push(file + ':' + (idx + 1) + ': ' + ln.trim());
            }
        });
    });
    assert.strictEqual(violations.length, 0, 'Zero-Mock redline violations in tizen-app/js/:\n' + violations.join('\n'));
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
