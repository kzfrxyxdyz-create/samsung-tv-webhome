/* WebHomeTV v3.2 — Infuse-Grade Dual-Hardware Read-Ahead Cache & Zero-Latency Seek Engine */
(function (window) {
    'use strict';

    var hasAVPlay = function () {
        return typeof window.webapis !== 'undefined' &&
               window.webapis &&
               window.webapis.avplay;
    };

    var hasMseHls = function () {
        return typeof window.Hls !== 'undefined' &&
               window.Hls &&
               typeof window.Hls.isSupported === 'function' &&
               window.Hls.isSupported();
    };

    var state = {
        mode: 'none', // 'mse-hw' | 'avplay' | 'html5' | 'none'
        isHardwareAccelerated: false,
        isPlaying: false,
        currentMs: 0,
        lastKnownMs: 0,
        durationMs: 0,
        bufferedMs: 0,
        pendingResumeMs: 0,
        pendingIsIntroSkip: false,
        resolutionReported: false,
        msePlaybackEstablished: false,
        mseMediaRecoveries: 0,
        mseNetRecoveries: 0,
        playToken: 0,
        hls: null,
        url: '',
        callbacks: {},
        watchdog: null,
        html5Bound: false,
        // Infuse Zero-Latency First-Tap + In-Flight Coalescing Seek State
        scrubbing: false,
        scrubTargetMs: 0,
        scrubBaseMs: 0,
        scrubSteps: 0,
        scrubLastDir: 0,
        scrubHadRepeat: false,
        scrubCommitTimer: null,
        scrubEndTimer: null,
        seekInFlight: false,
        seekFlightTimer: null,
        pendingCoalescedTarget: false,
        lastDispatchedTargetMs: -1,
        ignoreTimeUntil: 0
    };

    function clearWatchdog() {
        if (state.watchdog) {
            clearTimeout(state.watchdog);
            state.watchdog = null;
        }
    }

    function clearScrub() {
        if (state.scrubCommitTimer) {
            clearTimeout(state.scrubCommitTimer);
            state.scrubCommitTimer = null;
        }
        if (state.scrubEndTimer) {
            clearTimeout(state.scrubEndTimer);
            state.scrubEndTimer = null;
        }
        if (state.seekFlightTimer) {
            clearTimeout(state.seekFlightTimer);
            state.seekFlightTimer = null;
        }
        state.scrubbing = false;
        state.scrubSteps = 0;
        state.scrubLastDir = 0;
        state.scrubHadRepeat = false;
        state.seekInFlight = false;
        state.pendingCoalescedTarget = false;
    }

    function startWatchdog(ms) {
        clearWatchdog();
        var timeoutMs = (typeof ms === 'number' && ms > 0) ? ms : 4500;
        var labelSec = Math.round(timeoutMs / 100) / 10;
        state.watchdog = setTimeout(function () {
            state.watchdog = null;
            var cb = state.callbacks.onError;
            // Invalidate active session & forcibly tear down zombie HLS/AVPlay/video instances before notifying caller
            state.playToken++;
            clearScrub();
            destroyHlsInstance();
            if (state.mode === 'avplay' && hasAVPlay()) {
                try { window.webapis.avplay.stop(); } catch (e0) {}
                try { window.webapis.avplay.close(); } catch (e1) {}
            }
            var videoEl = document.getElementById('html5-player');
            if (videoEl) {
                try {
                    videoEl.pause();
                    videoEl.removeAttribute('src');
                    videoEl.load();
                } catch (e2) {}
                videoEl.style.display = 'none';
            }
            state.mode = 'none';
            state.isPlaying = false;
            state.bufferedMs = 0;
            if (cb) {
                cb('連線逾時（' + labelSec + '秒）');
            }
        }, timeoutMs);
    }

    function destroyHlsInstance() {
        if (state.hls) {
            try { state.hls.stopLoad(); } catch (e0) {}
            try { state.hls.detachMedia(); } catch (e1) {}
            try { state.hls.destroy(); } catch (e2) {}
            state.hls = null;
        }
    }

    function computeVideoBufferedMs(videoEl) {
        if (!videoEl || !videoEl.buffered || !videoEl.buffered.length) return 0;
        var cur = videoEl.currentTime || (state.currentMs / 1000) || 0;
        var bestEnd = 0;
        for (var i = 0; i < videoEl.buffered.length; i++) {
            var bStart = videoEl.buffered.start(i);
            var bEnd = videoEl.buffered.end(i);
            if (bStart <= cur + 2.0 && bEnd >= cur - 1.0) {
                if (bEnd > bestEnd) bestEnd = bEnd;
            }
        }
        return Math.floor(bestEnd * 1000);
    }

    function isTargetInRamBuffer(targetMs) {
        if (state.mode !== 'mse-hw' && state.mode !== 'html5') return false;
        var videoEl = document.getElementById('html5-player');
        if (!videoEl || !videoEl.buffered || !videoEl.buffered.length) return false;
        var tSec = targetMs / 1000;
        for (var i = 0; i < videoEl.buffered.length; i++) {
            if (tSec >= videoEl.buffered.start(i) && tSec <= videoEl.buffered.end(i) - 0.3) {
                return true;
            }
        }
        return false;
    }

    function detectVideoResolution() {
        if (state.resolutionReported) return;
        try {
            if (state.mode === 'avplay' && hasAVPlay()) {
                var tracks = window.webapis.avplay.getTotalTrackInfo();
                if (Array.isArray(tracks)) {
                    for (var i = 0; i < tracks.length; i++) {
                        var t = tracks[i];
                        if (t && t.type === 'VIDEO' && t.extra_info) {
                            var info = typeof t.extra_info === 'string' ? JSON.parse(t.extra_info) : t.extra_info;
                            var w = parseInt(info.Width || info.width || 0, 10);
                            var h = parseInt(info.Height || info.height || 0, 10);
                            if (w > 0 && h > 0) {
                                state.resolutionReported = true;
                                if (state.callbacks.onResolutionDetected) {
                                    state.callbacks.onResolutionDetected(w, h);
                                }
                                return;
                            }
                        }
                    }
                }
            } else if (state.mode === 'mse-hw' || state.mode === 'html5') {
                var v = document.getElementById('html5-player');
                if (v && v.videoWidth > 0 && v.videoHeight > 0) {
                    state.resolutionReported = true;
                    if (state.callbacks.onResolutionDetected) {
                        state.callbacks.onResolutionDetected(v.videoWidth, v.videoHeight);
                    }
                }
            }
        } catch (e) {}
    }

    function applyPendingResume() {
        if (state.pendingResumeMs <= 5000) return;
        var target = state.pendingResumeMs;
        var isIntro = state.pendingIsIntroSkip;
        // For auto intro-skip, only apply on 20+ minute episodes so short clips/movies are safe
        if (isIntro && state.durationMs > 0 && state.durationMs < 20 * 60 * 1000) {
            state.pendingResumeMs = 0;
            state.pendingIsIntroSkip = false;
            return;
        }
        if (state.durationMs > 0 && target >= state.durationMs - 10000) {
            state.pendingResumeMs = 0;
            state.pendingIsIntroSkip = false;
            return;
        }
        // In MSE mode with startPosition already >= target, just report resume without double-seeking!
        if (state.mode === 'mse-hw' && !isIntro && Math.abs(state.currentMs - target) < 4000) {
            state.pendingResumeMs = 0;
            state.pendingIsIntroSkip = false;
            if (state.callbacks.onResumed) {
                state.callbacks.onResumed(target, state.durationMs);
            }
            return;
        }
        state.pendingResumeMs = 0;
        state.pendingIsIntroSkip = false;
        var delay = state.mode === 'avplay' ? 120 : 20;
        setTimeout(function () {
            if (!state.isPlaying) return;
            seekTo(target);
            if (isIntro && state.callbacks.onIntroSkipped) {
                state.callbacks.onIntroSkipped(Math.round(target / 1000));
            } else if (!isIntro && state.callbacks.onResumed) {
                state.callbacks.onResumed(target, state.durationMs);
            }
        }, delay);
    }

    function onSeekFlightSettled() {
        if (state.seekFlightTimer) {
            clearTimeout(state.seekFlightTimer);
            state.seekFlightTimer = null;
        }
        state.seekInFlight = false;
        // If user stopped tapping (no active debounce timer) and a coalesced target is waiting, dispatch it now
        if (state.pendingCoalescedTarget && !state.scrubCommitTimer && !state.scrubHadRepeat) {
            var target = state.scrubTargetMs;
            state.pendingCoalescedTarget = false;
            dispatchHardwareSeek(target);
        }
    }

    function bindHtml5Events(videoEl) {
        if (state.html5Bound || !videoEl) return;
        state.html5Bound = true;

        videoEl.addEventListener('waiting', function () {
            if (state.mode !== 'mse-hw' && state.mode !== 'html5') return;
            // Suppress spurious waiting events when seeking inside already-buffered RAM!
            if (isTargetInRamBuffer(state.currentMs)) return;
            if (state.callbacks.onBufferingStart) state.callbacks.onBufferingStart();
        });
        videoEl.addEventListener('playing', function () {
            if (state.mode !== 'mse-hw' && state.mode !== 'html5') return;
            clearWatchdog();
            state.isPlaying = true;
            state.msePlaybackEstablished = true;
            state.ignoreTimeUntil = 0;
            detectVideoResolution();
            if (state.callbacks.onBufferingComplete) state.callbacks.onBufferingComplete();
            if (state.callbacks.onStateChange) state.callbacks.onStateChange(true);
            applyPendingResume();
        });
        videoEl.addEventListener('seeked', function () {
            if (state.mode !== 'mse-hw' && state.mode !== 'html5') return;
            state.ignoreTimeUntil = 0;
            onSeekFlightSettled();
            if (state.callbacks.onBufferingComplete) state.callbacks.onBufferingComplete();
        });
        videoEl.addEventListener('pause', function () {
            if (state.mode !== 'mse-hw' && state.mode !== 'html5') return;
            if (videoEl.ended) return;
            state.isPlaying = false;
            if (state.callbacks.onStateChange) state.callbacks.onStateChange(false);
        });
        videoEl.addEventListener('progress', function () {
            if (state.mode !== 'mse-hw' && state.mode !== 'html5') return;
            state.bufferedMs = computeVideoBufferedMs(videoEl);
            if (state.callbacks.onBufferRangeUpdate) {
                state.callbacks.onBufferRangeUpdate(state.bufferedMs, state.durationMs);
            }
        });
        videoEl.addEventListener('timeupdate', function () {
            if (state.mode !== 'mse-hw' && state.mode !== 'html5') return;
            if ((videoEl.currentTime || 0) > 0) {
                clearWatchdog();
            }
            if (isFinite(videoEl.duration) && videoEl.duration > 0) {
                state.durationMs = Math.floor(videoEl.duration * 1000);
            }
            state.bufferedMs = computeVideoBufferedMs(videoEl);
            if (!state.resolutionReported) {
                detectVideoResolution();
            }
            if (state.pendingResumeMs > 5000 && state.durationMs > 0) {
                applyPendingResume();
                return;
            }
            if (state.scrubbing || Date.now() < state.ignoreTimeUntil) return;
            state.currentMs = Math.floor((videoEl.currentTime || 0) * 1000);
            state.lastKnownMs = state.currentMs;
            if (state.callbacks.onTimeUpdate) {
                state.callbacks.onTimeUpdate(state.currentMs, state.durationMs, state.bufferedMs);
            }
        });
        videoEl.addEventListener('ended', function () {
            if (state.mode !== 'mse-hw' && state.mode !== 'html5') return;
            state.isPlaying = false;
            if (state.callbacks.onEnded) state.callbacks.onEnded();
        });
        videoEl.addEventListener('error', function () {
            if (state.mode !== 'html5') return;
            clearWatchdog();
            if (state.callbacks.onError) {
                state.callbacks.onError('串流解碼失敗');
            }
        });
    }

    function startAvPlayEngine(url, token) {
        if (token !== state.playToken) return;
        var avObj = document.getElementById('av-player');
        var videoEl = document.getElementById('html5-player');

        destroyHlsInstance();
        if (videoEl) {
            try { videoEl.pause(); videoEl.removeAttribute('src'); videoEl.load(); } catch (e0) {}
            videoEl.style.display = 'none';
        }
        if (avObj) avObj.style.display = 'block';

        state.mode = 'avplay';
        state.isHardwareAccelerated = true;
        state.bufferedMs = 0;

        try {
            var avplay = window.webapis.avplay;
            try { avplay.close(); } catch (e1) {}

            avplay.open(url);
            avplay.setDisplayRect(0, 0, 1920, 1080);
            try { avplay.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch (e2) {}
            try {
                avplay.setStreamingProperty('ADAPTIVE_INFO', 'FIXED_MAX_RESOLUTION=3840x2160|STARTBITRATE=HIGHEST');
            } catch (e3) {
                try { avplay.setStreamingProperty('ADAPTIVE_INFO', 'FIXED_MAX_RESOLUTION=3840x2160'); } catch (e4) {}
            }
            try {
                // Hardware-benchmarked on Tizen 9.0: 2s startup + 1s resume (NO PREBUFFER_MODE='10'!) cuts seek resume to ~210ms
                avplay.setBufferingParam('PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_SIZE_IN_SECOND', 2);
                avplay.setBufferingParam('PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', 1);
            } catch (e5) {}

            avplay.setListener({
                onbufferingstart: function () {
                    if (token !== state.playToken) return;
                    if (state.callbacks.onBufferingStart) state.callbacks.onBufferingStart();
                },
                onbufferingprogress: function (percent) {
                    if (token !== state.playToken) return;
                    if (percent && percent > 0) clearWatchdog();
                    if (state.callbacks.onBufferingProgress) state.callbacks.onBufferingProgress(percent);
                },
                onbufferingcomplete: function () {
                    if (token !== state.playToken) return;
                    clearWatchdog();
                    state.ignoreTimeUntil = 0;
                    onSeekFlightSettled();
                    if (state.callbacks.onBufferingComplete) state.callbacks.onBufferingComplete();
                    if (state.isPlaying) {
                        detectVideoResolution();
                        applyPendingResume();
                    }
                },
                oncurrentplaytime: function (currentTimeMs) {
                    if (token !== state.playToken) return;
                    clearWatchdog();
                    try {
                        var d = avplay.getDuration();
                        if (d && d > 0) state.durationMs = d;
                    } catch (e6) {}
                    if (!state.resolutionReported) {
                        detectVideoResolution();
                    }
                    if (state.pendingResumeMs > 5000) {
                        applyPendingResume();
                        return;
                    }
                    // Unlock timeline immediately once playhead arrives near dispatched seek target (Tizen 9.0 skips seekTo callback!)
                    if (state.ignoreTimeUntil > 0 && state.lastDispatchedTargetMs >= 0 && Math.abs((currentTimeMs || 0) - state.lastDispatchedTargetMs) < 5500) {
                        state.ignoreTimeUntil = 0;
                        onSeekFlightSettled();
                    }
                    if (state.scrubbing || Date.now() < state.ignoreTimeUntil) return;
                    state.currentMs = currentTimeMs || 0;
                    state.lastKnownMs = state.currentMs;
                    if (state.callbacks.onTimeUpdate) {
                        state.callbacks.onTimeUpdate(state.currentMs, state.durationMs, 0);
                    }
                },
                onstreamcompleted: function () {
                    if (token !== state.playToken) return;
                    clearWatchdog();
                    clearScrub();
                    state.isPlaying = false;
                    if (state.callbacks.onEnded) state.callbacks.onEnded();
                },
                onerror: function (errType) {
                    if (token !== state.playToken) return;
                    clearWatchdog();
                    clearScrub();
                    state.isPlaying = false;
                    if (state.callbacks.onError) {
                        state.callbacks.onError('播放器錯誤：' + String(errType || '未知錯誤'));
                    }
                }
            });

            avplay.prepareAsync(function () {
                if (token !== state.playToken) return;
                clearWatchdog();
                try { state.durationMs = avplay.getDuration() || 0; } catch (e7) {}
                try {
                    avplay.play();
                    state.isPlaying = true;
                    if (state.callbacks.onBufferingComplete) state.callbacks.onBufferingComplete();
                    if (state.callbacks.onStateChange) state.callbacks.onStateChange(true);
                    if (state.pendingResumeMs > 5000) {
                        setTimeout(applyPendingResume, 420);
                    }
                } catch (e8) {
                    if (state.callbacks.onError) state.callbacks.onError('啟動播放失敗：' + e8.message);
                }
            }, function (err) {
                if (token !== state.playToken) return;
                clearWatchdog();
                if (state.callbacks.onError) {
                    state.callbacks.onError('串流準備失敗：' + String(err || '來源無回應'));
                }
            });
        } catch (err) {
            clearWatchdog();
            if (state.callbacks.onError) {
                state.callbacks.onError('AVPlay 初始化失敗：' + (err && err.message ? err.message : String(err)));
            }
        }
    }

    function startMseHardwareEngine(url, resumeSec, token) {
        var avObj = document.getElementById('av-player');
        var videoEl = document.getElementById('html5-player');
        if (!videoEl) {
            if (hasAVPlay()) startAvPlayEngine(url, token);
            return;
        }

        if (avObj) avObj.style.display = 'none';
        videoEl.style.display = 'block';
        bindHtml5Events(videoEl);

        state.mode = 'mse-hw';
        state.isHardwareAccelerated = true;
        state.msePlaybackEstablished = false;
        state.mseMediaRecoveries = 0;
        state.mseNetRecoveries = 0;

        var directStartSec = (resumeSec && resumeSec > 5) ? Math.floor(resumeSec) : -1;

        var hlsConfig = {
            // Infuse-style Read-Ahead Memory Cache:
            // - maxBufferLength: 30s baseline floor (never overrides the 90MB byte cap on high-bitrate 5.8Mbps streams)
            // - maxMaxBufferLength: 240s (4-min ceiling reached automatically on typical 2.5-3.0Mbps 1080P streams via realBitrate)
            // - maxBufferSize: 90MB strict RAM shield (~123s on 5.84Mbps Tianya, preventing 32-bit Tizen QuotaExceededError)
            // - backBufferLength: 30s backward window
            maxBufferLength: 30,
            maxMaxBufferLength: 240,
            maxBufferSize: 90 * 1000 * 1000,
            backBufferLength: 30,
            startPosition: directStartSec,
            startLevel: -1,
            capLevelToPlayerSize: false,
            enableWorker: true,
            manifestLoadingTimeOut: 4000,
            manifestLoadingMaxRetry: 0,
            levelLoadingTimeOut: 4000,
            levelLoadingMaxRetry: 0,
            fragLoadingTimeOut: 5000,
            fragLoadingMaxRetry: 1
        };
        if (window.WHTVM3u8Cleaner &&
            typeof window.WHTVM3u8Cleaner.createHlsPlaylistLoader === 'function' &&
            window.Hls.DefaultConfig &&
            window.Hls.DefaultConfig.loader) {
            hlsConfig.pLoader = window.WHTVM3u8Cleaner.createHlsPlaylistLoader(
                window.Hls.DefaultConfig.loader,
                {
                    onAdsRemoved: function (info) {
                        if (token === state.playToken && state.callbacks.onAdsRemoved) {
                            state.callbacks.onAdsRemoved(info);
                        }
                    }
                }
            );
        }
        var hls = new window.Hls(hlsConfig);
        state.hls = hls;

        hls.on(window.Hls.Events.MANIFEST_PARSED, function () {
            if (token !== state.playToken) return;
            // Keep startup watchdog alive until first fragment loads (FRAG_LOADED) or playback actually advances!
            var p = videoEl.play();
            if (p && typeof p.catch === 'function') {
                p.catch(function () {});
            }
        });

        hls.on(window.Hls.Events.FRAG_LOADED, function () {
            if (token !== state.playToken) return;
            clearWatchdog();
            state.bufferedMs = computeVideoBufferedMs(videoEl);
            if (state.callbacks.onBufferRangeUpdate) {
                state.callbacks.onBufferRangeUpdate(state.bufferedMs, state.durationMs);
            }
        });

        hls.on(window.Hls.Events.ERROR, function (_, data) {
            if (token !== state.playToken || !data || !data.fatal) return;

            // Attempt 1 seamless MSE media recovery if stream was already established
            if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && state.msePlaybackEstablished && state.mseMediaRecoveries < 1) {
                state.mseMediaRecoveries++;
                try {
                    hls.recoverMediaError();
                    return;
                } catch (eRec) {}
            }

            // Attempt 1 silent MSE network recovery if stream was already established (preserve read-ahead buffer)
            if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && state.msePlaybackEstablished && state.mseNetRecoveries < 1) {
                state.mseNetRecoveries++;
                try {
                    hls.startLoad();
                    return;
                } catch (eNet) {}
            }

            // Non-CORS CDN (e.g. 虎牙/極速) or unsupported codec -> only fall back to AVPlay if no other CORS candidate exists
            if (state.callbacks.allowAvPlayFallback !== false && hasAVPlay()) {
                var keepSec = Math.floor((state.lastKnownMs || state.currentMs || 0) / 1000);
                if (keepSec > 5 && state.pendingResumeMs <= 5000) {
                    state.pendingResumeMs = keepSec * 1000;
                    state.pendingIsIntroSkip = false;
                }
                startWatchdog(4500);
                startAvPlayEngine(url, token);
                return;
            }

            clearWatchdog();
            destroyHlsInstance();
            if (state.callbacks.onError) {
                state.callbacks.onError('串流連線失敗：' + String(data.details || '網路錯誤'));
            }
        });

        hls.loadSource(url);
        hls.attachMedia(videoEl);
    }

    function play(url, resumeSec, callbacks) {
        stop();
        var token = ++state.playToken;
        state.url = url;
        state.callbacks = callbacks || {};
        var autoIntroSec = (state.callbacks.introSkipSec && (!resumeSec || resumeSec <= 5))
            ? Math.floor(state.callbacks.introSkipSec)
            : 0;
        state.currentMs = (resumeSec && resumeSec > 5) ? Math.floor(resumeSec * 1000) : 0;
        state.lastKnownMs = state.currentMs;
        state.durationMs = 0;
        state.bufferedMs = 0;
        state.lastDispatchedTargetMs = -1;
        state.resolutionReported = false;
        if (resumeSec && resumeSec > 5) {
            state.pendingResumeMs = Math.floor(resumeSec * 1000);
            state.pendingIsIntroSkip = false;
        } else if (autoIntroSec > 5) {
            state.pendingResumeMs = autoIntroSec * 1000;
            state.pendingIsIntroSkip = true;
        } else {
            state.pendingResumeMs = 0;
            state.pendingIsIntroSkip = false;
        }
        state.ignoreTimeUntil = (resumeSec && resumeSec > 5) ? (Date.now() + 1500) : 0;

        if (state.callbacks.onBufferingStart) state.callbacks.onBufferingStart();

        // Primary on Tizen 9.0 (Chromium 120 Hardware VPU + 4-min RAM Read-Ahead Cache), with automatic AVPlay fallback
        if (hasMseHls()) {
            startWatchdog(5500);
            startMseHardwareEngine(url, resumeSec, token);
            return;
        }

        if (hasAVPlay()) {
            startWatchdog(4500);
            startAvPlayEngine(url, token);
            return;
        }

        startWatchdog(5500);

        // Plain HTML5 fallback
        var avObj = document.getElementById('av-player');
        var videoEl = document.getElementById('html5-player');
        state.mode = 'html5';
        state.isHardwareAccelerated = false;
        if (avObj) avObj.style.display = 'none';
        if (videoEl) {
            videoEl.style.display = 'block';
            bindHtml5Events(videoEl);
            videoEl.src = url;
            videoEl.load();
            if (resumeSec && resumeSec > 5) {
                videoEl.onloadedmetadata = function () {
                    try { videoEl.currentTime = resumeSec; } catch (e) {}
                };
            }
            var p = videoEl.play();
            if (p && typeof p.catch === 'function') {
                p.catch(function () {});
            }
        }
    }

    function togglePlayPause() {
        if (state.mode === 'avplay' && hasAVPlay()) {
            try {
                var avplay = window.webapis.avplay;
                var st = avplay.getState();
                if (st === 'PLAYING') {
                    avplay.pause();
                    state.isPlaying = false;
                } else if (st === 'PAUSED' || st === 'READY') {
                    avplay.play();
                    state.isPlaying = true;
                }
                if (state.callbacks.onStateChange) state.callbacks.onStateChange(state.isPlaying);
            } catch (e) {}
            return state.isPlaying;
        }
        if (state.mode === 'mse-hw' || state.mode === 'html5') {
            var v = document.getElementById('html5-player');
            if (!v) return false;
            if (v.paused) {
                var p = v.play();
                if (p && typeof p.catch === 'function') p.catch(function () {});
                state.isPlaying = true;
            } else {
                v.pause();
                state.isPlaying = false;
            }
            if (state.callbacks.onStateChange) state.callbacks.onStateChange(state.isPlaying);
            return state.isPlaying;
        }
        return false;
    }

    function clampTargetMs(ms) {
        var target = Math.max(0, Math.floor(ms));
        if (state.durationMs > 0) {
            target = Math.min(target, Math.max(0, state.durationMs - 2000));
        }
        return target;
    }

    function dispatchHardwareSeek(targetMs) {
        var target = clampTargetMs(targetMs);
        state.currentMs = target;
        state.lastKnownMs = target;
        state.lastDispatchedTargetMs = target;
        state.seekInFlight = true;
        // Brief 520ms max guard (cleared immediately on 'seeked' / 'onbufferingcomplete' / playhead arrival!)
        state.ignoreTimeUntil = Date.now() + 520;
        if (state.seekFlightTimer) clearTimeout(state.seekFlightTimer);
        state.seekFlightTimer = setTimeout(onSeekFlightSettled, 220);

        if (state.mode === 'avplay' && hasAVPlay()) {
            try {
                var avplay = window.webapis.avplay;
                try {
                    avplay.seekTo(target, function () {
                        state.ignoreTimeUntil = 0;
                        onSeekFlightSettled();
                    }, function () {
                        state.ignoreTimeUntil = 0;
                        onSeekFlightSettled();
                    });
                } catch (e1) {
                    avplay.seekTo(target);
                }
            } catch (e) {
                onSeekFlightSettled();
            }
            return;
        }
        if (state.mode === 'mse-hw' || state.mode === 'html5') {
            var v = document.getElementById('html5-player');
            if (v) {
                try { v.currentTime = target / 1000; } catch (e2) { onSeekFlightSettled(); }
            } else {
                onSeekFlightSettled();
            }
        }
    }

    function seekTo(ms) {
        dispatchHardwareSeek(ms);
    }

    function endScrubWindow() {
        state.scrubEndTimer = null;
        if (state.scrubCommitTimer || state.scrubHadRepeat) return;
        if (state.pendingCoalescedTarget) {
            var finalTarget = state.scrubTargetMs;
            state.pendingCoalescedTarget = false;
            dispatchHardwareSeek(finalTarget);
        }
        state.scrubbing = false;
        state.scrubSteps = 0;
        state.scrubLastDir = 0;
        if (state.callbacks.onScrubCommit) {
            state.callbacks.onScrubCommit(state.currentMs, state.durationMs, state.bufferedMs);
        }
    }

    /**
     * Infuse Direct-Response Scrubbing:
     * - 1st tap (!isRepeat & !seekInFlight): Dispatches seek IMMEDIATELY at 0ms! Zero artificial pause!
     * - Rapid consecutive taps: Accumulates with velocity (10s -> 15s -> 30s -> 60s) and coalesces into ONE clean seek without locking AVPlay!
     * - Long press hold (isRepeat): Glides playhead smoothly across timeline, commits at 0ms on button release!
     */
    function scrubStep(dir, isRepeat) {
        if (!state.scrubbing) {
            state.scrubbing = true;
            state.scrubBaseMs = state.currentMs;
            state.scrubTargetMs = state.currentMs;
            state.scrubSteps = 0;
            state.scrubLastDir = dir;
            state.scrubHadRepeat = false;
        }
        if (dir !== state.scrubLastDir) {
            state.scrubSteps = 0;
            state.scrubLastDir = dir;
        }
        if (isRepeat) {
            state.scrubHadRepeat = true;
        }
        state.scrubSteps++;

        var stepSec = 10;
        if (state.scrubSteps >= 10) stepSec = 60;
        else if (state.scrubSteps >= 6) stepSec = 30;
        else if (state.scrubSteps >= 3) stepSec = 15;

        var nextMs = clampTargetMs(state.scrubTargetMs + dir * stepSec * 1000);
        state.scrubTargetMs = nextMs;
        state.currentMs = nextMs;
        state.lastKnownMs = nextMs;

        var deltaSec = Math.round((state.scrubTargetMs - state.scrubBaseMs) / 1000);
        if (state.callbacks.onScrubUpdate) {
            state.callbacks.onScrubUpdate(state.scrubTargetMs, state.durationMs, deltaSec, state.bufferedMs);
        }

        if (state.scrubCommitTimer) {
            clearTimeout(state.scrubCommitTimer);
            state.scrubCommitTimer = null;
        }
        if (state.scrubEndTimer) {
            clearTimeout(state.scrubEndTimer);
            state.scrubEndTimer = null;
        }

        // First tap while idle -> 0ms INSTANT SEEK!
        if (!isRepeat && state.scrubSteps === 1 && !state.seekInFlight) {
            state.pendingCoalescedTarget = false;
            dispatchHardwareSeek(nextMs);
            state.scrubEndTimer = setTimeout(endScrubWindow, 320);
            return;
        }

        // Subsequent rapid taps or long-press hold -> coalesce cleanly
        state.pendingCoalescedTarget = true;
        var waitMs = isRepeat ? 420 : 150;
        state.scrubCommitTimer = setTimeout(function () {
            state.scrubCommitTimer = null;
            commitScrubNow();
        }, waitMs);
    }

    function onScrubKeyUp() {
        // After a long-press hold, commit the final landing spot immediately at 0ms on key release!
        if (state.scrubbing && state.scrubHadRepeat) {
            commitScrubNow();
        }
    }

    function commitScrubNow() {
        if (!state.scrubbing) return false;
        var target = state.scrubTargetMs;
        var needDispatch = state.pendingCoalescedTarget || target !== state.lastDispatchedTargetMs;
        clearScrub();
        if (needDispatch) {
            dispatchHardwareSeek(target);
        }
        if (state.callbacks.onScrubCommit) {
            state.callbacks.onScrubCommit(target, state.durationMs, state.bufferedMs);
        }
        return true;
    }

    function jumpBy(deltaSec) {
        scrubStep(deltaSec >= 0 ? 1 : -1, false);
    }

    function stop() {
        state.playToken++;
        clearWatchdog();
        clearScrub();
        state.pendingResumeMs = 0;
        state.pendingIsIntroSkip = false;
        state.resolutionReported = false;
        state.msePlaybackEstablished = false;
        state.isPlaying = false;
        state.bufferedMs = 0;
        state.lastDispatchedTargetMs = -1;
        state.mode = 'none';

        // Immediately release 100% of MSE Read-Ahead RAM cache & AVPlay buffers!
        destroyHlsInstance();

        if (hasAVPlay()) {
            try { window.webapis.avplay.stop(); } catch (e) {}
            try { window.webapis.avplay.close(); } catch (e2) {}
        }
        var v = document.getElementById('html5-player');
        if (v) {
            try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e4) {}
        }
    }

    function formatTime(ms) {
        var totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
        var h = Math.floor(totalSec / 3600);
        var m = Math.floor((totalSec % 3600) / 60);
        var s = totalSec % 60;
        var mm = (m < 10 ? '0' : '') + m;
        var ss = (s < 10 ? '0' : '') + s;
        return h > 0 ? (h + ':' + mm + ':' + ss) : (mm + ':' + ss);
    }

    // Always release RAM buffer immediately when user leaves app or powers off TV
    document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
            if (state.callbacks.onBeforeUnloadSave) {
                try { state.callbacks.onBeforeUnloadSave(state.lastKnownMs || state.currentMs, state.durationMs); } catch (e) {}
            }
            stop();
        }
    });
    window.addEventListener('pagehide', function () {
        if (state.callbacks.onBeforeUnloadSave) {
            try { state.callbacks.onBeforeUnloadSave(state.lastKnownMs || state.currentMs, state.durationMs); } catch (e) {}
        }
        stop();
    });
    window.addEventListener('beforeunload', function () {
        if (state.callbacks.onBeforeUnloadSave) {
            try { state.callbacks.onBeforeUnloadSave(state.lastKnownMs || state.currentMs, state.durationMs); } catch (e) {}
        }
        stop();
    });

    window.WHTVPlayer = {
        play: play,
        stop: stop,
        togglePlayPause: togglePlayPause,
        seekTo: seekTo,
        scrubStep: scrubStep,
        onScrubKeyUp: onScrubKeyUp,
        commitScrubNow: commitScrubNow,
        jumpBy: jumpBy,
        formatTime: formatTime,
        getState: function () { return state; },
        hasAVPlay: hasAVPlay,
        hasMseHls: hasMseHls
    };
})(window);
