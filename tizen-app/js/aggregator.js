/* WebHomeTV v3 — Anti-Collision Single-Card VOD Aggregator Module */
(function (root, factory) {
    'use strict';
    var api = factory();
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.WHTVAggregator = api;
    }
})(typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    var CN_NUM_MAP = {
        '零': 0, '〇': 0,
        '一': 1, '壹': 1,
        '二': 2, '贰': 2, '貳': 2, '两': 2, '兩': 2,
        '三': 3, '叁': 3, '參': 3,
        '四': 4, '肆': 4,
        '五': 5, '伍': 5,
        '六': 6, '陆': 6, '陸': 6,
        '七': 7, '柒': 7,
        '八': 8, '捌': 8,
        '九': 9, '玖': 9,
        '十': 10, '拾': 10
    };

    function parseChineseOrArabicNumber(token) {
        if (!token) return null;
        var s = String(token).trim();
        if (/^\d+$/.test(s)) {
            var n = parseInt(s, 10);
            return (n >= 1 && n <= 99) ? n : null;
        }
        if (s === '十' || s === '拾') return 10;
        var total = 0;
        if (s.length === 1 && CN_NUM_MAP[s]) {
            return CN_NUM_MAP[s];
        }
        if (s.indexOf('十') !== -1 || s.indexOf('拾') !== -1) {
            var parts = s.split(/[十拾]/);
            var tens = parts[0] ? (CN_NUM_MAP[parts[0]] || 1) : 1;
            var ones = parts[1] ? (CN_NUM_MAP[parts[1]] || 0) : 0;
            total = tens * 10 + ones;
            return (total >= 1 && total <= 99) ? total : null;
        }
        for (var i = 0; i < s.length; i++) {
            var v = CN_NUM_MAP[s.charAt(i)];
            if (v === undefined) return null;
            total = total * 10 + v;
        }
        return (total >= 1 && total <= 99) ? total : null;
    }

    // Technical / audio / edition noise tags commonly appended by MacCMS resource stations
    var NOISE_ATOM = '(?:4K|2160P|1080P|720P|HD|BD|TC|TS|CAM|DVD|藍光|蓝光|高清|超清|高碼|高码|修復|修复|重製|重制|國語|国语|粵語|粤语|台語|台语|閩南語|闽南语|英語|英语|日語|日语|韓語|韩语|普通話|普通话|中字|中文字幕|雙語|双语|雙字|双字|國粵雙語|国粤双语|配音|原聲|原声|未刪減|未删减|完整|加長|加长|導演剪輯|导演剪辑|搶先|抢先|免費|免费|全集|完結|完结)(?:版)?';

    var BRACKET_NOISE_RE = new RegExp('[\\(\\[【（]\\s*(?:' + NOISE_ATOM + '|更新[^\\)\\]】）]*)(?:[\\s\\/·|\\-+,，]*' + NOISE_ATOM + ')*\\s*[\\)\\]】）]', 'gi');

    var TRAILING_NOISE_RE = new RegExp('(?:[\\s·•・\\-_/|]+)(?:' + NOISE_ATOM + ')(?:[\\s·•・\\-_/|]*' + NOISE_ATOM + ')*\\s*$', 'i');

    var MEDIA_SUFFIX_MOVIE_RE = /(?:[\s·•・\-_()（）\[\]【】]*)(?:電影版|电影版|劇場版|剧场版|大電影|大电影)\s*$/i;
    var MEDIA_SUFFIX_SERIES_RE = /(?:[\s·•・\-_()（）\[\]【】]*)(?:電視劇版|电视剧版|劇版|剧版|網劇版|网剧版)\s*$/i;

    var PUNCT_SPACE_RE = /[\s\u3000·•・:：,，.。!！?？'’"“”\-—_~～/／\\|｜()（）\[\]【】《》<>〈〉]+/g;

    /**
     * Extract explicit season number (default 1) and clean base title without merging different seasons!
     */
    function extractSeasonAndCleanBase(rawTitle, zhConv) {
        var title = String(rawTitle || '').trim();
        if (!title) {
            return { baseTitle: '', season: 1, titleMediaHint: '' };
        }

        var titleMediaHint = '';
        if (MEDIA_SUFFIX_MOVIE_RE.test(title)) {
            titleMediaHint = 'movie';
            title = title.replace(MEDIA_SUFFIX_MOVIE_RE, '').trim();
        } else if (MEDIA_SUFFIX_SERIES_RE.test(title)) {
            titleMediaHint = 'series';
            title = title.replace(MEDIA_SUFFIX_SERIES_RE, '').trim();
        }

        var season = 1;
        var foundSeason = false;

        // 1. Match explicit "第X季" (optionally wrapped in brackets)
        var cnSeasonMatch = title.match(/[\(\[【（]?\s*第\s*([一二三四五六七八九十百壹貳贰叁參肆伍陸陆柒捌玖拾两兩\d]{1,3})\s*季\s*[\)\]】）]?/);
        if (cnSeasonMatch) {
            var parsedCn = parseChineseOrArabicNumber(cnSeasonMatch[1]);
            if (parsedCn) {
                season = parsedCn;
                foundSeason = true;
                title = title.replace(cnSeasonMatch[0], ' ');
            }
        }

        // 2. Match "Season X"
        if (!foundSeason) {
            var enSeasonMatch = title.match(/[\(\[【（]?\s*\bSeason\s*(\d{1,2})\b\s*[\)\]】）]?/i);
            if (enSeasonMatch) {
                var parsedEn = parseInt(enSeasonMatch[1], 10);
                if (parsedEn >= 1 && parsedEn <= 99) {
                    season = parsedEn;
                    foundSeason = true;
                    title = title.replace(enSeasonMatch[0], ' ');
                }
            }
        }

        // 3. Match standalone "S01" / "S2" token (delimited, never matching inside words like PS5)
        if (!foundSeason) {
            var sTokenMatch = title.match(/(?:^|[\s._\-(\[【（])S0?(\d{1,2})(?:$|[\s._\-)\]】）])/i);
            if (sTokenMatch) {
                var parsedS = parseInt(sTokenMatch[1], 10);
                if (parsedS >= 1 && parsedS <= 99) {
                    season = parsedS;
                    foundSeason = true;
                    title = title.replace(new RegExp('([\\s._\\-(\\[【（]|^)S0?' + sTokenMatch[1] + '(?=$|[\\s._\\-)\\]】）])', 'i'), ' ');
                }
            }
        }

        // Strip bracketed & trailing technical/audio noise tags repeatedly
        var prev = '';
        var cleaned = title;
        var guard = 0;
        while (cleaned !== prev && guard < 6) {
            prev = cleaned;
            cleaned = cleaned.replace(BRACKET_NOISE_RE, ' ').trim();
            cleaned = cleaned.replace(TRAILING_NOISE_RE, '').trim();
            guard++;
        }

        var conv = (zhConv && typeof zhConv.canonicalTitleKey === 'function')
            ? zhConv.canonicalTitleKey(cleaned)
            : cleaned.toLowerCase();

        var compact = conv.replace(PUNCT_SPACE_RE, '');
        if (!compact) {
            var fallbackRaw = (zhConv && typeof zhConv.canonicalTitleKey === 'function')
                ? zhConv.canonicalTitleKey(rawTitle)
                : String(rawTitle).toLowerCase();
            compact = fallbackRaw.replace(PUNCT_SPACE_RE, '') || fallbackRaw.trim();
        }

        return {
            baseTitle: compact,
            season: season,
            hasExplicitSeason: foundSeason,
            titleMediaHint: titleMediaHint
        };
    }

    /**
     * Strictly distinguish 'movie' vs 'series' so same-name Movie & TV Drama NEVER merge!
     * Handles MacCMS taxonomy carefully: '剧情片' / '喜剧片' / '动作片' / '动画片' are MOVIES (*片),
     * whereas '国产剧' / '韩剧' / '欧美剧' / '日本动漫' / '大陆综艺' are SERIES!
     */
    function inferMediaKind(item, titleMeta) {
        if (titleMeta && titleMeta.titleMediaHint) {
            return titleMeta.titleMediaHint;
        }
        if (!item) return 'movie';
        if (titleMeta && titleMeta.hasExplicitSeason) {
            return 'series';
        }

        var tName = String(item.type_name || '').trim();
        var remarks = String(item.remarks || '').trim();
        var epsCount = Array.isArray(item.episodes) ? item.episodes.length : 0;

        // Explicit multi-episode signals in remarks or episodes array (>= 3 episodes)
        var hasSeriesRemark = /更新至|第\s*\d+\s*[集期話话]|全\s*\d+\s*[集期話话]|連載|连载/.test(remarks);
        if (epsCount >= 3 || hasSeriesRemark) {
            return 'series';
        }

        // Check MacCMS movie categories FIRST (note: '剧情片' & '喜剧片' contain '剧' + '片', and are MOVIES!)
        if (/电影|電影|動畫片|动画片|劇場版|剧场版|动作片|動作片|喜剧片|喜劇片|爱情片|愛情片|科幻片|恐怖片|惊悚片|驚悚片|剧情片|劇情片|战争片|戰爭片|犯罪片|悬疑片|懸疑片|奇幻片|灾难片|災難片|歌舞片|武侠片|武俠片|古装片|古裝片|邵氏/.test(tName)) {
            return 'movie';
        }

        // Documentary: single-part = movie, multi-part = series
        if (/纪录|紀錄|记录|記錄/.test(tName)) {
            return epsCount >= 2 ? 'series' : 'movie';
        }

        // Explicit series / anime / variety categories
        if (/剧|劇|连续|連續|动漫|動漫|番|综艺|綜藝|真人秀/.test(tName)) {
            return 'series';
        }

        // Fallback on episode count
        if (epsCount === 2) {
            var epNames = (item.episodes || []).map(function (e) { return e && e.name || ''; }).join(' ');
            if (/第\s*[12一二]\s*[集期話话]/.test(epNames)) return 'series';
        }
        return 'movie';
    }

    function buildAggregationKey(item, zhConv) {
        if (!item || !item.title) return '';
        var meta = extractSeasonAndCleanBase(item.title, zhConv);
        var kind = inferMediaKind(item, meta);
        return meta.baseTitle + '::s' + meta.season + '::' + kind;
    }

    function metadataRichness(item) {
        if (!item) return 0;
        var pts = 0;
        if (item.pic && item.pic.indexOf('doubanio.com') === -1) pts += 10;
        if (item.blurb && item.blurb.length > 8) pts += 4;
        if (item.score) pts += 2;
        if (item.year && item.year !== '0') pts += 2;
        if (Array.isArray(item.episodes) && item.episodes.length > 0) pts += 5;
        return pts;
    }

    function cloneShallow(obj) {
        var out = {};
        if (!obj) return out;
        var keys = Object.keys(obj);
        for (var i = 0; i < keys.length; i++) {
            out[keys[i]] = obj[keys[i]];
        }
        return out;
    }

    /**
     * Aggregate multi-source VOD items into single master cards (0 duplicate cards per (title, season, mediaKind)).
     */
    function aggregateVodItems(items, scoreFn, zhConv, queryKeyword) {
        if (!Array.isArray(items) || !items.length) return [];
        var getScore = typeof scoreFn === 'function' ? scoreFn : function () { return 0; };
        var queryBase = '';
        if (queryKeyword) {
            queryBase = extractSeasonAndCleanBase(queryKeyword, zhConv).baseTitle;
        }

        var groupsMap = {};
        var groupOrder = [];

        for (var i = 0; i < items.length; i++) {
            var it = items[i];
            if (!it || !it.title) continue;
            var meta = extractSeasonAndCleanBase(it.title, zhConv);
            var kind = inferMediaKind(it, meta);
            var key = meta.baseTitle + '::s' + meta.season + '::' + kind;
            if (!groupsMap[key]) {
                groupsMap[key] = {
                    key: key,
                    baseTitle: meta.baseTitle,
                    season: meta.season,
                    mediaKind: kind,
                    orderIdx: groupOrder.length,
                    seenSourceVod: {},
                    seenSources: {},
                    candidates: []
                };
                groupOrder.push(key);
            }
            var grp = groupsMap[key];
            var svKey = String(it.source_id || '') + ':' + String(it.vod_id || it.title);
            if (!grp.seenSourceVod[svKey]) {
                grp.seenSourceVod[svKey] = true;
                if (it.source_id) grp.seenSources[it.source_id] = true;
                grp.candidates.push(it);
            }
        }

        var cards = [];
        for (var g = 0; g < groupOrder.length; g++) {
            var grpObj = groupsMap[groupOrder[g]];
            var cands = grpObj.candidates.slice();
            cands.sort(function (a, b) {
                var diff = getScore(b.source_id || b) - getScore(a.source_id || a);
                if (diff !== 0) return diff;
                var epDiff = ((b.episodes && b.episodes.length) || 0) - ((a.episodes && a.episodes.length) || 0);
                if (epDiff !== 0) return epDiff;
                return metadataRichness(b) - metadataRichness(a);
            });

            // Deduplicate multiple vod_id entries from the exact same station (keep richest / most complete episodes per source_id)
            var dedupedBySource = [];
            var pickedSourceMap = {};
            for (var ds = 0; ds < cands.length; ds++) {
                var sKey = cands[ds].source_id || ('idx_' + ds);
                if (!pickedSourceMap[sKey]) {
                    pickedSourceMap[sKey] = true;
                    dedupedBySource.push(cands[ds]);
                }
            }
            cands = dedupedBySource;

            var master = cloneShallow(cands[0]);
            // Enrich missing poster / blurb / score / year from healthy siblings
            for (var c = 1; c < cands.length; c++) {
                var sib = cands[c];
                if ((!master.pic || master.pic.indexOf('doubanio.com') !== -1) && sib.pic && sib.pic.indexOf('doubanio.com') === -1) {
                    master.pic = sib.pic;
                }
                if (!master.blurb && sib.blurb) master.blurb = sib.blurb;
                if (!master.score && sib.score) master.score = sib.score;
                if ((!master.year || master.year === '0') && sib.year && sib.year !== '0') master.year = sib.year;
                if (!master.area && sib.area) master.area = sib.area;
                if (!master.actor && sib.actor) master.actor = sib.actor;
                if (!master.director && sib.director) master.director = sib.director;
            }

            master.agg_key = grpObj.key;
            master.agg_base = grpObj.baseTitle;
            master.agg_order = grpObj.orderIdx;
            master.agg_season = grpObj.season;
            master.agg_kind = grpObj.mediaKind;
            master.groupedSources = cands;
            master.source_count = Object.keys(grpObj.seenSources).length || cands.length;
            master.best_score = getScore(master.source_id || master);
            cards.push(master);
        }

        if (queryBase) {
            cards.sort(function (a, b) {
                var aTier = a.agg_base === queryBase ? 0 : (a.agg_base.indexOf(queryBase) === 0 ? 1 : 2);
                var bTier = b.agg_base === queryBase ? 0 : (b.agg_base.indexOf(queryBase) === 0 ? 1 : 2);
                if (aTier !== bTier) return aTier - bTier;
                if (b.source_count !== a.source_count) return b.source_count - a.source_count;
                if (b.best_score !== a.best_score) return b.best_score - a.best_score;
                return a.agg_order - b.agg_order;
            });
        }

        return cards;
    }

    return {
        parseChineseOrArabicNumber: parseChineseOrArabicNumber,
        extractSeasonAndCleanBase: extractSeasonAndCleanBase,
        inferMediaKind: inferMediaKind,
        buildAggregationKey: buildAggregationKey,
        aggregateVodItems: aggregateVodItems
    };
});
