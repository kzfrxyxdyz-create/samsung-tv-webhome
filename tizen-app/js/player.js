/* WebHomeTV Lite v2 — Tizen AVPlay Engine with Instant Virtual Scrubbing */
(function (window) {
    'use strict';

    var hasAVPlay = function () {
        return typeof window.webapis !== 'undefined' &&
               window.webapis &&
               window.webapis.avplay;
    };

    var state = {
        mode: 'none', // 'avplay' | 'html5'
        isPlaying: false,
        currentMs: 0,
        lastKnownMs: 0,
        durationMs: 0,
        pendingResumeMs: 0,
        pendingIsIntroSkip: false,
        resolutionReported: false,
        url: '',
        callbacks: {},
        watchdog: null,
        html5Bound: false,
        // Instant virtual scrubbing state (prevents AVPlay HLS buffer lock)
        scrubbing: false,
        scrubTargetMs: 0,
        scrubBaseMs: 0,
        scrubSteps: 0,
        scrubLastDir: 0,
        scrubHadRepeat: false,
        scrubCommitTimer: null,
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
        state.scrubbing = false;
        state.scrubSteps = 0;
        state.scrubLastDir = 0;
        state.scrubHadRepeat = false;
    }

    function startWatchdog() {
        clearWatchdog();
        state.watchdog = setTimeout(function () {
            if (state.callbacks.onError) {
                state.callbacks.onError('連線逾時（18秒）');
            }
        }, 18000);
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
            } else if (state.mode === 'html5') {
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
        state.pendingResumeMs = 0;
        state.pendingIsIntroSkip = false;
        // Wait a tiny beat inside PLAYING state so Tizen HLS AVPlay honors seekTo reliably
        setTimeout(function () {
            if (!state.isPlaying) return;
            seekTo(target);
            if (isIntro && state.callbacks.onIntroSkipped) {
                state.callbacks.onIntroSkipped(Math.round(target / 1000));
            } else if (!isIntro && state.callbacks.onResumed) {
                state.callbacks.onResumed(target, state.durationMs);
            }
        }, 120);
    }

    function bindHtml5Events(videoEl) {
        if (state.html5Bound || !videoEl) return;
        state.html5Bound = true;

        videoEl.addEventListener('waiting', function () {
            if (state.callbacks.onBufferingStart) state.callbacks.onBufferingStart();
        });
        videoEl.addEventListener('playing', function () {
            clearWatchdog();
            state.isPlaying = true;
            if (state.callbacks.onBufferingComplete) state.callbacks.onBufferingComplete();
            if (state.callbacks.onStateChange) state.callbacks.onStateChange(true);
            applyPendingResume();
        });
        videoEl.addEventListener('pause', function () {
            state.isPlaying = false;
            if (state.callbacks.onStateChange) state.callbacks.onStateChange(false);
        });
        videoEl.addEventListener('timeupdate', function () {
            if (state.scrubbing || Date.now() < state.ignoreTimeUntil) return;
            state.currentMs = Math.floor((videoEl.currentTime || 0) * 1000);
            state.lastKnownMs = state.currentMs;
            state.durationMs = isFinite(videoEl.duration) ? Math.floor(videoEl.duration * 1000) : 0;
            if (state.callbacks.onTimeUpdate) state.callbacks.onTimeUpdate(state.currentMs, state.durationMs);
        });
        videoEl.addEventListener('ended', function () {
            state.isPlaying = false;
            if (state.callbacks.onEnded) state.callbacks.onEnded();
        });
        videoEl.addEventListener('error', function () {
            clearWatchdog();
            if (state.callbacks.onError) {
                state.callbacks.onError('瀏覽器無法直接解碼此串流（在三星電視上會自動改用硬體播放器 AVPlay）');
            }
        });
    }

    function play(url, resumeSec, callbacks) {
        stop();
        state.url = url;
        state.callbacks = callbacks || {};
        var autoIntroSec = (state.callbacks.introSkipSec && (!resumeSec || resumeSec <= 5))
            ? Math.floor(state.callbacks.introSkipSec)
            : 0;
        state.currentMs = (resumeSec && resumeSec > 5) ? Math.floor(resumeSec * 1000) : 0;
        state.lastKnownMs = state.currentMs;
        state.durationMs = 0;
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
        state.ignoreTimeUntil = (resumeSec && resumeSec > 5) ? (Date.now() + 2500) : 0;

        var avObj = document.getElementById('av-player');
        var videoEl = document.getElementById('html5-player');

        if (state.callbacks.onBufferingStart) state.callbacks.onBufferingStart();
        startWatchdog();

        if (hasAVPlay()) {
            state.mode = 'avplay';
            if (avObj) avObj.style.display = 'block';
            if (videoEl) videoEl.style.display = 'none';

            try {
                var avplay = window.webapis.avplay;
                try { avplay.close(); } catch (e) {}

                avplay.open(url);
                avplay.setDisplayRect(0, 0, 1920, 1080);
                try { avplay.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch (e) {}
                try {
                    avplay.setStreamingProperty('ADAPTIVE_INFO', 'FIXED_MAX_RESOLUTION=3840x2160|STARTBITRATE=HIGHEST');
                } catch (e) {
                    try { avplay.setStreamingProperty('ADAPTIVE_INFO', 'FIXED_MAX_RESOLUTION=3840x2160'); } catch (e2) {}
                }
                try {
                    // Sweet spot for Samsung ARMv7 TV: fast resume after seek without risking OOM crash
                    avplay.setBufferingParam('PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_SIZE_IN_SECOND', 2);
                    avplay.setBufferingParam('PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', 2);
                } catch (e) {}
                try {
                    avplay.setStreamingProperty('PREBUFFER_MODE', '10');
                } catch (e) {}

                avplay.setListener({
                    onbufferingstart: function () {
                        if (state.callbacks.onBufferingStart) state.callbacks.onBufferingStart();
                    },
                    onbufferingprogress: function (percent) {
                        if (percent && percent > 0) clearWatchdog();
                        if (state.callbacks.onBufferingProgress) state.callbacks.onBufferingProgress(percent);
                    },
                    onbufferingcomplete: function () {
                        clearWatchdog();
                        if (state.callbacks.onBufferingComplete) state.callbacks.onBufferingComplete();
                        if (state.isPlaying) {
                            detectVideoResolution();
                            applyPendingResume();
                        }
                    },
                    oncurrentplaytime: function (currentTimeMs) {
                        clearWatchdog();
                        try {
                            var d = avplay.getDuration();
                            if (d && d > 0) state.durationMs = d;
                        } catch (e) {}
                        if (!state.resolutionReported) {
                            detectVideoResolution();
                        }
                        if (state.pendingResumeMs > 5000) {
                            applyPendingResume();
                            return;
                        }
                        if (state.scrubbing || Date.now() < state.ignoreTimeUntil) return;
                        state.currentMs = currentTimeMs || 0;
                        state.lastKnownMs = state.currentMs;
                        if (state.callbacks.onTimeUpdate) {
                            state.callbacks.onTimeUpdate(state.currentMs, state.durationMs);
                        }
                    },
                    onstreamcompleted: function () {
                        clearWatchdog();
                        clearScrub();
                        state.isPlaying = false;
                        if (state.callbacks.onEnded) state.callbacks.onEnded();
                    },
                    onerror: function (errType) {
                        clearWatchdog();
                        clearScrub();
                        state.isPlaying = false;
                        if (state.callbacks.onError) {
                            state.callbacks.onError('播放器錯誤：' + String(errType || '未知錯誤'));
                        }
                    }
                });

                avplay.prepareAsync(function () {
                    clearWatchdog();
                    try { state.durationMs = avplay.getDuration() || 0; } catch (e) {}
                    try {
                        // Start playback FIRST on Tizen HLS; applyPendingResume seeks once PLAYING!
                        avplay.play();
                        state.isPlaying = true;
                        if (state.callbacks.onBufferingComplete) state.callbacks.onBufferingComplete();
                        if (state.callbacks.onStateChange) state.callbacks.onStateChange(true);
                        if (state.pendingResumeMs > 5000) {
                            // Backup trigger in case onbufferingcomplete already fired
                            setTimeout(applyPendingResume, 450);
                        }
                    } catch (e) {
                        if (state.callbacks.onError) state.callbacks.onError('啟動播放失敗：' + e.message);
                    }
                }, function (err) {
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
            return;
        }

        // Desktop HTML5 fallback
        state.mode = 'html5';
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
        if (state.mode === 'html5') {
            var v = document.getElementById('html5-player');
            if (!v) return false;
            if (v.paused) {
                v.play();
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

    function seekTo(ms) {
        var target = Math.max(0, Math.floor(ms));
        if (state.durationMs > 0) {
            target = Math.min(target, Math.max(0, state.durationMs - 2000));
        }
        state.currentMs = target;
        state.lastKnownMs = target;
        state.ignoreTimeUntil = Date.now() + 1400;

        if (state.mode === 'avplay' && hasAVPlay()) {
            try {
                var avplay = window.webapis.avplay;
                try {
                    avplay.seekTo(target, function () {
                        state.ignoreTimeUntil = 0;
                    }, function () {
                        state.ignoreTimeUntil = 0;
                    });
                } catch (e1) {
                    avplay.seekTo(target);
                }
            } catch (e) {}
            return;
        }
        if (state.mode === 'html5') {
            var v = document.getElementById('html5-player');
            if (v) {
                try { v.currentTime = target / 1000; } catch (e) {}
            }
        }
    }

    /**
     * Instant virtual scrubbing with tap / rapid-tap / hold-and-release support:
     * - Single tap: commits quickly (260ms) so there's almost zero pause.
     * - Rapid taps: resets window smoothly and accelerates (10s -> 15s -> 30s -> 60s).
     * - Long press (hold): scrubs rapidly, then commits at 0ms the instant you release!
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

        var nextMs = state.scrubTargetMs + dir * stepSec * 1000;
        nextMs = Math.max(0, nextMs);
        if (state.durationMs > 0) {
            nextMs = Math.min(nextMs, Math.max(0, state.durationMs - 2000));
        }
        state.scrubTargetMs = nextMs;
        state.currentMs = nextMs;
        state.lastKnownMs = nextMs;

        var deltaSec = Math.round((state.scrubTargetMs - state.scrubBaseMs) / 1000);
        if (state.callbacks.onScrubUpdate) {
            state.callbacks.onScrubUpdate(state.scrubTargetMs, state.durationMs, deltaSec);
        }

        if (state.scrubCommitTimer) clearTimeout(state.scrubCommitTimer);
        var waitMs = isRepeat ? 450 : 260;
        state.scrubCommitTimer = setTimeout(function () {
            commitScrubNow();
        }, waitMs);
    }

    function onScrubKeyUp() {
        // After a long-press hold, commit the seek immediately (0ms delay!) on release
        if (state.scrubbing && state.scrubHadRepeat) {
            commitScrubNow();
        }
    }

    function commitScrubNow() {
        if (!state.scrubbing) return false;
        var target = state.scrubTargetMs;
        clearScrub();
        if (state.callbacks.onScrubCommit) {
            state.callbacks.onScrubCommit(target, state.durationMs);
        }
        seekTo(target);
        return true;
    }

    function jumpBy(deltaSec) {
        scrubStep(deltaSec >= 0 ? 1 : -1);
    }

    function stop() {
        clearWatchdog();
        clearScrub();
        state.pendingResumeMs = 0;
        state.pendingIsIntroSkip = false;
        state.resolutionReported = false;
        state.isPlaying = false;
        if (hasAVPlay()) {
            try { window.webapis.avplay.stop(); } catch (e) {}
            try { window.webapis.avplay.close(); } catch (e) {}
        }
        if (window.WHTVM3u8Cleaner && typeof window.WHTVM3u8Cleaner.cleanupTempM3u8 === 'function') {
            try { window.WHTVM3u8Cleaner.cleanupTempM3u8(); } catch (e) {}
        }
        var v = document.getElementById('html5-player');
        if (v) {
            try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {}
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

    // Always release AVPlay RAM buffer immediately when user leaves app or switches away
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
        hasAVPlay: hasAVPlay
    };
})(window);
