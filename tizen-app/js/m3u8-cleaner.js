/* WebHomeTV v3 — M3U8 Ad-Splice Cleaner with Absolute URL Rewriter & 85% Duration Safety Valve */
(function (root, factory) {
    'use strict';
    var api = factory();
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.WHTVM3u8Cleaner = api;
    }
})(typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    var MIN_AD_BLOCK_SEC = 2.5;
    var MAX_AD_BLOCK_SEC = 32.0;
    var SAFETY_MIN_DURATION_RATIO = 0.85;

    function normalizePathDots(path) {
        var parts = String(path || '/').split('/');
        var stack = [];
        for (var i = 0; i < parts.length; i++) {
            var seg = parts[i];
            if (seg === '.' || (seg === '' && i > 0 && i < parts.length - 1)) {
                continue;
            }
            if (seg === '..') {
                if (stack.length > 1) stack.pop();
                continue;
            }
            stack.push(seg);
        }
        var joined = stack.join('/');
        return joined.charAt(0) === '/' ? joined : ('/' + joined);
    }

    function parseBaseUrl(baseUrl) {
        var m = String(baseUrl || '').trim().match(/^(https?:)\/\/([^\/?#]+)(\/[^?#]*)?/i);
        if (!m) return null;
        var scheme = m[1].toLowerCase();
        var host = m[2];
        var fullPath = m[3] || '/';
        var slashIdx = fullPath.lastIndexOf('/');
        var dir = slashIdx >= 0 ? fullPath.slice(0, slashIdx + 1) : '/';
        return {
            scheme: scheme,
            origin: scheme + '//' + host,
            host: host.toLowerCase(),
            dir: dir
        };
    }

    /**
     * Resolve relative segment or key URI against baseUrl into a full http(s):// URL.
     */
    function resolveUrl(relOrAbs, baseUrl) {
        var raw = String(relOrAbs || '').trim();
        if (!raw) return raw;
        if (/^https?:\/\//i.test(raw) || /^data:/i.test(raw)) {
            return raw;
        }
        var base = parseBaseUrl(baseUrl);
        if (!base) return raw;

        if (raw.indexOf('//') === 0) {
            return base.scheme + raw;
        }
        var qIdx = raw.search(/[?#]/);
        var pathPart = qIdx === -1 ? raw : raw.slice(0, qIdx);
        var suffix = qIdx === -1 ? '' : raw.slice(qIdx);

        if (pathPart.charAt(0) === '/') {
            return base.origin + normalizePathDots(pathPart) + suffix;
        }
        return base.origin + normalizePathDots(base.dir + pathPart) + suffix;
    }

    function rewriteTagUriAttributes(tagLine, baseUrl) {
        if (!baseUrl || tagLine.indexOf('URI=') === -1) return tagLine;
        return tagLine.replace(/URI="([^"]+)"/g, function (_, uriVal) {
            return 'URI="' + resolveUrl(uriVal, baseUrl) + '"';
        });
    }

    function classifyFilenamePattern(fileBase) {
        if (!fileBase) return 'empty';
        if (/^\d+$/.test(fileBase)) {
            return 'digits:' + fileBase.length;
        }
        var pMatch = fileBase.match(/^([a-zA-Z_-]+?)\d+$/);
        if (pMatch && pMatch[1].length >= 2) {
            return 'prefixDigits:' + pMatch[1].toLowerCase();
        }
        if (/^[0-9a-fA-F]{8,}$/.test(fileBase)) {
            return 'hex:' + fileBase.length;
        }
        if (/^[0-9a-zA-Z]{6,}$/.test(fileBase)) {
            return 'alnum:' + fileBase.length;
        }
        return 'other:' + fileBase.length;
    }

    function extractSegmentSignature(absUrl) {
        var clean = String(absUrl || '').split(/[?#]/)[0];
        var m = clean.match(/^https?:\/\/([^\/]+)(\/.*)?$/i);
        var host = m ? m[1].toLowerCase() : '';
        var path = (m && m[2]) ? m[2] : clean;
        var slashIdx = path.lastIndexOf('/');
        var dir = slashIdx >= 0 ? path.slice(0, slashIdx + 1) : '/';
        var fileName = slashIdx >= 0 ? path.slice(slashIdx + 1) : path;
        var dotIdx = fileName.lastIndexOf('.');
        var fileBase = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;

        var hasAdToken = /\/(?:ad|ads|adv|adjump|advideo|guanggao)\//i.test(path) ||
            /^(?:ad|ads|adv)[_-]?\d+$/i.test(fileBase);

        return {
            host: host,
            dir: dir,
            originDir: host + '|' + dir,
            filePattern: classifyFilenamePattern(fileBase),
            hasAdToken: hasAdToken
        };
    }

    function pickDominantKey(weightMap) {
        var bestKey = '';
        var bestVal = -1;
        var keys = Object.keys(weightMap);
        for (var i = 0; i < keys.length; i++) {
            var k = keys[i];
            if (weightMap[k] > bestVal) {
                bestVal = weightMap[k];
                bestKey = k;
            }
        }
        return bestKey;
    }

    function parseExtinfDuration(line) {
        var m = line.match(/^#EXTINF:\s*([\d.]+)/i);
        if (!m) return 0;
        var v = parseFloat(m[1]);
        return (isFinite(v) && v >= 0) ? v : 0;
    }

    /**
     * Clean injected ad discontinuity blocks from an HLS M3U8 manifest, rewrite all relative URLs
     * (.ts / .m4s / #EXT-X-KEY / #EXT-X-MAP / master variant .m3u8) to absolute URLs,
     * and enforce the 85% total-duration safety valve.
     */
    function cleanM3u8Manifest(rawM3u8Text, baseUrl) {
        var raw = String(rawM3u8Text || '');
        if (!raw || raw.toUpperCase().indexOf('#EXTM3U') === -1) {
            return {
                ok: false,
                isMaster: false,
                cleanedText: raw,
                originalTotalSec: 0,
                cleanedTotalSec: 0,
                removedBlocks: 0,
                removedSegments: 0,
                removedSec: 0,
                usedFallback: true
            };
        }

        var rawLines = raw.split(/\r?\n/);

        // 1. Master Playlist (#EXT-X-STREAM-INF): rewrite variant URLs & URI="..." attributes to absolute URLs
        if (/#EXT-X-STREAM-INF/i.test(raw)) {
            var masterOut = [];
            for (var mIdx = 0; mIdx < rawLines.length; mIdx++) {
                var mLine = rawLines[mIdx].trim();
                if (!mLine) continue;
                if (mLine.charAt(0) === '#') {
                    masterOut.push(rewriteTagUriAttributes(mLine, baseUrl));
                } else {
                    masterOut.push(resolveUrl(mLine, baseUrl));
                }
            }
            return {
                ok: true,
                isMaster: true,
                cleanedText: masterOut.join('\n') + '\n',
                originalTotalSec: 0,
                cleanedTotalSec: 0,
                removedBlocks: 0,
                removedSegments: 0,
                removedSec: 0,
                usedFallback: false
            };
        }

        // 2. Media Playlist: build absolute-rewritten baseline AND segment blocks split by #EXT-X-DISCONTINUITY
        var headerLines = [];
        var trailerLines = [];
        var absoluteBaselineLines = [];
        var blocks = [];
        var currentBlock = null;
        var inBody = false;
        var activeKeySig = 'NONE';
        var pendingExtinfSec = 0;
        var pendingSegmentMetaLines = [];

        function ensureBlock() {
            if (!currentBlock) {
                currentBlock = {
                    lines: [],
                    segments: [],
                    durationSec: 0,
                    keySig: activeKeySig
                };
                blocks.push(currentBlock);
            }
            return currentBlock;
        }

        for (var i = 0; i < rawLines.length; i++) {
            var line = rawLines[i].trim();
            if (!line) continue;

            var upper = line.toUpperCase();
            var rewrittenLine = line.charAt(0) === '#'
                ? rewriteTagUriAttributes(line, baseUrl)
                : resolveUrl(line, baseUrl);
            absoluteBaselineLines.push(rewrittenLine);

            if (upper === '#EXT-X-ENDLIST') {
                trailerLines.push(rewrittenLine);
                continue;
            }

            if (upper.indexOf('#EXT-X-DISCONTINUITY') === 0 && upper.indexOf('#EXT-X-DISCONTINUITY-SEQUENCE') !== 0) {
                inBody = true;
                pendingSegmentMetaLines = [];
                pendingExtinfSec = 0;
                currentBlock = {
                    lines: [],
                    segments: [],
                    durationSec: 0,
                    keySig: activeKeySig
                };
                blocks.push(currentBlock);
                continue;
            }

            if (!inBody) {
                if (upper.indexOf('#EXT-X-KEY') === 0 ||
                    upper.indexOf('#EXT-X-MAP') === 0 ||
                    upper.indexOf('#EXTINF:') === 0 ||
                    upper.indexOf('#EXT-X-BYTERANGE') === 0 ||
                    upper.indexOf('#EXT-X-PROGRAM-DATE-TIME') === 0 ||
                    line.charAt(0) !== '#') {
                    inBody = true;
                } else {
                    headerLines.push(rewrittenLine);
                    continue;
                }
            }

            var blk = ensureBlock();
            if (upper.indexOf('#EXT-X-KEY:') === 0) {
                var methodMatch = rewrittenLine.match(/METHOD=([^,\s]+)/i);
                var uriMatch = rewrittenLine.match(/URI="([^"]+)"/i);
                activeKeySig = (methodMatch ? methodMatch[1].toUpperCase() : 'UNKNOWN') + '|' + (uriMatch ? uriMatch[1] : '');
                blk.keySig = activeKeySig;
                blk.lines.push(rewrittenLine);
                continue;
            }

            if (upper.indexOf('#EXTINF:') === 0) {
                pendingExtinfSec = parseExtinfDuration(rewrittenLine);
                pendingSegmentMetaLines.push(rewrittenLine);
                blk.lines.push(rewrittenLine);
                continue;
            }

            if (line.charAt(0) === '#') {
                blk.lines.push(rewrittenLine);
                continue;
            }

            // Actual media segment URL line
            var sig = extractSegmentSignature(rewrittenLine);
            var segDur = pendingExtinfSec > 0 ? pendingExtinfSec : 0;
            blk.lines.push(rewrittenLine);
            blk.segments.push({
                url: rewrittenLine,
                durationSec: segDur,
                sig: sig,
                keySig: activeKeySig
            });
            blk.durationSec += segDur;
            pendingExtinfSec = 0;
            pendingSegmentMetaLines = [];
        }

        // Drop empty discontinuity blocks (e.g. consecutive #EXT-X-DISCONTINUITY)
        var nonEmptyBlocks = [];
        for (var b = 0; b < blocks.length; b++) {
            if (blocks[b].segments.length > 0) {
                nonEmptyBlocks.push(blocks[b]);
            }
        }

        var absoluteOriginalText = absoluteBaselineLines.join('\n') + '\n';
        var originalTotalSec = 0;
        var originDirWeights = {};
        var patternWeights = {};
        var keyWeights = {};

        for (var nb = 0; nb < nonEmptyBlocks.length; nb++) {
            var block = nonEmptyBlocks[nb];
            originalTotalSec += block.durationSec;
            for (var s = 0; s < block.segments.length; s++) {
                var seg = block.segments[s];
                var w = seg.durationSec > 0 ? seg.durationSec : 1;
                originDirWeights[seg.sig.originDir] = (originDirWeights[seg.sig.originDir] || 0) + w;
                patternWeights[seg.sig.filePattern] = (patternWeights[seg.sig.filePattern] || 0) + w;
                keyWeights[seg.keySig] = (keyWeights[seg.keySig] || 0) + w;
            }
        }

        if (nonEmptyBlocks.length <= 1 || originalTotalSec <= 0) {
            return {
                ok: true,
                isMaster: false,
                cleanedText: absoluteOriginalText,
                originalTotalSec: Math.round(originalTotalSec * 100) / 100,
                cleanedTotalSec: Math.round(originalTotalSec * 100) / 100,
                removedBlocks: 0,
                removedSegments: 0,
                removedSec: 0,
                usedFallback: false
            };
        }

        var dominantOriginDir = pickDominantKey(originDirWeights);
        var dominantPattern = pickDominantKey(patternWeights);
        var dominantKeySig = pickDominantKey(keyWeights);

        var keptBlocks = [];
        var removedBlocks = 0;
        var removedSegments = 0;
        var removedSec = 0;

        for (var kb = 0; kb < nonEmptyBlocks.length; kb++) {
            var cand = nonEmptyBlocks[kb];
            var isShortWindow = cand.durationSec >= MIN_AD_BLOCK_SEC && cand.durationSec <= MAX_AD_BLOCK_SEC;

            var originMismatchCount = 0;
            var patternMismatchCount = 0;
            var adTokenCount = 0;
            var keyMismatchCount = 0;

            for (var cs = 0; cs < cand.segments.length; cs++) {
                var cSeg = cand.segments[cs];
                if (cSeg.sig.originDir !== dominantOriginDir) originMismatchCount++;
                if (cSeg.sig.filePattern !== dominantPattern) patternMismatchCount++;
                if (cSeg.sig.hasAdToken) adTokenCount++;
                if (dominantKeySig.indexOf('AES-128|') === 0 && cSeg.keySig !== dominantKeySig) {
                    keyMismatchCount++;
                }
            }

            var hasStructuralJump = (originMismatchCount === cand.segments.length) ||
                (patternMismatchCount === cand.segments.length) ||
                (adTokenCount > 0) ||
                (keyMismatchCount === cand.segments.length);

            if (isShortWindow && hasStructuralJump) {
                removedBlocks++;
                removedSegments += cand.segments.length;
                removedSec += cand.durationSec;
            } else {
                keptBlocks.push({
                    block: cand,
                    originalIndex: kb
                });
            }
        }

        var cleanedTotalSec = originalTotalSec - removedSec;

        // Mandatory Amendment 3 Safety Valve: revert immediately if < 85% of original duration!
        if (keptBlocks.length === 0 || (cleanedTotalSec / originalTotalSec) < SAFETY_MIN_DURATION_RATIO) {
            return {
                ok: true,
                isMaster: false,
                cleanedText: absoluteOriginalText,
                originalTotalSec: Math.round(originalTotalSec * 100) / 100,
                cleanedTotalSec: Math.round(originalTotalSec * 100) / 100,
                removedBlocks: 0,
                removedSegments: 0,
                removedSec: 0,
                usedFallback: true
            };
        }

        if (removedBlocks === 0) {
            return {
                ok: true,
                isMaster: false,
                cleanedText: absoluteOriginalText,
                originalTotalSec: Math.round(originalTotalSec * 100) / 100,
                cleanedTotalSec: Math.round(originalTotalSec * 100) / 100,
                removedBlocks: 0,
                removedSegments: 0,
                removedSec: 0,
                usedFallback: false
            };
        }

        // Reassemble cleaned manifest (keep single #EXT-X-DISCONTINUITY between remaining blocks)
        var outLines = headerLines.slice();
        var lastEmittedKeyLine = '';
        // Track last active #EXT-X-KEY before each block in case a kept block relied on an earlier block's key
        var blockIncomingKeyLine = [];
        var runningKeyLine = '';
        for (var pk = 0; pk < nonEmptyBlocks.length; pk++) {
            blockIncomingKeyLine.push(runningKeyLine);
            var bLines = nonEmptyBlocks[pk].lines;
            for (var bl = 0; bl < bLines.length; bl++) {
                if (bLines[bl].toUpperCase().indexOf('#EXT-X-KEY:') === 0) {
                    runningKeyLine = bLines[bl];
                }
            }
        }

        for (var ob = 0; ob < keptBlocks.length; ob++) {
            if (ob > 0) {
                outLines.push('#EXT-X-DISCONTINUITY');
            }
            var entry = keptBlocks[ob];
            var kLines = entry.block.lines;
            var firstHasOwnKey = false;
            for (var fl = 0; fl < kLines.length; fl++) {
                var uFl = kLines[fl].toUpperCase();
                if (uFl.indexOf('#EXT-X-KEY:') === 0) {
                    firstHasOwnKey = true;
                    break;
                }
                if (kLines[fl].charAt(0) !== '#') break;
            }
            var neededIncomingKey = blockIncomingKeyLine[entry.originalIndex];
            if (!firstHasOwnKey && neededIncomingKey && neededIncomingKey !== lastEmittedKeyLine) {
                outLines.push(neededIncomingKey);
                lastEmittedKeyLine = neededIncomingKey;
            }
            for (var kl = 0; kl < kLines.length; kl++) {
                if (kLines[kl].toUpperCase().indexOf('#EXT-X-KEY:') === 0) {
                    lastEmittedKeyLine = kLines[kl];
                }
                outLines.push(kLines[kl]);
            }
        }

        if (trailerLines.length > 0) {
            for (var tl = 0; tl < trailerLines.length; tl++) {
                outLines.push(trailerLines[tl]);
            }
        } else {
            outLines.push('#EXT-X-ENDLIST');
        }

        return {
            ok: true,
            isMaster: false,
            cleanedText: outLines.join('\n') + '\n',
            originalTotalSec: Math.round(originalTotalSec * 100) / 100,
            cleanedTotalSec: Math.round(cleanedTotalSec * 100) / 100,
            removedBlocks: removedBlocks,
            removedSegments: removedSegments,
            removedSec: Math.round(removedSec * 100) / 100,
            usedFallback: false
        };
    }

    var TEMP_FILE_NAME = 'whtv_clean.m3u8';
    // Amendment 3 Honest Floor (verified in 2 hardware trials on UA65DU7700XXZW Tizen 9.0):
    // Tizen 9.0 mm-player daemon stalls on wgt-private-tmp local .m3u8 (prepareAsync_timeout_8s /
    // InvalidAccessError: PLAYER_ERROR_CONNECTION_FAILED). Local file injection is disabled by default so
    // hardware AVPlay always opens remote streams directly at 0ms extra latency while cloud ad_splices ranking puts 0-ad lines #1-#7.
    var localState = {
        disabled: true,
        preferredFormat: 'uri',
        lastError: 'Tizen 9.0 AVPlay sandbox: wgt-private-tmp local .m3u8 -> prepareAsync_timeout_8s / InvalidAccessError: PLAYER_ERROR_CONNECTION_FAILED (Honest Floor active)'
    };

    function hasTizenFs() {
        return typeof window !== 'undefined' &&
            window.tizen &&
            window.tizen.filesystem &&
            typeof window.tizen.filesystem.resolve === 'function';
    }

    function writeTextToPrivateTmp(fileName, content, format) {
        return new Promise(function (resolve, reject) {
            if (!hasTizenFs()) {
                reject(new Error('tizen.filesystem unavailable'));
                return;
            }
            try {
                window.tizen.filesystem.resolve('wgt-private-tmp', function (dir) {
                    try {
                        try {
                            var oldFile = dir.resolve(fileName);
                            if (oldFile) {
                                dir.deleteFile(oldFile.fullPath, function () {
                                    createAndWrite(dir);
                                }, function () {
                                    createAndWrite(dir);
                                });
                                return;
                            }
                        } catch (eNotExist) {}
                        createAndWrite(dir);
                    } catch (errInner) {
                        reject(errInner);
                    }
                }, function (errResolve) {
                    reject(errResolve || new Error('resolve wgt-private-tmp failed'));
                }, 'rw');
            } catch (errOuter) {
                reject(errOuter);
            }

            function createAndWrite(dir) {
                try {
                    var f = dir.createFile(fileName);
                    if (!f) {
                        reject(new Error('createFile returned null'));
                        return;
                    }
                    f.openStream('w', function (stream) {
                        try {
                            stream.write(content);
                            stream.close();
                            var uri = typeof f.toURI === 'function' ? f.toURI() : f.fullPath;
                            var posix = String(uri || '').replace(/^file:\/\//i, '');
                            resolve({
                                uri: uri,
                                posix: posix,
                                chosen: format === 'posix' ? posix : uri
                            });
                        } catch (wErr) {
                            try { stream.close(); } catch (e2) {}
                            reject(wErr);
                        }
                    }, function (sErr) {
                        reject(sErr || new Error('openStream failed'));
                    }, 'UTF-8');
                } catch (cErr) {
                    reject(cErr);
                }
            }
        });
    }

    function cleanupTempM3u8(customName) {
        if (!hasTizenFs()) return;
        var target = customName || TEMP_FILE_NAME;
        try {
            window.tizen.filesystem.resolve('wgt-private-tmp', function (dir) {
                try {
                    var f = dir.resolve(target);
                    if (f) {
                        dir.deleteFile(f.fullPath, function () {}, function () {});
                    }
                } catch (e) {}
            }, function () {}, 'rw');
        } catch (e) {}
    }

    function pickBestVariantFromMaster(masterText, masterUrl) {
        var lines = String(masterText || '').split(/\r?\n/);
        var bestUrl = '';
        var bestBw = -1;
        for (var i = 0; i < lines.length; i++) {
            var ln = lines[i].trim();
            if (!ln) continue;
            if (ln.toUpperCase().indexOf('#EXT-X-STREAM-INF') === 0) {
                var bwMatch = ln.match(/BANDWIDTH=(\d+)/i);
                var bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
                for (var j = i + 1; j < lines.length; j++) {
                    var nextLn = lines[j].trim();
                    if (!nextLn) continue;
                    if (nextLn.charAt(0) !== '#') {
                        if (bw >= bestBw) {
                            bestBw = bw;
                            bestUrl = resolveUrl(nextLn, masterUrl);
                        }
                    }
                    break;
                }
            }
        }
        return bestUrl;
    }

    /**
     * Fetch remote M3U8, clean injected ad discontinuity blocks if present, write to wgt-private-tmp,
     * and fall back seamlessly to original remote URL on any error or when 0 ads exist.
     */
    function preparePlayableStream(rawUrl, fetchRawTextFn, opts) {
        opts = opts || {};
        var passthrough = {
            playUrl: rawUrl,
            usedLocalFile: false,
            removedBlocks: 0,
            removedSegments: 0,
            removedSec: 0,
            originalUrl: rawUrl
        };
        if (!rawUrl || localState.disabled || !hasTizenFs() || typeof fetchRawTextFn !== 'function') {
            return Promise.resolve(passthrough);
        }
        // Fast-path: verified 0-ad sources skip manifest pre-fetch for 0ms instant startup!
        if (opts.skipIfSourceClean && opts.source && opts.source.ad_clean) {
            return Promise.resolve(passthrough);
        }

        var mediaUrl = rawUrl;
        return fetchRawTextFn(rawUrl, 3500).then(function (firstText) {
            if (/#EXT-X-STREAM-INF/i.test(firstText)) {
                var variantUrl = pickBestVariantFromMaster(firstText, rawUrl);
                if (!variantUrl) return null;
                mediaUrl = variantUrl;
                return fetchRawTextFn(variantUrl, 3500);
            }
            return firstText;
        }).then(function (mediaText) {
            if (!mediaText) return passthrough;
            var res = cleanM3u8Manifest(mediaText, mediaUrl);
            if (!res.ok || res.usedFallback || (res.removedSegments === 0 && !opts.forceWrite)) {
                return passthrough;
            }
            var fmt = opts.format || localState.preferredFormat;
            return writeTextToPrivateTmp(opts.fileName || TEMP_FILE_NAME, res.cleanedText, fmt).then(function (paths) {
                return {
                    playUrl: paths.chosen,
                    uriPath: paths.uri,
                    posixPath: paths.posix,
                    usedLocalFile: true,
                    removedBlocks: res.removedBlocks,
                    removedSegments: res.removedSegments,
                    removedSec: res.removedSec,
                    originalUrl: rawUrl
                };
            });
        }).catch(function () {
            return passthrough;
        });
    }

    function disableLocalMode(reason) {
        localState.disabled = true;
        localState.lastError = String(reason || 'AVPlay sandbox rejected local m3u8');
        cleanupTempM3u8();
    }

    function setPreferredLocalFormat(fmt) {
        if (fmt === 'uri' || fmt === 'posix') {
            localState.preferredFormat = fmt;
        }
    }

    function getLocalModeStatus() {
        return {
            disabled: localState.disabled,
            preferredFormat: localState.preferredFormat,
            lastError: localState.lastError,
            hasTizenFs: hasTizenFs()
        };
    }

    return {
        resolveUrl: resolveUrl,
        extractSegmentSignature: extractSegmentSignature,
        cleanM3u8Manifest: cleanM3u8Manifest,
        writeTextToPrivateTmp: writeTextToPrivateTmp,
        cleanupTempM3u8: cleanupTempM3u8,
        preparePlayableStream: preparePlayableStream,
        disableLocalMode: disableLocalMode,
        setPreferredLocalFormat: setPreferredLocalFormat,
        getLocalModeStatus: getLocalModeStatus,
        SAFETY_MIN_DURATION_RATIO: SAFETY_MIN_DURATION_RATIO
    };
});
