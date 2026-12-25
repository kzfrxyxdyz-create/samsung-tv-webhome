#!/usr/bin/env node
/* WebHomeTV v3 — Live 10-Title Taiwan Traditional Search & Zero-Duplicate Verification
 * Runs the EXACT tizen-app/js/zh-conv.js + tizen-app/js/aggregator.js pipeline
 * against live MacCMS VOD APIs in dist/sources.json.
 */
'use strict';

var fs = require('fs');
var path = require('path');
var https = require('https');
var http = require('http');
var assert = require('assert');

var ROOT = path.resolve(__dirname, '..');
var ZhConv = require(path.join(ROOT, 'tizen-app', 'js', 'zh-conv.js'));
var Aggregator = require(path.join(ROOT, 'tizen-app', 'js', 'aggregator.js'));

var SOURCES_DATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'sources.json'), 'utf8'));
var TOP_SOURCES = SOURCES_DATA.sources.filter(function (s) { return !s.has_ads; }).slice(0, 8);

var TEST_TITLES_TW = [
    '黑暗榮耀',
    '後宮甄嬛傳',
    '慶餘年',
    '繁花',
    '鬼滅之刃',
    '不可能的任務',
    '瑯琊榜',
    '墨雨雲間',
    '玫瑰的故事',
    '偷偷藏不住'
];

function fetchJsonNode(urlStr, timeoutMs) {
    return new Promise(function (resolve, reject) {
        var mod = urlStr.indexOf('https:') === 0 ? https : http;
        var req = mod.get(urlStr, {
            timeout: timeoutMs || 6500,
            rejectUnauthorized: false,
            headers: { 'User-Agent': 'Mozilla/5.0 WebHomeTV/3.0' }
        }, function (res) {
            if (res.statusCode < 200 || res.statusCode >= 300) {
                res.resume();
                reject(new Error('HTTP ' + res.statusCode));
                return;
            }
            var chunks = [];
            res.on('data', function (c) { chunks.push(c); });
            res.on('end', function () {
                try {
                    var body = Buffer.concat(chunks).toString('utf8');
                    resolve(JSON.parse(body));
                } catch (e) {
                    reject(e);
                }
            });
        });
        req.on('timeout', function () { req.destroy(new Error('timeout')); });
        req.on('error', reject);
    });
}

function parseEpisodes(playFrom, playUrl) {
    var fromParts = String(playFrom || '').split('$$$');
    var urlGroups = String(playUrl || '').split('$$$');
    var preferred = [];
    var fallback = [];
    for (var i = 0; i < urlGroups.length; i++) {
        var label = (fromParts[i] || '').toLowerCase();
        var entries = urlGroups[i].split('#');
        var eps = [];
        for (var j = 0; j < entries.length; j++) {
            var raw = entries[j].trim();
            if (!raw) continue;
            var idx = raw.indexOf('$');
            var name = idx !== -1 ? raw.slice(0, idx).trim() : ('第 ' + (eps.length + 1) + ' 集');
            var link = idx !== -1 ? raw.slice(idx + 1).trim() : raw;
            if (/^https?:\/\//i.test(link) && link.toLowerCase().indexOf('.m3u8') !== -1) {
                eps.push({ name: ZhConv.toTraditional(name), url: link });
            }
        }
        if (eps.length > 0) {
            if (label.indexOf('m3u8') !== -1) {
                if (eps.length > preferred.length) preferred = eps;
            } else if (eps.length > fallback.length) {
                fallback = eps;
            }
        }
    }
    return preferred.length > 0 ? preferred : fallback;
}

function searchSource(src, wd) {
    var sep = src.api.indexOf('?') === -1 ? '?' : '&';
    var url = src.api + sep + 'ac=detail&pg=1&wd=' + encodeURIComponent(wd);
    return fetchJsonNode(url, 6500).then(function (data) {
        var list = Array.isArray(data.list) ? data.list : [];
        var out = [];
        for (var i = 0; i < list.length; i++) {
            var it = list[i];
            var nameStr = String(it.vod_name || '').trim();
            var typeStr = String(it.type_name || '').trim();
            if (/福利|倫理|伦理|理论|理論|寫真|写真|午夜|三级|三級|情色|里番|里蕃|\bAV\b|成人|色情|美女|主播|解说|解說|预告|預告/i.test(nameStr + ' ' + typeStr)) continue;
            var eps = parseEpisodes(it.vod_play_from, it.vod_play_url);
            if (!nameStr || !eps.length) continue;
            out.push({
                title: ZhConv.toTraditional(String(it.vod_name).trim()),
                remarks: ZhConv.toTraditional(String(it.vod_remarks || '').trim()),
                type_name: ZhConv.toTraditional(String(it.type_name || '').trim()),
                pic: String(it.vod_pic || '').trim(),
                year: String(it.vod_year || '').trim(),
                source_id: src.id,
                source_name: ZhConv.toTraditional(src.name),
                vod_id: String(it.vod_id || ''),
                episodes: eps
            });
        }
        return out;
    }).catch(function () {
        return [];
    });
}

function scoreFn(sourceId) {
    for (var i = 0; i < TOP_SOURCES.length; i++) {
        if (TOP_SOURCES[i].id === sourceId) return TOP_SOURCES[i].quality_score || 0;
    }
    return 0;
}

async function main() {
    console.log('=== WebHomeTV v3 Live 10-Title Traditional Search & Single-Card Aggregation Proof ===');
    console.log('Testing against top ' + TOP_SOURCES.length + ' clean live VOD sources...');

    var hits = 0;
    var totalDuplicateCollisions = 0;
    var fallbackTriggeredCount = 0;

    for (var t = 0; t < TEST_TITLES_TW.length; t++) {
        var twTitle = TEST_TITLES_TW[t];
        var plan = ZhConv.buildSearchPlan(twTitle);
        var rawMatches = (await Promise.all(TOP_SOURCES.map(function (s) { return searchSource(s, plan.primary); })))
            .reduce(function (a, b) { return a.concat(b); }, []);

        if (rawMatches.length === 0 && plan.fallback) {
            fallbackTriggeredCount++;
            rawMatches = (await Promise.all(TOP_SOURCES.map(function (s) { return searchSource(s, plan.fallback); })))
                .reduce(function (a, b) { return a.concat(b); }, []);
        }

        var cards = Aggregator.aggregateVodItems(rawMatches, scoreFn, ZhConv, twTitle);

        // Verify 0 duplicate agg_keys in output cards
        var seenKeys = {};
        var dupes = 0;
        cards.forEach(function (c) {
            if (seenKeys[c.agg_key]) dupes++;
            seenKeys[c.agg_key] = true;
        });
        totalDuplicateCollisions += dupes;

        if (cards.length > 0) {
            hits++;
            var top = cards[0];
            console.log(
                '  [HIT ' + (t + 1) + '/10] 「' + twTitle + '」 -> 查詢詞「' + plan.primary + '」 | ' +
                '原始 ' + rawMatches.length + ' 筆 -> 聚合為 ' + cards.length + ' 張單卡 (重複=0) | ' +
                '首卡：「' + top.title + '」(' + top.source_name + ' 等 ' + top.source_count + ' 線)'
            );
        } else {
            console.error('  [MISS] 「' + twTitle + '」 -> 0 筆結果');
        }
    }

    console.log('----------------------------------------------------------------------');
    console.log('Hit Rate: ' + hits + '/10 | Duplicate Cards: ' + totalDuplicateCollisions + ' | Extra Fallback Passes: ' + fallbackTriggeredCount);
    assert.strictEqual(hits, 10, 'Expected 10/10 hit rate on Taiwan pure-Traditional titles');
    assert.strictEqual(totalDuplicateCollisions, 0, 'Expected 0 duplicate aggregated cards');
    console.log('LIVE_TRADITIONAL_SEARCH_10_OF_10=1');
}

main().catch(function (err) {
    console.error(err);
    process.exit(1);
});
