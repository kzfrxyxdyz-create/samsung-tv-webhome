/* WebHomeTV Lite — Samsung TV Remote & Geometric Spatial Navigation */
(function (window) {
    'use strict';

    var currentEl = null;
    var handlers = {
        onBack: function () {},
        onMedia: function () {},
        onUserActivity: function () {}
    };

    function registerTvKeys() {
        try {
            if (window.tizen && window.tizen.tvinputdevice && window.tizen.tvinputdevice.registerKeyBatch) {
                window.tizen.tvinputdevice.registerKeyBatch([
                    'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop',
                    'MediaFastForward', 'MediaRewind',
                    'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue'
                ]);
            }
        } catch (e) {}
    }

    function getScopeRoot() {
        var player = document.getElementById('player-view');
        if (player && player.style.display !== 'none') {
            var errBox = document.getElementById('player-error');
            if (errBox && errBox.style.display !== 'none') return errBox;
            return document.getElementById('player-osd') || player;
        }
        var modal = document.getElementById('detail-modal');
        if (modal && modal.style.display !== 'none') return modal;
        return document.body;
    }

    function isVisible(el) {
        if (!el || el.disabled) return false;
        var rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        var node = el;
        while (node && node !== document.body) {
            var style = window.getComputedStyle(node);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
            node = node.parentElement;
        }
        return true;
    }

    function getFocusables() {
        var scope = getScopeRoot();
        var candidates = scope.querySelectorAll('.focusable');
        var list = [];
        for (var i = 0; i < candidates.length; i++) {
            var el = candidates[i];
            if (scope === document.body) {
                var activeView = el.closest('.view');
                if (activeView && !activeView.classList.contains('active')) continue;
                if (el.closest('#detail-modal') || el.closest('#player-view')) continue;
            }
            if (isVisible(el)) list.push(el);
        }
        return list;
    }

    function setFocus(el, shouldScroll) {
        if (!el) return;
        if (currentEl && currentEl !== el) {
            currentEl.classList.remove('focused');
        }
        currentEl = el;
        currentEl.classList.add('focused');
        if (el.tagName === 'INPUT') {
            // Keep non-editing until Enter pressed on TV remote
        } else {
            try { el.focus({ preventScroll: true }); } catch (e) {}
        }
        if (shouldScroll !== false) {
            try {
                el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
            } catch (e) {
                try { el.scrollIntoView(false); } catch (e2) {}
            }
        }
    }

    function focusFirstIn(container) {
        if (!container) return;
        var list = container.querySelectorAll('.focusable');
        for (var i = 0; i < list.length; i++) {
            if (isVisible(list[i])) {
                setFocus(list[i]);
                return list[i];
            }
        }
        return null;
    }

    function findNext(dir) {
        var list = getFocusables();
        if (!list.length) return null;
        if (!currentEl || list.indexOf(currentEl) === -1) {
            return list[0];
        }

        var from = currentEl.getBoundingClientRect();
        var fcX = from.left + from.width / 2;
        var fcY = from.top + from.height / 2;

        var best = null;
        var bestScore = Infinity;

        for (var i = 0; i < list.length; i++) {
            var cand = list[i];
            if (cand === currentEl) continue;
            var r = cand.getBoundingClientRect();
            var ccX = r.left + r.width / 2;
            var ccY = r.top + r.height / 2;
            var dx = ccX - fcX;
            var dy = ccY - fcY;

            var valid = false;
            var primary = 0;
            var secondary = 0;

            if (dir === 'right') {
                valid = dx > 6;
                primary = dx;
                secondary = Math.abs(dy);
            } else if (dir === 'left') {
                valid = dx < -6;
                primary = -dx;
                secondary = Math.abs(dy);
            } else if (dir === 'down') {
                valid = dy > 6;
                primary = dy;
                secondary = Math.abs(dx);
            } else if (dir === 'up') {
                valid = dy < -6;
                primary = -dy;
                secondary = Math.abs(dx);
            }
            if (!valid) continue;

            // Strongly prefer aligned elements on the same row/column
            var weight = (dir === 'left' || dir === 'right') ? 3.2 : 2.1;
            var score = primary + secondary * weight;
            if (score < bestScore) {
                bestScore = score;
                best = cand;
            }
        }
        return best;
    }

    function handleKeyDown(ev) {
        var code = ev.keyCode;
        var activeTag = document.activeElement ? document.activeElement.tagName : '';
        var isTyping = activeTag === 'INPUT' || activeTag === 'TEXTAREA';

        handlers.onUserActivity();

        // Samsung Back (10009), Escape (27), Backspace (8 when not typing)
        if (code === 10009 || code === 27 || (code === 8 && !isTyping)) {
            ev.preventDefault();
            if (isTyping && document.activeElement) {
                document.activeElement.blur();
            }
            handlers.onBack();
            return;
        }

        // Media keys on Samsung remote
        if (code === 10252 || code === 415 || code === 19 || code === 413 || code === 417 || code === 412) {
            ev.preventDefault();
            handlers.onMedia(code);
            return;
        }

        // While typing inside an input, allow left/right/enter to behave naturally
        if (isTyping) {
            if (code === 13) {
                document.activeElement.blur();
                if (currentEl) {
                    var submitEv = new CustomEvent('whtv-input-enter', { bubbles: true });
                    currentEl.dispatchEvent(submitEv);
                }
            }
            return;
        }

        if (code === 37 || code === 38 || code === 39 || code === 40) {
            ev.preventDefault();
            var dirMap = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' };
            var dir = dirMap[code];

            // Let player hook left/right for quick seek when OSD hidden
            if (handlers.onArrowOverride && handlers.onArrowOverride(dir)) {
                return;
            }

            var next = findNext(dir);
            if (next) setFocus(next);
            return;
        }

        if (code === 13) {
            ev.preventDefault();
            if (currentEl) {
                if (currentEl.tagName === 'INPUT') {
                    currentEl.focus();
                } else {
                    currentEl.click();
                }
            }
        }
    }

    function init(opts) {
        if (opts) {
            if (opts.onBack) handlers.onBack = opts.onBack;
            if (opts.onMedia) handlers.onMedia = opts.onMedia;
            if (opts.onUserActivity) handlers.onUserActivity = opts.onUserActivity;
            if (opts.onArrowOverride) handlers.onArrowOverride = opts.onArrowOverride;
        }
        registerTvKeys();
        document.addEventListener('keydown', handleKeyDown);
    }

    function exitApp() {
        try {
            if (window.tizen && window.tizen.application) {
                window.tizen.application.getCurrentApplication().exit();
                return;
            }
        } catch (e) {}
    }

    window.WHTVNav = {
        init: init,
        setFocus: setFocus,
        getCurrent: function () { return currentEl; },
        focusFirstIn: focusFirstIn,
        exitApp: exitApp
    };
})(window);
