const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { chromium } = require('playwright');
const { SocksProxyAgent } = require('socks-proxy-agent');
const { HttpsProxyAgent } = require('https-proxy-agent');

const PORT = Number(process.env.PORT || 7860);
const API_KEY = process.env.API_KEY || 'changeme123';
const WORKER_NAME = process.env.WORKER_NAME || 'HF-AutoPilot-Worker';
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const MAX_LOGS = 500;

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function defaultState() {
  return {
    automations: [],
    proxies: [],
    logs: [],
    schedules: [],
  };
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return { ...defaultState(), ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
    }
  } catch (err) {
    console.error('Failed to load state:', err.message);
  }
  return defaultState();
}

const state = loadState();
let saveTimer = null;

function persistState() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    } catch (err) {
      console.error('Failed to save state:', err.message);
    }
  }, 300);
}

function addLog(automationId, tabIndex, level, message) {
  state.logs.unshift({
    id: crypto.randomUUID(),
    automationId: automationId || null,
    tabIndex: tabIndex ?? null,
    level,
    message,
    timestamp: new Date().toISOString(),
  });
  if (state.logs.length > MAX_LOGS) state.logs.length = MAX_LOGS;
  persistState();
}

function buildProxyUrl(p) {
  const proto = String(p.protocol || 'HTTP').toLowerCase();
  const scheme = proto === 'socks5' ? 'socks5' : proto === 'https' ? 'https' : 'http';
  const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password || '')}@` : '';
  return `${scheme}://${auth}${p.host}:${p.port}`;
}

async function checkProxy(proxy) {
  const start = Date.now();
  const proxyUrl = buildProxyUrl(proxy);
  const proto = String(proxy.protocol || 'HTTP').toLowerCase();
  const agent = proto.startsWith('socks')
    ? new SocksProxyAgent(proxyUrl)
    : new HttpsProxyAgent(proxyUrl);

  return new Promise((resolve) => {
    const req = http.get(
      'http://ip-api.com/json/?fields=status,message,country,countryCode,city,isp,org,proxy,hosting,query',
      { agent, timeout: 10000 },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          const latencyMs = Date.now() - start;
          try {
            const json = JSON.parse(data);
            if (json.status === 'success') {
              resolve({
                status: 'alive',
                publicIp: json.query || null,
                country: json.country || null,
                countryCode: json.countryCode || null,
                city: json.city || null,
                isp: json.isp || json.org || null,
                latencyMs,
                isAnonymousProxy: Boolean(json.proxy),
                isHosting: Boolean(json.hosting),
                lastCheckedAt: new Date().toISOString(),
              });
            } else {
              resolve({ status: 'dead', latencyMs, lastCheckedAt: new Date().toISOString() });
            }
          } catch {
            resolve({ status: 'dead', latencyMs, lastCheckedAt: new Date().toISOString() });
          }
        });
      }
    );
    req.on('error', () => {
      resolve({ status: 'dead', latencyMs: null, lastCheckedAt: new Date().toISOString() });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 'dead', latencyMs: null, lastCheckedAt: new Date().toISOString() });
    });
  });
}

  // Active Playwright runners: automationId -> { browser, timers, cycleTimer, stopped }
  const runners = new Map();

function getRamInfo() {
  const total = os.totalmem();
  const free = os.freemem();
  const used = total - free;
  return {
    ramUsedMb: Math.round(used / 1024 / 1024),
    ramTotalMb: Math.round(total / 1024 / 1024),
    ramPercent: Math.round((used / total) * 100),
  };
}

async function stopRunner(id, nextStatus = 'stopped') {
  const runner = runners.get(id);
  const auto = state.automations.find((a) => a.id === id);
  if (runner) {
    runner.stopped = true;
    runner.timers.forEach((t) => clearInterval(t));
    if (runner.cycleTimer) clearTimeout(runner.cycleTimer);
    try {
      await runner.browser.close();
    } catch {}
    runners.delete(id);
  }
  if (auto) {
    auto.status = nextStatus;
    auto.activeTabs = 0;
    auto.nextCycleAt = null;
    auto.updatedAt = new Date().toISOString();
    persistState();
  }
}

async function startRunner(auto, isCycle = false) {
  await stopRunner(auto.id, 'idle');

  if (isCycle) {
    auto.cycleCount = (auto.cycleCount || 0) + 1;
  } else {
    auto.cycleCount = auto.cycleCount || 0;
  }

  const urls = Array.isArray(auto.urls) ? auto.urls.filter(Boolean) : [];
  if (!urls.length) {
    auto.status = 'error';
    auto.lastError = 'No target URLs configured';
    addLog(auto.id, null, 'error', 'Cannot start: no URLs configured');
    persistState();
    return;
  }

  let launchOpts = {
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  };

  let chosenProxy = null;
  if (auto.useProxy && auto.selectedProxyId) {
    chosenProxy = state.proxies.find((p) => p.id === auto.selectedProxyId && p.enabled);
    if (chosenProxy) {
      const proto = String(chosenProxy.protocol || 'HTTP').toLowerCase();
      const scheme = proto === 'socks5' ? 'socks5' : proto === 'https' ? 'https' : 'http';
      launchOpts.proxy = {
        server: `${scheme}://${chosenProxy.host}:${chosenProxy.port}`,
        ...(chosenProxy.username ? { username: chosenProxy.username, password: chosenProxy.password || '' } : {}),
      };
      auto.currentExitIp = chosenProxy.publicIp || chosenProxy.host;
      auto.currentCountry = chosenProxy.country || null;
    }
  } else {
    auto.currentExitIp = 'Direct';
    auto.currentCountry = null;
  }

  try {
    const browser = await chromium.launch(launchOpts);
    const runner = { browser, timers: [], cycleTimer: null, tabs: [], stopped: false };
    runners.set(auto.id, runner);

    auto.status = 'running';
    auto.startedAt = new Date().toISOString();
    auto.lastError = null;
    auto.updatedAt = new Date().toISOString();

    const tabCount = Math.max(1, Math.min(20, Number(auto.tabCount || 1)));
    const refreshMs = Math.max(5, Number(auto.refreshIntervalSec || 30)) * 1000;
    const scrollMs = Math.max(3, Number(auto.scrollIntervalSec || 10)) * 1000;

    let openCount = 0;
    for (let i = 0; i < tabCount; i++) {
      if (runner.stopped) break;
      const context = auto.isolateCookies
        ? await browser.newContext({
            viewport: auto.desktopMode ? { width: 1280, height: 800 } : { width: 412, height: 915 },
            ...(auto.customUserAgent ? { userAgent: auto.customUserAgent } : {}),
          })
        : await browser.newContext({
            viewport: auto.desktopMode ? { width: 1280, height: 800 } : { width: 412, height: 915 },
            ...(auto.customUserAgent ? { userAgent: auto.customUserAgent } : {}),
          });

      const page = await context.newPage();
      const targetUrl = urls[i % urls.length];
      const tabInfo = {
        tabIndex: i + 1,
        url: targetUrl,
        title: '',
        status: 'loading',
        refreshes: 0,
        scrolls: 0,
        lastRefreshAt: null,
        lastError: null,
        page,
      };
      runner.tabs.push(tabInfo);

      page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
        .then(async () => {
          tabInfo.status = 'active';
          tabInfo.lastRefreshAt = new Date().toISOString();
          try { tabInfo.title = await page.title(); } catch {}
          addLog(auto.id, i + 1, 'success', `Opened ${targetUrl}`);
        })
        .catch((err) => {
          tabInfo.status = 'error';
          tabInfo.lastError = err.message;
          addLog(auto.id, i + 1, 'warning', `Load failed: ${err.message}`);
        });

      openCount++;
      auto.activeTabs = openCount;

      const sTimer = setInterval(async () => {
        if (runner.stopped || page.isClosed()) return;
        try {
          await page.evaluate(() => window.scrollBy(0, 400));
          auto.totalScrolls = (auto.totalScrolls || 0) + 1;
          tabInfo.scrolls++;
          auto.updatedAt = new Date().toISOString();
          persistState();
        } catch {}
      }, scrollMs);

      const rTimer = setInterval(async () => {
        if (runner.stopped || page.isClosed()) return;
        if (auto.autoPauseOnLowRam && getRamInfo().ramPercent > 85) {
          addLog(auto.id, i + 1, 'warning', 'Auto-paused due to high RAM (>85%)');
          await stopRunner(auto.id, 'paused');
          return;
        }
        try {
          tabInfo.status = 'loading';
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
          tabInfo.status = 'active';
          tabInfo.lastError = null;
          tabInfo.lastRefreshAt = new Date().toISOString();
          tabInfo.refreshes++;
          try { tabInfo.title = await page.title(); } catch {}
          auto.totalRefreshes = (auto.totalRefreshes || 0) + 1;
          auto.updatedAt = new Date().toISOString();
          addLog(auto.id, i + 1, 'info', `Refreshed ${targetUrl}`);
        } catch (err) {
          tabInfo.status = 'error';
          tabInfo.lastError = err.message;
          addLog(auto.id, i + 1, 'warning', `Reload error: ${err.message}`);
        }
      }, refreshMs);

      runner.timers.push(sTimer, rTimer);
    }

    const cycleMinutes = Number(auto.autoCycleEnabled ? auto.cycleIntervalMin : 0);
    if (cycleMinutes > 0) {
      const cycleMs = Math.max(1, cycleMinutes) * 60 * 1000;
      auto.nextCycleAt = new Date(Date.now() + cycleMs).toISOString();
      runner.cycleTimer = setTimeout(async () => {
        if (runner.stopped) return;
        addLog(auto.id, null, 'info', `Auto-cycle: closing ${openCount} tab(s) and opening ${tabCount} fresh tab(s)`);
        await startRunner(auto, true);
      }, cycleMs);
    } else {
      auto.nextCycleAt = null;
    }

    addLog(
      auto.id,
      null,
      'success',
      isCycle
        ? `Cycle #${auto.cycleCount}: restarted with ${openCount} fresh tab(s)`
        : `Started "${auto.name}" with ${openCount} tab(s)`
    );
    persistState();
  } catch (err) {
    auto.status = 'error';
    auto.lastError = err.message;
    addLog(auto.id, null, 'error', `Failed to start: ${err.message}`);
    persistState();
  }
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

// Public root route for Hugging Face health check
app.get('/', (_req, res) => {
  res.json({ ok: true, service: WORKER_NAME, status: 'running' });
});

// Auth middleware for /api/*
app.use('/api', (req, res, next) => {
  const key = req.headers['x-api-key'];
  if (!key || key !== API_KEY) {
    return res.status(401).json({ error: 'Invalid or missing x-api-key' });
  }
  next();
});

app.get('/api/health', (_req, res) => {
  const ram = getRamInfo();
  const activeTabs = state.automations.reduce((sum, a) => sum + (a.activeTabs || 0), 0);
  res.json({
    ok: true,
    workerName: WORKER_NAME,
    uptimeSec: Math.round(process.uptime()),
    cpuPercent: Math.min(100, Math.round((os.loadavg()[0] / Math.max(1, os.cpus().length)) * 100)),
    ...ram,
    activeBrowsers: runners.size,
    activeTabs,
    version: '1.0.0',
  });
});

app.post('/api/worker/stop-all', async (_req, res) => {
  for (const id of [...runners.keys()]) {
    await stopRunner(id, 'stopped');
  }
  addLog(null, null, 'warning', 'Stopped all running automations');
  res.json({ ok: true });
});

// Automations
app.get('/api/automations', (_req, res) => res.json(state.automations));

app.post('/api/automations', (req, res) => {
  const now = new Date().toISOString();
  const auto = {
    id: crypto.randomUUID(),
    name: req.body.name || 'New Automation',
    urls: Array.isArray(req.body.urls) ? req.body.urls : [],
    mode: req.body.mode || 'scroll_refresh',
    tabCount: Number(req.body.tabCount || 1),
    refreshIntervalSec: Number(req.body.refreshIntervalSec || 30),
    scrollIntervalSec: Number(req.body.scrollIntervalSec || 10),
    randomizeIntervals: Boolean(req.body.randomizeIntervals),
    useProxy: Boolean(req.body.useProxy),
    proxyMode: req.body.proxyMode || 'single',
    selectedProxyId: req.body.selectedProxyId || null,
    autoRotateMinutes: Number(req.body.autoRotateMinutes || 0),
    onlyCleanProxies: Boolean(req.body.onlyCleanProxies),
    isolateCookies: Boolean(req.body.isolateCookies),
    desktopMode: Boolean(req.body.desktopMode),
    customUserAgent: req.body.customUserAgent || '',
    customJs: req.body.customJs || '',
    customJsAutoReload: Boolean(req.body.customJsAutoReload),
    autoPauseOnLowRam: req.body.autoPauseOnLowRam !== false,
    autoCycleEnabled: Boolean(req.body.autoCycleEnabled),
    cycleIntervalMin: Number(req.body.cycleIntervalMin || 0),
    cycleCount: 0,
    nextCycleAt: null,
    status: 'idle',
    activeTabs: 0,
    totalRefreshes: 0,
    totalScrolls: 0,
    currentExitIp: null,
    currentCountry: null,
    startedAt: null,
    lastError: null,
    updatedAt: now,
  };
  state.automations.unshift(auto);
  persistState();
  res.status(201).json(auto);
});

app.put('/api/automations/:id', (req, res) => {
  const idx = state.automations.findIndex((a) => a.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  state.automations[idx] = { ...state.automations[idx], ...req.body, id: req.params.id, updatedAt: new Date().toISOString() };
  persistState();
  res.json(state.automations[idx]);
});

app.delete('/api/automations/:id', async (req, res) => {
  await stopRunner(req.params.id, 'stopped');
  state.automations = state.automations.filter((a) => a.id !== req.params.id);
  persistState();
  res.json({ ok: true });
});

app.post('/api/automations/:id/start', async (req, res) => {
  const auto = state.automations.find((a) => a.id === req.params.id);
  if (!auto) return res.status(404).json({ error: 'Not found' });
  await startRunner(auto);
  res.json(auto);
});

app.post('/api/automations/:id/pause', async (req, res) => {
  const auto = state.automations.find((a) => a.id === req.params.id);
  if (!auto) return res.status(404).json({ error: 'Not found' });
  await stopRunner(auto.id, 'paused');
  res.json(auto);
});

app.post('/api/automations/:id/stop', async (req, res) => {
  const auto = state.automations.find((a) => a.id === req.params.id);
  if (!auto) return res.status(404).json({ error: 'Not found' });
  await stopRunner(auto.id, 'stopped');
  res.json(auto);
});

// Live Browser Tabs & Screenshot Preview
app.get('/api/automations/:id/tabs', (req, res) => {
  const runner = runners.get(req.params.id);
  if (!runner) return res.json([]);
  res.json(
    runner.tabs.map((t) => ({
      tabIndex: t.tabIndex,
      url: t.url,
      title: t.title,
      status: t.status,
      refreshes: t.refreshes,
      scrolls: t.scrolls,
      lastRefreshAt: t.lastRefreshAt,
      lastError: t.lastError,
    }))
  );
});

app.get('/api/automations/:id/tabs/:tabIndex/screenshot', async (req, res) => {
  const runner = runners.get(req.params.id);
  if (!runner) return res.status(404).json({ error: 'Automation not running' });
  const idx = Number(req.params.tabIndex);
  const tab = runner.tabs.find((t) => t.tabIndex === idx);
  if (!tab || !tab.page || tab.page.isClosed()) {
    return res.status(404).json({ error: 'Tab not found or closed' });
  }
  try {
    const buf = await tab.page.screenshot({ type: 'jpeg', quality: 55, timeout: 10000 });
    res.json({
      ok: true,
      tabIndex: tab.tabIndex,
      url: tab.page.url() || tab.url,
      title: tab.title,
      status: tab.status,
      image: `data:image/jpeg;base64,${buf.toString('base64')}`,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Proxies
app.get('/api/proxies', (_req, res) => res.json(state.proxies));

app.post('/api/proxies', (req, res) => {
  const p = {
    id: crypto.randomUUID(),
    label: req.body.label || `${req.body.host}:${req.body.port}`,
    protocol: String(req.body.protocol || 'HTTP').toUpperCase(),
    host: req.body.host,
    port: Number(req.body.port),
    username: req.body.username || '',
    password: req.body.password || '',
    enabled: req.body.enabled !== false,
    status: 'unchecked',
    publicIp: null,
    country: null,
    countryCode: null,
    city: null,
    isp: null,
    latencyMs: null,
    isAnonymousProxy: false,
    isHosting: false,
    lastCheckedAt: null,
  };
  state.proxies.unshift(p);
  persistState();
  res.status(201).json(p);
});

app.post('/api/proxies/bulk', (req, res) => {
  const list = Array.isArray(req.body) ? req.body : req.body.proxies || [];
  const added = list.map((item) => ({
    id: crypto.randomUUID(),
    label: item.label || `${item.host}:${item.port}`,
    protocol: String(item.protocol || 'HTTP').toUpperCase(),
    host: item.host,
    port: Number(item.port),
    username: item.username || '',
    password: item.password || '',
    enabled: true,
    status: 'unchecked',
    publicIp: null,
    country: null,
    countryCode: null,
    city: null,
    isp: null,
    latencyMs: null,
    isAnonymousProxy: false,
    isHosting: false,
    lastCheckedAt: null,
  }));
  state.proxies.unshift(...added);
  persistState();
  res.status(201).json(added);
});

app.put('/api/proxies/:id', (req, res) => {
  const idx = state.proxies.findIndex((p) => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  state.proxies[idx] = { ...state.proxies[idx], ...req.body, id: req.params.id };
  persistState();
  res.json(state.proxies[idx]);
});

app.delete('/api/proxies/:id', (req, res) => {
  state.proxies = state.proxies.filter((p) => p.id !== req.params.id);
  persistState();
  res.json({ ok: true });
});

app.post('/api/proxies/:id/check', async (req, res) => {
  const p = state.proxies.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const result = await checkProxy(p);
  Object.assign(p, result);
  persistState();
  res.json(p);
});

app.post('/api/proxies/check-all', async (_req, res) => {
  for (const p of state.proxies) {
    if (!p.enabled) continue;
    Object.assign(p, await checkProxy(p));
  }
  persistState();
  res.json(state.proxies);
});

// Logs
app.get('/api/logs', (req, res) => {
  let out = state.logs;
  if (req.query.automationId) out = out.filter((l) => l.automationId === req.query.automationId);
  if (req.query.level) out = out.filter((l) => l.level === req.query.level);
  const limit = Math.min(MAX_LOGS, Number(req.query.limit || 100));
  res.json(out.slice(0, limit));
});

app.delete('/api/logs', (_req, res) => {
  state.logs = [];
  persistState();
  res.json({ ok: true });
});

// Schedules
app.get('/api/schedules', (_req, res) => res.json(state.schedules));

app.post('/api/schedules', (req, res) => {
  const s = { id: crypto.randomUUID(), ...req.body, enabled: req.body.enabled !== false };
  state.schedules.unshift(s);
  persistState();
  res.status(201).json(s);
});

app.put('/api/schedules/:id', (req, res) => {
  const idx = state.schedules.findIndex((s) => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  state.schedules[idx] = { ...state.schedules[idx], ...req.body, id: req.params.id };
  persistState();
  res.json(state.schedules[idx]);
});

app.delete('/api/schedules/:id', (req, res) => {
  state.schedules = state.schedules.filter((s) => s.id !== req.params.id);
  persistState();
  res.json({ ok: true });
});

// Export / Import
app.get('/api/export', (_req, res) => res.json(state));

app.post('/api/import', (req, res) => {
  if (Array.isArray(req.body.automations)) state.automations = req.body.automations;
  if (Array.isArray(req.body.proxies)) state.proxies = req.body.proxies;
  if (Array.isArray(req.body.schedules)) state.schedules = req.body.schedules;
  persistState();
  res.json({ ok: true });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`${WORKER_NAME} listening on port ${PORT}`);
});
