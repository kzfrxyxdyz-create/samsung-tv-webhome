/* WebHomeTV Lite — Tizen AVPlay Engine with HTML5 <video> fallback */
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
        durationMs: 0,
        url: '',
        callbacks: {},
        watchdog: null,
        html5Bound: false
    };

    function clearWatchdog() {
        if (state.watchdog) {
            clearTimeout(state.watchdog);
            state.watchdog = null;
        }
    }

    function startWatchdog() {
        clearWatchdog();
        state.watchdog = setTimeout(function () {
            if (state.callbacks.onError) {
                state.callbacks.onError('播放連線逾時（15秒），建議切換其他片源');
            }
        }, 15000);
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
        });
        videoEl.addEventListener('pause', function () {
            state.isPlaying = false;
            if (state.callbacks.onStateChange) state.callbacks.onStateChange(false);
        });
        videoEl.addEventListener('timeupdate', function () {
            state.currentMs = Math.floor((videoEl.currentTime || 0) * 1000);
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
        state.currentMs = 0;
        state.durationMs = 0;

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
                    avplay.setStreamingProperty('ADAPTIVE_INFO', 'FIXED_MAX_RESOLUTION=3840x2160');
                } catch (e) {}
                try {
                    avplay.setBufferingParam('PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_SIZE_IN_SECOND', 3);
                    avplay.setBufferingParam('PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', 5);
                } catch (e) {}

                avplay.setListener({
                    onbufferingstart: function () {
                        if (state.callbacks.onBufferingStart) state.callbacks.onBufferingStart();
                    },
                    onbufferingprogress: function (percent) {
                        if (state.callbacks.onBufferingProgress) state.callbacks.onBufferingProgress(percent);
                    },
                    onbufferingcomplete: function () {
                        clearWatchdog();
                        if (state.callbacks.onBufferingComplete) state.callbacks.onBufferingComplete();
                    },
                    oncurrentplaytime: function (currentTimeMs) {
                        clearWatchdog();
                        state.currentMs = currentTimeMs || 0;
                        try { state.durationMs = avplay.getDuration() || 0; } catch (e) {}
                        if (state.callbacks.onTimeUpdate) {
                            state.callbacks.onTimeUpdate(state.currentMs, state.durationMs);
                        }
                    },
                    onstreamcompleted: function () {
                        clearWatchdog();
                        state.isPlaying = false;
                        if (state.callbacks.onEnded) state.callbacks.onEnded();
                    },
                    onerror: function (errType) {
                        clearWatchdog();
                        state.isPlaying = false;
                        if (state.callbacks.onError) {
                            state.callbacks.onError('播放器錯誤：' + String(errType || '未知錯誤'));
                        }
                    }
                });

                avplay.prepareAsync(function () {
                    clearWatchdog();
                    try { state.durationMs = avplay.getDuration() || 0; } catch (e) {}
                    if (resumeSec && resumeSec > 5 && (!state.durationMs || resumeSec * 1000 < state.durationMs - 10000)) {
                        try { avplay.seekTo(Math.floor(resumeSec * 1000)); } catch (e) {}
                    }
                    try {
                        avplay.play();
                        state.isPlaying = true;
                        if (state.callbacks.onBufferingComplete) state.callbacks.onBufferingComplete();
                        if (state.callbacks.onStateChange) state.callbacks.onStateChange(true);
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

        // Desktop HTML5 fallback (for preview/testing outside TV)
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
        var target = Math.max(0, ms);
        if (state.durationMs > 0) {
            target = Math.min(target, Math.max(0, state.durationMs - 2000));
        }
        if (state.mode === 'avplay' && hasAVPlay()) {
            try {
                window.webapis.avplay.seekTo(Math.floor(target));
                state.currentMs = Math.floor(target);
            } catch (e) {}
            return;
        }
        if (state.mode === 'html5') {
            var v = document.getElementById('html5-player');
            if (v) {
                try { v.currentTime = target / 1000; } catch (e) {}
                state.currentMs = Math.floor(target);
            }
        }
    }

    function jumpBy(deltaSec) {
        seekTo(state.currentMs + deltaSec * 1000);
    }

    function stop() {
        clearWatchdog();
        state.isPlaying = false;
        if (hasAVPlay()) {
            try { window.webapis.avplay.stop(); } catch (e) {}
            try { window.webapis.avplay.close(); } catch (e) {}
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

    window.WHTVPlayer = {
        play: play,
        stop: stop,
        togglePlayPause: togglePlayPause,
        seekTo: seekTo,
        jumpBy: jumpBy,
        formatTime: formatTime,
        getState: function () { return state; },
        hasAVPlay: hasAVPlay
    };
})(window);
