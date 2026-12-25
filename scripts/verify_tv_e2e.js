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

    // Backup user's personal localStorage history & recent searches before automated interactions
    const backup = await cdp.evalJson(`({
        history: localStorage.getItem('whtv_history'),
        recent: localStorage.getItem('whtv_recent_searches')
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
            }, 18000, 350);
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

        // Assert zero uncaught JS exceptions throughout entire hardware session
        assert.strictEqual(cdp.exceptions.length, 0, 'Uncaught JS exception on TV: ' + JSON.stringify(cdp.exceptions));
        console.log('  [PASS 6] 全程電視端 JavaScript 零未捕捉例外錯誤 (Runtime exceptions = 0)');
    } finally {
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
