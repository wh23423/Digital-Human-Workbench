import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

export function resolveChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    DEFAULT_CHROME_PATH,
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`Google Chrome executable not found in: ${candidates.join(', ')}`);
}

// Browser-side resilient selector engine supporting standard CSS plus :has-text("...") & :has-heading("...")
const BROWSER_QUERY_FN = `
function __e2eFindElement(selectors) {
  const list = Array.isArray(selectors) ? selectors : [selectors];
  for (const rawSel of list) {
    const sel = String(rawSel).trim();
    const hasTextMatch = /^(.*?):has-text\\("([^"]+)"\\)(.*)$/.exec(sel);
    if (hasTextMatch) {
      const base = (hasTextMatch[1] || '*') + (hasTextMatch[3] || '');
      const needle = hasTextMatch[2];
      const candidates = Array.from(document.querySelectorAll(base.trim() || '*'));
      const found = candidates.find((el) => (el.innerText || el.textContent || '').includes(needle));
      if (found) return found;
      continue;
    }
    const hasHeadingMatch = /^(.*?):has-heading\\("([^"]+)"\\)(.*)$/.exec(sel);
    if (hasHeadingMatch) {
      const base = (hasHeadingMatch[1] || '*') + (hasHeadingMatch[3] || '');
      const needle = hasHeadingMatch[2];
      const candidates = Array.from(document.querySelectorAll(base.trim() || '*'));
      const found = candidates.find((el) => {
        const hs = el.querySelectorAll('h1, h2, h3, h4, [role="heading"]');
        return Array.from(hs).some((h) => (h.textContent || '').includes(needle));
      });
      if (found) return found;
      continue;
    }
    try {
      const el = document.querySelector(sel);
      if (el) return el;
    } catch {
      // ignore invalid selector syntax in fallback list
    }
  }
  return null;
}
`;

export class CdpClient {
  constructor() {
    this.chromeProc = null;
    this.profileDir = '';
    this.ws = null;
    this.nextMsgId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
    this.pageErrors = [];
    this.consoleErrors = [];
    this.networkLogErrors = [];
    this.http5xx = [];
    this.httpErrors = [];
  }

  async launch() {
    const chromeExe = resolveChromeExecutable();
    this.profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-e2e-chrome-'));
    this.chromeProc = spawn(
      chromeExe,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--window-size=1440,900',
        `--user-data-dir=${this.profileDir}`,
        'about:blank',
      ],
      {
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const devToolsPort = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for Chrome DevTools port. stderr=${stderrBuf}`));
      }, 10000);

      this.chromeProc.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrBuf);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      this.chromeProc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early with code ${code}: ${stderrBuf}`));
      });
    });

    let pageTarget = null;
    for (let i = 0; i < 30; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${devToolsPort}/json/list`)).json();
      pageTarget = targets.find((t) => t.type === 'page') || targets[0];
      if (pageTarget?.webSocketDebuggerUrl) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'No Chrome CDP page target found');

    this.ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (ev) => reject(new Error(`CDP WebSocket error: ${ev.message || 'unknown'}`)), { once: true });
    });

    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP error (${msg.error.code}): ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        this.handleEvent(msg.method, msg.params || {});
      }
    });

    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('DOM.enable');
    await this.send('Log.enable');
    await this.send('Network.enable');
  }

  handleEvent(method, params) {
    if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails || {};
      this.pageErrors.push({
        message: details.exception?.description || details.text || 'Uncaught exception',
        url: details.url || '',
        lineNumber: details.lineNumber ?? -1,
      });
    } else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      this.consoleErrors.push(text);
    } else if (method === 'Log.entryAdded' && params.entry?.level === 'error') {
      if (params.entry?.source === 'network') {
        this.networkLogErrors.push({
          text: params.entry.text || 'Browser network log error',
          url: params.entry.url || '',
        });
      } else {
        this.consoleErrors.push(params.entry.text || 'Browser log error');
      }
    } else if (method === 'Network.responseReceived') {
      const resp = params.response || {};
      if (resp.status >= 500) {
        this.http5xx.push({ url: resp.url, status: resp.status });
      }
      if (resp.status >= 400) {
        this.httpErrors.push({ url: resp.url, status: resp.status });
      }
    }

    const listeners = this.eventListeners.get(method);
    if (listeners) {
      for (const fn of [...listeners]) fn(params);
    }
  }

  waitForEvent(method, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const listener = (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      };
      const off = () => {
        const set = this.eventListeners.get(method);
        if (set) set.delete(listener);
      };
      if (!this.eventListeners.has(method)) this.eventListeners.set(method, new Set());
      this.eventListeners.get(method).add(listener);
    });
  }

  send(method, params = {}) {
    const id = this.nextMsgId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  resetTelemetry() {
    this.pageErrors.length = 0;
    this.consoleErrors.length = 0;
    this.networkLogErrors.length = 0;
    this.http5xx.length = 0;
    this.httpErrors.length = 0;
  }

  assertZeroUncaughtErrors({ allowHttp5xx = false } = {}) {
    assert.equal(
      this.pageErrors.length,
      0,
      `Unexpected uncaught page errors: ${JSON.stringify(this.pageErrors)}`,
    );
    assert.equal(
      this.consoleErrors.length,
      0,
      `Unexpected console.error messages: ${JSON.stringify(this.consoleErrors)}`,
    );
    if (!allowHttp5xx) {
      assert.equal(
        this.http5xx.length,
        0,
        `Unexpected HTTP >= 500 responses: ${JSON.stringify(this.http5xx)}`,
      );
    }
  }

  async evalJson(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`,
      );
    }
    return res.result?.value;
  }

  async navigate(url) {
    const loadPromise = this.waitForEvent('Page.loadEventFired', 15000).catch(() => null);
    await this.send('Page.navigate', { url });
    await loadPromise;
    await this.waitForSelector('#root > *', 10000);
  }

  async waitForSelector(selectors, timeoutMs = 8000) {
    const start = Date.now();
    const list = Array.isArray(selectors) ? selectors : [selectors];
    while (Date.now() - start < timeoutMs) {
      const found = await this.evalJson(`(() => {
        ${BROWSER_QUERY_FN}
        const el = __e2eFindElement(${JSON.stringify(list)});
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 || r.height > 0 || el.tagName === 'OPTION';
      })()`);
      if (found) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`waitForSelector timed out (${timeoutMs}ms) for: ${JSON.stringify(list)}`);
  }

  async waitForText(selectors, substring, timeoutMs = 8000) {
    const start = Date.now();
    const list = Array.isArray(selectors) ? selectors : [selectors];
    while (Date.now() - start < timeoutMs) {
      const text = await this.evalJson(`(() => {
        ${BROWSER_QUERY_FN}
        const el = __e2eFindElement(${JSON.stringify(list)});
        return el ? (el.innerText || el.textContent || '') : '';
      })()`);
      if (typeof text === 'string' && text.includes(substring)) return text;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`waitForText timed out waiting for "${substring}" in ${JSON.stringify(list)}`);
  }

  async exists(selectors) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    return await this.evalJson(`(() => {
      ${BROWSER_QUERY_FN}
      return Boolean(__e2eFindElement(${JSON.stringify(list)}));
    })()`);
  }

  async getElementInfo(selectors) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    return await this.evalJson(`(() => {
      ${BROWSER_QUERY_FN}
      const el = __e2eFindElement(${JSON.stringify(list)});
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const attrs = {};
      for (const a of el.attributes) attrs[a.name] = a.value;
      const options = el.tagName === 'SELECT'
        ? Array.from(el.options).map((o) => ({ value: o.value, text: o.text }))
        : undefined;
      return {
        tag: el.tagName,
        text: (el.innerText || el.textContent || '').trim(),
        value: 'value' in el ? el.value : undefined,
        disabled: Boolean(el.disabled),
        visible: rect.width > 0 && rect.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none',
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        attrs,
        options,
      };
    })()`);
  }

  async click(selectors, { force = false } = {}) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const ok = await this.evalJson(`(() => {
      ${BROWSER_QUERY_FN}
      const el = __e2eFindElement(${JSON.stringify(list)});
      if (!el) return { ok: false, reason: 'not_found' };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      if (!${force} && (rect.width <= 0 || rect.height <= 0)) {
        return { ok: false, reason: 'not_visible' };
      }
      if (!${force} && el.disabled) {
        return { ok: false, reason: 'disabled' };
      }
      el.click();
      return { ok: true };
    })()`);
    assert.ok(ok?.ok, `Click failed on ${JSON.stringify(list)}: ${ok?.reason}`);
  }

  async clickBackdropOutside(backdropSelectors, panelSelectors) {
    const bdList = Array.isArray(backdropSelectors) ? backdropSelectors : [backdropSelectors];
    const panelList = Array.isArray(panelSelectors) ? panelSelectors : [panelSelectors];
    const res = await this.evalJson(`(() => {
      ${BROWSER_QUERY_FN}
      const backdrop = __e2eFindElement(${JSON.stringify(bdList)});
      const inner = __e2eFindElement(${JSON.stringify(panelList)});
      if (!backdrop || !inner) return { ok: false, reason: 'missing_elements' };
      const bRect = backdrop.getBoundingClientRect();
      const iRect = inner.getBoundingClientRect();
      const clickX = iRect.left > 20 ? Math.max(5, iRect.left / 2) : bRect.left + 8;
      const clickY = bRect.top + 40;
      const target = document.elementFromPoint(clickX, clickY) || backdrop;
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: clickX, clientY: clickY }));
      return { ok: true, targetClass: target.className };
    })()`);
    assert.ok(res?.ok, `clickBackdropOutside failed: ${res?.reason}`);
  }

  async fillInput(selectors, value) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const res = await this.evalJson(`(() => {
      ${BROWSER_QUERY_FN}
      const el = __e2eFindElement(${JSON.stringify(list)});
      if (!el) return { ok: false, reason: 'not_found' };
      el.focus();
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ${JSON.stringify(String(value))});
      else el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: el.value };
    })()`);
    assert.ok(res?.ok, `fillInput failed on ${JSON.stringify(list)}: ${res?.reason}`);
  }

  async selectValue(selectors, value) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const res = await this.evalJson(`(() => {
      ${BROWSER_QUERY_FN}
      const el = __e2eFindElement(${JSON.stringify(list)});
      if (!el) return { ok: false, reason: 'not_found' };
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      if (setter) setter.call(el, ${JSON.stringify(String(value))});
      else el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: el.value };
    })()`);
    assert.ok(res?.ok, `selectValue failed on ${JSON.stringify(list)}: ${res?.reason}`);
  }

  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  async auditGlacierCyanTheme({ checkDrawer = false } = {}) {
    return await this.evalJson(`(() => {
      const rootStyle = getComputedStyle(document.documentElement);
      const bodyStyle = getComputedStyle(document.body);
      const header = document.querySelector('.glass-header');
      const card = document.querySelector('.glass-card');
      const ambient = document.querySelector('.ambient-canvas');
      const drawer = document.querySelector('[data-testid="heygen-drawer"], .agent-drawer');

      const tokens = {
        bg: rootStyle.getPropertyValue('--bg').trim().toLowerCase(),
        accent: rootStyle.getPropertyValue('--accent').trim().toLowerCase(),
        accentCyan: rootStyle.getPropertyValue('--accent-cyan').trim().toLowerCase(),
        accentTeal: rootStyle.getPropertyValue('--accent-teal').trim().toLowerCase(),
        bodyBg: bodyStyle.backgroundColor,
        ambientBgImage: ambient ? getComputedStyle(ambient).backgroundImage : '',
        headerBlur: header ? (getComputedStyle(header).backdropFilter || getComputedStyle(header).webkitBackdropFilter || '') : '',
        cardBlur: card ? (getComputedStyle(card).backdropFilter || getComputedStyle(card).webkitBackdropFilter || '') : '',
        drawerBlur: drawer ? (getComputedStyle(drawer).backdropFilter || getComputedStyle(drawer).webkitBackdropFilter || '') : '',
      };

      function rgbToHsl(r, g, b) {
        r /= 255; g /= 255; b /= 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        const l = (max + min) / 2;
        if (max === min) return [0, 0, l];
        const d = max - min;
        const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        let h;
        if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
        else if (max === g) h = ((b - r) / d + 2) / 6;
        else h = ((r - g) / d + 4) / 6;
        return [h * 360, s, l];
      }

      const isExcluded = (el) => {
        let cur = el;
        while (cur && cur.classList) {
          for (const cls of cur.classList) {
            if (
              cls.startsWith('apple-prism-') ||
              cls === 'agent-drawer-prism-bar' ||
              cls === 'agent-title-dot'
            ) {
              return true;
            }
          }
          cur = cur.parentElement;
        }
        return false;
      };

      const scanRoots = Array.from(new Set([
        document.documentElement,
        document.body,
        ...document.querySelectorAll('.ambient-canvas, .ambient-orb, .glass-header, .glass-header *, .glass-card, .glass-card *, .diag-strip, [data-testid^="heygen-"], [data-testid^="heygen-"] *, [data-testid^="step3-"], [data-testid^="step3-"] *'),
      ]));

      const violetViolations = [];
      const rgbRegex = /rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/gi;

      for (const el of scanRoots) {
        if (!el || isExcluded(el)) continue;
        const cs = getComputedStyle(el);
        const props = ['color', 'backgroundColor', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor', 'outlineColor', 'boxShadow', 'backgroundImage'];
        for (const prop of props) {
          const val = cs[prop];
          if (!val || val === 'none' || val === 'transparent') continue;
          let m;
          rgbRegex.lastIndex = 0;
          while ((m = rgbRegex.exec(val)) !== null) {
            const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
            const a = m[4] !== undefined ? Number(m[4]) : 1;
            if (a <= 0.05) continue;
            const [h, s] = rgbToHsl(r, g, b);
            if (h >= 255 && h <= 315 && s >= 0.2) {
              violetViolations.push({
                tag: el.tagName,
                className: String(el.className || ''),
                testId: el.getAttribute?.('data-testid') || '',
                prop,
                color: m[0],
                h: Math.round(h),
                s: Number(s.toFixed(2)),
              });
            }
          }
        }
      }

      return { tokens, violetViolations, hasDrawer: Boolean(drawer), checkDrawer: ${Boolean(checkDrawer)} };
    })()`);
  }

  async close() {
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.close();
      }
    } catch {
      // ignore
    }
    if (this.chromeProc && this.chromeProc.exitCode === null) {
      try {
        this.chromeProc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 400);
        this.chromeProc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (this.chromeProc.exitCode === null && this.chromeProc.pid) {
        if (process.platform === 'win32') {
          await new Promise((resolve) => {
            const tk = spawn('taskkill', ['/PID', String(this.chromeProc.pid), '/T', '/F'], {
              stdio: 'ignore',
            });
            tk.on('exit', resolve);
            tk.on('error', resolve);
          });
        } else {
          try {
            process.kill(-this.chromeProc.pid, 'SIGKILL');
          } catch {
            try {
              this.chromeProc.kill('SIGKILL');
            } catch {
              // already gone
            }
          }
        }
      }
    }
    if (this.profileDir) {
      for (let i = 0; i < 6; i++) {
        try {
          fs.rmSync(this.profileDir, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 150));
        }
      }
    }
  }
}

export const SELECTORS = {
  headerPill: ['[data-testid="heygen-header-pill"]', '.header-status-group .glass-pill:has-text("HeyGen")', '[data-heygen-status]'],
  drawerTrigger: ['[data-testid="heygen-drawer-trigger"]', 'header button:has-text("HeyGen")'],
  drawerBackdrop: ['[data-testid="heygen-drawer-backdrop"]', '.agent-drawer-backdrop[data-drawer="heygen"]'],
  drawerPanel: ['[data-testid="heygen-drawer"]', '.agent-drawer:has-heading("HeyGen")'],
  drawerClose: ['[data-testid="heygen-drawer-close"]', '[data-testid="heygen-drawer"] button:has-text("关闭")'],
  onboardingLink: ['[data-testid="heygen-onboarding-link"]', 'a[href*="app.heygen.com/developers/api"]'],
  apiKeyInput: ['[data-testid="heygen-apikey-input"]', 'input[type="password"][name*="heygen" i]', 'input[placeholder*="X-Api-Key" i]'],
  baseUrlInput: ['[data-testid="heygen-baseurl-input"]', 'input[name="baseUrl"]', 'input[placeholder*="api.heygen.com"]'],
  modelSelect: ['[data-testid="heygen-model-select"]', 'select[name="defaultModel"]'],
  resolutionSelect: ['[data-testid="heygen-resolution-select"]', 'select[name="defaultResolution"]'],
  saveVerifyBtn: ['[data-testid="heygen-save-verify-btn"]', 'button:has-text("保存并验证")'],
  verifyBtn: ['[data-testid="heygen-verify-btn"]', 'button:has-text("仅校验")', 'button:has-text("刷新状态")'],
  clearBtn: ['[data-testid="heygen-clear-btn"]', 'button:has-text("清除配置")', 'button:has-text("退出登录")'],
  statusBadge: ['[data-testid="heygen-status-badge"]', '[data-testid="heygen-drawer"] .agent-status-pill', '[data-status]'],
  balanceDisplay: ['[data-testid="heygen-balance-display"]', '[data-testid="heygen-drawer"] [data-role="balance"]'],
  maskedKey: ['[data-testid="heygen-masked-key"]', '[data-testid="heygen-drawer"] code'],
  drawerErrorBanner: ['[data-testid="heygen-error-banner"]', '[data-testid="heygen-drawer"] .agent-error-banner'],
  usageSpecCard: ['[data-testid="heygen-usage-spec-card"]', '[data-testid="heygen-drawer"] [data-role="usage-spec"]'],
  step3ChannelSelect: ['[data-testid="step3-avatar-channel-select"]', 'select[aria-label*="通道" i]', 'select[name="avatarChannel"]'],
  step3Preflight: ['[data-testid="step3-heygen-preflight"]', '.diag-strip[data-role="heygen-preflight"]'],
  step3PreflightRefresh: ['[data-testid="step3-preflight-refresh-btn"]', '[data-testid="step3-heygen-preflight"] button:has-text("刷新")'],
  step3GenerateAvatarBtn: ['[data-testid="step3-generate-avatar-btn"]', 'button:has-text("生成数字人口播")'],
  globalErrorBanner: ['[data-testid="global-error-banner"]', '.error-banner[role="alert"]'],
  demoAssetsBtn: ['button:has-text("一键生成演示素材")', 'button:has-text("填充演示素材")', 'button:has-text("演示素材")'],
  recordingTab: ['button[role="tab"]:has-text("真人录音直用")'],
  recordingSelect: ['select:has-text("选择已上传真人录音")', 'select[aria-label="选择已上传的音频"]'],
  alignRecordingBtn: ['button:has-text("对齐真人录音")'],
  generateNarrationBtn: ['button:has-text("对齐真人录音")', 'button:has-text("生成 Breeze 主旁白")', 'button:has-text("生成 Edge-TTS 主旁白")'],
  generateDraftBtn: ['button:has-text("生成剪辑草稿")'],
  saveDraftEditsBtn: ['button:has-text("保存字幕与配乐微调")'],
};
