/* WebHomeTV Lite — Main Application Controller */
(function (window) {
    'use strict';

    var Config = window.WHTVConfig;
    var Api = window.WHTVApi;
    var Player = window.WHTVPlayer;
    var Nav = window.WHTVNav;

    var appState = {
        sources: [],
        sourcesMeta: null,
        homeData: null,
        activeView: 'home',
        browseSourceId: '',
        browseCategoryId: '',
        browsePage: 1,
        browseItems: [],
        detailItem: null,
        detailAlternates: [],
        detailEpisodes: [],
        detailSourceObj: null,
        playerEpIndex: 0,
        lastSavedSec: -1,
        osdTimer: null,
        osdVisible: true,
        backExitArmed: false,
        backExitTimer: null,
        toastTimer: null,
        prevFocusBeforeDetail: null,
        prevFocusBeforePlayer: null
    };

    function $(id) { return document.getElementById(id); }

    function showToast(msg, ms) {
        var el = $('toast');
        if (!el) return;
        el.textContent = msg;
        el.style.display = 'block';
        clearTimeout(appState.toastTimer);
        appState.toastTimer = setTimeout(function () {
            el.style.display = 'none';
        }, ms || 2600);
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

    function createPosterCard(item, opts) {
        opts = opts || {};
        var btn = document.createElement('button');
        btn.className = 'poster-card focusable';

        var imgWrap = document.createElement('div');
        imgWrap.className = 'poster-img-wrap';

        var img = document.createElement('img');
        img.className = 'poster-img';
        img.alt = item.title || '';
        img.loading = 'lazy';
        if (item.pic) {
            img.src = item.pic;
            img.onerror = function () { img.style.visibility = 'hidden'; };
        } else {
            img.style.visibility = 'hidden';
        }
        imgWrap.appendChild(img);

        if (item.remarks || item.score) {
            var topBadge = document.createElement('div');
            topBadge.className = 'card-badge-top';
            topBadge.textContent = item.remarks || ('★ ' + item.score);
            imgWrap.appendChild(topBadge);
        }

        if (opts.showSource && item.source_name) {
            var leftBadge = document.createElement('div');
            leftBadge.className = 'card-badge-left';
            leftBadge.textContent = item.source_name;
            imgWrap.appendChild(leftBadge);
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
        sub.textContent = opts.subtitle || [item.year, item.area, item.source_name].filter(Boolean).join(' · ') || '點擊查看詳情';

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

    function switchView(viewName) {
        appState.activeView = viewName;
        var views = document.querySelectorAll('.view');
        for (var i = 0; i < views.length; i++) {
            views[i].classList.toggle('active', views[i].id === 'view-' + viewName);
        }
        var navBtns = document.querySelectorAll('.nav-btn');
        for (var j = 0; j < navBtns.length; j++) {
            navBtns[j].classList.toggle('active', navBtns[j].getAttribute('data-view') === viewName);
        }
        $('app-main').scrollTop = 0;

        if (viewName === 'home') renderHome();
        if (viewName === 'browse') initBrowseIfNeeded();
        if (viewName === 'search') renderSearchChips();
        if (viewName === 'history') renderHistory();
        if (viewName === 'status') renderStatus();
    }

    /* ---------------- HOME ---------------- */
    function renderHome() {
        var home = appState.homeData;
        var hero = home && home.hero;
        if (hero) {
            $('hero-title').textContent = hero.title || '精選推薦';
            $('hero-meta').textContent = [hero.score ? ('評分 ' + hero.score) : '', hero.year, hero.area, hero.remarks, hero.source_name].filter(Boolean).join(' · ') || '精選推薦';
            $('hero-blurb').textContent = hero.blurb || '點擊下方海報牆或立即播放，App 會自動從健康片源中幫你匹配最佳線路。';
            $('hero-poster').src = hero.pic || '';
            $('hero-backdrop').style.backgroundImage = hero.pic ? ('url("' + hero.pic + '")') : 'none';
            $('hero-play-btn').onclick = function () { openDetail(hero, true); };
            $('hero-detail-btn').onclick = function () { openDetail(hero, false); };
        }

        var rowsWrap = $('home-rows');
        rowsWrap.innerHTML = '';

        // Continue Watching row
        var history = Config.getHistory();
        if (history.length > 0) {
            var hSec = document.createElement('div');
            hSec.className = 'poster-row-section';
            var hTitle = document.createElement('div');
            hTitle.className = 'row-title';
            hTitle.textContent = '繼續觀看';
            var hRow = document.createElement('div');
            hRow.className = 'poster-row';
            history.slice(0, 10).forEach(function (entry) {
                var ratio = entry.durationSec > 0 ? (entry.positionSec / entry.durationSec) : 0;
                hRow.appendChild(createPosterCard({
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
            hSec.appendChild(hTitle);
            hSec.appendChild(hRow);
            rowsWrap.appendChild(hSec);
        }

        var sections = (home && Array.isArray(home.sections)) ? home.sections : [];
        sections.forEach(function (sec) {
            if (!sec.items || !sec.items.length) return;
            var sEl = document.createElement('div');
            sEl.className = 'poster-row-section';
            var titleEl = document.createElement('div');
            titleEl.className = 'row-title';
            titleEl.textContent = sec.title;
            var rowEl = document.createElement('div');
            rowEl.className = 'poster-row';
            sec.items.forEach(function (item) {
                rowEl.appendChild(createPosterCard(item, { showSource: false }));
            });
            sEl.appendChild(titleEl);
            sEl.appendChild(rowEl);
            rowsWrap.appendChild(sEl);
        });
    }

    /* ---------------- BROWSE ---------------- */
    function initBrowseIfNeeded() {
        if (!appState.sources.length) {
            $('browse-summary').textContent = '目前沒有可用片源，請到「來源狀態」重新抓取。';
            return;
        }
        if (!appState.browseSourceId) {
            appState.browseSourceId = appState.sources[0].id;
            renderBrowseSources();
            renderBrowseCategories();
            loadBrowsePage(1, true);
        }
    }

    function renderBrowseSources() {
        var wrap = $('browse-sources');
        wrap.innerHTML = '';
        appState.sources.slice(0, 10).forEach(function (src) {
            var btn = document.createElement('button');
            btn.className = 'pill-btn focusable' + (src.id === appState.browseSourceId ? ' active' : '');
            btn.textContent = src.name + (src.latency_ms ? (' (' + src.latency_ms + 'ms)') : '');
            btn.onclick = function () {
                appState.browseSourceId = src.id;
                appState.browseCategoryId = '';
                renderBrowseSources();
                renderBrowseCategories();
                loadBrowsePage(1, true);
            };
            wrap.appendChild(btn);
        });
    }

    function renderBrowseCategories() {
        var wrap = $('browse-categories');
        wrap.innerHTML = '';
        var src = getSourceById(appState.browseSourceId);
        var allBtn = document.createElement('button');
        allBtn.className = 'pill-btn focusable' + (!appState.browseCategoryId ? ' active' : '');
        allBtn.textContent = '全部最新';
        allBtn.onclick = function () {
            appState.browseCategoryId = '';
            renderBrowseCategories();
            loadBrowsePage(1, true);
        };
        wrap.appendChild(allBtn);

        if (src && Array.isArray(src.categories)) {
            src.categories.slice(0, 16).forEach(function (c) {
                var btn = document.createElement('button');
                btn.className = 'pill-btn focusable' + (String(c.id) === String(appState.browseCategoryId) ? ' active' : '');
                btn.textContent = c.name;
                btn.onclick = function () {
                    appState.browseCategoryId = String(c.id);
                    renderBrowseCategories();
                    loadBrowsePage(1, true);
                };
                wrap.appendChild(btn);
            });
        }
    }

    function loadBrowsePage(page, reset) {
        var src = getSourceById(appState.browseSourceId);
        if (!src) return;
        appState.browsePage = page;
        var grid = $('browse-grid');
        if (reset) {
            appState.browseItems = [];
            grid.innerHTML = '';
        }
        $('browse-summary').textContent = '正在載入「' + src.name + '」第 ' + page + ' 頁…';
        Api.fetchVodList(src, { pg: page, t: appState.browseCategoryId }).then(function (res) {
            appState.browseItems = appState.browseItems.concat(res.items);
            res.items.forEach(function (item) {
                grid.appendChild(createPosterCard(item, { showSource: false }));
            });
            $('browse-summary').textContent = src.name + ' · 已載入 ' + appState.browseItems.length + ' 部（第 ' + res.page + '/' + res.pagecount + ' 頁）';
            $('browse-load-more').style.display = res.page < res.pagecount ? 'inline-flex' : 'none';
        }).catch(function (err) {
            $('browse-summary').textContent = '載入失敗：' + err.message + '，可切換其他來源試試。';
        });
    }

    /* ---------------- SEARCH ---------------- */
    function renderSearchChips() {
        var hotWrap = $('search-hot-chips');
        hotWrap.innerHTML = '';
        var titles = [];
        if (appState.homeData && appState.homeData.sections) {
            appState.homeData.sections.slice(0, 2).forEach(function (sec) {
                (sec.items || []).slice(0, 6).forEach(function (x) {
                    if (titles.indexOf(x.title) === -1 && titles.length < 10) titles.push(x.title);
                });
            });
        }
        titles.forEach(function (kw) {
            var btn = document.createElement('button');
            btn.className = 'pill-btn focusable';
            btn.textContent = kw;
            btn.onclick = function () {
                $('search-input').value = kw;
                runSearch(kw);
            };
            hotWrap.appendChild(btn);
        });

        var recent = Config.getRecentSearches();
        var recentWrap = $('search-recent-wrap');
        var recentChips = $('search-recent-chips');
        recentChips.innerHTML = '';
        if (recent.length > 0) {
            recentWrap.style.display = 'block';
            recent.forEach(function (kw) {
                var btn = document.createElement('button');
                btn.className = 'pill-btn focusable';
                btn.textContent = kw;
                btn.onclick = function () {
                    $('search-input').value = kw;
                    runSearch(kw);
                };
                recentChips.appendChild(btn);
            });
        } else {
            recentWrap.style.display = 'none';
        }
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
        Config.addRecentSearch(kw);
        renderSearchChips();

        var grid = $('search-results');
        grid.innerHTML = '';
        $('search-status').textContent = '正在多源搜尋「' + kw + '」…';

        Api.searchAllSources(appState.sources, kw, 8, function (partial, done, total) {
            $('search-status').textContent = '已搜尋 ' + done + '/' + total + ' 條線路，找到 ' + partial.length + ' 筆結果…';
            grid.innerHTML = '';
            partial.slice(0, 48).forEach(function (item) {
                grid.appendChild(createPosterCard(item, { showSource: true }));
            });
        }).then(function (all) {
            if (!all.length) {
                $('search-status').textContent = '找不到「' + kw + '」相關影片，建議換簡體片名或縮短關鍵字再試一次。';
            } else {
                $('search-status').textContent = '搜尋完成：共找到 ' + all.length + ' 筆結果（可看左上角來源標籤挑選畫質較好的線路）';
            }
        });
    }

    /* ---------------- HISTORY ---------------- */
    function renderHistory() {
        var list = Config.getHistory();
        var grid = $('history-grid');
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
    }

    /* ---------------- STATUS / SETTINGS ---------------- */
    function renderStatus() {
        $('feed-url-input').value = Config.getSourcesUrl();
        var upd = (appState.sourcesMeta && appState.sourcesMeta.updated_at_tw) || '—';
        var total = (appState.sourcesMeta && appState.sourcesMeta.total_checked) || appState.sources.length;
        $('status-updated-at').textContent = '最後測速：' + upd + '（' + appState.sources.length + '/' + total + ' 可用）';
        renderSourcesGrid();
    }

    function renderSourcesGrid() {
        var grid = $('sources-list');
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
            lat.className = 'latency-pill' + (ms < 0 ? ' bad' : (ms > 1000 ? ' warn' : ''));
            lat.textContent = ms < 0 ? '連線失敗' : (ms + ' ms' + (src.m3u8_ok ? ' · M3U8✓' : ''));
            top.appendChild(name);
            top.appendChild(lat);
            var meta = document.createElement('div');
            meta.className = 'source-meta';
            meta.textContent = src.api;
            card.appendChild(top);
            card.appendChild(meta);
            grid.appendChild(card);
        });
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
        appState.detailSourceObj = getSourceById(detail.source_id);

        $('detail-title').textContent = detail.title || '未命名';
        $('detail-poster').src = detail.pic || '';
        $('detail-backdrop').style.backgroundImage = detail.pic ? ('url("' + detail.pic + '")') : 'none';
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

        if (autoPlay && appState.detailEpisodes.length > 0) {
            startPlayback(playEp, playPos);
        }
    }

    function renderDetailEpisodes(activeIdx) {
        var wrap = $('detail-episodes');
        wrap.innerHTML = '';
        $('detail-ep-label').textContent = '選集（共 ' + appState.detailEpisodes.length + ' 集）';
        appState.detailEpisodes.forEach(function (ep, idx) {
            var btn = document.createElement('button');
            btn.className = 'ep-btn focusable' + (idx === activeIdx ? ' active' : '');
            btn.textContent = ep.name;
            btn.onclick = function () { startPlayback(idx, 0); };
            wrap.appendChild(btn);
        });
    }

    function renderDetailSourceSwitcher() {
        var wrap = $('detail-sources');
        wrap.innerHTML = '';
        if (!appState.detailAlternates.length) {
            var p = document.createElement('span');
            p.className = 'muted-text';
            p.textContent = '正在自動搜尋其他可用備援線路…';
            wrap.appendChild(p);
            return;
        }
        appState.detailAlternates.forEach(function (alt) {
            var btn = document.createElement('button');
            var active = appState.detailItem && alt.source_id === appState.detailItem.source_id && alt.vod_id === appState.detailItem.vod_id;
            btn.className = 'pill-btn focusable' + (active ? ' active' : '');
            btn.textContent = alt.source_name + ' · ' + alt.episodes.length + '集';
            btn.onclick = function () {
                renderDetailUI(alt, false);
                showToast('已切換至：' + alt.source_name);
            };
            wrap.appendChild(btn);
        });
    }

    function openDetail(item, autoPlay, preferredEpIndex, preferredPosSec) {
        if (!item) return;
        appState.prevFocusBeforeDetail = Nav.getCurrent();
        appState.detailAlternates = [];
        $('detail-modal').style.display = 'block';
        $('detail-title').textContent = item.title || '載入中…';
        $('detail-poster').src = item.pic || '';
        $('detail-backdrop').style.backgroundImage = item.pic ? ('url("' + item.pic + '")') : 'none';
        $('detail-blurb').textContent = item.blurb || '正在從健康片源匹配播放線路…';
        $('detail-badges').innerHTML = '';
        $('detail-credits').textContent = '';
        $('detail-sources').innerHTML = '<span class="muted-text">正在匹配線路…</span>';
        $('detail-episodes').innerHTML = '';
        Nav.setFocus($('detail-play-btn'));

        // Always search other sources in background so user gets 1-click failover lines
        var searchPromise = Api.searchAllSources(appState.sources, item.title, 8).then(function (matches) {
            var targetTitle = (item.title || '').toLowerCase().trim();
            var filtered = matches.filter(function (m) {
                var mt = (m.title || '').toLowerCase().trim();
                return mt === targetTitle || mt.indexOf(targetTitle) !== -1 || targetTitle.indexOf(mt) !== -1;
            });
            filtered.sort(function (a, b) {
                var aExact = (a.title || '').toLowerCase().trim() === targetTitle ? 0 : 1;
                var bExact = (b.title || '').toLowerCase().trim() === targetTitle ? 0 : 1;
                if (aExact !== bExact) return aExact - bExact;
                return (a.source_latency || 9999) - (b.source_latency || 9999);
            });
            appState.detailAlternates = filtered;
            renderDetailSourceSwitcher();
            return filtered;
        });

        if (item.episodes && item.episodes.length > 0) {
            renderDetailUI(item, autoPlay, preferredEpIndex, preferredPosSec);
            return;
        }

        if (item.source_id && item.vod_id) {
            var src = getSourceById(item.source_id);
            if (src) {
                Api.fetchVodDetail(src, item.vod_id).then(function (detail) {
                    renderDetailUI(detail, autoPlay, preferredEpIndex, preferredPosSec);
                }).catch(function () {
                    searchPromise.then(function (alts) {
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

        // Douban poster without vod_id -> wait for multi-source search match
        searchPromise.then(function (alts) {
            if (alts.length > 0) {
                renderDetailUI(alts[0], autoPlay, preferredEpIndex, preferredPosSec);
            } else {
                $('detail-blurb').textContent = '目前公開片源尚未收錄「' + item.title + '」，可以回搜尋頁試試簡體關鍵字。';
                showToast('尚未找到此片的可用線路');
            }
        });
    }

    function closeDetail() {
        $('detail-modal').style.display = 'none';
        if (appState.prevFocusBeforeDetail) {
            Nav.setFocus(appState.prevFocusBeforeDetail);
        } else {
            Nav.focusFirstIn($('view-' + appState.activeView));
        }
    }

    /* ---------------- PLAYER ---------------- */
    function showOsd(autoHide) {
        appState.osdVisible = true;
        $('player-osd').classList.remove('hidden');
        clearTimeout(appState.osdTimer);
        if (autoHide !== false) {
            appState.osdTimer = setTimeout(function () {
                if (Player.getState().isPlaying && $('player-error').style.display === 'none') {
                    appState.osdVisible = false;
                    $('player-osd').classList.add('hidden');
                }
            }, 5000);
        }
    }

    function startPlayback(epIdx, resumeSec) {
        var ep = appState.detailEpisodes[epIdx];
        var detail = appState.detailItem;
        if (!ep || !detail) return;

        appState.prevFocusBeforePlayer = Nav.getCurrent();
        appState.playerEpIndex = epIdx;
        appState.lastSavedSec = -1;

        $('player-view').style.display = 'block';
        $('player-error').style.display = 'none';
        $('player-spinner').style.display = 'flex';
        $('player-spinner-text').textContent = '正在連線 ' + (detail.source_name || '') + '…';
        $('osd-title').textContent = detail.title;
        $('osd-subtitle').textContent = (detail.source_name || '') + ' · ' + ep.name;
        $('ctrl-toggle').textContent = '⏸ 暫停';
        $('osd-time-cur').textContent = '00:00';
        $('osd-time-total').textContent = '00:00';
        $('osd-progress-fill').style.width = '0%';

        showOsd(true);
        Nav.setFocus($('ctrl-toggle'));

        Config.saveHistoryItem({
            title: detail.title,
            pic: detail.pic,
            sourceId: detail.source_id,
            sourceName: detail.source_name,
            vodId: detail.vod_id,
            episodeIndex: epIdx,
            episodeName: ep.name,
            positionSec: resumeSec || 0,
            durationSec: 0
        });

        Player.play(ep.url, resumeSec || 0, {
            onBufferingStart: function () {
                $('player-spinner').style.display = 'flex';
                $('player-spinner-text').textContent = '緩衝中…';
            },
            onBufferingProgress: function (pct) {
                $('player-spinner-text').textContent = '緩衝中 ' + pct + '%';
            },
            onBufferingComplete: function () {
                $('player-spinner').style.display = 'none';
            },
            onStateChange: function (isPlaying) {
                $('ctrl-toggle').textContent = isPlaying ? '⏸ 暫停' : '▶ 播放';
                showOsd(isPlaying);
            },
            onTimeUpdate: function (curMs, durMs) {
                $('osd-time-cur').textContent = Player.formatTime(curMs);
                $('osd-time-total').textContent = Player.formatTime(durMs);
                var pct = durMs > 0 ? Math.min(100, (curMs / durMs) * 100) : 0;
                $('osd-progress-fill').style.width = pct + '%';

                var sec = Math.floor(curMs / 1000);
                if (sec > 5 && Math.abs(sec - appState.lastSavedSec) >= 5) {
                    appState.lastSavedSec = sec;
                    Config.saveHistoryItem({
                        title: detail.title,
                        pic: detail.pic,
                        sourceId: detail.source_id,
                        sourceName: detail.source_name,
                        vodId: detail.vod_id,
                        episodeIndex: epIdx,
                        episodeName: ep.name,
                        positionSec: sec,
                        durationSec: Math.floor(durMs / 1000)
                    });
                }
            },
            onEnded: function () {
                if (appState.playerEpIndex + 1 < appState.detailEpisodes.length) {
                    showToast('自動播放下一集…');
                    startPlayback(appState.playerEpIndex + 1, 0);
                } else {
                    showToast('已播放完畢');
                    closePlayer();
                }
            },
            onError: function (msg) {
                $('player-spinner').style.display = 'none';
                $('player-error-msg').textContent = msg;
                $('player-error').style.display = 'block';
                showOsd(false);
                Nav.setFocus($('player-failover-btn'));
            }
        });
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
        clearTimeout(appState.osdTimer);
        Player.stop();
        $('player-view').style.display = 'none';
        $('player-error').style.display = 'none';
        if (appState.detailItem) {
            renderDetailUI(appState.detailItem, false);
        }
        if (appState.prevFocusBeforePlayer) {
            Nav.setFocus(appState.prevFocusBeforePlayer);
        } else {
            Nav.setFocus($('detail-play-btn'));
        }
    }

    /* ---------------- FEED LOADER ---------------- */
    function loadFeeds(forceNetwork) {
        var cachedSources = Config.getSourcesCache();
        var cachedHome = Config.getHomeCache();

        if (!forceNetwork && cachedSources && Array.isArray(cachedSources.sources) && cachedSources.sources.length) {
            appState.sourcesMeta = cachedSources;
            appState.sources = cachedSources.sources;
            updateFeedBadge();
        }
        if (!forceNetwork && cachedHome && cachedHome.sections) {
            appState.homeData = cachedHome;
            renderHome();
        }

        var sUrl = Config.getSourcesUrl() + '?t=' + Date.now();
        var hUrl = Config.getHomeUrl() + '?t=' + Date.now();

        return Promise.all([
            Api.fetchJson(sUrl, 10000).then(function (data) {
                if (data && Array.isArray(data.sources) && data.sources.length) {
                    appState.sourcesMeta = data;
                    appState.sources = data.sources;
                    Config.setSourcesCache(data);
                    updateFeedBadge();
                }
            }).catch(function () {}),
            Api.fetchJson(hUrl, 10000).then(function (data) {
                if (data && Array.isArray(data.sections)) {
                    appState.homeData = data;
                    Config.setHomeCache(data);
                    if (appState.activeView === 'home') renderHome();
                }
            }).catch(function () {})
        ]).then(function () {
            updateFeedBadge();
            if (appState.activeView === 'status') renderStatus();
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

        $('browse-load-more').addEventListener('click', function () {
            loadBrowsePage(appState.browsePage + 1, false);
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
            Nav.setFocus($('search-input'));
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

        // Player controls
        $('ctrl-toggle').addEventListener('click', function () { Player.togglePlayPause(); });
        $('ctrl-rew').addEventListener('click', function () { Player.jumpBy(-15); showOsd(true); });
        $('ctrl-fwd').addEventListener('click', function () { Player.jumpBy(15); showOsd(true); });
        $('ctrl-prev').addEventListener('click', function () {
            if (appState.playerEpIndex > 0) startPlayback(appState.playerEpIndex - 1, 0);
            else showToast('已經是第 1 集了');
        });
        $('ctrl-next').addEventListener('click', function () {
            if (appState.playerEpIndex + 1 < appState.detailEpisodes.length) startPlayback(appState.playerEpIndex + 1, 0);
            else showToast('已經是最後一集了');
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
            onUserActivity: function () {
                if ($('player-view').style.display !== 'none') {
                    showOsd(true);
                }
            },
            onArrowOverride: function (dir) {
                if ($('player-view').style.display !== 'none' && $('player-error').style.display === 'none') {
                    if (!appState.osdVisible && (dir === 'left' || dir === 'right')) {
                        Player.jumpBy(dir === 'right' ? 15 : -15);
                        showOsd(true);
                        return true;
                    }
                }
                return false;
            },
            onMedia: function (code) {
                if ($('player-view').style.display === 'none') return;
                if (code === 10252 || code === 415 || code === 19) Player.togglePlayPause();
                if (code === 413) closePlayer();
                if (code === 417) { Player.jumpBy(15); showOsd(true); }
                if (code === 412) { Player.jumpBy(-15); showOsd(true); }
            },
            onBack: function () {
                if ($('player-view').style.display !== 'none') {
                    closePlayer();
                    return;
                }
                if ($('detail-modal').style.display !== 'none') {
                    closeDetail();
                    return;
                }
                if (appState.activeView !== 'home') {
                    switchView('home');
                    Nav.setFocus($('hero-play-btn'));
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

    document.addEventListener('DOMContentLoaded', function () {
        bindUI();
        initNav();
        Nav.setFocus($('hero-play-btn'));
        loadFeeds(false).then(function () {
            if (!appState.homeData && appState.sources.length) {
                // Fallback direct load if home.json unreachable
                Api.fetchVodList(appState.sources[0], { pg: 1 }).then(function (res) {
                    appState.homeData = {
                        hero: res.items[0] || null,
                        sections: [{ id: 'latest', title: '最新更新', items: res.items }]
                    };
                    renderHome();
                });
            }
        });
    });
})(window);
