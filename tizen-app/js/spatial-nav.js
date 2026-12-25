/* WebHomeTV Lite v2 — Fast Zone-Aware Samsung TV Remote Navigation */
(function (window) {
    'use strict';

    var currentEl = null;
    var handlers = {
        onBack: function () {},
        onMedia: function () {},
        onUserActivity: function () {},
        onFocusChange: null,
        onArrowOverride: null,
        onArrowUpOverride: null,
        onEnterOverride: null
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

    function isFastVisible(el) {
        return !!(el && !el.disabled && el.offsetParent !== null);
    }

    function getOverlayMode() {
        var player = document.getElementById('player-view');
        if (player && player.style.display !== 'none') {
            var errBox = document.getElementById('player-error');
            if (errBox && errBox.style.display !== 'none') return { mode: 'overlay', root: errBox };
            return { mode: 'overlay', root: document.getElementById('player-osd') || player };
        }
        var modal = document.getElementById('detail-modal');
        if (modal && modal.style.display !== 'none') return { mode: 'overlay', root: modal };
        return { mode: 'main', root: null };
    }

    function getActiveViewEl() {
        return document.querySelector('.view.active');
    }

    function getVisibleFocusablesIn(container) {
        if (!container) return [];
        var raw = container.querySelectorAll('.focusable');
        var out = [];
        for (var i = 0; i < raw.length; i++) {
            if (isFastVisible(raw[i])) out.push(raw[i]);
        }
        return out;
    }

    function ensureVisible(el) {
        if (!el) return;

        // Horizontal scroll inside .poster-row or .filter-pills (instant, zero jitter)
        var hScroller = el.closest('.poster-row, .filter-pills');
        if (hScroller) {
            var sRect = hScroller.getBoundingClientRect();
            var eRect = el.getBoundingClientRect();
            var hPad = 48;
            if (eRect.left < sRect.left + hPad) {
                hScroller.scrollLeft -= (sRect.left + hPad - eRect.left);
            } else if (eRect.right > sRect.right - hPad) {
                hScroller.scrollLeft += (eRect.right - (sRect.right - hPad));
            }
        }

        // Vertical scroll inside #app-main or #detail-modal (instant, zero jitter)
        var vScroller = el.closest('#detail-modal') || el.closest('#app-main');
        if (vScroller) {
            var vRect = vScroller.getBoundingClientRect();
            var elRect = el.getBoundingClientRect();
            var topPad = 44;
            var botPad = 54;
            if (elRect.top < vRect.top + topPad) {
                vScroller.scrollTop -= (vRect.top + topPad - elRect.top);
            } else if (elRect.bottom > vRect.bottom - botPad) {
                vScroller.scrollTop += (elRect.bottom - (vRect.bottom - botPad));
            }
        }
    }

    function setFocus(el, shouldScroll) {
        if (!el) return;
        if (currentEl && currentEl !== el) {
            currentEl.classList.remove('focused');
        }
        currentEl = el;
        currentEl.classList.add('focused');
        if (shouldScroll !== false) {
            ensureVisible(el);
        }
        if (handlers.onFocusChange) {
            try { handlers.onFocusChange(currentEl); } catch (e) {}
        }
    }

    function focusFirstIn(container) {
        var list = getVisibleFocusablesIn(container);
        if (list.length) {
            setFocus(list[0], false);
            return list[0];
        }
        return null;
    }

    function pickBest(fromEl, candidates, dir) {
        if (!candidates.length) return null;
        var from = fromEl.getBoundingClientRect();
        var fcX = from.left + from.width / 2;
        var fcY = from.top + from.height / 2;
        var best = null;
        var bestScore = Infinity;

        for (var i = 0; i < candidates.length; i++) {
            var cand = candidates[i];
            if (cand === fromEl) continue;
            var r = cand.getBoundingClientRect();
            var ccX = r.left + r.width / 2;
            var ccY = r.top + r.height / 2;
            var dx = ccX - fcX;
            var dy = ccY - fcY;

            var valid = false;
            var primary = 0;
            var secondary = 0;

            if (dir === 'right') {
                valid = dx > 4;
                primary = dx;
                secondary = Math.abs(dy);
            } else if (dir === 'left') {
                valid = dx < -4;
                primary = -dx;
                secondary = Math.abs(dy);
            } else if (dir === 'down') {
                valid = dy > 10;
                primary = dy;
                secondary = Math.abs(dx);
            } else if (dir === 'up') {
                valid = dy < -10;
                primary = -dy;
                secondary = Math.abs(dx);
            }
            if (!valid) continue;

            var weight = (dir === 'left' || dir === 'right') ? 4.0 : 1.6;
            var score = primary + secondary * weight;
            if (score < bestScore) {
                bestScore = score;
                best = cand;
            }
        }
        return best;
    }

    function findRowContainer(el) {
        return el.closest('.poster-row, .filter-pills, .hero-actions, .search-bar-row, .setting-actions, .detail-actions, .pill-row, .osd-controls, .error-actions');
    }

    function moveMain(dir) {
        var topbar = document.getElementById('topbar');
        var activeView = getActiveViewEl();
        var inTopbar = currentEl && topbar && topbar.contains(currentEl);

        if (inTopbar) {
            var navBtns = getVisibleFocusablesIn(topbar);
            if (dir === 'left' || dir === 'right') {
                var idx = navBtns.indexOf(currentEl);
                if (idx !== -1) {
                    var nextIdx = dir === 'right' ? idx + 1 : idx - 1;
                    if (nextIdx >= 0 && nextIdx < navBtns.length) {
                        setFocus(navBtns[nextIdx], false);
                    }
                }
                return;
            }
            if (dir === 'down') {
                var appMain = document.getElementById('app-main');
                if (appMain) appMain.scrollTop = 0;
                var first = focusFirstIn(activeView);
                if (first) ensureVisible(first);
                return;
            }
            return;
        }

        // Inside content (#app-main)
        if (!currentEl || !activeView || !activeView.contains(currentEl)) {
            focusFirstIn(activeView || topbar);
            return;
        }

        var viewItems = getVisibleFocusablesIn(activeView);
        if (dir === 'left' || dir === 'right') {
            var row = findRowContainer(currentEl);
            if (row) {
                var siblings = getVisibleFocusablesIn(row);
                var sIdx = siblings.indexOf(currentEl);
                if (sIdx !== -1) {
                    var targetIdx = dir === 'right' ? sIdx + 1 : sIdx - 1;
                    if (targetIdx >= 0 && targetIdx < siblings.length) {
                        setFocus(siblings[targetIdx]);
                    }
                }
                return;
            }
            // Grid left/right: restrict strictly to same visual row band (±60px Y)
            var fromRect = currentEl.getBoundingClientRect();
            var fcY = fromRect.top + fromRect.height / 2;
            var sameBand = viewItems.filter(function (el) {
                var r = el.getBoundingClientRect();
                return Math.abs((r.top + r.height / 2) - fcY) < 60;
            });
            var gridNext = pickBest(currentEl, sameBand, dir);
            if (gridNext) setFocus(gridNext);
            return;
        }

        if (dir === 'up') {
            var above = pickBest(currentEl, viewItems, 'up');
            if (above) {
                setFocus(above);
            } else {
                // Only jump to topbar when there is NOTHING above in the active view!
                var activeTab = topbar ? topbar.querySelector('.nav-btn.active') : null;
                setFocus(activeTab || (topbar ? topbar.querySelector('.nav-btn') : null), false);
            }
            return;
        }

        if (dir === 'down') {
            var below = pickBest(currentEl, viewItems, 'down');
            if (below) setFocus(below);
        }
    }

    function moveOverlay(root, dir) {
        var list = getVisibleFocusablesIn(root);
        if (!list.length) return;
        if (!currentEl || !root.contains(currentEl)) {
            setFocus(list[0]);
            return;
        }
        var next = pickBest(currentEl, list, dir);
        if (next) setFocus(next);
    }

    function clearFocusVisual() {
        if (currentEl) {
            currentEl.classList.remove('focused');
            currentEl = null;
        }
        if (handlers.onFocusChange) {
            try { handlers.onFocusChange(null); } catch (e) {}
        }
    }

    function handleKeyDown(ev) {
        var code = ev.keyCode;
        var activeTag = document.activeElement ? document.activeElement.tagName : '';
        var isTyping = activeTag === 'INPUT' || activeTag === 'TEXTAREA';

        if (code === 10009 || code === 27 || (code === 8 && !isTyping)) {
            ev.preventDefault();
            if (isTyping && document.activeElement) {
                document.activeElement.blur();
            }
            handlers.onBack();
            return;
        }

        if (code === 10252 || code === 415 || code === 19 || code === 413 || code === 417 || code === 412) {
            ev.preventDefault();
            handlers.onMedia(code);
            return;
        }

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

            if (handlers.onArrowOverride && handlers.onArrowOverride(dir, !!ev.repeat)) {
                return;
            }

            handlers.onUserActivity();
            var ov = getOverlayMode();
            if (ov.mode === 'overlay') {
                moveOverlay(ov.root, dir);
            } else {
                moveMain(dir);
            }
            return;
        }

        if (code === 13) {
            ev.preventDefault();
            if (handlers.onEnterOverride && handlers.onEnterOverride()) {
                return;
            }
            handlers.onUserActivity();
            if (currentEl) {
                if (currentEl.tagName === 'INPUT') {
                    currentEl.focus();
                } else {
                    currentEl.click();
                }
            }
        }
    }

    function handleKeyUp(ev) {
        var code = ev.keyCode;
        if (!handlers.onArrowUpOverride) return;
        if (code === 37 || code === 412) {
            handlers.onArrowUpOverride('left');
        } else if (code === 39 || code === 417) {
            handlers.onArrowUpOverride('right');
        }
    }

    function init(opts) {
        if (opts) {
            if (opts.onBack) handlers.onBack = opts.onBack;
            if (opts.onMedia) handlers.onMedia = opts.onMedia;
            if (opts.onUserActivity) handlers.onUserActivity = opts.onUserActivity;
            if (opts.onFocusChange) handlers.onFocusChange = opts.onFocusChange;
            if (opts.onArrowOverride) handlers.onArrowOverride = opts.onArrowOverride;
            if (opts.onArrowUpOverride) handlers.onArrowUpOverride = opts.onArrowUpOverride;
            if (opts.onEnterOverride) handlers.onEnterOverride = opts.onEnterOverride;
        }
        registerTvKeys();
        document.addEventListener('keydown', handleKeyDown);
        document.addEventListener('keyup', handleKeyUp);
    }

    function exitApp() {
        try {
            if (window.tizen && window.tizen.application) {
                window.tizen.application.getCurrentApplication().exit();
            }
        } catch (e) {}
    }

    window.WHTVNav = {
        init: init,
        setFocus: setFocus,
        clearFocusVisual: clearFocusVisual,
        getCurrent: function () { return currentEl; },
        focusFirstIn: focusFirstIn,
        exitApp: exitApp
    };
})(window);
