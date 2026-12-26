/* WebHomeTV v4.1 — Zero-Regex-Hotpath In-Memory M3U8 Ad-Splice Cleaner, Hls.js pLoader & 85% Duration Safety Valve */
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

    // Precompiled regexes (used only on rare tag/ad-token matches, never in the common segment loop)
    var AD_PATH_RE = /\/(?:ad|ads|adv|adjump|advideo|guanggao)\//i;
    var AD_FILE_RE = /^(?:ad|ads|adv)[_-]?\d+$/i;
    var KEY_METHOD_RE = /METHOD=([^,\s]+)/i;
    var KEY_URI_RE = /URI="([^"]+)"/i;
    var BANDWIDTH_RE = /BANDWIDTH=(\d+)/i;

    var cleanStats = {
        scans: 0,
        totalRemovedBlocks: 0,
        totalRemovedSegments: 0,
        totalRemovedSec: 0,
        lastScanMs: 0,
        lastFinalUrl: '',
        lastRemovedSec: 0,
        lastUsedFallback: false
    };

    function nowMs() {
        if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
            return performance.now();
        }
        return Date.now();
    }

    function hasExtm3u(raw) {
        return raw.indexOf('#EXTM3U') !== -1 || raw.indexOf('#extm3u') !== -1;
    }

    function hasStreamInf(raw) {
        return raw.indexOf('#EXT-X-STREAM-INF') !== -1 || raw.indexOf('#ext-x-stream-inf') !== -1;
    }

    function hasDiscontinuityTag(raw) {
        return raw.indexOf('DISCONTINUITY') !== -1 || raw.indexOf('discontinuity') !== -1;
    }

    function startsWithIgnoreCase(str, upperPrefix) {
        var len = upperPrefix.length;
        if (str.length < len) return false;
        for (var i = 0; i < len; i++) {
            var c = str.charCodeAt(i);
            if (c >= 97 && c <= 122) c -= 32;
            if (c !== upperPrefix.charCodeAt(i)) return false;
        }
        return true;
    }

    function isHttpOrDataUrl(raw) {
        var c0 = raw.charCodeAt(0);
        if (c0 === 104 || c0 === 72) { // 'h' | 'H'
            return startsWithIgnoreCase(raw, 'HTTP://') || startsWithIgnoreCase(raw, 'HTTPS://');
        }
        if (c0 === 100 || c0 === 68) { // 'd' | 'D'
            return startsWithIgnoreCase(raw, 'DATA:');
        }
        return false;
    }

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
        return joined.charCodeAt(0) === 47 ? joined : ('/' + joined);
    }

    function parseBaseUrl(baseUrl) {
        var s = String(baseUrl || '').trim();
        if (!s) return null;
        var schemeEnd = s.indexOf('://');
        if (schemeEnd !== 4 && schemeEnd !== 5) return null;
        var scheme = s.slice(0, schemeEnd + 1).toLowerCase();
        if (scheme !== 'http:' && scheme !== 'https:') return null;

        var hostStart = schemeEnd + 3;
        var len = s.length;
        var pathStart = len;
        for (var i = hostStart; i < len; i++) {
            var ch = s.charCodeAt(i);
            if (ch === 47 || ch === 63 || ch === 35) { // '/', '?', '#'
                pathStart = i;
                break;
            }
        }
        if (pathStart === hostStart) return null;
        var host = s.slice(hostStart, pathStart);
        var fullPath = '/';
        if (pathStart < len && s.charCodeAt(pathStart) === 47) {
            var qIdx = len;
            for (var j = pathStart; j < len; j++) {
                var pc = s.charCodeAt(j);
                if (pc === 63 || pc === 35) {
                    qIdx = j;
                    break;
                }
            }
            fullPath = s.slice(pathStart, qIdx);
        }
        var slashIdx = fullPath.lastIndexOf('/');
        var dir = slashIdx >= 0 ? fullPath.slice(0, slashIdx + 1) : '/';
        return {
            scheme: scheme,
            origin: scheme + '//' + host,
            host: host.toLowerCase(),
            dir: dir
        };
    }

    function resolveUrlFast(raw, base) {
        if (!raw) return raw;
        if (isHttpOrDataUrl(raw)) return raw;
        if (!base) return raw;

        if (raw.charCodeAt(0) === 47 && raw.charCodeAt(1) === 47) { // '//'
            return base.scheme + raw;
        }

        var needsNorm = raw.indexOf('..') !== -1 ||
                        raw.indexOf('./') !== -1 ||
                        raw.indexOf('//') !== -1;

        if (!needsNorm) {
            if (raw.charCodeAt(0) === 47) {
                return base.origin + raw;
            }
            return base.origin + base.dir + raw;
        }

        var qIdx = raw.indexOf('?');
        var hIdx = raw.indexOf('#');
        var cut = -1;
        if (qIdx !== -1 && hIdx !== -1) cut = qIdx < hIdx ? qIdx : hIdx;
        else if (qIdx !== -1) cut = qIdx;
        else cut = hIdx;

        var pathPart = cut === -1 ? raw : raw.slice(0, cut);
        var suffix = cut === -1 ? '' : raw.slice(cut);

        if (pathPart.charCodeAt(0) === 47) {
            return base.origin + normalizePathDots(pathPart) + suffix;
        }
        return base.origin + normalizePathDots(base.dir + pathPart) + suffix;
    }

    /**
     * Resolve relative segment or key URI against baseUrl into a full http(s):// URL.
     */
    function resolveUrl(relOrAbs, baseUrl) {
        var raw = String(relOrAbs || '').trim();
        if (!raw || isHttpOrDataUrl(raw)) return raw;
        return resolveUrlFast(raw, parseBaseUrl(baseUrl));
    }

    function rewriteTagUriFast(tagLine, base) {
        if (!base || tagLine.indexOf('URI="') === -1) return tagLine;
        var idx = tagLine.indexOf('URI="');
        var out = '';
        var cursor = 0;
        while (idx !== -1) {
            var valStart = idx + 5;
            var valEnd = tagLine.indexOf('"', valStart);
            if (valEnd === -1) break;
            var uriVal = tagLine.slice(valStart, valEnd);
            var resolved = resolveUrlFast(uriVal.trim(), base);
            out += tagLine.slice(cursor, valStart) + resolved + '"';
            cursor = valEnd + 1;
            idx = tagLine.indexOf('URI="', cursor);
        }
        if (cursor === 0) return tagLine;
        return cursor < tagLine.length ? (out + tagLine.slice(cursor)) : out;
    }

    /**
     * Zero-regex single-pass filename pattern classifier matching original regex semantics.
     */
    function classifyFilenamePattern(fileBase) {
        var len = fileBase ? fileBase.length : 0;
        if (len === 0) return 'empty';

        var allDigits = true;
        var allHex = true;
        var allAlnum = true;
        var prefixEnd = -1;
        var sawDigitAfterPrefix = false;
        var validPrefixDigits = true;
        var prefixPhase = true;

        for (var i = 0; i < len; i++) {
            var c = fileBase.charCodeAt(i);
            var isDigit = (c >= 48 && c <= 57);
            var isUpper = (c >= 65 && c <= 90);
            var isLower = (c >= 97 && c <= 122);
            var isAlpha = isUpper || isLower;
            var isHexAlpha = (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
            var isPrefChar = isAlpha || c === 95 || c === 45; // '_' or '-'

            if (!isDigit) {
                allDigits = false;
                if (!isHexAlpha) allHex = false;
                if (!isAlpha) allAlnum = false;
            }

            if (validPrefixDigits) {
                if (prefixPhase) {
                    if (isPrefChar) {
                        prefixEnd = i + 1;
                    } else if (isDigit) {
                        if (prefixEnd < 2) {
                            validPrefixDigits = false;
                        } else {
                            prefixPhase = false;
                            sawDigitAfterPrefix = true;
                        }
                    } else {
                        validPrefixDigits = false;
                    }
                } else {
                    if (!isDigit) {
                        validPrefixDigits = false;
                    }
                }
            }
        }

        if (allDigits) {
            return 'digits:' + len;
        }
        if (validPrefixDigits && sawDigitAfterPrefix && prefixEnd >= 2) {
            return 'prefixDigits:' + fileBase.slice(0, prefixEnd).toLowerCase();
        }
        if (len >= 8 && allHex) {
            return 'hex:' + len;
        }
        if (len >= 6 && allAlnum) {
            return 'alnum:' + len;
        }
        return 'other:' + len;
    }

    function checkHasAdToken(path, fileBase) {
        // Fast char guard skips regexes for ~99.9% of clean media segment URLs
        if (path.indexOf('ad') !== -1 || path.indexOf('Ad') !== -1 || path.indexOf('AD') !== -1 ||
            path.indexOf('aD') !== -1 || path.indexOf('guanggao') !== -1 || path.indexOf('GUANGGAO') !== -1) {
            if (AD_PATH_RE.test(path)) return true;
        }
        var c0 = fileBase.charCodeAt(0);
        if (c0 === 97 || c0 === 65) { // 'a' | 'A'
            if (AD_FILE_RE.test(fileBase)) return true;
        }
        return false;
    }

    function extractSegmentSignature(absUrl) {
        var clean = String(absUrl || '');
        var qIdx = clean.indexOf('?');
        var hIdx = clean.indexOf('#');
        var cut = -1;
        if (qIdx !== -1 && hIdx !== -1) cut = qIdx < hIdx ? qIdx : hIdx;
        else if (qIdx !== -1) cut = qIdx;
        else cut = hIdx;
        if (cut !== -1) clean = clean.slice(0, cut);

        var host = '';
        var path = clean;
        var schemeEnd = clean.indexOf('://');
        if (schemeEnd === 4 || schemeEnd === 5) {
            var hs = schemeEnd + 3;
            var ps = clean.indexOf('/', hs);
            if (ps !== -1) {
                host = clean.slice(hs, ps).toLowerCase();
                path = clean.slice(ps);
            } else {
                host = clean.slice(hs).toLowerCase();
                path = '/';
            }
        }

        var slashIdx = path.lastIndexOf('/');
        var dir = slashIdx >= 0 ? path.slice(0, slashIdx + 1) : '/';
        var fileName = slashIdx >= 0 ? path.slice(slashIdx + 1) : path;
        var dotIdx = fileName.lastIndexOf('.');
        var fileBase = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;

        return {
            host: host,
            dir: dir,
            originDir: host + '|' + dir,
            filePattern: classifyFilenamePattern(fileBase),
            hasAdToken: checkHasAdToken(path, fileBase)
        };
    }

    function pickDominantKey(weightMap) {
        var bestKey = '';
        var bestVal = -1;
        for (var k in weightMap) {
            if (Object.prototype.hasOwnProperty.call(weightMap, k) && weightMap[k] > bestVal) {
                bestVal = weightMap[k];
                bestKey = k;
            }
        }
        return bestKey;
    }

    function trimSlice(str, start, end) {
        while (start < end && str.charCodeAt(start) <= 32) start++;
        while (end > start && str.charCodeAt(end - 1) <= 32) end--;
        return start >= end ? '' : str.slice(start, end);
    }

    function round2(n) {
        return Math.round(n * 100) / 100;
    }

    /**
     * Clean injected ad discontinuity blocks from an HLS M3U8 manifest, rewrite all relative URLs
     * (.ts / .m4s / #EXT-X-KEY / #EXT-X-MAP / master variant .m3u8) to absolute URLs,
     * and enforce the 85% total-duration safety valve.
     */
    function cleanM3u8Manifest(rawM3u8Text, baseUrl) {
        var raw = typeof rawM3u8Text === 'string' ? rawM3u8Text : String(rawM3u8Text || '');
        if (!raw || !hasExtm3u(raw)) {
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

        var base = parseBaseUrl(baseUrl);
        var rawLen = raw.length;
        var pos = 0;
        var nlIdx = 0;
        var line = '';

        // 1. Master Playlist (#EXT-X-STREAM-INF): single-pass absolute URL rewrite
        if (hasStreamInf(raw)) {
            var masterOut = [];
            while (pos < rawLen) {
                nlIdx = raw.indexOf('\n', pos);
                if (nlIdx === -1) nlIdx = rawLen;
                line = trimSlice(raw, pos, nlIdx);
                pos = nlIdx + 1;
                if (!line) continue;
                masterOut.push(line.charCodeAt(0) === 35 ? rewriteTagUriFast(line, base) : resolveUrlFast(line, base));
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

        // 2. Fast Path: Media Playlist with NO #EXT-X-DISCONTINUITY cannot contain spliced ad blocks
        if (!hasDiscontinuityTag(raw)) {
            var fastOut = [];
            var fastTotalSec = 0;
            while (pos < rawLen) {
                nlIdx = raw.indexOf('\n', pos);
                if (nlIdx === -1) nlIdx = rawLen;
                line = trimSlice(raw, pos, nlIdx);
                pos = nlIdx + 1;
                if (!line) continue;
                if (line.charCodeAt(0) === 35) {
                    if (startsWithIgnoreCase(line, '#EXTINF:')) {
                        var fDur = parseFloat(line.slice(8));
                        if (isFinite(fDur) && fDur > 0) fastTotalSec += fDur;
                        fastOut.push(line);
                    } else {
                        fastOut.push(rewriteTagUriFast(line, base));
                    }
                } else {
                    fastOut.push(resolveUrlFast(line, base));
                }
            }
            var roundedFast = round2(fastTotalSec);
            return {
                ok: true,
                isMaster: false,
                cleanedText: fastOut.join('\n') + '\n',
                originalTotalSec: roundedFast,
                cleanedTotalSec: roundedFast,
                removedBlocks: 0,
                removedSegments: 0,
                removedSec: 0,
                usedFallback: false
            };
        }

        // 3. Full Path: Media Playlist with discontinuity tags (flat arrays, zero per-segment wrapper objects)
        var headerLines = [];
        var trailerLines = [];
        var absoluteBaselineLines = [];
        var blocks = [];
        var currentBlock = null;
        var inBody = false;
        var activeKeySig = 'NONE';
        var activeKeyLine = '';
        var pendingExtinfSec = 0;

        // Per-call prefix cache: consecutive segments almost always share identical host|dir
        var lastRawPrefix = '\x00';
        var lastOriginDir = '';
        var lastBaseForPattern = '\x00';
        var lastPattern = '';

        function makeBlock() {
            return {
                lines: [],
                durationSec: 0,
                segCount: 0,
                segOriginDirs: [],
                segPatterns: [],
                segKeySigs: [],
                segDurs: [],
                hasAdToken: false,
                firstHasOwnKey: false,
                lastKeyLine: '',
                incomingKeyLine: activeKeyLine
            };
        }

        function ensureBlock() {
            if (!currentBlock) {
                currentBlock = makeBlock();
                blocks.push(currentBlock);
            }
            return currentBlock;
        }

        while (pos < rawLen) {
            nlIdx = raw.indexOf('\n', pos);
            if (nlIdx === -1) nlIdx = rawLen;
            line = trimSlice(raw, pos, nlIdx);
            pos = nlIdx + 1;
            if (!line) continue;

            var isTag = line.charCodeAt(0) === 35; // '#'
            var rewrittenLine;

            if (!isTag) {
                rewrittenLine = resolveUrlFast(line, base);
                absoluteBaselineLines.push(rewrittenLine);
                if (!inBody) inBody = true;
                var segBlk = ensureBlock();

                // Fast inline signature extraction using cached originDir & zero-regex pattern classifier
                var segDur = pendingExtinfSec > 0 ? pendingExtinfSec : 0;
                pendingExtinfSec = 0;

                var qIdx = rewrittenLine.indexOf('?');
                var hIdx = rewrittenLine.indexOf('#');
                var cut = -1;
                if (qIdx !== -1 && hIdx !== -1) cut = qIdx < hIdx ? qIdx : hIdx;
                else if (qIdx !== -1) cut = qIdx;
                else cut = hIdx;
                var cleanLen = cut === -1 ? rewrittenLine.length : cut;

                var lastSlash = rewrittenLine.lastIndexOf('/', cleanLen - 1);
                var originDir;
                var fileBase;
                var pathPart;
                var schemeEnd = rewrittenLine.indexOf('://');
                var hostEnd = (schemeEnd === 4 || schemeEnd === 5) ? rewrittenLine.indexOf('/', schemeEnd + 3) : -1;

                if (hostEnd !== -1 && lastSlash >= hostEnd && lastSlash === lastRawPrefix.length - 1 &&
                    rewrittenLine.slice(0, lastSlash + 1) === lastRawPrefix) {
                    originDir = lastOriginDir;
                    pathPart = rewrittenLine.slice(hostEnd, cleanLen);
                } else {
                    if (hostEnd !== -1 && lastSlash >= hostEnd) {
                        var prefixStr = rewrittenLine.slice(0, lastSlash + 1);
                        lastRawPrefix = prefixStr;
                        var hostStr = rewrittenLine.slice(schemeEnd + 3, hostEnd).toLowerCase();
                        var dirStr = rewrittenLine.slice(hostEnd, lastSlash + 1);
                        originDir = hostStr + '|' + dirStr;
                        lastOriginDir = originDir;
                        pathPart = rewrittenLine.slice(hostEnd, cleanLen);
                    } else {
                        var fullSig = extractSegmentSignature(rewrittenLine);
                        originDir = fullSig.originDir;
                        pathPart = fullSig.dir;
                    }
                }

                var fileNameStart = lastSlash >= 0 ? lastSlash + 1 : 0;
                var dotIdx = rewrittenLine.lastIndexOf('.', cleanLen - 1);
                var fileBaseEnd = (dotIdx > fileNameStart) ? dotIdx : cleanLen;
                fileBase = rewrittenLine.slice(fileNameStart, fileBaseEnd);

                var pat = (fileBase === lastBaseForPattern) ? lastPattern : classifyFilenamePattern(fileBase);
                lastBaseForPattern = fileBase;
                lastPattern = pat;

                segBlk.lines.push(rewrittenLine);
                segBlk.segOriginDirs.push(originDir);
                segBlk.segPatterns.push(pat);
                segBlk.segKeySigs.push(activeKeySig);
                segBlk.segDurs.push(segDur);
                segBlk.segCount++;
                segBlk.durationSec += segDur;
                if (!segBlk.hasAdToken && checkHasAdToken(pathPart, fileBase)) {
                    segBlk.hasAdToken = true;
                }
                continue;
            }

            // Tag line fast dispatch (no full-line toUpperCase())
            var c1 = line.charCodeAt(1);
            if ((c1 === 69 || c1 === 101) && startsWithIgnoreCase(line, '#EXTINF:')) { // '#E'
                rewrittenLine = line;
                absoluteBaselineLines.push(rewrittenLine);
                if (!inBody) inBody = true;
                var parsedDur = parseFloat(line.slice(8));
                pendingExtinfSec = (isFinite(parsedDur) && parsedDur >= 0) ? parsedDur : 0;
                ensureBlock().lines.push(rewrittenLine);
                continue;
            }

            rewrittenLine = rewriteTagUriFast(line, base);
            absoluteBaselineLines.push(rewrittenLine);

            if (startsWithIgnoreCase(line, '#EXT-X-ENDLIST')) {
                trailerLines.push(rewrittenLine);
                continue;
            }

            if (startsWithIgnoreCase(line, '#EXT-X-DISCONTINUITY') &&
                !startsWithIgnoreCase(line, '#EXT-X-DISCONTINUITY-SEQUENCE')) {
                inBody = true;
                pendingExtinfSec = 0;
                currentBlock = makeBlock();
                blocks.push(currentBlock);
                continue;
            }

            if (!inBody) {
                if (startsWithIgnoreCase(line, '#EXT-X-KEY') ||
                    startsWithIgnoreCase(line, '#EXT-X-MAP') ||
                    startsWithIgnoreCase(line, '#EXT-X-BYTERANGE') ||
                    startsWithIgnoreCase(line, '#EXT-X-PROGRAM-DATE-TIME')) {
                    inBody = true;
                } else {
                    headerLines.push(rewrittenLine);
                    continue;
                }
            }

            var tagBlk = ensureBlock();
            if (startsWithIgnoreCase(line, '#EXT-X-KEY:')) {
                var methodMatch = KEY_METHOD_RE.exec(rewrittenLine);
                var uriMatch = KEY_URI_RE.exec(rewrittenLine);
                activeKeySig = (methodMatch ? methodMatch[1].toUpperCase() : 'UNKNOWN') + '|' + (uriMatch ? uriMatch[1] : '');
                activeKeyLine = rewrittenLine;
                if (tagBlk.segCount === 0) tagBlk.firstHasOwnKey = true;
                tagBlk.lastKeyLine = rewrittenLine;
                tagBlk.lines.push(rewrittenLine);
                continue;
            }

            tagBlk.lines.push(rewrittenLine);
        }

        // Collect non-empty blocks and compute dominant signatures in one pass
        var nonEmptyBlocks = [];
        var originalTotalSec = 0;
        var originDirWeights = {};
        var patternWeights = {};
        var keyWeights = {};

        for (var b = 0; b < blocks.length; b++) {
            var block = blocks[b];
            if (block.segCount === 0) continue;
            nonEmptyBlocks.push(block);
            originalTotalSec += block.durationSec;
            var sOriginDirs = block.segOriginDirs;
            var sPatterns = block.segPatterns;
            var sKeySigs = block.segKeySigs;
            var sDurs = block.segDurs;
            for (var s = 0; s < block.segCount; s++) {
                var w = sDurs[s] > 0 ? sDurs[s] : 1;
                var od = sOriginDirs[s];
                var pt = sPatterns[s];
                var ks = sKeySigs[s];
                originDirWeights[od] = (originDirWeights[od] || 0) + w;
                patternWeights[pt] = (patternWeights[pt] || 0) + w;
                keyWeights[ks] = (keyWeights[ks] || 0) + w;
            }
        }

        var roundedOrig = round2(originalTotalSec);
        if (nonEmptyBlocks.length <= 1 || originalTotalSec <= 0) {
            return {
                ok: true,
                isMaster: false,
                cleanedText: absoluteBaselineLines.join('\n') + '\n',
                originalTotalSec: roundedOrig,
                cleanedTotalSec: roundedOrig,
                removedBlocks: 0,
                removedSegments: 0,
                removedSec: 0,
                usedFallback: false
            };
        }

        var dominantOriginDir = pickDominantKey(originDirWeights);
        var dominantPattern = pickDominantKey(patternWeights);
        var dominantKeySig = pickDominantKey(keyWeights);
        var domIsAes = dominantKeySig.indexOf('AES-128|') === 0;

        var keptBlocks = [];
        var removedBlocks = 0;
        var removedSegments = 0;
        var removedSec = 0;

        for (var kb = 0; kb < nonEmptyBlocks.length; kb++) {
            var cand = nonEmptyBlocks[kb];
            var isShortWindow = cand.durationSec >= MIN_AD_BLOCK_SEC && cand.durationSec <= MAX_AD_BLOCK_SEC;

            var isAdBlock = false;
            if (isShortWindow) {
                if (cand.hasAdToken) {
                    isAdBlock = true;
                } else {
                    var n = cand.segCount;
                    var allOriginDiff = true;
                    var allPatternDiff = true;
                    var allKeyDiff = domIsAes;
                    for (var cs = 0; cs < n; cs++) {
                        if (allOriginDiff && cand.segOriginDirs[cs] === dominantOriginDir) allOriginDiff = false;
                        if (allPatternDiff && cand.segPatterns[cs] === dominantPattern) allPatternDiff = false;
                        if (allKeyDiff && cand.segKeySigs[cs] === dominantKeySig) allKeyDiff = false;
                        if (!allOriginDiff && !allPatternDiff && !allKeyDiff) break;
                    }
                    isAdBlock = allOriginDiff || allPatternDiff || allKeyDiff;
                }
            }

            if (isAdBlock) {
                removedBlocks++;
                removedSegments += cand.segCount;
                removedSec += cand.durationSec;
            } else {
                keptBlocks.push(cand);
            }
        }

        var cleanedTotalSec = originalTotalSec - removedSec;

        // 85% Duration Safety Valve: revert immediately if < 85% of original duration!
        if (keptBlocks.length === 0 || (cleanedTotalSec / originalTotalSec) < SAFETY_MIN_DURATION_RATIO) {
            return {
                ok: true,
                isMaster: false,
                cleanedText: absoluteBaselineLines.join('\n') + '\n',
                originalTotalSec: roundedOrig,
                cleanedTotalSec: roundedOrig,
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
                cleanedText: absoluteBaselineLines.join('\n') + '\n',
                originalTotalSec: roundedOrig,
                cleanedTotalSec: roundedOrig,
                removedBlocks: 0,
                removedSegments: 0,
                removedSec: 0,
                usedFallback: false
            };
        }

        // Reassemble cleaned manifest without rescanning tags
        var outLines = headerLines.slice();
        var lastEmittedKeyLine = '';
        for (var ob = 0; ob < keptBlocks.length; ob++) {
            if (ob > 0) outLines.push('#EXT-X-DISCONTINUITY');
            var kBlk = keptBlocks[ob];
            var neededIncomingKey = kBlk.incomingKeyLine;
            if (!kBlk.firstHasOwnKey && neededIncomingKey && neededIncomingKey !== lastEmittedKeyLine) {
                outLines.push(neededIncomingKey);
                lastEmittedKeyLine = neededIncomingKey;
            }
            var kLines = kBlk.lines;
            for (var kl = 0; kl < kLines.length; kl++) {
                outLines.push(kLines[kl]);
            }
            if (kBlk.lastKeyLine) lastEmittedKeyLine = kBlk.lastKeyLine;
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
            originalTotalSec: roundedOrig,
            cleanedTotalSec: round2(cleanedTotalSec),
            removedBlocks: removedBlocks,
            removedSegments: removedSegments,
            removedSec: round2(removedSec),
            usedFallback: false
        };
    }

    /**
     * Pick the highest-bandwidth variant playlist absolute URL from a Master M3U8.
     */
    function pickBestVariantFromMaster(masterText, masterUrl) {
        var raw = String(masterText || '');
        var base = parseBaseUrl(masterUrl);
        var rawLen = raw.length;
        var pos = 0;
        var bestUrl = '';
        var bestBw = -1;

        while (pos < rawLen) {
            var nlIdx = raw.indexOf('\n', pos);
            if (nlIdx === -1) nlIdx = rawLen;
            var ln = trimSlice(raw, pos, nlIdx);
            pos = nlIdx + 1;
            if (!ln) continue;
            if (startsWithIgnoreCase(ln, '#EXT-X-STREAM-INF')) {
                var bwMatch = BANDWIDTH_RE.exec(ln);
                var bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
                while (pos < rawLen) {
                    var n2 = raw.indexOf('\n', pos);
                    if (n2 === -1) n2 = rawLen;
                    var nextLn = trimSlice(raw, pos, n2);
                    pos = n2 + 1;
                    if (!nextLn) continue;
                    if (nextLn.charCodeAt(0) !== 35 && bw >= bestBw) {
                        bestBw = bw;
                        bestUrl = resolveUrlFast(nextLn, base);
                    }
                    break;
                }
            }
        }
        return bestUrl;
    }

    /**
     * Extract the first valid non-ad media segment absolute URL from a cleaned Media M3U8.
     */
    function extractFirstCleanSegment(cleanedMediaText, baseUrl) {
        var raw = String(cleanedMediaText || '');
        var base = parseBaseUrl(baseUrl);
        var rawLen = raw.length;
        var pos = 0;
        var firstAny = '';

        while (pos < rawLen) {
            var nlIdx = raw.indexOf('\n', pos);
            if (nlIdx === -1) nlIdx = rawLen;
            var ln = trimSlice(raw, pos, nlIdx);
            pos = nlIdx + 1;
            if (!ln || ln.charCodeAt(0) === 35) continue;
            var absUrl = resolveUrlFast(ln, base);
            if (!absUrl) continue;
            if (!firstAny) firstAny = absUrl;
            var sig = extractSegmentSignature(absUrl);
            if (!sig.hasAdToken) {
                return absUrl;
            }
        }
        return firstAny;
    }

    function getLastCleanStats() {
        return {
            scans: cleanStats.scans,
            totalRemovedBlocks: cleanStats.totalRemovedBlocks,
            totalRemovedSegments: cleanStats.totalRemovedSegments,
            totalRemovedSec: cleanStats.totalRemovedSec,
            lastScanMs: cleanStats.lastScanMs,
            lastFinalUrl: cleanStats.lastFinalUrl,
            lastRemovedSec: cleanStats.lastRemovedSec,
            lastUsedFallback: cleanStats.lastUsedFallback
        };
    }

    function resetCleanStats() {
        cleanStats.scans = 0;
        cleanStats.totalRemovedBlocks = 0;
        cleanStats.totalRemovedSegments = 0;
        cleanStats.totalRemovedSec = 0;
        cleanStats.lastScanMs = 0;
        cleanStats.lastFinalUrl = '';
        cleanStats.lastRemovedSec = 0;
        cleanStats.lastUsedFallback = false;
    }

    /**
     * Create an ES5-compatible hls.js custom pLoader class that cleans every M3U8 playlist
     * in memory, strictly resolving relative URLs against the post-302 final URL.
     */
    function createHlsPlaylistLoader(BaseLoader, opts) {
        if (typeof BaseLoader !== 'function') return null;
        opts = opts || {};

        function AdCleanPlaylistLoader(config) {
            this._inner = new BaseLoader(config);
            this._fallbackContext = null;
        }

        if (BaseLoader.prototype) {
            AdCleanPlaylistLoader.prototype = Object.create(BaseLoader.prototype);
            AdCleanPlaylistLoader.prototype.constructor = AdCleanPlaylistLoader;
        }

        function syncForwardedProps(inst) {
            if (!inst || !inst._inner) return;
            try {
                if (typeof Object.defineProperty === 'function') {
                    Object.defineProperty(inst, 'stats', {
                        configurable: true,
                        enumerable: true,
                        get: function () { return inst._inner ? inst._inner.stats : undefined; },
                        set: function (v) { if (inst._inner) inst._inner.stats = v; }
                    });
                    Object.defineProperty(inst, 'context', {
                        configurable: true,
                        enumerable: true,
                        get: function () { return inst._inner ? inst._inner.context : inst._fallbackContext; },
                        set: function (v) {
                            inst._fallbackContext = v;
                            if (inst._inner) inst._inner.context = v;
                        }
                    });
                    Object.defineProperty(inst, 'loader', {
                        configurable: true,
                        enumerable: true,
                        get: function () { return inst._inner ? inst._inner.loader : undefined; },
                        set: function (v) { if (inst._inner) inst._inner.loader = v; }
                    });
                }
            } catch (eDef) {}
        }

        var OrigLoad = AdCleanPlaylistLoader.prototype.load;
        AdCleanPlaylistLoader.prototype.load = function (context, config, callbacks) {
            var self = this;
            var inner = self._inner;
            if (!inner) return;

            syncForwardedProps(self);
            self._fallbackContext = context || null;
            if (typeof inner.context === 'undefined') {
                inner.context = context || null;
            }

            var origCallbacks = callbacks || {};
            var origOnSuccess = typeof origCallbacks.onSuccess === 'function' ? origCallbacks.onSuccess : null;
            var wrappedCallbacks = {};
            var cbKeys = Object.keys(origCallbacks);
            for (var k = 0; k < cbKeys.length; k++) {
                wrappedCallbacks[cbKeys[k]] = origCallbacks[cbKeys[k]];
            }

            wrappedCallbacks.onSuccess = function (response, stats, ctx, networkDetails) {
                var finalUrl = (response && response.url) ||
                               (networkDetails && networkDetails.responseURL) ||
                               (ctx && ctx.url) ||
                               (context && context.url) || '';

                if (response && typeof response.data === 'string' && hasExtm3u(response.data)) {
                    var t0 = nowMs();
                    var res = null;
                    var scanMs = 0;
                    try {
                        res = cleanM3u8Manifest(response.data, finalUrl);
                        scanMs = Math.max(0, round2(nowMs() - t0));
                        if (res && res.ok && res.cleanedText) {
                            response.data = res.cleanedText;
                        }
                        cleanStats.scans++;
                        cleanStats.lastScanMs = scanMs;
                        cleanStats.lastFinalUrl = finalUrl;
                        cleanStats.lastUsedFallback = !!(res && res.usedFallback);
                        cleanStats.lastRemovedSec = (res && res.removedSec) ? res.removedSec : 0;
                        if (res && !res.isMaster && res.removedSegments > 0) {
                            cleanStats.totalRemovedBlocks += (res.removedBlocks || 0);
                            cleanStats.totalRemovedSegments += (res.removedSegments || 0);
                            cleanStats.totalRemovedSec = round2(cleanStats.totalRemovedSec + (res.removedSec || 0));
                        }
                    } catch (eClean) {
                        res = null;
                    }

                    if (res && !res.isMaster && res.removedSegments > 0 && typeof opts.onAdsRemoved === 'function') {
                        try {
                            opts.onAdsRemoved({
                                removedBlocks: res.removedBlocks,
                                removedSegments: res.removedSegments,
                                removedSec: res.removedSec,
                                finalUrl: finalUrl,
                                scanMs: scanMs
                            });
                        } catch (eCb) {}
                    }
                }

                if (origOnSuccess) {
                    origOnSuccess(response, stats, ctx, networkDetails);
                }
            };

            if (typeof inner.load === 'function') {
                return inner.load(context, config, wrappedCallbacks);
            }
            if (typeof OrigLoad === 'function') {
                return OrigLoad.call(inner, context, config, wrappedCallbacks);
            }
        };

        AdCleanPlaylistLoader.prototype.abort = function () {
            if (this._inner && typeof this._inner.abort === 'function') {
                return this._inner.abort();
            }
        };

        AdCleanPlaylistLoader.prototype.destroy = function () {
            if (this._inner && typeof this._inner.destroy === 'function') {
                return this._inner.destroy();
            }
        };

        AdCleanPlaylistLoader.prototype.getCacheAge = function () {
            if (this._inner && typeof this._inner.getCacheAge === 'function') {
                return this._inner.getCacheAge();
            }
            return null;
        };

        AdCleanPlaylistLoader.prototype.getResponseHeader = function (name) {
            if (this._inner && typeof this._inner.getResponseHeader === 'function') {
                return this._inner.getResponseHeader(name);
            }
            return null;
        };

        return AdCleanPlaylistLoader;
    }

    return {
        resolveUrl: resolveUrl,
        extractSegmentSignature: extractSegmentSignature,
        cleanM3u8Manifest: cleanM3u8Manifest,
        pickBestVariantFromMaster: pickBestVariantFromMaster,
        extractFirstCleanSegment: extractFirstCleanSegment,
        createHlsPlaylistLoader: createHlsPlaylistLoader,
        getLastCleanStats: getLastCleanStats,
        resetCleanStats: resetCleanStats,
        SAFETY_MIN_DURATION_RATIO: SAFETY_MIN_DURATION_RATIO
    };
});
