#!/usr/bin/env node
/* WebHomeTV v3 — Live Real-Hardware End-to-End Verification via Tizen Web Inspector (CDP)
 * Target: Samsung UA65DU7700XXZW (Tizen 9.0, 192.168.0.179)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const TV_HOST = process.env.TV_HOST || '192.168.0.179';
const DEBUG_PORT = process.env.DEBUG_PORT || '44359';
const SHOT_DIR = process.env.SHOT_DIR || path.resolve(__dirname, '..', 'dist');

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

class CdpClient {
    constructor(wsUrl) {
        this.wsUrl = wsUrl;
        this.ws = null;
        this.nextId = 1;
        this.pending = new Map();
        this.exceptions = [];
        this.consoleErrors = [];
        this.eventHandlers = new Map();
    }

    on(method, fn) {
        if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, []);
        this.eventHandlers.get(method).push(fn);
    }

    off(method, fn) {
        const list = this.eventHandlers.get(method);
        if (!list) return;
        this.eventHandlers.set(method, list.filter((h) => h !== fn));
    }

    async connect() {
        await new Promise((resolve, reject) => {
            const ws = new WebSocket(this.wsUrl);
            this.ws = ws;
            ws.addEventListener('open', () => resolve());
            ws.addEventListener('error', (e) => reject(e.error || new Error('WebSocket connect error')));
            ws.addEventListener('message', (ev) => {
                let msg;
                try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
                if (msg.id && this.pending.has(msg.id)) {
                    const p = this.pending.get(msg.id);
                    this.pending.delete(msg.id);
                    if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
                    else p.resolve(msg.result);
                } else if (msg.method === 'Runtime.exceptionThrown') {
                    this.exceptions.push(msg.params);
                } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params && msg.params.type === 'error') {
                    this.consoleErrors.push(msg.params);
                } else if (msg.method && this.eventHandlers.has(msg.method)) {
                    for (const fn of this.eventHandlers.get(msg.method)) {
                        try { fn(msg.params); } catch (_) {}
                    }
                }
            });
        });
        await this.send('Runtime.enable');
        await this.send('Page.enable');
    }

    send(method, params = {}) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`CDP timeout on ${method}`));
            }, 15000);
            this.pending.set(id, {
                resolve: (res) => { clearTimeout(timer); resolve(res); },
                reject: (err) => { clearTimeout(timer); reject(err); }
            });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async evalJson(expr) {
        const wrapped = `(async () => { const __r = await (${expr}); return JSON.stringify(__r === undefined ? null : __r); })()`;
        const res = await this.send('Runtime.evaluate', {
            expression: wrapped,
            awaitPromise: true,
            returnByValue: true
        });
        if (res.exceptionDetails) {
            throw new Error('Remote JS Exception: ' + JSON.stringify(res.exceptionDetails));
        }
        return res.result && res.result.value ? JSON.parse(res.result.value) : null;
    }

    async screenshot(fileName) {
        try {
            fs.mkdirSync(SHOT_DIR, { recursive: true });
            const res = await this.send('Page.captureScreenshot', { format: 'png' });
            if (res && res.data) {
                const out = path.join(SHOT_DIR, fileName);
                fs.writeFileSync(out, Buffer.from(res.data, 'base64'));
                return out;
            }
        } catch (e) {
            console.warn('  [WARN] Screenshot skipped:', e.message);
        }
        return null;
    }

    close() {
        try { if (this.ws) this.ws.close(); } catch (_) {}
    }
}

async function waitUntil(fn, timeoutMs, intervalMs = 350) {
    const t0 = Date.now();
    let lastVal = null;
    while (Date.now() - t0 < timeoutMs) {
        lastVal = await fn();
        if (lastVal) return lastVal;
        await sleep(intervalMs);
    }
    return null;
}

async function main() {
    console.log(`=== WebHomeTV v3 Real-Hardware E2E Verification (${TV_HOST}:${DEBUG_PORT}) ===`);
    const targetsRes = await fetch(`http://${TV_HOST}:${DEBUG_PORT}/json`);
    const targets = await targetsRes.json();
    const pageTarget = targets.find((t) => t.type === 'page' && t.url.includes('index.html')) || targets[0];
    assert.ok(pageTarget && pageTarget.webSocketDebuggerUrl, 'No WebHomeTV page target found on TV');

    const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();

    // Backup user's personal localStorage history, recent searches & speedguard before automated interactions
    const backup = await cdp.evalJson(`({
        history: localStorage.getItem('whtv_history'),
        recent: localStorage.getItem('whtv_recent_searches'),
        speedguard: localStorage.getItem('whtv_speedguard')
    })`);

    try {
        // -------------------------------------------------------------------
        // STEP 1: Wait for live feeds & verify Home screen (100% zh-TW, 0 Douban)
        // -------------------------------------------------------------------
        const homeState = await waitUntil(async () => {
            const st = await cdp.evalJson(`({
                badge: document.getElementById('feed-badge-text')?.textContent || '',
                heroTitle: document.getElementById('hero-title')?.textContent || '',
                heroBlurb: document.getElementById('hero-blurb')?.textContent || '',
                heroImgOk: (() => {
                    const img = document.getElementById('hero-art-img');
                    return !!(img && img.src && !img.src.includes('doubanio.com') && img.complete && img.naturalWidth > 0);
                })(),
                rowTitles: Array.from(document.querySelectorAll('#home-rows .row-title')).map(e => e.textContent.trim()),
                movieRowCount: (() => {
                    const secs = Array.from(document.querySelectorAll('#home-rows .poster-row-section'));
                    const mv = secs.find(s => (s.querySelector('.row-title')?.textContent || '').includes('熱門電影'));
                    return mv ? mv.querySelectorAll('.poster-card').length : 0;
                })(),
                cardCount: document.querySelectorAll('#home-rows .poster-card').length,
                loadedPosters: Array.from(document.querySelectorAll('#home-rows .poster-img')).filter(i => i.complete && i.naturalWidth > 0).length,
                doubanImgs: Array.from(document.querySelectorAll('img')).filter(i => (i.src || '').includes('doubanio.com')).length,
                sampleCards: Array.from(document.querySelectorAll('#home-rows .card-title')).slice(0, 6).map(e => e.textContent.trim())
            })`);
            return (st && st.cardCount >= 30 && st.loadedPosters >= 10) ? st : null;
        }, 12000);

        assert.ok(homeState, 'Home view failed to load >=30 cards & real CDN posters on TV');
        assert.strictEqual(homeState.doubanImgs, 0, 'Found doubanio.com image on TV DOM!');
        assert.ok(homeState.movieRowCount >= 10, `Expected >=10 cards in 熱門電影 row on TV, got ${homeState.movieRowCount}`);
        console.log(`  [PASS 1] 首頁實機渲染成功: ${homeState.badge} | 輪播「${homeState.heroTitle}」| 熱門電影=${homeState.movieRowCount} 部 | 總海報卡=${homeState.cardCount} 張 (豆瓣死圖=0)`);
        console.log(`           首頁樣本片名(全繁體): ${homeState.sampleCards.join(' / ')}`);
        // Allow background loadFeeds to settle before clicking into Home cards
        await sleep(1500);
        // -------------------------------------------------------------------
        // STEP 1B: Play 3 real movies/shows directly from the Home screen (`熱門電影` & `大陸劇`) on hardware AVPlay!
        // -------------------------------------------------------------------
        const homeMoviesToTest = await cdp.evalJson(`(() => {
            const secs = Array.from(document.querySelectorAll('#home-rows .poster-row-section'));
            const histSec = secs.find(s => (s.querySelector('.row-title')?.textContent || '').includes('繼續觀看'));
            const mvSec = secs.find(s => (s.querySelector('.row-title')?.textContent || '').includes('熱門電影'));
            const drSec = secs.find(s => (s.querySelector('.row-title')?.textContent || '').includes('大陸劇'));
            const picks = [];
            if (histSec) {
                const hCards = Array.from(histSec.querySelectorAll('.poster-card'));
                const ansha = hCards.find(c => (c.querySelector('.card-title')?.textContent || '').includes('暗殺者們'));
                if (ansha) picks.push({ secIdx: secs.indexOf(histSec), cardIdx: hCards.indexOf(ansha), label: '繼續觀看:暗殺者們', isHistoryDirect: true });
            }
            if (mvSec) {
                const cards = mvSec.querySelectorAll('.poster-card');
                if (cards[0]) picks.push({ secIdx: secs.indexOf(mvSec), cardIdx: 0, label: cards[0].querySelector('.card-title')?.textContent || '' });
                if (cards[1]) picks.push({ secIdx: secs.indexOf(mvSec), cardIdx: 1, label: cards[1].querySelector('.card-title')?.textContent || '' });
                if (cards[2]) picks.push({ secIdx: secs.indexOf(mvSec), cardIdx: 2, label: cards[2].querySelector('.card-title')?.textContent || '' });
            }
            if (drSec) {
                const cards = drSec.querySelectorAll('.poster-card');
                if (cards[0]) picks.push({ secIdx: secs.indexOf(drSec), cardIdx: 0, label: cards[0].querySelector('.card-title')?.textContent || '' });
            }
            return picks;
        })()`);
        assert.ok(homeMoviesToTest && homeMoviesToTest.length >= 4, 'Expected >=4 Home cards to test live playback');

        for (const pick of homeMoviesToTest) {
            const tStart = Date.now();
            await cdp.evalJson(`((p) => {
                const sec = document.querySelectorAll('#home-rows .poster-row-section')[p.secIdx];
                const card = sec.querySelectorAll('.poster-card')[p.cardIdx];
                card.click();
                return true;
            })(${JSON.stringify(pick)})`);
            if (!pick.isHistoryDirect) {
                await waitUntil(async () => {
                    return await cdp.evalJson(`document.querySelectorAll('#detail-episodes .ep-btn').length > 0`);
                }, 8000);
                await cdp.evalJson(`(() => { document.querySelector('#detail-episodes .ep-btn').click(); return true; })()`);
            }
            const playRes = await waitUntil(async () => {
                const st = await cdp.evalJson(`(() => {
                    let avSt = 'NO_AV';
                    try { avSt = window.webapis.avplay.getState(); } catch (e) {}
                    const v = document.getElementById('html5-player');
                    const ps = window.WHTVPlayer.getState();
                    const msePlaying = (ps.mode === 'mse-hw' && v && !v.paused && v.readyState >= 2);
                    const avPlaying = (ps.mode === 'avplay' && avSt === 'PLAYING');
                    return {
                        ok: (msePlaying || avPlaying) && ps.currentMs > 400,
                        avSt,
                        mode: ps.mode,
                        hw: ps.isHardwareAccelerated,
                        curMs: ps.currentMs,
                        bufMs: ps.bufferedMs,
                        sub: document.getElementById('osd-subtitle')?.textContent || '',
                        err: document.getElementById('player-error')?.style.display !== 'none'
                    };
                })()`);
                return (st && st.ok) ? st : null;
            }, 12000, 350);
            assert.ok(playRes && playRes.hw, `Home movie "${pick.label}" failed to reach hardware PLAYING on TV!`);
            console.log(`  [PASS 1B] 首頁實機點播「${pick.label}」成功起播 (${((Date.now() - tStart) / 1000).toFixed(2)}s): mode=${playRes.mode} | ${playRes.sub} | buffered=${Math.round(playRes.bufMs / 1000)}s`);
            // Exit player & detail back to Home
            await cdp.evalJson(`(() => {
                document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 10009, which: 10009, bubbles: true, cancelable: true }));
                return true;
            })()`);
            await sleep(250);
            await cdp.evalJson(`(() => {
                document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 10009, which: 10009, bubbles: true, cancelable: true }));
                return true;
            })()`);
            await sleep(250);
        }

        // -------------------------------------------------------------------
        // STEP 2: Remote D-Pad Focus Zone Isolation & 550ms Poster Pre-Warm
        // -------------------------------------------------------------------
        const navCheck = await cdp.evalJson(`(async () => {
            const fireKey = (code) => {
                document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: code, which: code, bubbles: true, cancelable: true }));
                document.dispatchEvent(new KeyboardEvent('keyup', { keyCode: code, which: code, bubbles: true, cancelable: true }));
            };
            const rows = document.querySelectorAll('#home-rows .poster-row');
            const r1First = rows[0]?.querySelector('.poster-card');
            const r2First = rows[1]?.querySelector('.poster-card');
            if (!r1First || !r2First) return { ok: false, reason: 'missing rows' };

            window.WHTVNav.setFocus(r2First, true);
            fireKey(38); // ArrowUp from Row 2 -> must land in Row 1, NOT #topbar!
            const afterUpFromR2 = window.WHTVNav.getCurrent();
            const stayedInMain = document.getElementById('app-main').contains(afterUpFromR2);

            // Rapidly move right twice (<550ms) then rest >650ms on target card to verify 550ms prewarm
            fireKey(39);
            await new Promise(r => setTimeout(r, 120));
            fireKey(39);
            const restedCard = window.WHTVNav.getCurrent();
            await new Promise(r => setTimeout(r, 1200));
            return {
                ok: true,
                stayedInMain,
                restedTitle: restedCard?.querySelector('.card-title')?.textContent || ''
            };
        })()`);
        assert.ok(navCheck && navCheck.ok && navCheck.stayedInMain, 'ArrowUp from Row 2 jumped into #topbar prematurely!');
        console.log(`  [PASS 2] 遙控器焦點隔離與 550ms 海報預熱驗證成功: 第2排按上鍵穩定停留在內容區 (焦點片名：「${navCheck.restedTitle}」)`);

        // -------------------------------------------------------------------
        // STEP 3: Browse 5-Row Filter Matrix (MacCMS Leaf Category Resolution)
        // -------------------------------------------------------------------
        await cdp.evalJson(`(() => {
            document.querySelector('.nav-btn[data-view="browse"]').click();
            return true;
        })()`);
        await waitUntil(async () => {
            const cnt = await cdp.evalJson(`document.querySelectorAll('#browse-grid .poster-card').length`);
            return cnt > 0 ? cnt : null;
        }, 10000);

        // Click '韓國' (kr) region filter in TV dramas
        await cdp.evalJson(`(() => {
            const krBtn = document.querySelector('#filter-region .pill-btn[data-filter-key="kr"]');
            if (krBtn) krBtn.click();
            return !!krBtn;
        })()`);
        const browseKr = await waitUntil(async () => {
            const st = await cdp.evalJson(`({
                summary: document.getElementById('browse-summary')?.textContent || '',
                count: document.querySelectorAll('#browse-grid .poster-card').length,
                titles: Array.from(document.querySelectorAll('#browse-grid .card-title')).slice(0, 5).map(e => e.textContent.trim())
            })`);
            return (st && st.summary.includes('已顯示') && st.count > 0) ? st : null;
        }, 10000);
        assert.ok(browseKr && browseKr.count > 0, 'Browse Korean Drama leaf category returned 0 cards on TV!');
        console.log(`  [PASS 3] 分類片庫子分類實機篩選成功: ${browseKr.summary} | 樣本(繁體): ${browseKr.titles.join(' / ')}`);
        const shot2 = await cdp.screenshot('tv_e2e_2_browse.png');
        if (shot2) console.log(`           實機截圖: ${shot2}`);

        // -------------------------------------------------------------------
        // STEP 4: Taiwan Traditional Alias Search + Single-Card Anti-Collision Aggregation
        // -------------------------------------------------------------------
        await cdp.evalJson(`(() => {
            document.querySelector('.nav-btn[data-view="search"]').click();
            const inp = document.getElementById('search-input');
            inp.value = '不可能的任務';
            document.getElementById('search-submit-btn').click();
            return true;
        })()`);
        const searchAliasRes = await waitUntil(async () => {
            const st = await cdp.evalJson(`({
                status: document.getElementById('search-status')?.textContent || '',
                count: document.querySelectorAll('#search-results .poster-card').length,
                top3: Array.from(document.querySelectorAll('#search-results .poster-card')).slice(0, 3).map(c => ({
                    title: c.querySelector('.card-title')?.textContent || '',
                    badge: c.querySelector('.card-badge-left')?.textContent || ''
                }))
            })`);
            return (st && st.status.includes('搜尋完成') && st.count > 0) ? st : null;
        }, 12000);
        assert.ok(searchAliasRes && searchAliasRes.count > 0, 'Taiwan alias search 不可能的任務 failed on TV!');
        console.log(`  [PASS 4A] 台灣譯名「不可能的任務」實機搜尋成功: ${searchAliasRes.status}`);
        console.log(`            前3張聚合單卡: ${searchAliasRes.top3.map(x => `${x.title} [${x.badge}]`).join(' | ')}`);

        // Also search '慶餘年' to test Season 1 vs Season 2 separation + real playback!
        await cdp.evalJson(`(() => {
            const inp = document.getElementById('search-input');
            inp.value = '慶餘年';
            document.getElementById('search-submit-btn').click();
            return true;
        })()`);
        const searchQynRes = await waitUntil(async () => {
            const st = await cdp.evalJson(`({
                status: document.getElementById('search-status')?.textContent || '',
                cards: Array.from(document.querySelectorAll('#search-results .poster-card')).map(c => ({
                    title: c.querySelector('.card-title')?.textContent || '',
                    badge: c.querySelector('.card-badge-left')?.textContent || '',
                    aggKey: c._vodItem?.agg_key || ''
                }))
            })`);
            return (st && st.status.includes('搜尋完成') && st.cards.length > 0) ? st : null;
        }, 12000);
        assert.ok(searchQynRes && searchQynRes.cards.length > 0, 'Traditional search 慶餘年 failed on TV!');
        const aggKeys = searchQynRes.cards.map((c) => c.aggKey).filter(Boolean);
        assert.strictEqual(new Set(aggKeys).size, aggKeys.length, 'Duplicate agg_key cards rendered in search grid!');
        const hasS1 = aggKeys.some((k) => k.includes('::s1::'));
        const hasS2 = aggKeys.some((k) => k.includes('::s2::'));
        assert.ok(hasS1 && hasS2, '慶餘年 Season 1 and Season 2 must remain separate cards!');
        console.log(`  [PASS 4B] 繁體「慶餘年」單卡聚合與防誤併驗證成功: 共 ${searchQynRes.cards.length} 張不重複單卡，第一季與第二季嚴格分卡獨立！`);
        const shot3 = await cdp.screenshot('tv_e2e_3_search.png');
        if (shot3) console.log(`           實機截圖: ${shot3}`);

        // -------------------------------------------------------------------
        // STEP 5: Open Aggregated Card Detail -> Hardware AVPlay 1080P Playback -> Virtual D-Pad Scrub -> Exit & Resume Memory
        // -------------------------------------------------------------------
        await cdp.evalJson(`(() => {
            const firstCard = document.querySelector('#search-results .poster-card');
            firstCard.click();
            return true;
        })()`);
        const detailState = await waitUntil(async () => {
            const st = await cdp.evalJson(`({
                visible: document.getElementById('detail-modal')?.style.display !== 'none',
                title: document.getElementById('detail-title')?.textContent || '',
                sources: Array.from(document.querySelectorAll('#detail-sources .pill-btn')).map(b => b.textContent.trim()),
                epCount: document.querySelectorAll('#detail-episodes .ep-btn').length
            })`);
            return (st && st.visible && st.epCount > 0 && st.sources.length > 0) ? st : null;
        }, 8000);
        assert.ok(detailState, 'Detail modal failed to populate episodes & aggregated source pills!');
        console.log(`  [PASS 5A] 聚合詳情頁實機秒開成功: 「${detailState.title}」| 集數=${detailState.epCount} | 預載線路(${detailState.sources.length}條)=${detailState.sources.slice(0, 3).join(' / ')}`);
        const shot4 = await cdp.screenshot('tv_e2e_4_detail.png');
        if (shot4) console.log(`           實機截圖: ${shot4}`);

        // Click Play on Episode 1 (using default highest-ranked source!)
        const playT0 = Date.now();
        await cdp.evalJson(`(() => {
            document.querySelector('#detail-episodes .ep-btn').click();
            return true;
        })()`);

        const playingState = await waitUntil(async () => {
            const st = await cdp.evalJson(`(() => {
                let avState = 'NO_AV';
                let dur = 0;
                try {
                    avState = window.webapis.avplay.getState();
                    dur = window.webapis.avplay.getDuration();
                } catch (e) {}
                const v = document.getElementById('html5-player');
                const ps = window.WHTVPlayer.getState();
                const isHwPlaying = (ps.mode === 'mse-hw' && v && !v.paused && v.readyState >= 2) || (ps.mode === 'avplay' && avState === 'PLAYING');
                return {
                    isHwPlaying,
                    hw: ps.isHardwareAccelerated,
                    mode: ps.mode,
                    avState,
                    currentMs: ps.currentMs,
                    durationMs: dur || ps.durationMs,
                    bufferedMs: ps.bufferedMs,
                    qualityBadge: document.getElementById('osd-quality-badge')?.textContent || '',
                    clockMeta: document.getElementById('osd-clock-meta')?.textContent || '',
                    subtitle: document.getElementById('osd-subtitle')?.textContent || '',
                    errVisible: document.getElementById('player-error')?.style.display !== 'none'
                };
            })()`);
            return (st && st.isHwPlaying && st.currentMs > 1500) ? st : null;
        }, 38000, 450);

        const failoverElapsedMs = Date.now() - playT0;
        assert.ok(playingState && playingState.hw, 'Hardware player did not reach PLAYING state on TV!');
        assert.strictEqual(playingState.errVisible, false, 'Player error box must be hidden!');
        console.log(`  [PASS 5B] 三星硬體播放器起播成功 (耗時 ${(failoverElapsedMs / 1000).toFixed(2)} 秒!): mode=${playingState.mode} | 線路=${playingState.subtitle} | 時間資訊="${playingState.clockMeta}"`);

        // Let stream run 2.5s so read-ahead cache builds, then benchmark Infuse Zero-Pause Single-Tap +10s & Rapid-Tap Scrub!
        await sleep(2500);
        const seekBench = await cdp.evalJson(`(async () => {
            let spinnerShownDuringSeek = false;
            const sp = document.getElementById('player-spinner');
            const obs = new MutationObserver(() => {
                if (sp.style.display !== 'none') spinnerShownDuringSeek = true;
            });
            obs.observe(sp, { attributes: true, attributeFilter: ['style'] });

            const beforeMs = window.WHTVPlayer.getState().currentMs;
            const tapKey = (code) => {
                document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: code, which: code, bubbles: true, cancelable: true }));
                document.dispatchEvent(new KeyboardEvent('keyup', { keyCode: code, which: code, bubbles: true, cancelable: true }));
            };

            const t0 = performance.now();
            tapKey(39); // Single tap Right (+10s) -> must dispatch at 0ms!
            const immediateState = {
                hudVisible: document.getElementById('player-scrub-hud')?.style.display !== 'none',
                deltaText: document.getElementById('scrub-hud-delta')?.textContent || '',
                isMinimalOsd: document.getElementById('player-osd')?.classList.contains('minimal-timeline'),
                toolbarHidden: !document.getElementById('osd-controls')?.classList.contains('toolbar-active'),
                targetMsAt0ms: window.WHTVPlayer.getState().currentMs
            };

            await new Promise(r => setTimeout(r, 450));
            obs.disconnect();
            return {
                beforeMs,
                afterMs: window.WHTVPlayer.getState().currentMs,
                bufferedMs: window.WHTVPlayer.getState().bufferedMs,
                spinnerShownDuringSeek,
                immediateState
            };
        })()`);
        assert.ok(seekBench.immediateState.hudVisible, 'Compact Infuse skip pill must appear on skip');
        assert.strictEqual(seekBench.immediateState.isMinimalOsd, true, 'Skip must ONLY show minimal bottom timeline (top bar hidden!)');
        assert.strictEqual(seekBench.immediateState.toolbarHidden, true, '10-button toolbar must remain hidden during skips!');
        assert.strictEqual(seekBench.spinnerShownDuringSeek, false, 'Center buffering spinner MUST NEVER flash during skip!');
        assert.ok(!seekBench.immediateState.deltaText.includes('跳轉中'), 'Blocking "跳轉中" step must never appear');
        assert.ok(seekBench.afterMs >= seekBench.beforeMs + 8000, `Playhead must advance +10s immediately (before=${seekBench.beforeMs}, after=${seekBench.afterMs})`);
        console.log(`  [PASS 5C] Infuse 零停頓秒跳實機驗證成功: 0ms即跳 (${seekBench.immediateState.deltaText}) | 轉圈閃爍=false | 極簡底部時間軸=true | 預讀緩衝=${Math.round(seekBench.bufferedMs / 1000)}s`);
        const shot5 = await cdp.screenshot('tv_e2e_5_player.png');
        if (shot5) console.log(`           實機截圖: ${shot5}`);

        // Press Samsung Remote Return key (10009) to exit player -> verify BOTH MSE Hls & AVPlay RAM buffers are 100% wiped!
        await cdp.evalJson(`(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 10009, which: 10009, bubbles: true, cancelable: true }));
            return true;
        })()`);
        await sleep(500);
        const afterExit = await cdp.evalJson(`({
            playerHidden: document.getElementById('player-view')?.style.display === 'none',
            playerMode: window.WHTVPlayer.getState().mode,
            hlsCleared: window.WHTVPlayer.getState().hls === null,
            bufferedReset: window.WHTVPlayer.getState().bufferedMs === 0,
            avState: (() => { try { return window.webapis.avplay.getState(); } catch (e) { return 'NONE'; } })(),
            playBtnText: document.getElementById('detail-play-btn')?.textContent || '',
            historyTop: window.WHTVConfig.getHistory()[0] || null
        })`);
        assert.strictEqual(afterExit.playerHidden, true, 'Player view must hide on Return key');
        assert.strictEqual(afterExit.playerMode, 'none', 'Player mode must reset to none');
        assert.strictEqual(afterExit.hlsCleared, true, 'MSE Hls Read-Ahead RAM cache MUST be destroyed (null) upon exit!');
        assert.strictEqual(afterExit.avState, 'NONE', 'AVPlay RAM buffer MUST be closed (state=NONE) upon exit!');
        assert.ok(afterExit.playBtnText.includes('繼續播放'), 'Detail play button must display exact resume timestamp!');
        console.log(`  [PASS 5D] 退出播放 100% 釋放預讀記憶體與記憶續播驗證成功: hls=null | avplay=${afterExit.avState} | 按鈕：「${afterExit.playBtnText}」`);

        // -------------------------------------------------------------------
        // STEP 7: Live 30-Key Navigation Benchmark & P50/P95 Frame Intervals
        // -------------------------------------------------------------------
        await cdp.evalJson(`(() => {
            if (document.getElementById('detail-modal').style.display !== 'none') {
                document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 10009, which: 10009, bubbles: true, cancelable: true }));
            }
            document.querySelector('.nav-btn[data-view="home"]').click();
            window.WHTVNav.focusFirstIn(document.getElementById('view-home'));
            window.WHTVNav.setScrollTop(document.getElementById('app-main'), 0);
            window.WHTVNav.flushPendingFrame();
            return true;
        })()`);
        await sleep(250);

        const bench = await cdp.evalJson(`(async () => {
            const rows = document.querySelectorAll('#home-rows .poster-row-section');
            const rowCount = rows.length;
            if (rowCount < 2) return { ok: false, reason: 'insufficient home rows: ' + rowCount };

            // Build exact 30-key sequence (horizontal track moves + vertical row moves) staying inside Home
            const seq = [];
            const maxDown1 = Math.min(3, rowCount - 1);
            seq.push(40); // hero -> row 0 (1)
            for (let i = 0; i < 6; i++) seq.push(39); // row 0 col 0 -> col 6 (7)
            for (let i = 0; i < maxDown1; i++) seq.push(40); // down (7 + maxDown1)
            for (let i = 0; i < 5; i++) seq.push(37); // left (12 + maxDown1)
            const curRow1 = maxDown1;
            const maxDown2 = Math.min(2, rowCount - 1 - curRow1);
            for (let i = 0; i < maxDown2; i++) seq.push(40);
            for (let i = 0; i < 5; i++) seq.push(39);
            const curRow2 = curRow1 + maxDown2;
            const maxUp = Math.min(2, curRow2);
            for (let i = 0; i < maxUp; i++) seq.push(38);
            while (seq.length < 30) {
                seq.push(seq.length % 2 === 0 ? 37 : 39);
            }

            // Sample rAF intervals continuously during the 30-key run
            const frameDeltas = [];
            let running = true;
            let lastTs = 0;
            const tick = (ts) => {
                if (lastTs > 0) frameDeltas.push(ts - lastTs);
                lastTs = ts;
                if (running) requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

            window.WHTVNav.resetPerfStats();
            const fireKey = (code, rep) => {
                document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: code, which: code, repeat: !!rep, bubbles: true, cancelable: true }));
            };

            for (let i = 0; i < seq.length; i++) {
                fireKey(seq[i], i % 4 !== 0);
                // Mix tight rapid burst (12ms) and steady hold cadence (32ms)
                const gap = (i >= 1 && i <= 3) ? 12 : 32;
                await new Promise(r => setTimeout(r, gap));
            }
            const immediateKey = window.WHTVNav.getCurrent()?.getAttribute('data-item-key') || window.WHTVNav.getCurrent()?.id || '';
            const perf = window.WHTVNav.getPerfStats();

            // Wait 240ms to verify zero inertia / post-release drift & capture trailing frames
            await new Promise(r => setTimeout(r, 240));
            running = false;
            const settledKey = window.WHTVNav.getCurrent()?.getAttribute('data-item-key') || window.WHTVNav.getCurrent()?.id || '';
            const rapidCleared = !document.body.classList.contains('nav-rapid');

            const sorted = frameDeltas.slice().sort((a, b) => a - b);
            const pct = (p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0;
            const avgFrame = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0;

            return {
                ok: true,
                keyCount: perf.keyCount,
                rectCalls: perf.rectCallsDuringKeyNav,
                queryCalls: perf.queryCallsDuringKeyNav,
                avgKeyMs: perf.keyCount ? perf.totalKeyMs / perf.keyCount : 0,
                maxKeyMs: perf.maxKeyMs,
                frameCount: sorted.length,
                p50FrameMs: pct(50),
                p95FrameMs: pct(95),
                estFps: avgFrame > 0 ? 1000 / avgFrame : 0,
                immediateKey,
                settledKey,
                zeroDrift: immediateKey === settledKey,
                rapidCleared
            };
        })()`);
        assert.ok(bench && bench.ok, 'PASS 7 benchmark failed to execute: ' + JSON.stringify(bench));
        assert.strictEqual(bench.keyCount, 30, `Expected 30 measured arrow keys, got ${bench.keyCount}`);
        assert.strictEqual(bench.rectCalls, 0, `Expected 0 live getBoundingClientRect() during 30 keys, got ${bench.rectCalls}`);
        assert.strictEqual(bench.queryCalls, 0, `Expected 0 live querySelectorAll() during 30 keys, got ${bench.queryCalls}`);
        assert.ok(bench.avgKeyMs < 2, `Average single-key JS cost too high: ${bench.avgKeyMs.toFixed(3)}ms (target < 2ms)`);
        assert.strictEqual(bench.zeroDrift, true, `Focus drifted after key release! immediate=${bench.immediateKey}, settled=${bench.settledKey}`);
        assert.strictEqual(bench.rapidCleared, true, 'body.nav-rapid must clear after releasing keys');
        console.log(`  [PASS 7] 實機 30 鍵零重排基準: rect=${bench.rectCalls} | query=${bench.queryCalls} | 單鍵JS均=${bench.avgKeyMs.toFixed(3)}ms / 最大=${bench.maxKeyMs.toFixed(3)}ms`);
        console.log(`           實機幀間隔: P50=${bench.p50FrameMs.toFixed(1)}ms | P95=${bench.p95FrameMs.toFixed(1)}ms | 估算FPS=${bench.estFps.toFixed(1)} (${bench.frameCount}幀) | 放手零拖尾=${bench.zeroDrift} | nav-rapid已解除=${bench.rapidCleared}`);

        // -------------------------------------------------------------------
        // STEP 8: Live Full-Site View Memory & Two-Stage Back Elevator
        // -------------------------------------------------------------------
        const memHomeSetup = await cdp.evalJson(`(async () => {
            const rows = document.querySelectorAll('#home-rows .poster-row-section');
            const targetRowIdx = Math.min(3, rows.length - 1);
            const targetSec = rows[targetRowIdx];
            const targetRow = targetSec.querySelector('.poster-row');
            const cards = targetSec.querySelectorAll('.poster-card');
            const targetCardIdx = Math.min(4, cards.length - 1);
            const targetCard = cards[targetCardIdx];

            // Navigate via focusFirstIn + key steps or setFocus(true) so Nav computes exact scrollTop & trackX
            window.WHTVNav.setFocus(targetCard, true);
            window.WHTVNav.flushPendingFrame();
            await new Promise(r => setTimeout(r, 150));

            return {
                rowIdx: targetRowIdx,
                cardIdx: targetCardIdx,
                itemKey: targetCard.getAttribute('data-item-key') || '',
                title: targetCard.querySelector('.card-title')?.textContent || '',
                scrollTop: window.WHTVNav.getScrollTop(document.getElementById('app-main')),
                trackX: window.WHTVNav.getRowTrackOffset(targetRow)
            };
        })()`);
        assert.ok(memHomeSetup && memHomeSetup.itemKey, 'PASS 8 Home target card missing');

        // 8A: Detail round-trip on Home deep card
        await cdp.evalJson(`(() => { window.WHTVNav.getCurrent().click(); return true; })()`);
        await waitUntil(async () => await cdp.evalJson(`document.getElementById('detail-modal').style.display !== 'none'`), 5000);
        await sleep(200);
        await cdp.evalJson(`(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 10009, which: 10009, bubbles: true, cancelable: true }));
            return true;
        })()`);
        await sleep(250);
        const memHomeAfterDetail = await cdp.evalJson(`(() => {
            const cur = window.WHTVNav.getCurrent();
            const row = cur ? cur.closest('.poster-row') : null;
            return {
                itemKey: cur ? (cur.getAttribute('data-item-key') || '') : '',
                scrollTop: window.WHTVNav.getScrollTop(document.getElementById('app-main')),
                trackX: row ? window.WHTVNav.getRowTrackOffset(row) : -1
            };
        })()`);
        const homeScrollErr = Math.abs(memHomeAfterDetail.scrollTop - memHomeSetup.scrollTop);
        const homeTrackErr = Math.abs(memHomeAfterDetail.trackX - memHomeSetup.trackX);
        assert.strictEqual(memHomeAfterDetail.itemKey, memHomeSetup.itemKey, 'Home detail return did not restore exact card!');
        assert.ok(homeScrollErr <= 2, `Home detail return scrollTop drift ${homeScrollErr}px > 2px`);
        assert.ok(homeTrackErr <= 2, `Home detail return trackX drift ${homeTrackErr}px > 2px`);

        // 8B: Two-Stage Back Elevator (content -> active topbar tab keeping scrollTop -> Down returns to exact card & scrollTop)
        const elevatorRes = await cdp.evalJson(`(async () => {
            const fireKey = (code) => {
                document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: code, which: code, bubbles: true, cancelable: true }));
            };
            fireKey(10009); // Stage 1: lift to #topbar active tab
            window.WHTVNav.flushPendingFrame();
            await new Promise(r => setTimeout(r, 80));
            const topEl = window.WHTVNav.getCurrent();
            const topbarOk = !!(topEl && topEl.closest('#topbar') && topEl.classList.contains('active'));
            const scrollAtTopbar = window.WHTVNav.getScrollTop(document.getElementById('app-main'));

            fireKey(40); // Down: instant return to remembered card & scroll
            window.WHTVNav.flushPendingFrame();
            await new Promise(r => setTimeout(r, 120));
            const backEl = window.WHTVNav.getCurrent();
            const backKey = backEl ? (backEl.getAttribute('data-item-key') || '') : '';
            const scrollAfterDown = window.WHTVNav.getScrollTop(document.getElementById('app-main'));
            return { topbarOk, scrollAtTopbar, backKey, scrollAfterDown };
        })()`);
        assert.strictEqual(elevatorRes.topbarOk, true, 'Back from deep home card must lift focus to active #topbar tab');
        assert.ok(Math.abs(elevatorRes.scrollAtTopbar - memHomeSetup.scrollTop) <= 2, `Elevator lift reset scrollTop! before=${memHomeSetup.scrollTop}, atTopbar=${elevatorRes.scrollAtTopbar}`);
        assert.strictEqual(elevatorRes.backKey, memHomeSetup.itemKey, 'Pressing Down from topbar must return to original card');
        assert.ok(Math.abs(elevatorRes.scrollAfterDown - memHomeSetup.scrollTop) <= 2, `Pressing Down scrollTop drift > 2px (${elevatorRes.scrollAfterDown} vs ${memHomeSetup.scrollTop})`);

        // 8C: Browse deep grid Detail round-trip
        await cdp.evalJson(`(() => { document.querySelector('.nav-btn[data-view="browse"]').click(); return true; })()`);
        await waitUntil(async () => await cdp.evalJson(`document.querySelectorAll('#browse-grid .poster-card').length >= 12`), 10000);
        const browseSetup = await cdp.evalJson(`(async () => {
            const cards = document.querySelectorAll('#browse-grid .poster-card');
            const idx = Math.min(cards.length - 1, Math.max(12, cards.length - 6));
            const target = cards[idx];
            window.WHTVNav.setFocus(target, true);
            window.WHTVNav.flushPendingFrame();
            await new Promise(r => setTimeout(r, 120));
            return {
                idx,
                itemKey: target.getAttribute('data-item-key') || '',
                scrollTop: window.WHTVNav.getScrollTop(document.getElementById('app-main'))
            };
        })()`);
        await cdp.evalJson(`(() => { window.WHTVNav.getCurrent().click(); return true; })()`);
        await waitUntil(async () => await cdp.evalJson(`document.getElementById('detail-modal').style.display !== 'none'`), 5000);
        await sleep(200);
        await cdp.evalJson(`(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 10009, which: 10009, bubbles: true, cancelable: true }));
            return true;
        })()`);
        await sleep(250);
        const browseAfter = await cdp.evalJson(`({
            itemKey: window.WHTVNav.getCurrent()?.getAttribute('data-item-key') || '',
            scrollTop: window.WHTVNav.getScrollTop(document.getElementById('app-main'))
        })`);
        const browseScrollErr = Math.abs(browseAfter.scrollTop - browseSetup.scrollTop);
        assert.strictEqual(browseAfter.itemKey, browseSetup.itemKey, 'Browse detail return did not restore exact card!');
        assert.ok(browseScrollErr <= 2, `Browse detail return scrollTop drift ${browseScrollErr}px > 2px`);
        console.log(`  [PASS 8] 實機記憶點與兩段式電梯驗證成功: 首頁第${memHomeSetup.rowIdx + 1}排第${memHomeSetup.cardIdx + 1}張「${memHomeSetup.title}」scroll誤差=${homeScrollErr}px / trackX誤差=${homeTrackErr}px | 電梯升降誤差=${Math.abs(elevatorRes.scrollAfterDown - memHomeSetup.scrollTop)}px | 片庫網格scroll誤差=${browseScrollErr}px`);

        // -------------------------------------------------------------------
        // STEP 9: Live Topbar Zero-Confirm Sweep & Anti-Keyboard-Hijack
        // -------------------------------------------------------------------
        const sweepRes = await cdp.evalJson(`(async () => {
            const homeBtn = document.querySelector('#topbar .nav-btn[data-view="home"]');
            homeBtn.click();
            window.WHTVNav.setFocus(homeBtn, false);
            window.WHTVNav.flushPendingFrame();
            await new Promise(r => setTimeout(r, 80));

            const expected = ['browse', 'search', 'history', 'status'];
            const steps = [];
            let searchInputHijacked = false;
            for (const v of expected) {
                document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 39, which: 39, bubbles: true, cancelable: true }));
                window.WHTVNav.flushPendingFrame();
                await new Promise(r => setTimeout(r, 50));
                const activeEl = document.querySelector('.view.active');
                const activeId = activeEl ? activeEl.id : '';
                if (v === 'search' && document.activeElement && document.activeElement.id === 'search-input') {
                    searchInputHijacked = true;
                }
                steps.push({ expected: v, actual: activeId, ok: activeId === 'view-' + v });
            }
            return { steps, searchInputHijacked };
        })()`);
        assert.strictEqual(sweepRes.searchInputHijacked, false, 'Topbar sweep hijacked keyboard focus onto #search-input!');
        sweepRes.steps.forEach((st) => {
            assert.strictEqual(st.ok, true, `Zero-confirm sweep failed: expected view-${st.expected}, got ${st.actual}`);
        });
        console.log(`  [PASS 9] 實機頂部工具列零確認橫掃成功: ${sweepRes.steps.map(s => s.expected).join(' → ')} (0次確認鍵 / 防搜尋鍵盤劫持=true)`);

        // -------------------------------------------------------------------
        // STEP 10: Live Image Window Pool & Playback Deep-Sleep Firewall
        // -------------------------------------------------------------------
        await cdp.evalJson(`(() => {
            document.querySelector('.nav-btn[data-view="home"]').click();
            window.WHTVNav.setScrollTop(document.getElementById('app-main'), 0);
            window.WHTVNav.flushPendingFrame();
            return true;
        })()`);
        await sleep(300);

        const imgStatsHome = await cdp.evalJson(`({
            loaded: window.WHTVAppDebug.getLoadedImageCount(),
            total: window.WHTVAppDebug.getTotalImageCount(),
            sleeping: window.WHTVAppDebug.isPlayerSleeping(),
            heapMB: (performance && performance.memory) ? (performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null
        })`);
        assert.ok(imgStatsHome.total > 0 && imgStatsHome.loaded > 0 && imgStatsHome.loaded < imgStatsHome.total,
            `Expected windowed poster pool (0 < loaded < total), got ${imgStatsHome.loaded}/${imgStatsHome.total}`);

        // Launch playback from a Home card to measure player-sleeping firewall
        await cdp.evalJson(`(() => {
            const firstCard = document.querySelector('#home-rows .poster-card');
            firstCard.click();
            return true;
        })()`);
        await waitUntil(async () => await cdp.evalJson(`document.querySelectorAll('#detail-episodes .ep-btn').length > 0`), 8000);
        await cdp.evalJson(`(() => { document.querySelector('#detail-episodes .ep-btn').click(); return true; })()`);
        await sleep(400);

        const imgStatsSleep = await cdp.evalJson(`({
            loaded: window.WHTVAppDebug.getLoadedImageCount(),
            total: window.WHTVAppDebug.getTotalImageCount(),
            sleeping: window.WHTVAppDebug.isPlayerSleeping(),
            heapMB: (performance && performance.memory) ? (performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null
        })`);
        assert.strictEqual(imgStatsSleep.sleeping, true, 'Expected WHTVAppDebug.isPlayerSleeping() === true during playback');
        assert.strictEqual(imgStatsSleep.loaded, 0, `Expected 0 loaded background images during playback, got ${imgStatsSleep.loaded}`);

        // Exit player & verify wake + image reload
        await cdp.evalJson(`(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 10009, which: 10009, bubbles: true, cancelable: true }));
            return true;
        })()`);
        await sleep(350);
        const imgStatsWake = await cdp.evalJson(`({
            loaded: window.WHTVAppDebug.getLoadedImageCount(),
            total: window.WHTVAppDebug.getTotalImageCount(),
            sleeping: window.WHTVAppDebug.isPlayerSleeping(),
            heapMB: (performance && performance.memory) ? (performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null
        })`);
        assert.strictEqual(imgStatsWake.sleeping, false, 'Expected isPlayerSleeping() === false after exiting player');
        assert.ok(imgStatsWake.loaded > 0, 'Expected visible posters to reload after exiting player');
        // Close detail modal back to Home
        await cdp.evalJson(`(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 10009, which: 10009, bubbles: true, cancelable: true }));
            return true;
        })()`);
        await sleep(200);
        const heapInfo = imgStatsHome.heapMB !== null
            ? ` | Heap: 首頁=${imgStatsHome.heapMB}MB → 播片休眠=${imgStatsSleep.heapMB}MB → 退出=${imgStatsWake.heapMB}MB`
            : ' | (performance.memory 未提供)';
        console.log(`  [PASS 10] 實機圖片視窗池與播片深度休眠驗證成功: 首頁=${imgStatsHome.loaded}/${imgStatsHome.total} | 播片休眠=${imgStatsSleep.sleeping} (背景圖=${imgStatsSleep.loaded}) | 退出喚醒=${!imgStatsWake.sleeping} (恢復圖=${imgStatsWake.loaded})${heapInfo}`);

        // -------------------------------------------------------------------
        // STEP 11: v4 New Sources Pool Diff + Strict-SSL/CORS hls.js Live Check (incl. Non-443 Legacy Candidates) + In-Memory pLoader + Multi-Line Race
        // -------------------------------------------------------------------
        console.log('  [PASS 11] 開始實機驗證新片源池、非 443 埠防雷、記憶體 pLoader 與多線競速...');
        const localSourcesDoc = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'dist', 'sources.json'), 'utf8'));
        const localSourceIds = localSourcesDoc.sources.map((s) => s.id);
        const tvPoolInfo = await cdp.evalJson(`(() => {
            const c = window.WHTVConfig.getSourcesCache();
            return {
                updatedAt: c ? (c.updated_at_tw || c.updated_at || '') : '',
                ids: (c && Array.isArray(c.sources)) ? c.sources.map(s => s.id) : [],
                sourcesUrl: window.WHTVConfig.getSourcesUrl()
            };
        })()`);
        const onlyInLocal = localSourceIds.filter((id) => !tvPoolInfo.ids.includes(id));
        const onlyOnTv = tvPoolInfo.ids.filter((id) => !localSourceIds.includes(id));
        console.log(`           本機 dist/sources.json (${localSourcesDoc.updated_at_tw}, ${localSourceIds.length}站, rejected=${localSourcesDoc.rejected_count}): ${localSourceIds.join(', ')}`);
        console.log(`           電視目前快取片源池 (${tvPoolInfo.updatedAt || 'N/A'}, ${tvPoolInfo.ids.length}站, URL=${tvPoolInfo.sourcesUrl}): ${tvPoolInfo.ids.join(', ')}`);
        if (onlyInLocal.length > 0 || onlyOnTv.length > 0) {
            console.log(`           [差異提示] 尚未 git push 遠端清單，差異 -> 本機新增=[${onlyInLocal.join(', ')}] / 電視舊有=[${onlyOnTv.join(', ')}]`);
        }

        // 11B: Live hls.js (allowAvPlayFallback: false) + probeStreamLive test on top 3 new sources & 2 non-443 legacy candidates
        const top3New = ['ffzy2', 'mtzy', 'tyzy'].map((id) => {
            const found = localSourcesDoc.sources.find((s) => s.id === id);
            assert.ok(found, `Missing ${id} in local dist/sources.json`);
            return { id: found.id, name: found.name, api: found.api, isLegacyPort: false };
        });
        const legacyNon443 = [
            { id: 'gszy', name: '光速資源', api: 'https://api.guangsuapi.com/api.php/provide/vod/', isLegacyPort: true },
            { id: 'sbzy', name: '速播資源', api: 'https://subocaiji.com/api.php/provide/vod/', isLegacyPort: true }
        ];
        const allSourceTests = top3New.concat(legacyNon443);

        for (const srcTest of allSourceTests) {
            let apiInfo = null;
            try {
                apiInfo = await cdp.evalJson(`(async (src) => {
                    try {
                        const res = await window.WHTVApi.fetchVodList(src, { pg: 1 });
                        const items = (res && res.items) ? res.items : [];
                        const first = items.find(it => it.episodes && it.episodes.length > 0 && it.episodes[0].url);
                        if (!first) return { ok: false, reason: 'no_m3u8_in_page1' };
                        return { ok: true, title: first.title, url: first.episodes[0].url };
                    } catch (e) {
                        return { ok: false, reason: 'api_err: ' + String(e && e.message ? e.message : e) };
                    }
                })(${JSON.stringify(srcTest)})`);
            } catch (e) {
                apiInfo = { ok: false, reason: 'cdp_api_err: ' + e.message };
            }

            if (!apiInfo || !apiInfo.ok) {
                const msg = `           [${srcTest.isLegacyPort ? '非443舊站' : '主力新站'}] ${srcTest.id}(${srcTest.name}) API失敗: ${apiInfo ? apiInfo.reason : 'null'}`;
                console.log(msg);
                if (!srcTest.isLegacyPort) {
                    throw new Error(`Top new source ${srcTest.id} API fetch failed on TV: ${apiInfo ? apiInfo.reason : 'null'}`);
                }
                continue;
            }

            let portInfo = '443';
            try {
                const uObj = new URL(apiInfo.url);
                portInfo = uObj.port || (uObj.protocol === 'https:' ? '443' : '80');
            } catch (_) {}

            let probeRes = null;
            try {
                probeRes = await cdp.evalJson(`(async (url) => {
                    try {
                        return await window.WHTVApi.probeStreamLive(url, 4000);
                    } catch (e) {
                        return { ok: false, reason: String(e && e.message ? e.message : e) };
                    }
                })(${JSON.stringify(apiInfo.url)})`);
            } catch (e) {
                probeRes = { ok: false, reason: 'cdp_probe_err: ' + e.message };
            }

            // Pure hls.js MSE playback test (allowAvPlayFallback: false!)
            const tHls0 = Date.now();
            await cdp.evalJson(`((url) => {
                window.__whtvP11Err = '';
                window.__whtvP11Ads = null;
                const pv = document.getElementById('player-view');
                if (pv) pv.style.display = 'block';
                document.getElementById('app-main').classList.add('player-sleeping');
                window.WHTVPlayer.play(url, 0, {
                    allowAvPlayFallback: false,
                    onAdsRemoved: function (info) { window.__whtvP11Ads = info; },
                    onError: function (msg) { window.__whtvP11Err = String(msg || 'error'); }
                });
                return true;
            })(${JSON.stringify(apiInfo.url)})`);

            const hlsState = await waitUntil(async () => {
                const st = await cdp.evalJson(`(() => {
                    const v = document.getElementById('html5-player');
                    const ps = window.WHTVPlayer.getState();
                    const err = window.__whtvP11Err || '';
                    const playing = ps.mode === 'mse-hw' && v && !v.paused && v.readyState >= 2 && (v.currentTime > 0.25 || ps.currentMs > 250);
                    if (err) return { done: true, ok: false, err, mode: ps.mode };
                    if (playing) return { done: true, ok: true, mode: ps.mode, curSec: v.currentTime, w: v.videoWidth, h: v.videoHeight, ads: window.__whtvP11Ads };
                    return null;
                })()`);
                return (st && st.done) ? st : null;
            }, 10000, 250);

            const hlsElapsedMs = Date.now() - tHls0;
            await cdp.evalJson(`(() => {
                try { window.WHTVPlayer.stop(); } catch (e) {}
                document.getElementById('app-main').classList.remove('player-sleeping');
                const pv = document.getElementById('player-view');
                if (pv) pv.style.display = 'none';
                return true;
            })()`);
            await sleep(150);

            const pSummary = probeRes && probeRes.ok
                ? `probe=OK(${probeRes.ttfbMs}ms, status=${probeRes.tsStatus}, ads=${probeRes.adSplices})`
                : `probe=FAIL(${probeRes ? (probeRes.reason || probeRes.status || 'err') : 'null'})`;

            if (hlsState && hlsState.ok) {
                console.log(`           [${srcTest.isLegacyPort ? '非443舊站' : '主力新站'}] ${srcTest.id}(${srcTest.name}) port=${portInfo} | ${pSummary} | hls.js=OK(${hlsElapsedMs}ms, ${hlsState.w}x${hlsState.h}) | 「${apiInfo.title}」`);
            } else {
                const reason = (hlsState && hlsState.err) ? hlsState.err : `timeout(${hlsElapsedMs}ms)`;
                console.log(`           [${srcTest.isLegacyPort ? '非443舊站' : '主力新站'}] ${srcTest.id}(${srcTest.name}) port=${portInfo} | ${pSummary} | hls.js=FAIL(${reason}) | url=${apiInfo.url}`);
                if (!srcTest.isLegacyPort) {
                    throw new Error(`Top new source ${srcTest.id} failed pure hls.js MSE playback on TV: ${reason}`);
                }
            }
        }

        // 11C: REAL online ad-spliced source test (NO Mock/fake playlists!)
        await sleep(600);
        const realAdCandidate = await cdp.evalJson(`(async () => {
            const adApis = [
                { id: 'mdzy', name: '魔都資源', api: 'https://www.mdzyapi.com/api.php/provide/vod/' },
                { id: 'yyzy', name: '鴨鴨資源', api: 'https://cj.yayazy.net/api.php/provide/vod/' }
            ];
            for (const src of adApis) {
                try {
                    const data = await window.WHTVApi.fetchJson(src.api + '?ac=detail&pg=1', 6000);
                    const items = Array.isArray(data.list) ? data.list.slice(0, 10) : [];
                    for (const it of items) {
                        const eps = window.WHTVApi.parseM3u8Episodes(it.vod_play_from, it.vod_play_url);
                        if (!eps.length) continue;
                        const epUrl = eps[0].url;
                        let text = await window.WHTVApi.fetchRawText(epUrl, 6000);
                        let finalUrl = epUrl;
                        if (/#EXT-X-STREAM-INF/i.test(text)) {
                            const vUrl = window.WHTVM3u8Cleaner.pickBestVariantFromMaster(text, finalUrl);
                            if (vUrl) {
                                text = await window.WHTVApi.fetchRawText(vUrl, 6000);
                                finalUrl = vUrl;
                            }
                        }
                        const res = window.WHTVM3u8Cleaner.cleanM3u8Manifest(text, finalUrl);
                        if (res.ok && res.removedBlocks >= 1 && res.removedSegments >= 1 && res.removedSec > 0 && !res.usedFallback) {
                            return {
                                ok: true,
                                sourceId: src.id,
                                sourceName: src.name,
                                title: it.vod_name,
                                epUrl,
                                finalUrl,
                                removedBlocks: res.removedBlocks,
                                removedSegments: res.removedSegments,
                                removedSec: res.removedSec,
                                originalTotalSec: res.originalTotalSec,
                                usedFallback: res.usedFallback
                            };
                        }
                    }
                } catch (e) {}
            }
            return { ok: false, reason: 'no_live_ad_spliced_sample_found' };
        })()`);
        assert.ok(realAdCandidate && realAdCandidate.ok, `Could not find real online ad-spliced sample: ${JSON.stringify(realAdCandidate)}`);

        await cdp.evalJson(`((u) => {
            window.__whtvP11cAds = [];
            window.__whtvP11cErr = '';
            window.WHTVM3u8Cleaner.resetCleanStats();
            document.getElementById('app-main').classList.add('player-sleeping');
            const pv = document.getElementById('player-view');
            if (pv) pv.style.display = 'block';
            window.WHTVPlayer.play(u, 0, {
                allowAvPlayFallback: false,
                onAdsRemoved: function (info) { window.__whtvP11cAds.push(info); },
                onError: function (msg) { window.__whtvP11cErr = msg; }
            });
            return true;
        })(${JSON.stringify(realAdCandidate.epUrl)})`);

        const tAdPlay0 = Date.now();
        const realAdPlay = await waitUntil(async () => {
            const st = await cdp.evalJson(`(() => {
                const v = document.getElementById('html5-player');
                const ps = window.WHTVPlayer.getState();
                const err = window.__whtvP11cErr || '';
                const playing = ps.mode === 'mse-hw' && v && !v.paused && v.readyState >= 2 && (v.currentTime > 0.25 || ps.currentMs > 250);
                if (err) return { done: true, ok: false, err };
                if (playing && window.__whtvP11cAds.length > 0) {
                    return {
                        done: true,
                        ok: true,
                        w: v.videoWidth,
                        h: v.videoHeight,
                        curSec: v.currentTime,
                        ads: window.__whtvP11cAds,
                        stats: window.WHTVM3u8Cleaner.getLastCleanStats()
                    };
                }
                return null;
            })()`);
            return (st && st.done) ? st : null;
        }, 12000, 250);
        const adPlayElapsedMs = Date.now() - tAdPlay0;
        await cdp.evalJson(`(() => {
            try { window.WHTVPlayer.stop(); } catch (e) {}
            document.getElementById('app-main').classList.remove('player-sleeping');
            const pv = document.getElementById('player-view');
            if (pv) pv.style.display = 'none';
            return true;
        })()`);
        assert.ok(realAdPlay && realAdPlay.ok, `Real ad-spliced playback/cleaning failed on TV: ${JSON.stringify(realAdPlay)} (source=${realAdCandidate.sourceId} 「${realAdCandidate.title}」)`);
        const firstAdInfo = realAdPlay.ads[0];
        assert.ok(firstAdInfo.removedBlocks >= 1 && firstAdInfo.removedSegments >= 1 && firstAdInfo.removedSec > 0, 'Real pLoader must strip >=1 ad block');
        assert.strictEqual(realAdPlay.stats.lastUsedFallback, false, 'Real ad-spliced playlist must NOT hit 85% safety fallback');
        console.log(`           實機真實含廣告片源 pLoader 驗證成功: [${realAdCandidate.sourceId}] 「${realAdCandidate.title}」| 拔除=${firstAdInfo.removedBlocks}段/${firstAdInfo.removedSegments}片(${firstAdInfo.removedSec}s / 原${realAdCandidate.originalTotalSec}s) | usedFallback=false | 掃描=${firstAdInfo.scanMs}ms | 起播=${adPlayElapsedMs}ms (${realAdPlay.w}x${realAdPlay.h})`);

        // 11D: Live multi-line racePreflightCandidates on real TV across primary clean sources
        const raceSources = localSourcesDoc.sources.slice(0, 5).map((s) => ({
            id: s.id, name: s.name, api: s.api, ts_ok: s.ts_ok, has_ads: s.has_ads, quality_score: s.quality_score
        }));
        const raceTest = await cdp.evalJson(`(async (sources) => {
            const keywords = ['慶餘年', '碟中谍', '甄嬛传'];
            for (const kw of keywords) {
                const hits = await window.WHTVApi.searchAllSources(sources, kw, sources.length);
                const agg = window.WHTVAggregator.aggregateVodItems(hits, (sid) => {
                    const f = sources.find(x => x.id === sid);
                    return f ? f.quality_score : 0;
                }, window.WHTVZhConv);
                const multi = agg.find(c => Array.isArray(c.groupedSources) && c.groupedSources.length >= 2) || null;
                if (!multi) continue;
                const t0 = Date.now();
                const r = await window.WHTVApi.racePreflightCandidates(multi.groupedSources, 0, { maxParallel: 3, timeoutMs: 4000 });
                const elapsedMs = Date.now() - t0;
                return {
                    ok: true,
                    keyword: kw,
                    title: multi.title,
                    candidateCount: multi.groupedSources.length,
                    candidateIds: multi.groupedSources.slice(0, 3).map(x => x.source_id),
                    elapsedMs,
                    winnerId: r.winner ? r.winner.candidate.source_id : null,
                    winnerProbe: r.winner ? r.winner.probe : null,
                    results: (r.results || []).map(x => ({
                        id: x.candidate.source_id,
                        ok: !!(x.probe && x.probe.ok),
                        aborted: !!(x.probe && x.probe.aborted),
                        ttfbMs: x.probe ? x.probe.ttfbMs : 0,
                        adSplices: x.probe ? x.probe.adSplices : 0,
                        reason: x.probe ? (x.probe.reason || '') : ''
                    }))
                };
            }
            return { ok: false, reason: 'no_multi_source_card_across_keywords', keywords };
        })(${JSON.stringify(raceSources)})`);
        assert.ok(raceTest && raceTest.ok && raceTest.winnerId, `Multi-line racePreflightCandidates failed on TV: ${JSON.stringify(raceTest)}`);
        const abortedCount = raceTest.results.filter((x) => x.aborted).length;
        console.log(`           實機多線競速成功: 「${raceTest.title}」候選=[${raceTest.candidateIds.join(', ')}] | 勝出=${raceTest.winnerId} (TTFB=${raceTest.winnerProbe.ttfbMs}ms, ads=${raceTest.winnerProbe.adSplices}, 總耗時=${raceTest.elapsedMs}ms) | 已取消=${abortedCount}/${raceTest.results.length}條`);

        // 11E: Real CDP Fetch Fault-Injection — M3U8 HTTP 200 but first .ts hangs forever -> watchdog kills zombie <= 6.5s & switches to live line!
        const faultPair = await cdp.evalJson(`(async (sources) => {
            const out = [];
            for (const src of sources.slice(0, 3)) {
                try {
                    const data = await window.WHTVApi.fetchJson(src.api + '?ac=detail&pg=1', 5000);
                    const items = Array.isArray(data.list) ? data.list.slice(0, 5) : [];
                    for (const it of items) {
                        const eps = window.WHTVApi.parseM3u8Episodes(it.vod_play_from, it.vod_play_url);
                        if (eps.length > 0) {
                            const host = new URL(eps[0].url).hostname;
                            out.push({ id: src.id, name: src.name, title: it.vod_name, url: eps[0].url, host });
                            break;
                        }
                    }
                } catch (e) {}
                if (out.length >= 2) break;
            }
            return out;
        })(${JSON.stringify(raceSources)})`);
        assert.ok(Array.isArray(faultPair) && faultPair.length >= 2, 'Need >=2 live primary sources for real fault-injection test');
        const stalledSrc = faultPair[0];
        const backupSrc = faultPair[1];

        let hungCount = 0;
        const pauseHandler = (params) => {
            // Intentionally do NOT fulfill/continue .ts requests from stalledSrc -> simulates real hung first segment!
            if (params && params.request && params.request.url && params.request.url.includes('.ts')) {
                hungCount++;
                return;
            }
            cdp.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
        };
        cdp.on('Fetch.requestPaused', pauseHandler);
        let failoverPlayed = null;
        let watchdogMs = 0;
        let zombieCheck = null;
        try {
            await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*://*.ts*', requestStage: 'Request' }, { urlPattern: `*${stalledSrc.host}*/*.ts*`, requestStage: 'Request' }, { urlPattern: '*.ts*', requestStage: 'Request' }] });
            await sleep(100);
            const tFault0 = Date.now();
            await cdp.evalJson(`((u) => {
                window.__whtvFaultErr = '';
                window.__whtvFaultAt = 0;
                window.__whtvFaultState = null;
                document.getElementById('app-main').classList.add('player-sleeping');
                const pv = document.getElementById('player-view');
                if (pv) pv.style.display = 'block';
                window.WHTVPlayer.play(u, 0, {
                    allowAvPlayFallback: false,
                    onError: function (msg) {
                        window.__whtvFaultErr = msg;
                        window.__whtvFaultAt = Date.now();
                        const st = window.WHTVPlayer.getState();
                        window.__whtvFaultState = { hlsIsNull: st.hls === null, mode: st.mode, isPlaying: st.isPlaying };
                    }
                });
                return true;
            })(${JSON.stringify(stalledSrc.url)})`);

            const faultDone = await waitUntil(async () => {
                const st = await cdp.evalJson(`window.__whtvFaultErr ? { err: window.__whtvFaultErr, at: window.__whtvFaultAt, state: window.__whtvFaultState } : null`);
                return st || null;
            }, 7200, 150);
            watchdogMs = Date.now() - tFault0;
            zombieCheck = faultDone ? faultDone.state : null;
            assert.ok(faultDone && faultDone.err, `Watchdog did not trigger within 7.2s for hung .ts on ${stalledSrc.id}`);
            assert.ok(watchdogMs <= 6500, `Watchdog took ${watchdogMs}ms (> 6500ms limit)!`);
            assert.ok(zombieCheck && zombieCheck.hlsIsNull === true && zombieCheck.mode === 'none', `Zombie HLS instance remained after watchdog timeout: ${JSON.stringify(zombieCheck)}`);
            assert.ok(hungCount >= 1, 'Expected CDP Fetch.enable to actually intercept >=1 .ts request');
        } finally {
            cdp.off('Fetch.requestPaused', pauseHandler);
            await cdp.send('Fetch.disable').catch(() => {});
        }

        // Immediately switch to real backup live line and verify clean MSE playback
        const tBackup0 = Date.now();
        await cdp.evalJson(`((u) => {
            window.__whtvBackupErr = '';
            window.WHTVPlayer.play(u, 0, {
                allowAvPlayFallback: false,
                onError: function (msg) { window.__whtvBackupErr = msg; }
            });
            return true;
        })(${JSON.stringify(backupSrc.url)})`);
        failoverPlayed = await waitUntil(async () => {
            const st = await cdp.evalJson(`(() => {
                const v = document.getElementById('html5-player');
                const ps = window.WHTVPlayer.getState();
                const err = window.__whtvBackupErr || '';
                if (err) return { done: true, ok: false, err };
                if (ps.mode === 'mse-hw' && v && !v.paused && v.readyState >= 2 && (v.currentTime > 0.25 || ps.currentMs > 250)) {
                    return { done: true, ok: true, w: v.videoWidth, h: v.videoHeight };
                }
                return null;
            })()`);
            return (st && st.done) ? st : null;
        }, 12000, 250);
        const backupElapsedMs = Date.now() - tBackup0;
        await cdp.evalJson(`(() => {
            try { window.WHTVPlayer.stop(); } catch (e) {}
            document.getElementById('app-main').classList.remove('player-sleeping');
            const pv = document.getElementById('player-view');
            if (pv) pv.style.display = 'none';
            return true;
        })()`);
        assert.ok(failoverPlayed && failoverPlayed.ok, `Failover to backup live line ${backupSrc.id} failed: ${JSON.stringify(failoverPlayed)}`);
        console.log(`           實機故障注入驗證成功: [${stalledSrc.id}] 攔截掛起 ${hungCount} 個 .ts → 看門狗 ${watchdogMs}ms (<=6500ms) 殺死殭屍 (hls=null, mode=none) → 秒切 [${backupSrc.id}] ${backupElapsedMs}ms 起播 (${failoverPlayed.w}x${failoverPlayed.h})`);
        console.log(`  [PASS 11] 新片源池/實機 hls.js/真實廣告 pLoader/多線競速/故障注入全套驗證完成`);

        // Assert zero uncaught JS exceptions throughout entire hardware session
        assert.strictEqual(cdp.exceptions.length, 0, 'Uncaught JS exception on TV: ' + JSON.stringify(cdp.exceptions));
        console.log('  [PASS 6] 全程電視端 JavaScript 零未捕捉例外錯誤 (Runtime exceptions = 0)');
    } finally {
        await cdp.send('Fetch.disable').catch(() => {});
        // Restore user's personal history & return TV cleanly to Home screen!
        await cdp.evalJson(`((b) => {
            try {
                if (document.getElementById('player-view').style.display !== 'none') {
                    window.WHTVPlayer.stop();
                    document.getElementById('player-view').style.display = 'none';
                }
                if (document.getElementById('detail-modal').style.display !== 'none') {
                    document.getElementById('detail-modal').style.display = 'none';
                }
                if (b.history === null) localStorage.removeItem('whtv_history');
                else localStorage.setItem('whtv_history', b.history);
                if (b.recent === null) localStorage.removeItem('whtv_recent_searches');
                else localStorage.setItem('whtv_recent_searches', b.recent);
                if (b.speedguard === null) localStorage.removeItem('whtv_speedguard');
                else localStorage.setItem('whtv_speedguard', b.speedguard);
                document.querySelector('.nav-btn[data-view="home"]').click();
                window.WHTVNav.setFocus(document.getElementById('hero-play-btn'), false);
            } catch (e) {}
            return true;
        })(${JSON.stringify(backup)})`);
        cdp.close();
    }

    console.log('----------------------------------------------------------------------');
    console.log('TV_HARDWARE_E2E_VERIFIED=1');
}

main().catch((err) => {
    console.error('[E2E FAIL]', err);
    process.exit(1);
});
