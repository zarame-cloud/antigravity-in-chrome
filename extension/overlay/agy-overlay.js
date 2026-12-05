/**
 * Agy in Chrome v2 - Cursor & Luminous Veil Overlay Controller
 * Adapted from confirmed design (agy-chrome-cursor-overlay/agy-overlay.js) for CDP isolated-world injection:
 * - Closed Shadow DOM (mode: 'closed') and aria-hidden="true" on host element
 * - Hovering status pill support (hover())
 * - 300ms default cursor move + 3000ms cursor idle auto-hide
 * - Immediate hide/show for screenshots (setScreenshotHidden)
 * - Heartbeat watchdog for cleanup when debugger detaches externally (e.g. canceled_by_user)
 */
(function (root) {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';

  var DEFAULT_CONFIG = {
    bannerText: 'Antigravityがここで作業しています',
    veilOpacity: 0.34,
    veilDepthPx: 39,
    lightVeilOpacity: 0.62,
    lightVeilDepthPx: 44,
    adaptiveVeil: true,
    frameBreath: true,
    edgeSpreadPx: 2.8,
    glowIntensity: 0.85,
    dragExitMode: 'fade',
    fadeMs: 150,
    statusHoldMs: 400,
    dragExitMs: 200,
    moveDurationMs: 300,
    cursorIdleHideMs: 3000,
    useShadowDom: true,
    contained: false,
    cssText: ''
  };

  function parseRgbColor(str) {
    if (!str || typeof str !== 'string') return null;
    var m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(str.trim());
    if (!m) return null;
    var a = m[4] !== undefined ? parseFloat(m[4]) : 1;
    if (!(a > 0.05)) return null;
    return { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]), a: a };
  }

  function detectIsLightPage() {
    try {
      var candidates = [document.body, document.documentElement];
      for (var i = 0; i < candidates.length; i++) {
        var el = candidates[i];
        if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') continue;
        var bg = parseRgbColor(window.getComputedStyle(el).backgroundColor);
        if (bg) {
          var lum = (0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b) / 255;
          return lum >= 0.55;
        }
      }
      if (document.documentElement && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        var cs = String(window.getComputedStyle(document.documentElement).colorScheme || '').toLowerCase();
        var prefersDark =
          typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
        if (cs.indexOf('dark') !== -1 && (cs.indexOf('light') === -1 || prefersDark)) {
          return false;
        }
      }
    } catch (e) {
      // Fall back to light page canvas.
    }
    return true;
  }

  function mergeConfig(base, override) {
    var out = {};
    var key;
    for (key in base) {
      if (Object.prototype.hasOwnProperty.call(base, key)) {
        out[key] = base[key];
      }
    }
    if (override) {
      for (key in override) {
        if (Object.prototype.hasOwnProperty.call(override, key) && override[key] !== undefined) {
          out[key] = override[key];
        }
      }
    }
    return out;
  }

  function buildPointerSvg(uid, edgeSpreadPx, glowIntensity) {
    var outerStroke = (edgeSpreadPx * 1.95).toFixed(2);
    var innerStroke = (edgeSpreadPx * 1.15).toFixed(2);
    var blurOuter = Math.max(0.9, edgeSpreadPx * 0.62).toFixed(2);
    var blurInner = Math.max(0.4, edgeSpreadPx * 0.28).toFixed(2);
    var opOuter = (glowIntensity * 0.88).toFixed(2);
    var opInner = glowIntensity.toFixed(2);
    var opMid = (glowIntensity * 0.52).toFixed(2);

    return (
      '<svg width="42" height="44" viewBox="-8 -8 42 44" fill="none" xmlns="http://www.w3.org/2000/svg" ' +
      'style="display:block; transform: translate(-11.2px, -10.4px); overflow:visible;">' +
      '<defs>' +
      '<linearGradient id="agyEdgeA_' + uid + '" x1="2" y1="2" x2="21" y2="23" gradientUnits="userSpaceOnUse">' +
      '<stop offset="0%" stop-color="#EA4335"/>' +
      '<stop offset="32%" stop-color="#FBBC04"/>' +
      '<stop offset="66%" stop-color="#34A853"/>' +
      '<stop offset="100%" stop-color="#4285F4"/>' +
      '</linearGradient>' +
      '<linearGradient id="agyEdgeB_' + uid + '" x1="22" y1="6" x2="2" y2="22" gradientUnits="userSpaceOnUse">' +
      '<stop offset="0%" stop-color="#4285F4"/>' +
      '<stop offset="50%" stop-color="#8B5CF6"/>' +
      '<stop offset="100%" stop-color="#EA4335"/>' +
      '</linearGradient>' +
      '<filter id="agyBlurOut_' + uid + '" x="-60%" y="-60%" width="220%" height="220%">' +
      '<feGaussianBlur stdDeviation="' + blurOuter + '"/>' +
      '</filter>' +
      '<filter id="agyBlurIn_' + uid + '" x="-60%" y="-60%" width="220%" height="220%">' +
      '<feGaussianBlur stdDeviation="' + blurInner + '"/>' +
      '</filter>' +
      '</defs>' +
      '<path d="M3.2 2.4L21.4 13.8C22.4 14.4 22.0 15.9 20.9 16.0L13.4 16.8L9.9 23.8C9.4 24.8 7.9 24.6 7.7 23.5L2.4 3.7C2.2 2.8 2.5 2.0 3.2 2.4Z" ' +
      'fill="none" stroke="url(#agyEdgeA_' + uid + ')" stroke-width="' + outerStroke + '" stroke-linejoin="round" ' +
      'filter="url(#agyBlurOut_' + uid + ')" opacity="' + opOuter + '"/>' +
      '<path d="M3.2 2.4L21.4 13.8C22.4 14.4 22.0 15.9 20.9 16.0L13.4 16.8L9.9 23.8C9.4 24.8 7.9 24.6 7.7 23.5L2.4 3.7C2.2 2.8 2.5 2.0 3.2 2.4Z" ' +
      'fill="none" stroke="url(#agyEdgeB_' + uid + ')" stroke-width="' + innerStroke + '" stroke-linejoin="round" ' +
      'filter="url(#agyBlurIn_' + uid + ')" opacity="' + opMid + '"/>' +
      '<path d="M3.2 2.4L21.4 13.8C22.4 14.4 22.0 15.9 20.9 16.0L13.4 16.8L9.9 23.8C9.4 24.8 7.9 24.6 7.7 23.5L2.4 3.7C2.2 2.8 2.5 2.0 3.2 2.4Z" ' +
      'fill="none" stroke="url(#agyEdgeA_' + uid + ')" stroke-width="' + innerStroke + '" stroke-linejoin="round" ' +
      'filter="url(#agyBlurIn_' + uid + ')" opacity="' + opInner + '"/>' +
      '<path d="M3.2 2.4L21.4 13.8C22.4 14.4 22.0 15.9 20.9 16.0L13.4 16.8L9.9 23.8C9.4 24.8 7.9 24.6 7.7 23.5L2.4 3.7C2.2 2.8 2.5 2.0 3.2 2.4Z" ' +
      'fill="#FFFFFF" stroke="#0F172A" stroke-width="1.5" stroke-linejoin="round"/>' +
      '</svg>'
    );
  }

  function buildBannerSparkSvg(uid) {
    return (
      '<svg width="19.5" height="19.5" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" style="flex-shrink:0;">' +
      '<defs>' +
      '<linearGradient id="agySpark_' + uid + '" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">' +
      '<stop offset="0%" stop-color="#EA4335"/>' +
      '<stop offset="33%" stop-color="#FBBC04"/>' +
      '<stop offset="66%" stop-color="#34A853"/>' +
      '<stop offset="100%" stop-color="#4285F4"/>' +
      '</linearGradient>' +
      '</defs>' +
      '<path d="M12 1.5C12.8 7.5 16.5 11.2 22.5 12C16.5 12.8 12.8 16.5 12 22.5C11.2 16.5 7.5 12.8 1.5 12C7.5 11.2 11.2 7.5 12 1.5Z" ' +
      'fill="url(#agySpark_' + uid + ')"/>' +
      '</svg>'
    );
  }

  function AgyOverlayController(options) {
    this.config = mergeConfig(DEFAULT_CONFIG, options);
    this.uid = 'agy' + Math.random().toString(36).slice(2, 8);
    this.hostEl = null;
    this.shadowRoot = null;
    this.rootEl = null;
    this.els = {};
    this.mounted = false;
    this.hasPositioned = false;
    this.isLightPage = false;
    this.stopButtonLocked = false;
    this.onStopClick = typeof options?.onStopClick === 'function' ? options.onStopClick : null;
    this.pillHideTimer = null;
    this.cursorIdleTimer = null;
    this.dragState = {
      active: false,
      x1: 0,
      y1: 0,
      x2: 0,
      y2: 0
    };
    this.cursorPos = { x: 0, y: 0 };
  }

  AgyOverlayController.prototype.mount = function (container) {
    if (this.mounted) return this;
    var parent = container || document.documentElement || document.body;
    if (!parent) return this;

    var host = document.createElement('div');
    host.setAttribute('data-agy-overlay-host', this.uid);
    host.setAttribute('aria-hidden', 'true');
    if (this.config.contained) {
      host.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:40;';
    } else {
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    }

    var mountTarget = host;
    if (this.config.useShadowDom && host.attachShadow) {
      this.shadowRoot = host.attachShadow({ mode: 'closed' });
      mountTarget = this.shadowRoot;
    }

    if (this.config.cssText) {
      var styleEl = document.createElement('style');
      styleEl.textContent = this.config.cssText;
      mountTarget.appendChild(styleEl);
    }

    var rootEl = document.createElement('div');
    rootEl.className = 'agy-overlay-root' + (this.config.contained ? ' is-contained' : '');
    rootEl.setAttribute('aria-hidden', 'true');
    rootEl.innerHTML =
      '<div class="agy-viewport-frame agy-frame-animated" data-ref="frame">' +
      '  <div class="agy-veil-edges" data-ref="veilEdges">' +
      '    <div class="agy-veil-breath">' +
      '      <div class="agy-edge agy-edge-top"></div>' +
      '      <div class="agy-edge agy-edge-right"></div>' +
      '      <div class="agy-edge agy-edge-bottom"></div>' +
      '      <div class="agy-edge agy-edge-left"></div>' +
      '    </div>' +
      '  </div>' +
      '  <div class="agy-edge-rim"></div>' +
      '  <div class="agy-banner-anchor">' +
      '    <div class="agy-banner-shell">' +
      '      <div class="agy-banner-halo"></div>' +
      '      ' + buildBannerSparkSvg(this.uid) +
      '      <span data-ref="bannerText"></span>' +
      '      <div role="button" class="agy-stop-btn" data-ref="stopBtn" tabindex="-1" aria-label="Stop Antigravity" title="停止">' +
      '        <span class="agy-stop-icon"></span>' +
      '      </div>' +
      '    </div>' +
      '  </div>' +
      '</div>' +
      '<svg class="agy-drag-svg-layer" xmlns="http://www.w3.org/2000/svg">' +
      '  <defs>' +
      '    <linearGradient id="agyLineGrad_' + this.uid + '" x1="0%" y1="0%" x2="100%" y2="0%">' +
      '      <stop offset="0%" stop-color="#EA4335"/>' +
      '      <stop offset="33%" stop-color="#FBBC04"/>' +
      '      <stop offset="66%" stop-color="#34A853"/>' +
      '      <stop offset="100%" stop-color="#4285F4"/>' +
      '    </linearGradient>' +
      '  </defs>' +
      '  <line data-ref="dragLine" x1="0" y1="0" x2="0" y2="0" stroke="url(#agyLineGrad_' + this.uid + ')" stroke-width="2.6" stroke-linecap="round" stroke-dasharray="6 5" opacity="0"/>' +
      '  <circle data-ref="dragStartDot" cx="0" cy="0" r="4.5" fill="#FFFFFF" stroke="#EA4335" stroke-width="2" opacity="0"/>' +
      '  <circle data-ref="dragEndDot" cx="0" cy="0" r="3.8" fill="#FFFFFF" stroke="#4285F4" stroke-width="2" opacity="0"/>' +
      '  <g data-ref="ghostSvgLayer"></g>' +
      '</svg>' +
      '<div class="agy-ghost-box-layer" data-ref="ghostBoxLayer"></div>' +
      '<div class="agy-drag-box" data-ref="dragBox" style="display:none;">' +
      '  <div class="agy-drag-box-glow"></div>' +
      '  <div class="agy-drag-box-inner"></div>' +
      '</div>' +
      '<div class="agy-ripple-layer" data-ref="rippleLayer"></div>' +
      '<div class="agy-cursor-root is-hidden" data-ref="cursor">' +
      '  <div class="agy-pointer-wrap" data-ref="pointerWrap"></div>' +
      '  <div class="agy-status-pill" data-ref="statusPill">' +
      '    <div class="agy-status-pill-halo"></div>' +
      '    <span class="agy-status-dot"></span>' +
      '    <span data-ref="statusText">Clicking</span>' +
      '  </div>' +
      '</div>';

    mountTarget.appendChild(rootEl);
    parent.appendChild(host);

    this.hostEl = host;
    this.rootEl = rootEl;
    this.els = {
      frame: rootEl.querySelector('[data-ref="frame"]'),
      veilEdges: rootEl.querySelector('[data-ref="veilEdges"]'),
      bannerText: rootEl.querySelector('[data-ref="bannerText"]'),
      stopBtn: rootEl.querySelector('[data-ref="stopBtn"]'),
      dragLine: rootEl.querySelector('[data-ref="dragLine"]'),
      dragStartDot: rootEl.querySelector('[data-ref="dragStartDot"]'),
      dragEndDot: rootEl.querySelector('[data-ref="dragEndDot"]'),
      ghostSvgLayer: rootEl.querySelector('[data-ref="ghostSvgLayer"]'),
      ghostBoxLayer: rootEl.querySelector('[data-ref="ghostBoxLayer"]'),
      dragBox: rootEl.querySelector('[data-ref="dragBox"]'),
      rippleLayer: rootEl.querySelector('[data-ref="rippleLayer"]'),
      cursor: rootEl.querySelector('[data-ref="cursor"]'),
      pointerWrap: rootEl.querySelector('[data-ref="pointerWrap"]'),
      statusPill: rootEl.querySelector('[data-ref="statusPill"]'),
      statusText: rootEl.querySelector('[data-ref="statusText"]')
    };

    var self = this;
    var stopBtn = this.els.stopBtn;
    if (stopBtn) {
      var blockKey = function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
      };
      stopBtn.addEventListener('keydown', blockKey, true);
      stopBtn.addEventListener('keyup', blockKey, true);
      stopBtn.addEventListener('keypress', blockKey, true);
      stopBtn.addEventListener('mousedown', function (ev) {
        if (self.stopButtonLocked) return;
        ev.preventDefault();
        ev.stopPropagation();
      });
      stopBtn.addEventListener('pointerdown', function (ev) {
        if (self.stopButtonLocked) return;
        ev.stopPropagation();
      });
      stopBtn.addEventListener('click', function (ev) {
        if (self.stopButtonLocked) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (!ev.isTrusted) {
          return;
        }
        if (typeof self.onStopClick === 'function') {
          self.onStopClick();
        }
      });
    }

    this.mounted = true;
    this._applyConfig();
    return this;
  };

  AgyOverlayController.prototype.destroy = function () {
    if (!this.mounted) return;
    if (this.pillHideTimer) {
      clearTimeout(this.pillHideTimer);
      this.pillHideTimer = null;
    }
    if (this.cursorIdleTimer) {
      clearTimeout(this.cursorIdleTimer);
      this.cursorIdleTimer = null;
    }
    if (this.hostEl && this.hostEl.parentNode) {
      this.hostEl.parentNode.removeChild(this.hostEl);
    }
    this.hostEl = null;
    this.shadowRoot = null;
    this.rootEl = null;
    this.els = {};
    this.mounted = false;
    this.hasPositioned = false;
  };

  AgyOverlayController.prototype.setConfig = function (partial) {
    this.config = mergeConfig(this.config, partial);
    if (this.mounted) {
      this._applyConfig();
    }
    return this;
  };

  AgyOverlayController.prototype.refreshTheme = function () {
    if (!this.mounted) return;
    var c = this.config;
    var light = c.adaptiveVeil ? detectIsLightPage() : false;
    this.isLightPage = light;
    this.rootEl.classList.toggle('is-light-page', light);
    this.rootEl.style.setProperty('--agy-veil-opacity', String(light ? c.lightVeilOpacity : c.veilOpacity));
    this.rootEl.style.setProperty('--agy-veil-depth', (light ? c.lightVeilDepthPx : c.veilDepthPx) + 'px');
  };

  AgyOverlayController.prototype._applyConfig = function () {
    if (!this.mounted) return;
    var c = this.config;
    this.rootEl.style.setProperty('--agy-fade-ms', c.fadeMs + 'ms');
    this.refreshTheme();
    this.els.frame.classList.toggle('agy-frame-animated', !!c.frameBreath);
    this.els.bannerText.textContent = c.bannerText;
    this.els.pointerWrap.innerHTML = buildPointerSvg(this.uid, c.edgeSpreadPx, c.glowIntensity);
  };

  AgyOverlayController.prototype.setFrameVisible = function (visible) {
    if (!this.mounted) return;
    this.els.frame.classList.toggle('is-hidden', !visible);
  };

  AgyOverlayController.prototype.setCursorVisible = function (visible) {
    if (!this.mounted) return;
    this.els.cursor.classList.toggle('is-hidden', !visible);
  };

  AgyOverlayController.prototype.setScreenshotHidden = function (hidden) {
    if (!this.mounted || !this.hostEl) return;
    this.hostEl.style.display = hidden ? 'none' : '';
    if (hidden) {
      void this.hostEl.offsetHeight;
    }
  };

  AgyOverlayController.prototype.setStopButtonLocked = function (locked) {
    this.stopButtonLocked = Boolean(locked);
    if (!this.mounted || !this.els.stopBtn) return;
    this.els.stopBtn.classList.toggle('is-input-locked', this.stopButtonLocked);
    if (this.stopButtonLocked) {
      void this.els.stopBtn.offsetHeight;
    }
  };

  AgyOverlayController.prototype._resetCursorIdleTimer = function () {
    if (this.cursorIdleTimer) {
      clearTimeout(this.cursorIdleTimer);
      this.cursorIdleTimer = null;
    }
    if (!this.mounted || this.dragState.active) {
      return;
    }
    var ms = this.config.cursorIdleHideMs;
    if (!(ms > 0)) {
      return;
    }
    var self = this;
    this.cursorIdleTimer = setTimeout(function () {
      self.cursorIdleTimer = null;
      if (self.mounted && !self.dragState.active) {
        self.hideStatus();
        self.setCursorVisible(false);
      }
    }, ms);
  };

  AgyOverlayController.prototype.moveTo = function (x, y, options) {
    if (!this.mounted) return;
    var opts = options || {};
    var firstPlace = !this.hasPositioned;
    this.hasPositioned = true;
    this.cursorPos.x = x;
    this.cursorPos.y = y;

    var smooth = !firstPlace && opts.smooth !== false;
    var durationMs = opts.durationMs || this.config.moveDurationMs || 300;
    this.els.cursor.style.transition = smooth
      ? 'transform ' + durationMs + 'ms cubic-bezier(0.22, 1, 0.36, 1), opacity ' + this.config.fadeMs + 'ms ease'
      : 'opacity ' + this.config.fadeMs + 'ms ease';
    this.els.cursor.style.transform = 'translate3d(' + Math.round(x) + 'px, ' + Math.round(y) + 'px, 0)';
    this.setCursorVisible(true);
    this._resetCursorIdleTimer();
  };

  AgyOverlayController.prototype._showStatus = function (label) {
    if (!this.mounted) return;
    if (this.pillHideTimer) {
      clearTimeout(this.pillHideTimer);
      this.pillHideTimer = null;
    }
    this.els.statusText.textContent = label;
    this.els.statusPill.classList.add('is-visible');
  };

  AgyOverlayController.prototype._scheduleStatusFadeOut = function (delayMs) {
    if (!this.mounted) return;
    var self = this;
    if (this.pillHideTimer) {
      clearTimeout(this.pillHideTimer);
    }
    this.pillHideTimer = setTimeout(function () {
      self.hideStatus();
    }, delayMs !== undefined ? delayMs : this.config.statusHoldMs);
  };

  AgyOverlayController.prototype.hideStatus = function () {
    if (!this.mounted) return;
    if (this.pillHideTimer) {
      clearTimeout(this.pillHideTimer);
      this.pillHideTimer = null;
    }
    this.els.statusPill.classList.remove('is-visible');
  };

  AgyOverlayController.prototype._spawnRipple = function (x, y, type) {
    if (!this.mounted) return;
    var wrap = document.createElement('div');
    wrap.className = 'agy-ripple';
    wrap.style.left = x + 'px';
    wrap.style.top = y + 'px';

    if (type === 'drop') {
      wrap.innerHTML = '<div class="agy-drop-spark"></div>';
      this.els.rippleLayer.appendChild(wrap);
      setTimeout(function () { wrap.remove(); }, 350);
    } else {
      wrap.innerHTML =
        '<div class="agy-ripple-glow" style="opacity:' + this.config.glowIntensity + ';"></div>' +
        '<div class="agy-ripple-ring"></div>';
      this.els.rippleLayer.appendChild(wrap);
      setTimeout(function () { wrap.remove(); }, 580);
    }
  };

  AgyOverlayController.prototype.hover = function (x, y) {
    if (!this.mounted) return;
    if (x !== undefined && y !== undefined) {
      this.moveTo(x, y, { smooth: false });
    } else {
      this.setCursorVisible(true);
      this._resetCursorIdleTimer();
    }
    this._showStatus('Hovering');
    this._scheduleStatusFadeOut(this.config.statusHoldMs);
  };

  AgyOverlayController.prototype.pressStart = function (x, y) {
    if (!this.mounted) return;
    if (x !== undefined && y !== undefined) {
      this.moveTo(x, y, { smooth: false });
    }
    this.els.cursor.classList.add('is-pressing');
    this._showStatus('Clicking');
  };

  AgyOverlayController.prototype.pressEnd = function (x, y) {
    if (!this.mounted) return;
    var cx = x !== undefined ? x : this.cursorPos.x;
    var cy = y !== undefined ? y : this.cursorPos.y;
    this.els.cursor.classList.remove('is-pressing');
    this._spawnRipple(cx, cy, 'click');
    this._scheduleStatusFadeOut(this.config.statusHoldMs);
    this._resetCursorIdleTimer();
  };

  AgyOverlayController.prototype.click = function (x, y) {
    if (!this.mounted) return;
    var self = this;
    this.pressStart(x, y);
    setTimeout(function () {
      if (self.mounted) {
        self.pressEnd(x, y);
      }
    }, 140);
  };

  AgyOverlayController.prototype.doubleClick = function (x, y) {
    if (!this.mounted) return;
    var self = this;
    this.pressStart(x, y);
    setTimeout(function () {
      if (!self.mounted) return;
      self._spawnRipple(x, y, 'click');
      self.els.cursor.classList.remove('is-pressing');
      setTimeout(function () {
        if (!self.mounted) return;
        self.els.cursor.classList.add('is-pressing');
        setTimeout(function () {
          if (self.mounted) {
            self.pressEnd(x, y);
          }
        }, 100);
      }, 60);
    }, 100);
  };

  AgyOverlayController.prototype._updateActiveDragVisuals = function (x1, y1, x2, y2, visible) {
    var box = this.els.dragBox;
    var line = this.els.dragLine;
    var dotS = this.els.dragStartDot;
    var dotE = this.els.dragEndDot;

    if (!visible) {
      box.style.display = 'none';
      line.setAttribute('opacity', '0');
      dotS.setAttribute('opacity', '0');
      dotE.setAttribute('opacity', '0');
      return;
    }

    var left = Math.min(x1, x2);
    var top = Math.min(y1, y2);
    var width = Math.max(8, Math.abs(x2 - x1));
    var height = Math.max(8, Math.abs(y2 - y1));

    box.style.display = 'block';
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    box.style.width = width + 'px';
    box.style.height = height + 'px';

    line.setAttribute('x1', x1);
    line.setAttribute('y1', y1);
    line.setAttribute('x2', x2);
    line.setAttribute('y2', y2);
    line.setAttribute('opacity', '0.92');

    dotS.setAttribute('cx', x1);
    dotS.setAttribute('cy', y1);
    dotS.setAttribute('opacity', '0.95');

    dotE.setAttribute('cx', x2);
    dotE.setAttribute('cy', y2);
    dotE.setAttribute('opacity', '0.95');
  };

  AgyOverlayController.prototype.dragStart = function (x, y) {
    if (!this.mounted) return;
    this.dragState.active = true;
    this.dragState.x1 = x;
    this.dragState.y1 = y;
    this.dragState.x2 = x;
    this.dragState.y2 = y;
    this.moveTo(x, y, { smooth: false });
    this.els.cursor.classList.remove('is-pressing');
    this.els.cursor.classList.add('is-dragging');
    this._showStatus('Dragging');
    this._updateActiveDragVisuals(x, y, x, y, true);
  };

  AgyOverlayController.prototype.dragMove = function (x, y) {
    if (!this.mounted || !this.dragState.active) return;
    this.dragState.x2 = x;
    this.dragState.y2 = y;
    this.moveTo(x, y, { smooth: false });
    this.els.cursor.classList.remove('is-pressing');
    this.els.cursor.classList.add('is-dragging');
    this._showStatus('Dragging');
    this._updateActiveDragVisuals(this.dragState.x1, this.dragState.y1, x, y, true);
  };

  AgyOverlayController.prototype.dragEnd = function (x, y) {
    if (!this.mounted || !this.dragState.active) return;
    var x1 = this.dragState.x1;
    var y1 = this.dragState.y1;
    var x2 = x !== undefined ? x : this.dragState.x2;
    var y2 = y !== undefined ? y : this.dragState.y2;

    this.dragState.active = false;
    this.els.cursor.classList.remove('is-pressing', 'is-dragging');
    this._updateActiveDragVisuals(0, 0, 0, 0, false);

    if (Math.hypot(x2 - x1, y2 - y1) > 4) {
      this._playDragExitAnimation(x1, y1, x2, y2, this.config.dragExitMode);
    }
    this._scheduleStatusFadeOut(this.config.statusHoldMs);
    this._resetCursorIdleTimer();
  };

  AgyOverlayController.prototype._playDragExitAnimation = function (x1, y1, x2, y2, mode) {
    var left = Math.min(x1, x2);
    var top = Math.min(y1, y2);
    var width = Math.max(8, Math.abs(x2 - x1));
    var height = Math.max(8, Math.abs(y2 - y1));

    var box = document.createElement('div');
    box.className = 'agy-drag-box';
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    box.style.width = width + 'px';
    box.style.height = height + 'px';
    box.innerHTML = '<div class="agy-drag-box-glow"></div><div class="agy-drag-box-inner"></div>';
    this.els.ghostBoxLayer.appendChild(box);

    var g = document.createElementNS(SVG_NS, 'g');
    var line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', x1);
    line.setAttribute('y1', y1);
    line.setAttribute('x2', x2);
    line.setAttribute('y2', y2);
    line.setAttribute('stroke', 'url(#agyLineGrad_' + this.uid + ')');
    line.setAttribute('stroke-width', '2.6');
    line.setAttribute('stroke-linecap', 'round');
    line.setAttribute('stroke-dasharray', '6 5');

    var dotS = document.createElementNS(SVG_NS, 'circle');
    dotS.setAttribute('cx', x1);
    dotS.setAttribute('cy', y1);
    dotS.setAttribute('r', '4.5');
    dotS.setAttribute('fill', '#FFFFFF');
    dotS.setAttribute('stroke', '#EA4335');
    dotS.setAttribute('stroke-width', '2');

    var dotE = document.createElementNS(SVG_NS, 'circle');
    dotE.setAttribute('cx', x2);
    dotE.setAttribute('cy', y2);
    dotE.setAttribute('r', '3.8');
    dotE.setAttribute('fill', '#FFFFFF');
    dotE.setAttribute('stroke', '#4285F4');
    dotE.setAttribute('stroke-width', '2');

    g.appendChild(line);
    g.appendChild(dotS);
    g.appendChild(dotE);
    this.els.ghostSvgLayer.appendChild(g);

    var duration = this.config.dragExitMs;
    var startTime = performance.now();
    var cleaned = false;

    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      box.remove();
      g.remove();
    }

    // Guarantee cleanup even when requestAnimationFrame is throttled in background tabs.
    setTimeout(cleanup, duration + 150);

    var midX = (x1 + x2) / 2;
    var midY = (y1 + y2) / 2;
    if (mode === 'snap') {
      var endOriginX = ((x2 - left) / width) * 100;
      var endOriginY = ((y2 - top) / height) * 100;
      box.style.transformOrigin = endOriginX + '% ' + endOriginY + '%';
      this._spawnRipple(x2, y2, 'drop');
    } else {
      box.style.transformOrigin = '50% 50%';
    }

    function step(now) {
      if (cleaned) return;
      var rawT = Math.min(1, (now - startTime) / duration);
      var ease = 1 - Math.pow(1 - rawT, 3);
      var easeQuad = rawT * rawT;

      if (mode === 'fade') {
        var op = (1 - ease).toFixed(3);
        box.style.opacity = op;
        g.setAttribute('opacity', op);
      } else if (mode === 'shrink') {
        var scaleS = Math.max(0.04, 1 - ease * 0.94);
        var opS = (1 - easeQuad).toFixed(3);
        box.style.transform = 'scale(' + scaleS.toFixed(3) + ')';
        box.style.opacity = opS;
        var cx1 = x1 + (midX - x1) * ease;
        var cy1 = y1 + (midY - y1) * ease;
        var cx2 = x2 + (midX - x2) * ease;
        var cy2 = y2 + (midY - y2) * ease;
        line.setAttribute('x1', cx1);
        line.setAttribute('y1', cy1);
        line.setAttribute('x2', cx2);
        line.setAttribute('y2', cy2);
        dotS.setAttribute('cx', cx1);
        dotS.setAttribute('cy', cy1);
        dotE.setAttribute('cx', cx2);
        dotE.setAttribute('cy', cy2);
        g.setAttribute('opacity', opS);
      } else if (mode === 'snap') {
        var scaleE = Math.max(0.05, 1 - ease * 0.92);
        var opE = (1 - easeQuad).toFixed(3);
        box.style.transform = 'scale(' + scaleE.toFixed(3) + ')';
        box.style.opacity = opE;
        var nx1 = x1 + (x2 - x1) * ease;
        var ny1 = y1 + (y2 - y1) * ease;
        line.setAttribute('x1', nx1);
        line.setAttribute('y1', ny1);
        dotS.setAttribute('cx', nx1);
        dotS.setAttribute('cy', ny1);
        g.setAttribute('opacity', opE);
      } else if (mode === 'dissolve') {
        var scaleD = 1 + ease * 0.06;
        var opD = (1 - ease).toFixed(3);
        box.style.transform = 'scale(' + scaleD.toFixed(3) + ')';
        box.style.filter = 'blur(' + (ease * 7).toFixed(2) + 'px)';
        box.style.opacity = opD;
        g.style.filter = 'blur(' + (ease * 3.5).toFixed(2) + 'px)';
        g.setAttribute('opacity', opD);
      } else if (mode === 'retract') {
        box.style.opacity = (1 - ease).toFixed(3);
        var rx1 = x1 + (x2 - x1) * ease;
        var ry1 = y1 + (y2 - y1) * ease;
        line.setAttribute('x1', rx1);
        line.setAttribute('y1', ry1);
        dotS.setAttribute('cx', rx1);
        dotS.setAttribute('cy', ry1);
        g.setAttribute('opacity', (1 - easeQuad).toFixed(3));
      }

      if (rawT < 1) {
        requestAnimationFrame(step);
      } else {
        cleanup();
      }
    }

    requestAnimationFrame(step);
  };

  root.__AgyOverlayControllerInternal = AgyOverlayController;
})(typeof globalThis !== 'undefined' ? globalThis : window);
