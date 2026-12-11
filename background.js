/* ============================================================
 * UR 代理切换器 · background service worker
 * ------------------------------------------------------------
 * 直接对接 URnetwork API，实时抽卡：
 *   1. 账号池（自动建号 / 手动填 Key）
 *   2. 地区列表（provider-locations，84 个国家）
 *   3. 一键随机连接：清槽位 → 按地区抽 client → 设 Chrome 代理 → 验出口
 *   4. 换一个 = 删旧 proxy 重抽，秒级
 *   5. onAuthRequired 注入 Proxy-Authorization（token 当用户名）
 *   6. 边缘域名只解析 IPv4
 * ============================================================ */

const API_BASE = "https://api.bringyour.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
           "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// 边缘入口 IP 池：token 决定出口，入口只是接入点，任意边缘都能承载任意 token
const FALLBACK_EDGES = [
  "65.49.70.70", "65.49.70.71", "65.49.70.82", "65.49.70.84", "72.52.72.195"
];

/* 边缘健康评分（内存级）：记录每个边缘的连续失败次数和最近延迟，
 * 优先选健康且延迟低的入口；失败的入口自动降权并在冷却后恢复试探，
 * 避免某一边缘抖动时每轮抽卡都白撞上去。 */
const EDGE_STATS = new Map();
const EDGE_COOLDOWN_MS = 3 * 60 * 1000;

function recordEdgeResult(ip, ok, rttMs) {
  if (!ip) return;
  const cur = EDGE_STATS.get(ip) || { fails: 0, failAt: 0, rtt: 0 };
  if (ok) {
    cur.fails = 0;
    cur.failAt = 0;
    if (rttMs > 0) cur.rtt = cur.rtt ? Math.round(cur.rtt * 0.6 + rttMs * 0.4) : Math.round(rttMs);
  } else {
    cur.fails = Math.min(cur.fails + 1, 10);
    cur.failAt = Date.now();
  }
  EDGE_STATS.set(ip, cur);
}

function edgeScore(ip) {
  const s = EDGE_STATS.get(ip);
  if (!s) return 1000;
  // 冷却期过了就把历史失败权重衰减，允许边缘自愈回归
  const activeFails = (s.fails && Date.now() - s.failAt < EDGE_COOLDOWN_MS) ? s.fails : 0;
  return activeFails * 10000 + (s.rtt || 1000);
}

/* 按健康度排序边缘列表，同分时按 offset 轮换分散流量 */
function orderedEdges(offset = 0) {
  const n = FALLBACK_EDGES.length;
  const rotated = [];
  for (let i = 0; i < n; i++) rotated.push(FALLBACK_EDGES[(offset + i) % n]);
  return rotated.sort((a, b) => edgeScore(a) - edgeScore(b));
}

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const CLOUDFRONT_RE = /^(13\.|52\.(?:84|222)\.|54\.(?:230|239)\.|99\.84\.|143\.204\.|204\.246\.)/;

const EXIT_TIMEOUT = 7000;
/* 每个候选最多试 2 个入口：入口故障时能快速切到下一个。
 * 只有「快速失败」才换入口；首连超时（慢节点）直接在第一个入口判掉，
 * 不会把每个候选的等待时间翻倍。 */
const MAX_EDGE_TRIES = 2;

// 当前代理的认证 token（内存缓存，SW 休眠后从 storage 恢复）
let ACTIVE_TOKEN = null;

/* ============================================================
 * 存储
 * ============================================================ */

const DEFAULTS = {
  accounts: [],          // [{id,name,apiKey,seed,created}]
  currentAccountId: null,
  locations: [],         // [{locationId,cc,name,providers}]
  locationsAt: 0,
  selectedCCs: ["US"],
  enabled: false,
  current: null,         // {host,port,token,cc,ip,isp,city,latency,at,clientId}
  lastError: null,
  history: [],           // 最近连过的节点

  // 自愈
  autoRecover: true,     // 定时体检，代理挂了自动换
  autoCreateAccount: true, // 换不出来时自动建新账号
  autoRetry: true,       // 抽不到合格的自动继续抽（不用手动再点）

  // 重启行为
  autoConnect: true,     // 浏览器/扩展重启后自动接回去
  userDisconnected: false, // 上次是不是用户手动断开的（手动断开就不自动连）
  lastLocationId: null,  // 上次连的地区，重启时优先复用
  lastClientId: null,    // 上次连的 client，重启时优先复用（同一台出口机）
  resumeAt: 0,           // 上次尝试自动接回的时间（防止 SW 反复唤醒时重复重连）
  resumeFailed: false,   // 上次接回失败了（面板要如实显示，别假装已连接）

  // 家宽模式 & 抽卡模式
  homeMode: true,        // 默认开启：只抽住宅/移动宽带出口，排除机房/云厂商 IP
  pinMode: false,        // false=按地区平抽；true=走 find-providers2 优选提供商

  // 测速参数（平抽模式，面板里可调）
  warmupMs: 10000,       // 首连预热超时：冷启动隧道建立慢，给足时间
  dlMs: 8000,            // 单次下载测速超时
  minSpeed: 300,         // 下载速度合格线 KB/s（免费住宅节点常在 400~600，500 太严会误杀）
  maxLatency: 2000,      // 延迟合格线 ms
  geoMs: 6000,           // 出口归属查询超时

  // 钉住模式独立测速参数（面板切到钉住模式时显示并生效）
  pinWarmupMs: 18000,    // 钉住模式冷启动更慢，默认 18 秒
  pinDlMs: 12000,        // 钉住模式下载超时，默认 12 秒
  pinMinSpeed: 300,      // 钉住模式速度下限 KB/s
  pinMaxLatency: 2500,   // 钉住模式延迟上限 ms

  healthFailCount: 0,
  recovering: false,
  lastRecover: null,
  recoverAttempts: 0,    // 连续自动恢复失败次数（退避用，成功清零）
  lastRecoverTryAt: 0,   // 上次尝试自动恢复的时间（退避用）
  recoverFailed: false,  // 自动恢复已经放弃这一轮：面板要如实显示，别装作已连接
  createBlockedUntil: 0, // 建号被限流后的冷却截止时间（要落盘，SW 会被回收）

  // 断网保护（kill switch）：代理被动断开就断网，防真实 IP 泄露
  leakGuard: true,       // 开关，默认开。用户主动断开不受影响
  leakLocked: false,     // 当前是否处于断网锁定（黑洞代理）
  leakReason: null,      // 触发锁定的原因（面板显示）
  silentRetriedAt: 0,    // 上次静默自动重试的时间戳
  lastExitIp: null,      // 上次出口 IP，用于发现「被动断开后 IP 变了」并提醒
  exitWatchMs: 3000      // 出口 IP 实时监测间隔（ms）；设 0 可关闭。默认 3 秒。
};

async function getState() {
  const s = await chrome.storage.local.get(null);
  return { ...DEFAULTS, ...s };
}

async function patch(p) {
  await chrome.storage.local.set(p);
}

/* ============================================================
 * API
 * ============================================================ */

async function api(path, body = null, token = null, timeout = 45000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const headers = {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "User-Agent": UA
    };
    if (token) headers["Authorization"] = "Bearer " + token;
    const r = await fetch(API_BASE + path, {
      method: body === null ? "GET" : "POST",
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
      cache: "no-store",
      credentials: "omit"
    });
    let data = null;
    const text = await r.text();
    try { data = JSON.parse(text); } catch (e) { data = { _raw: text.slice(0, 300) }; }
    // 429 的服务端恢复窗口以 Retry-After 为准（秒数或 HTTP 日期），
    // 不写死固定时长——官方没有公布「N 次/天」这类固定额度。
    return { status: r.status, data, retryAfterMs: parseRetryAfter(r.headers && r.headers.get("Retry-After")) };
  } catch (e) {
    const msg = String((e && e.message) || e);
    throw new Error("请求 " + path + " 失败：" +
      (msg.includes("abort") ? "超时" : msg));
  } finally {
    clearTimeout(timer);
  }
}

/* 把 Retry-After 头（秒数或 HTTP 日期）转成毫秒；没有或无法解析返回 0，
 * 调用方据此决定「按服务端给的时间等」还是「不做固定等待」。 */
function parseRetryAfter(v) {
  if (v === null || v === undefined || v === "") return 0;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return Math.max(0, Number(s) * 1000);
  const t = Date.parse(s);              // HTTP 日期
  if (!Number.isNaN(t)) return Math.max(0, t - Date.now());
  return 0;
}

/* ---------- 账号 ---------- */

function randName() {
  const a = "abcdefghijklmnopqrstuvwxyz";
  let s = "urx";
  for (let i = 0; i < 7; i++) s += a[Math.floor(Math.random() * 26)];
  return s;
}

function randId() {
  return "acc" + Date.now() + Math.random().toString(36).slice(2, 6);
}

/* 账号列表的读-改-写必须串行，否则并发建号会互相覆盖（后写的把先写的冲掉） */
let ACCOUNT_LOCK = Promise.resolve();
function withAccountLock(fn) {
  const run = ACCOUNT_LOCK.then(fn, fn);
  ACCOUNT_LOCK = run.then(() => {}, () => {});
  return run;
}

async function createAccount() {
  const name = randName();
  const { status, data, retryAfterMs } = await api("/auth/network-create", {
    terms: true,
    network_name: name,
    user_name: name,
    product_updates: false
  }, null, 60000);

  if (status === 429) {
    // 不缓存冷却时间：用户换个 IP 就能立刻重试
    const e = new Error("建号被限流（429），请更换出口 IP 后重试");
    e.rateLimited = true;
    throw e;
  }
  if (!data || !data.seedphrase) {
    throw new Error("建号失败 (" + status + ")：" + JSON.stringify(data).slice(0, 160));
  }
  const net = data.network || {};
  const jwt = net.by_jwt;
  if (!jwt) throw new Error("建号成功但没拿到 JWT");

  const kr = await api("/account/api-key", { name: "ur-switch" }, jwt, 40000);
  const key = kr.data && kr.data.api_key;
  if (!key) throw new Error("取 API Key 失败 (" + kr.status + ")：" + JSON.stringify(kr.data).slice(0, 160));

  const acc = {
    id: randId(),
    name: net.network_name || name,
    apiKey: key,
    seed: data.seedphrase,
    created: Date.now()
  };
  await withAccountLock(async () => {
    const st = await getState();
    await patch({ accounts: [acc, ...st.accounts], currentAccountId: acc.id });
  });
  return acc;
}

async function importAccountByKey(key, name) {
  key = (key || "").trim();
  if (!/^urn_[A-Z0-9]{20,}$/i.test(key)) throw new Error("API Key 格式不对（应该以 urn_ 开头）");
  const { status } = await api("/network/proxies", null, key, 25000);
  if (status === 401) throw new Error("这个 Key 无效或已失效（401）");
  if (status !== 200) throw new Error("校验 Key 失败 (" + status + ")");
  const st = await getState();
  if (st.accounts.some((a) => a.apiKey === key)) throw new Error("这个 Key 已经在列表里了");
  const acc = {
    id: randId(),
    name: name || ("key-" + key.slice(4, 10)),
    apiKey: key,
    seed: null,
    created: Date.now()
  };
  await withAccountLock(async () => {
    const s2 = await getState();
    await patch({ accounts: [acc, ...s2.accounts], currentAccountId: acc.id });
  });
  return acc;
}

async function currentAccount() {
  const st = await getState();
  if (!st.accounts.length) return null;
  return st.accounts.find((a) => a.id === st.currentAccountId) || st.accounts[0];
}

/* ---------- 地区 ---------- */

async function loadLocations(force = false) {
  const st = await getState();
  const cached = Array.isArray(st.locations) ? st.locations : [];
  const fresh = cached.length && (Date.now() - (st.locationsAt || 0) < 6 * 3600e3);
  if (fresh && !force) return cached;

  const all = (st.accounts || []).slice().sort((a, b) =>
    (a.id === st.currentAccountId ? 0 : 1) - (b.id === st.currentAccountId ? 0 : 1));
  if (!all.length) {
    if (cached.length) return cached;
    throw new Error("还没有账号，先新建一个");
  }

  let lastErr = "拉地区列表失败";
  for (const acc of all) {
    try {
      const { status, data } = await api("/network/provider-locations", null, acc.apiKey, 25000);
      if (status === 401) { lastErr = "账号 Key 失效（401）"; continue; }
      if (status !== 200 || !data) { lastErr = "拉地区列表失败 (" + status + ")"; continue; }

      const locs = (data.locations || [])
        .filter((l) => (l.location_type || "country") === "country")
        .map((l) => ({
          locationId: l.location_id,
          cc: (l.country_code || "").toUpperCase(),
          name: l.country || l.name || "",
          providers: l.provider_count || 0,
          stable: !!l.stable
        }))
        .filter((l) => l.cc)
        .sort((a, b) => b.providers - a.providers);

      if (locs.length) {
        await patch({ locations: locs, locationsAt: Date.now() });
        preloadFlags(locs.map((l) => l.cc)).catch(() => {});
        return locs;
      }
      lastErr = "地区列表为空";
    } catch (e) {
      lastErr = String((e && e.message) || e);
    }
  }
  // 所有账号拉取均失败时，若有旧缓存则降级使用，不因地区接口瞬时抖动打断抽卡
  if (cached.length) return cached;
  throw new Error(lastErr);
}

/* ---------- 抽卡 ---------- */

/* 清掉这个账号在服务端占的所有 client 槽位。
 * guardSeq：传入时，一旦发现已经开了新一轮抽卡（RUN_SEQ 变了）就立刻停手 ——
 * 否则「断开」的后台清理会把用户紧接着新抽到的 client 一起删掉，
 * 表现就是刚连上就断、怎么抽都连不上。 */
async function clearSlots(apiKey, guardSeq, protectId) {
  const stale = () => guardSeq !== undefined && guardSeq !== RUN_SEQ;
  if (stale()) return 0;

  const { status, data } = await api("/network/proxies", null, apiKey, 25000);
  if (status !== 200) return 0;
  const clients = data.clients || [];
  let removed = 0;
  for (const c of clients) {
    if (stale()) break;
    /* 免费号只有 1 个槽位：如果占着槽的正是当前正在用的节点，删了它用户就
     * 「连着连着突然没网了」——抽卡前摘掉的代理再也恢复不回去。这个 client
     * 必须留着，宁可这次抽卡腾不出槽位（换别的账号抽），也不牺牲现有连接。 */
    if (protectId && c && c.client_id === protectId) continue;
    try {
      await api("/network/remove-client", { client_id: c.client_id }, apiKey, 20000);
      removed++;
    } catch (e) { /* 忽略单个失败 */ }
  }
  return removed;
}

/* ---------- 流量余额 ----------
 * GET /subscription/balance —— 真正的流量额度（API Key 就能调，不必 JWT）
 *   start_balance_byte_count  配额总量
 *   balance_byte_count        已结算的剩余
 *   open_transfer_byte_count  传输中（已扣未结算），要减掉才是「现在还能用多少」
 *   plan_label                Free / standard …
 * 老接口 /account/balance-codes 只给「余额码」，免费号恒为 null，仅作兜底。
 */
async function fetchBalance(apiKey) {
  if (!apiKey) return { ok: false, error: "没有账号" };

  try {
    const { status, data } = await api("/subscription/balance", null, apiKey, 15000);
    if (status === 200 && data) {
      const total = Number(data.start_balance_byte_count) || 0;
      const left = Number(data.balance_byte_count) || 0;
      const open = Number(data.open_transfer_byte_count) || 0;
      return {
        ok: true, source: "subscription",
        total, left, open,
        available: Math.max(0, left - open),
        plan: data.plan_label || (data.price_tier && data.price_tier.name) || "",
        guest: !!data.guest,
        updateTime: data.update_time || "",
        windows: (data.active_transfer_balances || []).length
      };
    }
  } catch (e) { /* 落到兜底 */ }

  // 兜底：余额码（免费号通常是 null）
  try {
    const { status, data } = await api("/account/balance-codes", null, apiKey, 15000);
    if (status !== 200) return { ok: false, error: "HTTP " + status };
    const codes = (data && data.balance_codes) || [];
    let bytes = 0, count = 0, known = false;
    for (const c of codes) {
      if (!c) continue;
      count++;
      const v = [c.balance_byte_count, c.byte_count, c.balance, c.data_balance, c.balance_bytes]
        .map((x) => Number(x))
        .find((x) => isFinite(x) && x > 0);
      if (v) { bytes += v; known = true; }
    }
    return { ok: true, source: "codes", count, bytes, known };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function parseProxy(data) {
  const pc = data.proxy_config_result || {};
  return {
    host: pc.proxy_host || "",
    httpPort: Number(pc.http_proxy_port) || 0,
    httpsPort: Number(pc.https_proxy_port) || 0,
    token: pc.auth_token || "",
    clientId: data.client_id || pc.client_id || ""
  };
}

/* ============================================================
 * 代理设置
 * ============================================================ */

/* 本扩展主动摘代理的时刻。selfCheck 靠它区分「我们自己正在切换」和「代理真的丢了」，
 * 不再把所有异常都扣到「其他扩展覆盖」头上。 */
let PROXY_OFF_AT = 0;

/* 谁握着浏览器的代理设置。参考官方 extension 的 proxy-control.ts：
 * chrome.proxy 是全局单例，另一个代理扩展（后装的优先）或系统策略可以拿到
 * 控制权。这时我们的 settings.set 要么被忽略、要么被立刻覆盖，表现就是
 * 「抽卡说连上了，实际走的还是别人的代理」——而且测速测的是那条别人的出口，
 * 会误判成「本节点达标」。所以在任何 applyProxy 之前先确认控制权在我们手上，
 * 拿不到就明确失败，别让假连接混过去。
 *   ours       = controlled_by_this_extension（我们设的值正在生效）
 *   available  = controllable_by_this_extension（没人占，我们可以设）
 *   other      = controlled_by_other_extensions（别的扩展占着，且优先级更高）
 *   policy     = not_controllable（策略/命令行锁定，扩展改不动） */
function proxyControlOf(levelOfControl) {
  switch (levelOfControl) {
    case "controlled_by_this_extension": return "ours";
    case "controlled_by_other_extensions": return "other";
    case "not_controllable": return "policy";
    default: return "available";
  }
}

async function readProxyControl() {
  const setting = await new Promise((resolve) => {
    try {
      chrome.proxy.settings.get({}, (d) => resolve(d || {}));
    } catch (e) { resolve({}); }
  });
  return {
    control: proxyControlOf(setting.levelOfControl),
    levelOfControl: setting.levelOfControl || "",
    mode: (setting.value && setting.value.mode) || ""
  };
}

/* 连接前检查：控制权在别人/策略手里就返回带 code 的失败，面板据此给出准确提示。
 * 用返回值而不是抛错 —— 自动恢复/接回也会走连接入口，抛错会被上层 catch 吞掉
 * 然后误判成「代理坏了」触发锁网；控制权被占是明确的环境问题，不该锁网。
 * 抽卡会先 clearProxySetting，清空后控制权仍是 available/ours，正常流程不受影响。 */
async function assertProxyControl() {
  const r = await readProxyControl();
  if (r.control === "policy") {
    return { ok: false, code: "proxy_policy",
      error: "浏览器代理被系统策略锁定，本扩展无法连接。请检查公司/家长控制策略或浏览器命令行参数。" };
  }
  if (r.control === "other") {
    return { ok: false, code: "proxy_other_extension",
      error: "另一个扩展正在控制浏览器代理，本扩展无法连接。请到浏览器扩展页关闭其它代理插件后重试。" };
  }
  return { ok: true, ...r };
}

async function applyProxy(host, port, scheme, token) {
  // 切回 fixed_servers 时必须清掉 PAC_AUTH，防止残留的并发预筛 token 覆盖 ACTIVE_TOKEN 引发 407 认证失败
  PAC_AUTH = null;
  ACTIVE_TOKEN = token || null;
  const owner = ++PROXY_SEQ;
  // 必须等 token 落盘再让代理生效。service worker 随时可能被回收，
  // 一旦回收，onAuthRequired 只能靠 storage 把 token 找回来 —— 写入没完成
  // 就等于「代理挂上了但没有密码」，表现就是所有请求静默失败。
  try { await chrome.storage.local.set({ activeToken: ACTIVE_TOKEN }); } catch (e) { /* ignore */ }
  return new Promise((resolve, reject) => {
    chrome.proxy.settings.set({
      value: {
        mode: "fixed_servers",
        rules: {
          singleProxy: { scheme: scheme || "http", host: String(host), port: Number(port) },
          // 关键：API 和 DoH 必须直连，否则「代理连上之后再去抽下一个」会因为
          // 走自己刚设的代理而超时（Failed to fetch）。
          // 出口检测的 ipinfo 故意不绕过 —— 它必须走代理才能测到真实出口。
          // 注意：这里**不能**把 api.bringyour.com 放进 bypassList。
          // 放在里面 = API 走直连；而国内直连 api.bringyour.com 是不通的
          // （实测 0.15s 直接失败），结果就是代理一挂上，扩展自己的 API 全废：
          // 第二轮流卡直接 Failed to fetch，接回节点时查 client 也失败。
          // 正确的做法是「设代理之前先清掉代理」，而不是让 API 绕开代理。
          bypassList: [
            "localhost", "127.0.0.1", "[::1]",
            "cloudflare-dns.com", "dns.google"
          ]
        }
      },
      scope: "regular"
    }, () => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else { PROXY_OFF_AT = 0; PROXY_OWNER = owner; resolve(owner); }
    });
  });
}

/* expectOwner：只清「自己那一份」。传了且当前 owner 已变（被新一轮接管），
 * 就什么都不做，避免把新一轮刚设好的代理清掉。不传则无条件清（用户断开等）。 */
async function clearProxySetting(expectOwner) {
  if (expectOwner !== undefined && expectOwner !== PROXY_OWNER) return;
  PROXY_OFF_AT = Date.now();
  ACTIVE_TOKEN = null;
  PAC_AUTH = null;
  PROXY_OWNER = ++PROXY_SEQ;
  try { await chrome.storage.local.set({ activeToken: null }); } catch (e) { /* ignore */ }
  return new Promise((resolve) => {
    chrome.proxy.settings.clear({ scope: "regular" }, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

/* PAC 并发预筛期间，每个通道用不同 token 认证：key = "host:port"。
 * 平时是 null，只有 screenCandidates 会填。 */
let PAC_AUTH = null;

/* 代理所有权令牌：谁最后设置了代理（PAC 或 fixed_servers），谁就是 owner。
 * 预筛结束清理时只清「自己设的那份」——被新一轮接管后旧批不能再清，
 * 否则会把新一轮刚挂好的代理抹掉；但用户单纯取消（没有新一轮）时，
 * owner 仍是自己，必须清掉，不能留下指向候选节点的 PAC。 */
let PROXY_OWNER = 0;
let PROXY_SEQ = 0;

/* 该用哪个 token 认证：并发预筛按 challenger（host:port）找对应通道的，
 * 平时只有一个 ACTIVE_TOKEN。返回 null 表示「内存里没有」，调用方再去 storage 捞。 */
function authForProxy(challenger) {
  if (challenger) {
    const key = String(challenger.host) + ":" + Number(challenger.port);
    if (PAC_AUTH) {
      const tok = PAC_AUTH.get(key);
      if (tok) return tok;
    }
  }
  return ACTIVE_TOKEN || null;
}

chrome.webRequest.onAuthRequired.addListener(
  (details, callback) => {
    if (!details.isProxy) { callback({}); return; }
    // 并发预筛：3 条通道各自的 token 不一样，必须按 challenger 找对应那个。
    // 认不出来才回落到单 token 逻辑。
    const tok = authForProxy(details.challenger);
    if (tok) {
      callback({ authCredentials: { username: tok, password: "" } });
      return;
    }
    if (ACTIVE_TOKEN) {
      callback({ authCredentials: { username: ACTIVE_TOKEN, password: "" } });
      return;
    }
    // SW 休眠后内存里的 token 没了，得从 storage 捞回来。
    // 不能只读 activeToken：它是 applyProxy 写的，而那条写入有可能没来得及落盘
    // SW 就被回收了。current.token 是 commitCurrent 跟着连接状态一起写的，更可靠。
    // callback 必须恰好调一次：storage 回读正常走 then；万一 SW 在 await 期间
    // 又被回收、promise 悬挂，用超时兜底放行，否则这个请求会一直卡住（表现为
    // 「页面转圈、别的都正常就这一个站打不开」）。replied 保证幂等。
    let replied = false;
    const once = (v) => { if (!replied) { replied = true; callback(v); } };
    const guard = setTimeout(() => once({}), 3000);
    chrome.storage.local.get(["activeToken", "enabled", "current"]).then((s) => {
      clearTimeout(guard);
      const tok = s.activeToken ||
        (s.enabled && s.current && s.current.token) || "";
      if (tok) {
        ACTIVE_TOKEN = tok;
        once({ authCredentials: { username: tok, password: "" } });
      } else {
        // 确实一个 token 都没有：说明代理是残留的（已经被断开/清掉）。
        // 明确取消，别让浏览器弹原生认证框 —— 用户既不知道密码也关不掉。
        once({ cancel: true });
      }
    }).catch(() => { clearTimeout(guard); once({}); });
    return true;
  },
  { urls: ["<all_urls>"] },
  ["asyncBlocking"]
);

/* ur.io 官方文档：浏览器报 proxy error 时立刻再查一次，不必等下个心跳周期。
 * 只认代理类错误（网站自己超时 / 404 不算），并做 45 秒节流 —— 官方 outage 期间
 * 失败最多每 45 秒计一次，否则一串错误会把恢复流程顶飞。
 * 这里用 probeOnly 只探活、不累加失败次数；失败计数仍由 1 分钟心跳负责。 */
const PROXY_ERROR_CODES = [
  "ERR_PROXY_CONNECTION_FAILED", "ERR_TUNNEL_CONNECTION_FAILED",
  "ERR_HTTPS_PROXY_TUNNEL_RESPONSE", "ERR_PROXY_AUTH_UNSUPPORTED"
];
let LAST_PROXY_ERR_AT = 0;
function onProxyError(error) {
  // 抽卡 / 恢复 / 接回期间代理本身在高频切换候选，忽略此时产生的错误，
  // 也不刷新节流时间戳，免得连上后真正的代理故障被误节流 45 秒。
  if (RUNNING_N > 0 || RECOVERING) return false;
  const err = String(error || "");
  if (!PROXY_ERROR_CODES.some((x) => err.indexOf(x) >= 0)) return false;
  const now = Date.now();
  if (now - LAST_PROXY_ERR_AT < 45000) return false;
  LAST_PROXY_ERR_AT = now;
  checkHealth({ probeOnly: true }).catch(() => {});
  return true;
}
chrome.webRequest.onErrorOccurred.addListener(
  (d) => { onProxyError(d && d.error); },
  { urls: ["<all_urls>"] }
);

/* ============================================================
 * 出口检测 / DoH
 * ============================================================ */

async function fetchJson(url, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url + (url.includes("?") ? "&" : "?") + "_t=" + Date.now(), {
      signal: ctrl.signal, cache: "no-store", credentials: "omit"
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

/* ============================================================
 * 并发预筛：3 个候选同时测
 * ------------------------------------------------------------
 * chrome.proxy 是全局单例，一个浏览器同一时刻只有一个代理 —— 所以不能像
 * 抽卡那样简单 Promise.all 三个 applyProxy，最后一个会把前面全盖掉。
 *
 * 但 chrome.proxy 支持 pac_script 模式，PAC 可以按「请求的域名」返回不同的
 * 代理。于是给每个候选分配一个不同的 Cloudflare 域名，PAC 里把域名映射到
 * 各自的边缘，浏览器就能在同一时刻通过 3 条不同隧道发请求 —— 真并发。
 * 认证靠 onAuthRequired 按 challenger（host:port）查 PAC_AUTH 取对应 token。
 *
 * 只并发测「延迟 + 出口 IP」：下载测速必须串行，因为三条通道抢的是同一条
 * 本地带宽，同时下载会让每一路的速度读数都失真。
 * ============================================================ */

/* 测速域名池：都是 Cloudflare 自己的域名，/cdn-cgi/trace 一律可用
 * （已实测 7 个域名全部返回 ip/loc）。一次最多用前 3 个。 */
const PROBE_HOSTS = [
  "chatgpt.com", "speed.cloudflare.com", "www.cloudflare.com",
  "cloudflare.com", "developers.cloudflare.com", "blog.cloudflare.com"
];

/* 把候选列表映射成 PAC 路由：host(测速域名) → 该候选的边缘
 * 绝不加 `; DIRECT` 兜底：代理失败时 Chrome 若静默回落直连，
 * 1) 死候选会测出本机直连的超低延迟并排第一，白白浪费后续下载测速；
 * 2) geoRule 回落直连会把真实 IP 暴露给第三方归属接口。
 * geoRule 串联所有候选代理（PROXY r0; PROXY r1; ...）：即使第 1 个候选不通，
 * 也会自动顺延走存活候选，既不泄露直连也不会因首候选故障拖死归属查询。 */
async function applyPacRoutes(routes) {
  const proxyStr = (r) => (r.scheme === "https" ? "HTTPS " : "PROXY ") + r.phost + ":" + r.pport;
  const rule = (host, r) => "  if (host === " + JSON.stringify(host) + ") return \"" + proxyStr(r) + "\";";
  const geoChain = routes.map(proxyStr).join("; ");
  const geoRule = "  if (dnsDomainIs(host, \"proxycheck.io\") || dnsDomainIs(host, \"ip-api.com\"))" +
    " return \"" + geoChain + "\";";
  const body = routes.map((r) => rule(r.host, r)).join("\n") + "\n" + geoRule;
  const data = "function FindProxyForURL(url, host) {\n" + body + "\n  return \"DIRECT\";\n}";
  PAC_AUTH = new Map(routes.map((r) => [r.phost + ":" + Number(r.pport), r.token]));
  ACTIVE_TOKEN = (routes[0] && routes[0].token) || null;
  const owner = ++PROXY_SEQ;          // 这份 PAC 归本次调用所有
  try { await chrome.storage.local.set({ activeToken: ACTIVE_TOKEN }); } catch (e) {}
  return new Promise((resolve, reject) => {
    chrome.proxy.settings.set({
      value: { mode: "pac_script", pacScript: { data } },
      scope: "regular"
    }, () => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      // 返回自己这份的 owner，调用方据此只清自己设的代理
      else { PROXY_OFF_AT = 0; PROXY_OWNER = owner; resolve(owner); }
    });
  });
}

/* 通过当前 PAC 通道打一次 trace，返回出口 IP / 国家码 / 首字节时间。
 * signal：整批预筛结束时统一作废还在飞的请求（别让慢候选占着带宽）。 */
async function probeHost(host, timeoutMs, signal) {
  const c = new AbortController();
  const to = setTimeout(() => c.abort(), timeoutMs);
  const onAbort = () => c.abort();
  if (signal) {
    if (signal.aborted) c.abort();
    else signal.addEventListener("abort", onAbort);
  }
  const t0 = nowMs();
  try {
    const r = await fetch("https://" + host + "/cdn-cgi/trace?_t=" + Date.now(), {
      signal: c.signal, cache: "no-store", credentials: "omit"
    });
    const ttfb = Math.max(0, Math.round(nowMs() - t0));
    if (!r.ok) return { ok: false, err: "trace HTTP " + r.status };
    const o = parseTrace(await r.text());
    if (!o.ip) return { ok: false, err: "拿不到出口 IP" };
    return { ok: true, ip: o.ip, cc: (o.loc || "").toUpperCase(), ttfb };
  } catch (e) {
    return { ok: false, err: (e && e.name === "AbortError") ? "首连超时" : "首连失败" };
  } finally {
    clearTimeout(to);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/* 一个候选的完整探测链：建连（不计延迟）→ 复用连接量真实延迟。
 * 优化：
 *   1) 家宽模式下 warm 拿到出口 IP 的瞬间就并发发起 geoOf，与 hot 测延迟重叠，省去 0.5~1.5s 串行等待；
 *   2) warm 与 hot 两次就发现出口 IP 漂移时当场淘汰，不浪费后续下载测速；
 *   3) 记录 firstSeenAt，供 3 秒稳定性复核扣除已流逝时间。 */
async function screenOne(route, T, signal, homeMode = false, pinMode = false) {
  const warmMs = T.warmupMs;
  let warm = await probeHost(route.host, warmMs, signal);
  // 钉住模式：新建指定提供商隧道常出现「首次假死、几秒后秒通」，
  // 首连失败时等 2 秒补探一次，避免把真家宽提前误杀。
  if (!warm.ok && pinMode && (!signal || !signal.aborted)) {
    await sleep(2000);
    if (!signal || !signal.aborted) {
      warm = await probeHost(route.host, warmMs, signal);
    }
  }
  if (!warm.ok) {
    recordEdgeResult(route.phost, false, 0);
    return { ok: false, err: warm.err };
  }
  const firstSeenAt = nowMs();
  // 家宽模式：出口 IP 一到手立刻与 hot 并发查归属，真正多线程并行
  const geoTask = (homeMode && warm.ip) ? geoOf(warm.ip, T.geoMs).catch(() => null) : null;
  // 热连接只打 200B trace，超时按 maxLatency 收紧，避免已建连但卡死的节点白等满 dlMs
  const hotTimeout = Math.min(T.dlMs, Math.max(T.maxLatency + 2000, 4500));
  const hot = await probeHost(route.host, hotTimeout, signal);
  if (hot.ok && warm.ip && hot.ip && hot.ip !== warm.ip) {
    return { ok: false, err: "出口 IP 不稳定（预筛漂移：" + warm.ip + " → " + hot.ip + "）" };
  }
  const use = hot.ok ? hot : warm;
  recordEdgeResult(route.phost, true, use.ttfb);
  return { ok: true, ip: use.ip, cc: use.cc, ttfb: use.ttfb, firstSeenAt, geoTask };
}

/* 并发预筛一批候选：每个候选一条独立的探测链，3 条同时跑。
 * 返回按延迟从快到慢排序的数组；不可用的标 ok:false。
 *
 * 快车道：同批只要有一个候选先冒头，其余的最多等到 FAST_LANE_MS。
 * 以前用 Promise.all 等全部返回，一个首连假死的候选（实测能挂 15 秒）
 * 会拖着整批一起等满 10 秒首连超时 —— 明明手上的候选已经够用了。
 * 一个都没冒头时不设快车道，慢线路还有完整的首连超时可用了。 */
async function screenCandidates(list, T, opt = {}) {
  const homeMode = !!opt.homeMode;
  const pinMode = !!opt.pinMode;
  const excludeIp = opt.excludeIp ? String(opt.excludeIp) : "";
  /* guard：这一批预筛是否还属于当前这一轮。用户点「换一个」后 RUN_SEQ 变了，
   * 旧批的 finally 如果照样 clearProxySetting，会把新一轮刚挂上的 PAC 清掉 ——
   * 新一轮预筛就会全部认证失败/走直连。所以被取代后必须不碰代理。 */
  const guard = typeof opt.guard === "function" ? opt.guard : () => true;
  const finish = (arr) => {
    arr.sort((a, b) => {
      if (a.ok !== b.ok) return a.ok ? -1 : 1;
      return (a.ttfb || 1e9) - (b.ttfb || 1e9);
    });
    return arr;
  };
  const n = Math.min(list.length, PROBE_HOSTS.length);
  const edges = orderedEdges(Math.floor(Math.random() * FALLBACK_EDGES.length));
  const routes = [];
  const screened = [];
  for (let k = 0; k < n; k++) {
    const c = list[k];
    const port = c.p && c.p.httpPort;
    if (!port) { screened.push({ c, ok: false, err: "没有可用端口" }); continue; }
    /* 关键：每个候选必须用「不同的入口 IP」。parseProxy 只给 proxy_host + 端口，
     * 三个账号抽到的往往是同一个 host:port —— 直接拿它做 PAC 路由会让三条规则
     * 全指向同一个代理，PAC_AUTH 又按 host:port 存 token，后一个覆盖前一个，
     * 「3 路并发」实际全测的是最后一个账号的节点（前两个被跳过）。
     * 候选自带 edgeIp（如接回场景）优先用；否则按健康度排序的入口池分流。
     * 入口 IP 与 token 解耦（见 FALLBACK_EDGES 注释），任意入口都能承载任意 token。 */
    let edge = (c.p && c.p.edgeIp) || edges[k % edges.length];
    /* 兜底唯一性：authForProxy 按 host:port 索引 token，若两个候选恰好
     * edge+port 相同，后一个会覆盖前一个，又退化成「只测最后一个」。
     * 候选自带 edgeIp 且撞车时，按序号换一个备用入口；端口不同的不算冲突。 */
    const used = new Set(routes.map((r) => r.phost + ":" + Number(r.pport)));
    if (used.has(edge + ":" + Number(port))) {
      for (let t = 0; t < edges.length; t++) {
        const alt = edges[(k + t) % edges.length];
        if (!used.has(alt + ":" + Number(port))) { edge = alt; break; }
      }
    }
    routes.push({
      host: PROBE_HOSTS[k], phost: edge,
      pport: port, scheme: "http", token: c.p.token, c
    });
  }
  // 超过域名池的候选（正常不会）留给串行兜底
  for (let k = n; k < list.length; k++) {
    screened.push({ c: list[k], ok: true, ip: "", cc: "", ttfb: 0, skipped: true });
  }
  if (!routes.length) return finish(screened);

  let myOwner = 0;
  try {
    myOwner = await applyPacRoutes(routes);   // 用返回值，别读全局（并发下会读错）
  } catch (e) {
    // PAC 挂不上（极少见）：不因为预筛失败就整轮作废，退回串行逐个测
    for (const r of routes) screened.push({ c: r.c, ok: true, ip: "", cc: "", ttfb: 0, skipped: true });
    return finish(screened);
  }

  const ctrl = new AbortController();
  /* 取消响应覆盖预筛全程（含 FAST_LANE_MS 阶段）：用户点「换一个」/断开后，
   * 200ms 内立刻 abort 在飞请求，不再干等满 4.5s 快车道才收手。 */
  let stopped = false;
  let resolveAbort;
  const abortedP = new Promise((res) => { resolveAbort = res; });
  const tick = setInterval(() => {
    if (!guard() && !stopped) { stopped = true; ctrl.abort(); resolveAbort(); }
  }, 200);
  try {
    const t0 = nowMs();
    let okSeen = false;
    const chains = routes.map((r) =>
      screenOne(r, T, ctrl.signal, homeMode, pinMode).then((x) => { if (x && x.ok) okSeen = true; return x; }));
    const allDone = Promise.all(chains);
    // 钉住模式下冷启动建连更慢，适当放宽快车道与宽限上限，避免把慢建连的真家宽砍死
    const laneMs = pinMode ? 12000 : FAST_LANE_MS;
    const graceMaxMs = pinMode ? 15000 : FAST_GRACE_MAX_MS;
    const totalBudgetMs = pinMode ? (T.warmupMs * 2 + 4000) : (T.warmupMs + T.dlMs + 300);
    /* 先等第一个冒头的（最多 laneMs）；若全部提前失败或被取消，立刻放行，
     * 绝不空等满 laneMs（旧实现全败时也会白等）。 */
    const firstOk = Promise.race(chains.map((p) =>
      p.then((x) => ((x && x.ok) ? x : new Promise(() => {})))));
    await withDeadline(Promise.race([firstOk, allDone, abortedP]), laneMs);
    if (!guard()) return finish(screened);
    const wait = okSeen
      ? Math.min(graceMaxMs, Math.max(FAST_GRACE_MS, totalBudgetMs - (nowMs() - t0)))
      : Math.max(0, totalBudgetMs - (nowMs() - t0));
    const got = await Promise.all(chains.map((p) => withDeadline(p, wait)));
    for (let k = 0; k < routes.length; k++) {
      const c = routes[k].c, x = got[k];
      if (!x) {
        screened.push({ c, ok: false, err: "首连慢（同批已有更快的候选）" });
      } else if (!x.ok) {
        screened.push({ c, ok: false, err: x.err || "连不上" });
      } else if (T.maxLatency && x.ttfb > T.maxLatency) {
        // 延迟已经超限：别再为它花一次下载测速（握手 + 下载要好几秒）
        screened.push({ c, ok: false, err: "延迟 " + x.ttfb + "ms 超过 " + T.maxLatency,
          ip: x.ip, cc: x.cc, ttfb: x.ttfb });
      } else if (excludeIp && x.ip && x.ip === excludeIp) {
        // 「换一个」时排除与当前正在使用的出口 IP 相同的候选，确保真正换到新 IP
        screened.push({ c, ok: false, err: "与当前出口 IP 相同（" + x.ip + "），跳过",
          ip: x.ip, cc: x.cc, ttfb: x.ttfb });
      } else if (isBadExitIp(x.ip, homeMode)) {
        // 命中黑名单：家宽模式下拦截已知机房 IP（如 GoCodeIT），全模式下拦截近期漂移/不稳定 IP
        screened.push({ c, ok: false, err: (homeMode ? "已知机房/不稳定出口 IP（" : "已知不稳定出口 IP（") + x.ip + "）",
          ip: x.ip, cc: x.cc, ttfb: x.ttfb });
      } else {
        // 带上预筛用的入口与首见时间：下载测速直接沿用这条已验证可达的入口，
        // 家宽模式下复用 screenOne 里已经并发发起的 geoTask（几乎零额外等待）。
        const item = {
          c, ok: true, ip: x.ip, cc: x.cc, ttfb: x.ttfb,
          edge: routes[k].phost, firstSeenAt: x.firstSeenAt || 0
        };
        if (homeMode) item.geoTask = x.geoTask || geoOf(x.ip, T.geoMs).catch(() => null);
        screened.push(item);
      }
    }
    if (homeMode) {
      for (const s of screened) {
        if (!s.ok || !s.geoTask) continue;
        const g = await s.geoTask;
        // 机房 / 云厂商：在下载测速之前就淘汰，省掉一次握手 + 一次下载
        const res = assessResidential(g);
        if (!res.ok) {
          s.ok = false;
          s.err = res.reason;
        }
      }
    }
  } finally {
    clearInterval(tick);
    ctrl.abort();                  // 还在飞的慢请求立刻作废，不占带宽
    // 只清「自己设的那份」PAC：被新一轮接管后 owner 已变，这里自然跳过，
    // 不会抹掉新一轮刚挂好的代理；单纯取消（没有新一轮）时 owner 还是自己，
    // 照常清掉，不留指向候选节点的残留。
    await clearProxySetting(myOwner);
  }
  return finish(screened);
}

/* ============================================================
 * 测速：预热一次 + 下载一次 ----------
 *   A. /cdn-cgi/trace → 建连（顺便拿出口 ip 和 loc 国家码），不计入延迟
 *   B. /__down        → 复用同一条连接，TTFB = 真实延迟，接收速率 = 下载速度
 * 一条合格线（<2s / >500KB/s）就在这一次下载里同时判定完。
 * 旧流程是「预热 + 3 次延迟采样 + 1.5MB 下载」，单次 30 秒起步。
 *
 * 注：speed.cloudflare.com/meta 字段更全，但会被 CF 挡成 403（返回 {}），
 *     所以用 cdn-cgi/trace 拿 ip+loc，城市/ISP 另外在后台补。
 */

const TRACE_URL = "https://chatgpt.com/cdn-cgi/trace";
const META_URL = TRACE_URL;
const TRACE_URL_ALT = TRACE_URL;
// ur.io 官方文档指定的心跳端点：走代理请求它，能端到端证明「代理 → 平台」是通的。
// 只用于连通性探测，不参与出口 IP 比对 —— 官方的 per-site affinity 会让不同域名
// 落到不同 provider，拿两个域名的 IP 互相比会产生假「IP 变化」。
const MYIP_URL = "https://api.bringyour.com/my-ip-info";
const DL_URL = "https://speed.cloudflare.com/__down?bytes=1500000";

/* 下面是出厂默认值，实际取值来自 storage（面板里可调） */
const MIN_SPEED_KBPS = 300;     // 下载速度下限
const MAX_LATENCY = 2000;       // 首字节时间上限
const MIN_BYTES = 400 * 1024;   // 收到这么多就够算速度了
const EARLY_PASS_BYTES = 128 * 1024;  // 提前判过关：下到 128KB 且持续 300ms 仍达标就不必下满 400KB
const GEO_WAIT_FAST = 900;      // 抽卡时最多等城市归属查询这么久（只是展示用，不该拖慢连接）
const FAST_LANE_MS = 4500;      // 并发预筛：等第一个候选冒头最多这么久
const FAST_GRACE_MS = 2500;     // 冒头之后给其余候选的宽限，超时还没回来的按「首连慢」淘汰
/* 建连慢的兜底宽限上限。UR 代理首连假死很常见（实测 3~6 秒才建连，之后热延迟
 * 不到 300ms），固定 2.5s 宽限会把这些好节点全误杀成「首连慢」——并发改造后
 * 成功率下滑的主因就是它。这里让宽限随建连耗时浮动，但封顶避免一个真假死
 * （挂 15 秒）的候选拖垮整批。 */
const FAST_GRACE_MAX_MS = 6000;
const REDRAW_MIN_GAP_MS = 400;  // 同一账号两次抽卡之间的最小间隔，防止 API 快速失败时疯狂空转
const MAX_DL_MS = 8000;         // 下载最多等这么久
const WARMUP_MS = 10000;        // 冷启动首连最多等这么久

/* 把面板里的数值收敛到安全区间，避免用户填 0 或天文数字把流程搞死 */
function tuneOf(o = {}) {
  const num = (v, def, lo, hi) => {
    const n = Number(v);
    if (!isFinite(n) || n <= 0) return def;
    return Math.min(hi, Math.max(lo, n));
  };
  return {
    warmupMs: num(o.warmupMs, WARMUP_MS, 2000, 60000),
    dlMs: num(o.dlMs, MAX_DL_MS, 2000, 60000),
    minSpeed: num(o.minSpeed, MIN_SPEED_KBPS, 50, 20000),
    maxLatency: num(o.maxLatency, MAX_LATENCY, 200, 20000),
    geoMs: num(o.geoMs, 6000, 1500, 15000)
  };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* 给一个 Promise 加截止时间：到点还没结果就返回 null（原 Promise 不被打断）。
 * 用在「等得起就等、等不起就先走」的地方：城市归属查询、并发预筛的快车道。 */
function withDeadline(p, ms) {
  let id;
  const d = new Promise((res) => { id = setTimeout(() => res(null), ms); });
  return Promise.race([
    Promise.resolve(p).then((v) => { clearTimeout(id); return v; }, () => { clearTimeout(id); return null; }),
    d
  ]);
}

/* 高精度单调时钟（毫秒，可带小数）。
 *
 * 为什么不用 Date.now() 算耗时：MV3 的 service worker 里 Date.now() 会被
 * Chromium 按系统时钟节拍量化，实测分辨率是 2ms —— 「结束 - 开始」永远落在
 * 偶数上，面板上的延迟就只剩 246 / 268 / 300 这种偶数，看起来像坏了。
 * performance.now() 是高精度单调计时器（也不受系统时间被 NTP 调整的影响），
 * 量延迟、量下载都该用它。 */
function nowMs() {
  try {
    if (typeof performance !== "undefined" && performance &&
        typeof performance.now === "function") {
      return performance.now();
    }
  } catch (e) { /* ignore */ }
  return Date.now();
}

/* 往 popup 推一行进度（popup 关着也无所谓，忽略报错） */
function notify(text, extra) {
  try {
    chrome.runtime.sendMessage({ type: "progress", text, ...(extra || {}) }, () => {
      void chrome.runtime.lastError;
    });
  } catch (e) { /* ignore */ }
}

/* ============================================================
 * MV3 service worker 保活
 * ------------------------------------------------------------
 * 一次抽卡要跑十几到几十秒。用户点开别的页面 → popup 关闭，如果这期间没有
 * 任何 Chrome API 调用，MV3 会在约 30 秒空闲后回收 service worker，抽卡就
 * 凭空消失，再打开面板什么都不剩。
 * 每 10 秒做一次极轻量的 API 调用把空闲计时器清零；引用计数支持嵌套流程。
 * 万一还是被回收，drawInProgress 落盘状态会在冷启动时如实提示（见文件末尾）。
 * ============================================================ */
let KA_TIMER = null;
let KA_USERS = 0;
function keepaliveOn() {
  KA_USERS++;
  if (KA_TIMER) return;
  const tick = () => {
    try { chrome.storage.local.get("__ka", () => { void chrome.runtime.lastError; }); }
    catch (e) { /* 正在被回收，无所谓 */ }
  };
  tick();
  KA_TIMER = setInterval(tick, 10000);
}
function keepaliveOff() {
  KA_USERS = Math.max(0, KA_USERS - 1);
  if (KA_USERS === 0 && KA_TIMER) {
    clearInterval(KA_TIMER);
    KA_TIMER = null;
  }
}

/* 冷启动清理：SW 被回收时会留下「正在抽卡 / 正在恢复」的残留状态。
 * 不清的话面板一直显示正在恢复，抽卡中断也没人告诉用户。 */
async function cleanupColdStart() {
  const st = await getState();
  if (st.recovering) await patch({ recovering: false });
  if (st.drawInProgress) {
    await patch({
      drawInProgress: false, drawSeq: 0,
      lastError: "上次抽卡被浏览器后台中断，请重新点连接"
    });
    systemNotify("抽卡被中断", "浏览器回收了后台进程，上次抽卡没有完成。请重新点一次连接。");
  }
  return st;
}

/* 解析 cdn-cgi/trace 的 key=value 文本 */
function parseTrace(text) {
  const o = {};
  for (const line of String(text || "").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) o[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return o;
}

/* 测一个节点：预热 → 一次下载同时拿延迟和速度
 *
 * 为什么必须预热：刚抽到的代理首连会「假死」。实测同一条线路
 *   第 1 次 15s 超时 / 第 2 次 3.4s / 第 3 次 1.2s，
 * 首连慢是隧道建立的过程，不代表节点质量。直接拿首连计时会把好节点全判死。
 * 所以第 1 个请求只用来建连（顺便拿出口 IP 和国家码），不计入延迟；
 * 第 2 个请求复用同一条连接，它的 TTFB 才是真实延迟，接收速率就是下载速度。
 */
async function quickPerf(tune = {}, onStep = null, known = null, geoWaitMs = 6000) {
  const T = tuneOf(tune);
  /* 测速过程实时回推给面板：IP 一到就显示 IP/国家码，城市查到就补城市，
   * TTFB 一到就显示延迟，下载每收一块就刷新速度。
   * 面板关着无所谓，notify 内部会吞掉报错。 */
  const step = (phase, data) => {
    const payload = { speedLive: true, phase, ...(data || {}) };
    try { if (typeof onStep === "function") onStep(payload); } catch (e) { /* ignore */ }
    notify("", payload);
  };

  // ---- 1) 预热 + 出口身份 ----
  // known：并发预筛已经量过这个候选（出口 IP / 国家码 / 热连接延迟都拿到了），
  // 不用再预热一遍 —— 再打一次 trace 只是白等 1~2 秒。
  let meta, knownLat = 0;
  if (known && known.ip) {
    meta = { ip: known.ip, cc: (known.cc || "").toUpperCase(), colo: "" };
    knownLat = Number(known.ttfb) || 0;
  } else {
    try {
      const c = new AbortController();
      const to = setTimeout(() => c.abort(), T.warmupMs);
      let r;
      try {
        r = await fetch(TRACE_URL + "?_t=" + Date.now(), {
          signal: c.signal, cache: "no-store", credentials: "omit"
        });
      } finally {
        clearTimeout(to);
      }
      if (!r.ok) return { ok: false, error: "trace HTTP " + r.status };
      const o = parseTrace(await r.text());
      if (!o.ip) return { ok: false, error: "拿不到出口 IP" };
      meta = { ip: o.ip, cc: (o.loc || "").toUpperCase(), colo: o.colo || "" };
    } catch (e) {
      return { ok: false, error: (e && e.name === "AbortError") ? "首连超时" : "首连失败" };
    }
  }

  // 出口身份一到就推给面板；城市并行查（走 GEO_CACHE / GEO_PENDING，带 ipwho 兜底），不阻塞测速
  step("ip", { ip: meta.ip, cc: meta.cc });
  const cityTask = (async () => {
    try {
      const g = await geoOf(meta.ip, T.geoMs);
      const city = (g && g.city) || "";
      const isp = (g && g.isp) || "";
      if (city) step("geo", { city, cc: (g && g.cc) || meta.cc });
      return { city, isp };
    } catch (e) {
      return { city: "", isp: "" };
    }
  })();

  // ---- 2) 一次下载：TTFB = 热延迟，速率 = 下载速度 ----
  const tD = nowMs();
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), T.dlMs);
  let received = 0, ttfb = null, tFirst = 0, tLast = 0, chunks = 0, lastPush = 0;
  try {
    const r = await fetch(DL_URL + "&_t=" + Date.now(), {
      signal: ac.signal, cache: "no-store", credentials: "omit"
    });
    if (!r.ok) return { ok: false, ...meta, error: "测速 HTTP " + r.status };
    // 用高精度时钟量 TTFB，再取整到 1ms：这样奇偶都有，不会被量化成偶数
    ttfb = Math.max(0, Math.round(nowMs() - tD));
    // 预筛已经用「已建连」的通道量过延迟：那才是这个节点的真实延迟。
    // 这里的 TTFB 是到 speed.cloudflare.com 的新连接（含 TLS 握手），会偏高，
    // 拿它当延迟会把好节点判成慢节点。
    if (knownLat) ttfb = knownLat;
    step("latency", { latency: ttfb });
    if (r.body && r.body.getReader) {
      const reader = r.body.getReader();
      while (received < MIN_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length) {
          const tNow = nowMs();
          if (!tFirst) tFirst = tNow;
          received += value.length;
          tLast = tNow;
          chunks++;
          // 节流 120ms 推一次，避免几十个数据块把面板刷爆
          if (tLast - lastPush >= 120) {
            lastPush = tLast;
            const el = Math.max((tLast - tFirst) / 1000, 0.15);
            step("speed", { speed: Math.round(received / 1024 / el) });
          }
          /* 提前判定：够下结论就不用把 400KB 下完，也不用耗到 dlMs 超时。
           *   过关：已下 ≥160KB 且持续 ≥350ms，速率仍达标 —— 慢启动只会让
           *         早期速率偏低，所以这时判过关是保守的，不会虚高；
           *   不过关：持续 ≥1.5s 速率还不到下限的 60% —— 再等也翻不了盘，
           *         以前这种节点要一直等到 8 秒超时。 */
          const el = (tNow - tFirst) / 1000;
          const kbpsNow = el > 0 ? received / 1024 / el : 0;
          if (received >= EARLY_PASS_BYTES && el >= 0.30 && kbpsNow >= T.minSpeed) break;
          if (el >= 1.5 && kbpsNow < T.minSpeed * 0.6) break;
        }
      }
      try { reader.cancel(); } catch (e) { /* ignore */ }
    } else {
      const buf = await r.arrayBuffer();
      received = buf.byteLength;
      tFirst = tD; tLast = nowMs(); chunks = 99;
    }
  } catch (e) {
    /* 超时/中断：用已经收到的字节算，慢就是慢 */
  } finally {
    clearTimeout(to);
  }

  /* 城市 / ISP 只是展示用，不该拖住「连上了」这个结果：
   *   手动点测速（默认 6000ms）等得起，照常等完整结果；
   *   抽卡（geoWaitMs = GEO_WAIT_FAST）最多等 900ms，没等到就先返回，
   *   结果通过 geoTask 留给调用方回填（见 backfillGeo）。 */
  const geo = (await withDeadline(cityTask, geoWaitMs)) || {};
  if (ttfb === null) return { ok: false, ...meta, ...geo, error: "测速超时" };
  // 分块 >= 2 才用「首字节→末字节」；否则退回从请求发起算（保守，不虚高）
  const span = chunks >= 2 ? (tLast - tFirst) : (tLast - tD);
  const dur = Math.max(span / 1000, 0.05);
  const kbps = received ? Math.round(received / 1024 / dur) : 0;
  step("speed", { speed: kbps });

  const base = { ...meta, ...geo, ttfb, kbps, geoTask: cityTask };
  if (ttfb > T.maxLatency) {
    return { ok: false, ...base, error: "延迟 " + ttfb + "ms 超过 " + T.maxLatency };
  }
  if (kbps < T.minSpeed) {
    return { ok: false, ...base, error: "速度 " + kbps + "KB/s 低于 " + T.minSpeed };
  }
  return { ok: true, ...base };
}

async function testExit(opts = {}) {
  const perf = await quickPerf(opts.tune || opts, opts.onStep || null);
  // 失败也必须带回已经拿到的出口 IP：速度不合格是性能问题，
  // 出口 IP 变了是安全问题，后者优先，不能因为「测速失败」就漏掉。
  if (!perf.ok) return {
    ok: false, error: perf.error,
    ip: perf.ip || null, cc: perf.cc || "",
    city: perf.city || "", org: perf.isp || "",
    latency: perf.ttfb || 0, speed: perf.kbps || 0
  };
  return {
    ok: true, ip: perf.ip,
    cc: perf.cc || "", city: perf.city || "", org: perf.isp || "",
    latency: perf.ttfb, speed: perf.kbps
  };
}

/* ============================================================
 * 出口归属与家宽检测
 * ------------------------------------------------------------
 * 主源：proxycheck.io（HTTPS、免 Key、不限并发，且走候选代理出口各自独立配额）
 *   直接返回权威 type 字段：
 *     - "Residential" → 住宅宽带（家宽）
 *     - "Wireless"    → 移动蜂窝宽带（移动家宽）
 *     - "Hosting" / "Business" / "VPN" / "Tor" / "SOCKS" 等 → 明确非家宽，直接淘汰
 * 兜底：仅主源超时/异常时回落 ip-api.com + DC_RE 云厂商名单。
 * ============================================================ */

const GEO_URL = "http://ip-api.com/json/";
const GEO_FIELDS = "status,message,countryCode,city,isp,org,as,hosting,proxy,mobile";
const GEO_CACHE = new Map();      // ip → 归属结果
const GEO_CACHE_MAX = 300;

/* 主源：proxycheck.io（HTTPS、免 Key、不限并发、精准区分 Residential / Wireless / Hosting / Business / VPN） */
async function geoViaProxyCheck(ip, ms = 6000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(
      "https://proxycheck.io/v2/" + encodeURIComponent(ip) + "?vpn=1&asn=1",
      { signal: ctrl.signal, cache: "no-store", credentials: "omit" });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || (j.status !== "ok" && j.status !== "warning")) return null;
    const d = j[ip];
    if (!d || typeof d !== "object") return null;
    const tp = String(d.type || "").trim();
    const tpLow = tp.toLowerCase();
    const isRes = tpLow === "residential";
    const isMob = tpLow === "wireless" || tpLow === "mobile";
    // 只把明确的机房/商宽/服务器类型判为非住宅；
    // 故意不把 proxycheck.io 的 "VPN" 一刀切判死：URnetwork 本身是 P2P 代理网络，
    // 真实家宽（如 Comcast/AT&T）也常被标成 VPN；若是 AWS/Linode 等机房 VPN，
    // 另一路 ip-api.com(hosting=true) 与 DC_RE 名单仍会精准拦截。
    const isNonHome = tpLow === "hosting" || tpLow === "business" ||
      tpLow === "datacenter" || tpLow === "compromised server" || tpLow === "tor";
    return {
      cc: (d.isocode || "").toUpperCase(),
      city: d.city || "",
      isp: d.provider || d.organisation || "",
      org: d.organisation || d.provider || "",
      as: d.asn || "",
      ipClass: tp,                 // 原始类型：Residential / Wireless / Business / Hosting / VPN ...
      hosting: (isRes || isMob) ? false : (isNonHome ? true : null),
      tor: tpLow === "tor",
      mobile: isMob
    };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/* 备用源：ip-api.com（仅主源失败时兜底） */
async function geoViaIpApi(ip, ms = 6000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(
      GEO_URL + encodeURIComponent(ip) + "?fields=" + GEO_FIELDS + "&_t=" + Date.now(),
      { signal: ctrl.signal, cache: "no-store", credentials: "omit" });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || j.status !== "success") return null;
    return {
      cc: (j.countryCode || "").toUpperCase(),
      city: j.city || "",
      isp: j.isp || j.org || "",
      org: j.org || "",
      as: j.as || "",
      ipClass: "",
      hosting: !!j.hosting,
      tor: null,
      mobile: !!j.mobile
    };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/* 双源合并：任一家判定为非住宅（hosting=true）或 Tor 即判定为非家宽 */
function mergeGeoDual(a, b) {
  if (!a) return b;
  if (!b) return a;
  const hosting = (a.hosting === true || b.hosting === true) ? true
    : (a.hosting === false || b.hosting === false) ? false : null;
  const ipClass = a.hosting === true ? (a.ipClass || "非住宅")
    : (b.hosting === true ? "ip-api:hosting" : (a.ipClass || ""));
  return {
    cc: a.cc || b.cc || "",
    city: a.city || b.city || "",
    isp: a.isp || b.isp || "",
    org: [a.org, b.org].filter(Boolean).join(" / "),
    as: a.as || b.as || "",
    ipClass,
    hosting,
    tor: (a.tor === true || b.tor === true) ? true : false,
    mobile: (a.mobile === true || b.mobile === true)
  };
}

const GEO_PENDING = new Map();

async function geoOf(ip, ms = 6000) {
  if (!ip) return null;
  if (GEO_CACHE.has(ip)) return GEO_CACHE.get(ip);
  if (GEO_PENDING.has(ip)) return GEO_PENDING.get(ip);
  const task = (async () => {
    // 同时并行查 proxycheck.io + ip-api.com，有一家判非家宽就淘汰
    const [g1, g2] = await Promise.all([
      geoViaProxyCheck(ip, ms),
      geoViaIpApi(ip, ms)
    ]);
    const g = mergeGeoDual(g1, g2);
    if (g) {
      if (GEO_CACHE.size >= GEO_CACHE_MAX) GEO_CACHE.delete(GEO_CACHE.keys().next().value);
      GEO_CACHE.set(ip, g);
    }
    return g;
  })();
  GEO_PENDING.set(ip, task);
  try { return await task; } finally { GEO_PENDING.delete(ip); }
}

const DC_RE = new RegExp([
  "gocodeit", "hostpapa",
  "amazon", "\\baws\\b", "google cloud", "google llc", "microsoft", "azure", "oracle",
  "digitalocean", "linode", "akamai", "vultr", "choopa", "constant company",
  "hetzner", "\\bovh\\b", "kimsufi", "soyoustart", "contabo", "leaseweb", "cloudflare",
  "alibaba", "aliyun", "tencent", "huawei cloud", "baidu cloud", "ucloud",
  "scaleway", "online s\\.a\\.s", "upcloud", "kamatera", "hostinger", "hostwinds",
  "ionos", "rackspace", "equinix", "colocrossing", "quadranet", "multacom",
  "sharktech", "frantech", "buyvm", "psychz", "zenlayer", "gcore", "g-core", "m247",
  "servers\\.com", "hostdare", "hosthatch", "nocix", "wholesale internet",
  "datacamp", "cdn77", "fastly", "cloudfront", "softlayer", "ibm cloud",
  "netcup", "racknerd", "greencloud", "bandwagon", "\\bdmit\\b", "spartanhost",
  "clouvider", "velia", "worldstream", "nforce", "serverius", "fdcservers",
  "hyonix", "stark industries", "pq hosting", "aeza", "melbicom", "misaka",
  "xtom", "anexia", "interserver", "reliablesite", "servermania", "hostkey",
  "data\\s*center", "datacenter", "colocation", "\\bvps\\b", "cloud\\s*hosting",
  "web\\s*hosting", "dedicated\\s*server"
].join("|"), "i");

/* ============================================================
 * 「钉住」提供商池 + 坏节点记忆（find-providers2）
 * ------------------------------------------------------------
 * 实测规律：平抽（connect_location_id）极易反复撞上机房（如 NY/NJ GoCodeIT）
 * 与轮换出口；通过 find-providers2 拉取目标地区提供商列表，按 tier 升序、
 * 带宽（estimated_bytes_per_second）降序排列，美国默认把 NY/NJ 排到队尾，
 * 再逐个用 { client_id }「钉住」直测，命中稳定家宽的概率高得多。
 * 失败/机房/漂移的 providerId 与出口 IP 记入 30 分钟冷却黑名单，绝不重复踩坑。
 * ============================================================ */
const BAD_TTL_MS = 5 * 60 * 1000;      // 5 分钟短冷却，避免误伤偶发抖动节点
const BAD_PROVIDERS = new Map();       // providerClientId → expireAt
const BAD_EXIT_IPS = new Map();        // ip → expireAt
const STATIC_BAD_IPS = new Set(["23.246.184.30", "23.246.184.33"]); // 实测高频 GoCodeIT 机房出口
const PROVIDER_CACHE = new Map();      // locationId → { at, list: [...], used: Set }
const PROVIDER_PENDING = new Map();    // locationId → Promise（3 账号并发抽同地区时去重，只打 1 次 find-providers2）
const PROVIDER_CACHE_TTL = 10 * 60 * 1000;
const NY_NJ_RE = /\b(?:new\s*york|new\s*jersey)\b/i;

function markBadProvider(pid, dcOnly = false) {
  if (!pid) return;
  const k = String(pid);
  const prev = BAD_PROVIDERS.get(k);
  // 若之前已经因「死节点/漂移」全模式拉黑，不要被 dcOnly 降级覆盖
  const nextDcOnly = prev && Date.now() <= prev.exp ? (prev.dcOnly && dcOnly) : !!dcOnly;
  BAD_PROVIDERS.set(k, { exp: Date.now() + BAD_TTL_MS, dcOnly: nextDcOnly });
}
function isBadProvider(pid, homeMode = false) {
  if (!pid) return false;
  const k = String(pid);
  const item = BAD_PROVIDERS.get(k);
  if (!item) return false;
  if (Date.now() > item.exp) { BAD_PROVIDERS.delete(k); return false; }
  return homeMode ? true : !item.dcOnly;
}
function markBadExitIp(ip, dcOnly = false) {
  if (!ip) return;
  const k = String(ip);
  const prev = BAD_EXIT_IPS.get(k);
  const nextDcOnly = prev && Date.now() <= prev.exp ? (prev.dcOnly && dcOnly) : !!dcOnly;
  BAD_EXIT_IPS.set(k, { exp: Date.now() + BAD_TTL_MS, dcOnly: nextDcOnly });
}
function isBadExitIp(ip, homeMode = false) {
  if (!ip) return false;
  const k = String(ip);
  // 静态机房 IP（如 GoCodeIT）仅在家宽模式开启时拦截
  if (homeMode && STATIC_BAD_IPS.has(k)) return true;
  const item = BAD_EXIT_IPS.get(k);
  if (!item) return false;
  if (Date.now() > item.exp) { BAD_EXIT_IPS.delete(k); return false; }
  return homeMode ? true : !item.dcOnly;
}

/* 从 find-providers2 拉取并排序目标地区提供商；失败返回空数组（调用方自动回落平抽） */
async function nextPinnedProvider(apiKey, loc, homeMode) {
  if (!apiKey || !loc || !loc.locationId) return null;
  const key = String(loc.locationId);
  let entry = PROVIDER_CACHE.get(key);
  const expired = !entry || (Date.now() - entry.at > PROVIDER_CACHE_TTL);

  if (expired || !entry.list.length) {
    if (!PROVIDER_PENDING.has(key)) {
      const pTask = (async () => {
        const exclude = entry ? [...entry.used].slice(-200) : [];
        try {
          const { status, data } = await api("/network/find-providers2", {
            specs: [{ location_id: loc.locationId }],
            count: 200,
            ...(exclude.length ? { exclude_client_ids: exclude } : {})
          }, apiKey, 15000);
          if (status === 200 && data && Array.isArray(data.providers) && data.providers.length) {
            const isUS = String(loc.cc || "").toUpperCase() === "US";
            const used = entry ? entry.used : new Set();
            const ranked = data.providers
              .map((p) => {
                const id = p && (p.client_id || p.provider_client_id || "");
                const tier = (p && isFinite(Number(p.tier)) && Number(p.tier) > 0) ? Number(p.tier) : 99;
                const bw = (p && isFinite(Number(p.estimated_bytes_per_second)))
                  ? Number(p.estimated_bytes_per_second) : 0;
                const locTxt = [p && p.region, p && p.city, p && p.name, p && p.location_name]
                  .filter(Boolean).join(" ");
                const isNyNj = isUS && NY_NJ_RE.test(locTxt);
                return { id, tier, bw, isNyNj };
              })
              .filter((x) => x.id && !used.has(x.id) && !isBadProvider(x.id, homeMode))
              .sort((a, b) => {
                // 美国默认把高机房率的 NY/NJ 排到队尾（尤其家宽模式）
                if (homeMode && a.isNyNj !== b.isNyNj) return a.isNyNj ? 1 : -1;
                // tier 升序（tier 1 优先）
                if (a.tier !== b.tier) return a.tier - b.tier;
                // 同 tier 按预估带宽降序
                if (b.bw !== a.bw) return b.bw - a.bw;
                if (a.isNyNj !== b.isNyNj) return a.isNyNj ? 1 : -1;
                return 0;
              });
            PROVIDER_CACHE.set(key, { at: Date.now(), list: ranked, used });
          } else {
            // 接口返回空时短缓存 30s，避免每个账号反复空打 find-providers2
            PROVIDER_CACHE.set(key, { at: Date.now() - PROVIDER_CACHE_TTL + 30000, list: [], used: new Set() });
          }
        } catch (e) { /* 失败留空，回落平抽 */ }
      })().finally(() => { PROVIDER_PENDING.delete(key); });
      PROVIDER_PENDING.set(key, pTask);
    }
    await PROVIDER_PENDING.get(key);
    entry = PROVIDER_CACHE.get(key);
    if (!entry) return null;
  }

  while (entry.list.length) {
    const item = entry.list.shift();
    if (!item || !item.id || entry.used.has(item.id) || isBadProvider(item.id, homeMode)) continue;
    entry.used.add(item.id);
    return item.id;
  }
  return null;
}

/* 综合家宽评估：返回 { ok, residential, label, reason } */
function assessResidential(g) {
  if (!g) return { ok: true, residential: null, label: "", reason: "" };
  const brief = ispBrief(g);
  const tag = brief ? "（" + brief + "）" : "";

  if (g.hosting === true) {
    const cls = g.ipClass ? "（" + g.ipClass + (brief ? " · " + brief : "") + "）" : tag;
    return { ok: false, residential: false, label: "", reason: "非住宅 IP" + cls };
  }
  if (g.tor === true) {
    return { ok: false, residential: false, label: "", reason: "Tor 出口节点" + tag };
  }
  const text = [g.isp, g.org, g.as].filter(Boolean).join(" ");
  if (text && DC_RE.test(text)) {
    return { ok: false, residential: false, label: "", reason: "机房/云厂商 IP" + tag };
  }

  if (g.mobile === true) return { ok: true, residential: true, label: "移动家宽", reason: "" };
  if (g.hosting === false) return { ok: true, residential: true, label: "家宽", reason: "" };
  return { ok: true, residential: null, label: "", reason: "" };
}

/* 兼容旧调用：这个出口像不像机房？查不到返回 false（宁可放过，不可误杀） */
function looksLikeDatacenter(g) {
  return !assessResidential(g).ok;
}

function ispBrief(g) {
  if (!g) return "";
  return (g.isp || g.org || g.as || "").slice(0, 40);
}

async function dohResolve(name) {
  for (const u of [
    "https://cloudflare-dns.com/dns-query?name=" + encodeURIComponent(name) + "&type=A",
    "https://dns.google/resolve?name=" + encodeURIComponent(name) + "&type=A"
  ]) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      const r = await fetch(u, { headers: { accept: "application/dns-json" }, signal: ctrl.signal, cache: "no-store" });
      clearTimeout(t);
      if (!r.ok) continue;
      const j = await r.json();
      const ips = (j.Answer || [])
        .filter((a) => a.type === 1 && IPV4_RE.test(a.data || ""))
        .map((a) => a.data)
        .filter((ip) => !CLOUDFRONT_RE.test(ip));
      if (ips.length) return ips;
    } catch (e) { /* next */ }
  }
  return [];
}

/* ============================================================
 * 核心：随机连接
 * ============================================================ */

function pickLocation(locs, selectedCCs) {
  let pool = locs.filter((l) => selectedCCs.includes(l.cc) && l.providers > 0);
  if (!pool.length) pool = locs.filter((l) => l.providers > 0);
  if (!pool.length) throw new Error("没有可用地区");
  // 按 provider 数量加权，节点多的地区更容易被抽到（成功率更高）
  const total = pool.reduce((s, l) => s + Math.min(l.providers, 500), 0);
  let r = Math.random() * total;
  for (const l of pool) {
    r -= Math.min(l.providers, 500);
    if (r <= 0) return l;
  }
  return pool[0];
}

/* ============================================================
 * 抽卡（并行版）
 *
 * 为什么能并行、哪里不能并行：
 *   - 建号、抽卡（auth-client）都是纯 HTTP API，不碰浏览器代理 → 可以并发。
 *   - 测速必须走 chrome.proxy，而它是**全局单例**，同一时刻只能指向一个代理，
 *     所以测速只能串行。但配合极速测速（单次 1.5~3s），串行也够快。
 *
 * 流水线：3 个账号同时抽 → 谁先抽到谁先测 → 第一个达标立刻用
 *   （不是等 3 个都抽完再测，那样白白多等一轮 RTT）
 * ============================================================ */

const PARALLEL_ACCOUNTS = 3;   // 同时用几个账号抽
const MAX_ROUNDS = 3;          // 自动重试关掉时：最多抽 3 轮（9 个候选）
// 自动重试开着时不按轮数封顶（0 = 不限轮），只看时间预算
const DRAW_BUDGET_MS = 5 * 60 * 1000; // 单次抽卡总时长上限 5 分钟，到点就收手（原来 6 轮 / 120 秒）

/* 建号被 429 限流后的冷却时间：以服务端 Retry-After 为准，不写死。
 * 服务端没给 Retry-After 时不设冷却，下次抽卡照常再试（有 400ms 间隔兜底）。
 * 冷却必须落在 storage 里 —— SW 30 秒没活动就被回收，内存变量会跟着丢。 */

/* 保证至少有 n 个可用账号。
   返回 { accs, info }：info 带「这次新建了几个、失败几个、是否被限流」，
   popup 要拿它显示「3/3 账号就绪」「新建 2 个，失败 1 个」这类精确状态。 */
async function ensureAccounts(n) {
  const st = await getState();
  const all = st.accounts || [];
  // 当前账号排最前，优先用它
  const sorted = all.slice().sort((a, b) => {
    const pa = a.id === st.currentAccountId ? 0 : 1;
    const pb = b.id === st.currentAccountId ? 0 : 1;
    return pa - pb;
  });
  const pool = sorted.slice(0, n);
  const need = n - pool.length;

  const info = {
    total: n,
    ready: pool.length,
    created: 0,
    failed: 0,
    blocked: false,
    names: pool.map((a) => a.name || a.id)
  };

  if (need <= 0) return { accs: pool, info };

  notify("正在新建 " + need + " 个账号…", { acct: { ...info, creating: need } });

  const rs = await Promise.allSettled(
    Array.from({ length: need }, () => createAccount())
  );
  for (const r of rs) {
    if (r.status === "fulfilled" && r.value) {
      pool.push(r.value);
      info.created++;
    } else {
      info.failed++;
      const why = r.reason;
      if (why && why.rateLimited) {
        info.blocked = true;
      }
    }
  }

  info.ready = pool.length;
  info.names = pool.map((a) => a.name || a.id);
  return { accs: pool, info };
}

/* 一句话概括账号就绪情况，抽卡时显示在副标题上 */
function acctSummary(info) {
  let s = info.ready + "/" + info.total + " 账号就绪";
  if (info.created) s += "，新建 " + info.created;
  if (info.failed) {
    s += "，失败 " + info.failed;
    if (info.blocked) s += "（建号被限流，请更换 IP 重试）";
  }
  return s;
}

/* 账号级硬失败（Key 失效 / 套餐限制）时，尝试建一个新账号把它换掉。
 * 约束和「换不出来时自动建号」开关一致：用户关了就不动；建号刚被 429 限流
 * （createBlockedUntil）时也不试，避免连续白撞。
 * 返回新账号对象（调用方用它替换槽位），失败返回 null（继续用原账号）。
 * 注意：抽卡速率限制（5/分钟）跟账号走，建新号也是免费号、照样受限，
 * 所以那种情况走的是「冷却到下一分钟」，不会进到这里。 */
async function tryReplaceAccount(oldAcc) {
  return withAccountLock(async () => {
    const st = await getState();
    if (st.autoCreateAccount === false) return null;
    let fresh;
    try {
      fresh = await createAccount();
    } catch (e) {
      if (e && e.rateLimited) notify("建号被限流（429），请更换出口 IP 后重试");
      return null;
    }
    notify("已换新账号 " + (fresh.name || "") + "，继续抽卡", { acct: { replaced: oldAcc && oldAcc.name } });
    return fresh;
  });
}

/* 抽一次卡：只调 API，不动浏览器代理，所以可以并发调用。
 * providerClientId 有值时采用「钉住」模式（直接锁定特定优质提供商），
 * 否则回落到 connect_location_id 平抽。 */
async function drawProxy(acc, loc, guardSeq, protectClientId, providerClientId = null) {
  const body = {
    proxy_config: {
      initial_device_state: {
        location: providerClientId
          ? { client_id: providerClientId }
          : { connect_location_id: { location_id: loc.locationId } }
      }
    }
  };

  let { status, data } = await api("/network/auth-client", body, acc.apiKey, 30000);

  if (status === 401) {
    const e = new Error("账号 Key 失效（401）");
    e.keyInvalid = true;
    throw e;
  }

  /* 官方 OpenAPI 原文：免费账号的两种限额（1 个活跃代理 / 每分钟 5 个新代理）
   * 都会**同时**设置 client_limit_exceeded 和 upgrade_required。upgrade_required
   * 在这里只表示「Pro 能解除」，不等于「账号套餐不够、建号也没用」。
   * 所以必须先判 client_limit_exceeded 并走清槽位/限流分支；只有**不带**
   * client_limit_exceeded 的纯 upgrade_required 才是真正的套餐级硬限制。
   * 之前把 upgrade_required 放前面，免费号一撞限额就直接退场，clearSlots
   * 根本没机会跑 —— 这是抽卡大面积失败的真凶。 */
  const errObj = data && data.error;
  if (errObj && errObj.client_limit_exceeded) {
    const msg = String(errObj.message || "");
    // 速率限制（报错 message 里说 "a minute"）：清槽位无效，别白删在用的节点。
    // 恢复时间完全按服务端给的来——error.retry_after_ms / retry_after_seconds，
    // 或响应的 Retry-After 头；没给就不写死。本轮该账号直接退场，别的账号继续抽。
    if (/a minute|per minute|too (many|fast)/i.test(msg)) {
      const e = new Error("抽卡速率限制：" + (msg || "服务端限流，稍后恢复"));
      e.rateLimited = true;
      e.retryAfterMs = errObj.retry_after_ms ||
        (errObj.retry_after_seconds ? errObj.retry_after_seconds * 1000 : 0);
      throw e;
    }
    await clearSlots(acc.apiKey, guardSeq, protectClientId);
    // 清槽位期间用户可能已经点了断开或开了新一轮。此时再 auth-client
    // 抽一个 client，就没人认领它了 —— 白占槽位，下一轮又撞 client_limit_exceeded。
    if (guardSeq !== undefined && guardSeq !== RUN_SEQ) {
      throw new Error("已被新一轮取代");
    }
    const r2 = await api("/network/auth-client", body, acc.apiKey, 30000);
    if (r2.status === 200 && r2.data && r2.data.proxy_config_result) {
      data = r2.data;
      status = 200;
    } else {
      /* 清完还是满 —— 多半是唯一槽位被「正在用的节点」占着（protectClientId
       * 故意没删）。这不是瞬时故障，重抽一百次也一样，别让这个账号空转到预算耗尽。 */
      const e = new Error(protectClientId ? "槽位被在用的节点占用（已保护，跳过此号）" : "槽位已满且清理失败");
      e.slotBlocked = true;
      throw e;
    }
  } else if (errObj && errObj.upgrade_required) {
    // 纯粹的套餐限制（没有 client_limit_exceeded）：Pro-only 功能或并发上限，
    // 建号也解决不了（新号还是免费套餐），别把 API 额度和 5 分钟预算烧光。
    const e = new Error("套餐限制：" + String(errObj.message || "需升级到 UR Pro"));
    e.upgradeRequired = true;
    throw e;
  }

  if (!data || !data.proxy_config_result) {
    throw new Error("抽卡失败 (" + status + ")");
  }
  const p = parseProxy(data);
  if (!p.host || !p.httpPort || !p.token) throw new Error("代理信息不完整");
  return p;
}

/* 城市 / ISP 查询没赶上「连上」那一刻：查到了再补到当前节点和历史记录上。
 * 抽卡时归属查询最多等 GEO_WAIT_FAST，ip-api 偶尔慢（免费档走 HTTP，还可能
 * 被限流），以前会把它当成连接结果的一部分一起等，白等最多 6 秒。
 * 回填只补展示字段；期间用户断开 / 换了节点 / 作废了这一代就什么都不做。 */
function backfillGeo(ip, task, ep) {
  Promise.resolve(task).then(async (g) => {
    if (!g || (!g.city && !g.isp) || ep !== ABORT_EPOCH) return;
    const st = await getState();
    if (ep !== ABORT_EPOCH || !st.enabled || !st.current || st.current.ip !== ip) return;
    if (st.current.city && st.current.isp) return;
    const cur = {
      ...st.current,
      city: g.city || st.current.city || "",
      isp: g.isp || st.current.isp || "",
      asn: g.as || st.current.asn || ""
    };
    const history = (st.history || []).map((h) =>
      (h && h.ip === ip && h.clientId === cur.clientId)
        ? { ...h, city: cur.city, isp: cur.isp } : h);
    await patch({ current: cur, history });
    notify("", { geoBackfill: true });
  }).catch(() => {});
}

/* 是否正处于候选代理实测（applyAndTest 期间 chrome.proxy 指向未验证的候选节点）。
 * 此时暂停后台账号的抽卡 API，避免：
 *   1) auth-client / remove-client 误走这个可能不通的候选代理导致 Failed to fetch；
 *   2) 后台 API 流量与下载测速抢带宽，拉低好节点的测速读数。 */
let PROXY_TESTING = false;

/* 把候选挂上去实测：设代理 → 极速测速 → 3秒稳定性复核 → 达标就返回 */
async function applyAndTest(p, loc, opts = {}, seq = 0) {
  const T = tuneOf(opts.tune || opts);
  const scheme = opts.useHttps ? "https" : "http";
  const port = opts.useHttps ? (p.httpsPort || p.httpPort + 1) : p.httpPort;

  // 代次：调用方传进来就用它的，否则取当前代。这个循环每换一个边缘都会重新
  // applyProxy，如果中途用户点了「断开」或「取消」，必须立刻中止，不能继续挂代理。
  const ep = opts.ep !== undefined ? opts.ep : ABORT_EPOCH;
  const guard = typeof opts.guard === "function" ? opts.guard : null;
  const aborted = () => ep !== ABORT_EPOCH || (guard !== null && !guard());
  /* 本次测速自己设的代理所有权。收尾只清自己那份：若期间被新一轮接管，
   * clearProxySetting(myOwner) 会跳过，不会把新一轮的代理抹掉。 */
  let myOwner = 0;
  const bail = async () => {
    await clearProxySetting(myOwner);
    const e = new Error("已断开");
    e.aborted = true;
    return e;
  };

  // token 与入口 IP 解耦，任意边缘都能承载任意 token，直接用按健康度排序的边缘池，
  // 不再现场跑 DoH（那要等 1~6 秒）。
  const ranked = orderedEdges(seq);
  const cands = [];
  /* 预筛已经用某个入口成功建连（opts.known.edge）：先试它。
   * 同一个入口接着用，连接池/线路状态是热的，比换一个陌生边缘快得多。
   * 它若在下载阶段失败，再按健康度轮换其余入口。 */
  const knownEdge = opts.known && opts.known.edge;
  if (knownEdge) cands.push(knownEdge);
  const maxCands = MAX_EDGE_TRIES + (knownEdge ? 1 : 0);
  for (let i = 0; i < ranked.length && cands.length < maxCands; i++) {
    const e = ranked[i];
    if (!cands.includes(e)) cands.push(e);
  }

  let lastErr = "";
  const trackTesting = !opts.skipTest;
  if (trackTesting) PROXY_TESTING = true;
  // 这个函数一旦失败/中止，必须把代理摘掉再抛：
  // 否则下一轮抽卡的 API 请求会走这个已经被判定不合格的代理，
  // 表现就是「第二轮 Failed to fetch」，永远只有第一轮有机会。
  try {
    for (const host of cands) {
      if (aborted()) throw await bail();
      try {
        myOwner = await applyProxy(host, port, scheme, p.token);   // 用返回值，别读全局
      } catch (e) {
        lastErr = "设置代理失败：" + (e.message || e);
        continue;
      }
      if (aborted()) throw await bail();

      // 接回 / 原地复连：不重新测速。
      // 历史记录里已经存着这个节点的出口 IP、地区、ISP、上次的延迟和速度，
      // client 也还在服务端（调用方查过），重新跑一遍预热(10s)+下载(8s)
      // 纯粹是让用户干等十几秒。这里直接沿用已知信息，挂上代理就返回；
      // 真不通的话心跳体检会发现并走自动恢复，不用在接回这一步堵着。
      if (opts.skipTest) {
        const k = opts.known || {};
        return {
          host: p.host, edgeIp: host, port, scheme, token: p.token,
          clientId: p.clientId, locationId: loc.locationId || k.locationId,
          cc: (k.cc || loc.cc || "").toUpperCase(),
          ip: k.ip || "",
          isp: k.isp || "",
          city: k.city || "",
          asn: k.asn || "",
          residential: (k.residential !== undefined && k.residential !== null)
            ? k.residential : null,
          ipType: k.ipType || "",
          latency: k.latency || 0, speed: k.speed || 0,
          speedMeasured: false, at: Date.now()
        };
      }

      // 并发预筛已经量过这个候选（出口 IP / 国家码 / 热延迟），直接复用，
      // 不再预热一遍；这里只补「下载速度」这一项必须串行测的指标。
      const known = (opts.known && opts.known.ip)
        ? { ip: opts.known.ip, cc: opts.known.cc, ttfb: opts.known.ttfb }
        : null;
      const perf = await quickPerf(T, null, known, GEO_WAIT_FAST);
      if (aborted()) throw await bail();
      if (!perf.ok) {
        lastErr = perf.error || "连接失败";
        // 只有「入口/连接级快速失败」才值得换入口：入口拒绝 / HTTP 错误 / 认证失败。
        // 「首连超时 / 测速超时 / 速度低于下限 / 延迟超过上限」都是出口节点本身慢，
        // 换边缘入口也还是同一台出口机，重试只会把慢节点的等待翻 2~3 倍。
        if (/超时|速度|延迟/.test(lastErr)) {
          if (/超时/.test(lastErr)) recordEdgeResult(host, false, 0);
          break;
        }
        recordEdgeResult(host, false, 0);
        continue;
      }
      recordEdgeResult(host, true, perf.ttfb);

      if (opts.excludeIp && perf.ip && perf.ip === opts.excludeIp) {
        throw new Error("与当前出口 IP 相同（" + perf.ip + "），跳过");
      }

      // 家宽模式：核验出口归属（命中 GEO_CACHE 时零延迟），机房/云厂商一律淘汰。
      // 这里必须 throw 而不是 continue —— 出口 IP 是 token 决定的，换边缘入口
      // 也还是同一个出口，重试纯属浪费一次预热。
      let geo = null, resInfo = null;
      if (opts.homeMode) {
        geo = await geoOf(perf.ip, T.geoMs);
        if (aborted()) throw await bail();
        resInfo = assessResidential(geo);
        if (!resInfo.ok) {
          throw new Error(resInfo.reason || "非家宽 IP");
        }
      } else if (!perf.city && !perf.isp && perf.geoTask) {
        // 非家宽模式：城市 / ISP 没等到就先连上，查到了再回填（见 backfillGeo）
        backfillGeo(perf.ip, perf.geoTask, ep);
      }

      // 3 次出口 IP 稳定性复核：
      //   - 经并发预筛来的候选已完成前 2 次一致（warm === hot），这里补第 3 次复核（距首见 ≥ 3s）；
      //   - 未经预筛的候选在这里补足 2 次复核（每次间隔 1.5s），同样确保 3 次连续出口 IP 完全一致。
      // 任意一次断连或 IP 漂移立刻淘汰并记入坏节点黑名单，由抽卡循环自动继续抽。
      const hadScreen = !!(opts.known && opts.known.ip);
      const extraProbes = hadScreen ? 1 : 2;
      for (let pIdx = 0; pIdx < extraProbes; pIdx++) {
        const elapsed = (pIdx === 0 && opts.known && opts.known.firstSeenAt)
          ? Math.max(0, nowMs() - opts.known.firstSeenAt) : 0;
        const waitMs = pIdx === 0
          ? (hadScreen ? Math.max(1000, Math.round(3000 - elapsed)) : 1500)
          : 1500;
        notify("出口 IP 稳定性复核中（" + (hadScreen ? "3/3" : (pIdx + 2) + "/3") + "）…");
        for (let waited = 0; waited < waitMs; waited += 200) {
          if (aborted()) throw await bail();
          await sleep(Math.min(200, waitMs - waited));
        }
        if (aborted()) throw await bail();
        const stab = await traceIp(Math.min(T.warmupMs, 6000), TRACE_URL);
        if (aborted()) throw await bail();
        if (!stab.ok) {
          throw new Error("节点不稳定（复核断连）");
        }
        if (perf.ip && stab.ip && stab.ip !== perf.ip) {
          markBadExitIp(perf.ip);
          throw new Error("出口 IP 不稳定（复核漂移：" + perf.ip + " → " + stab.ip + "）");
        }
      }

      return {
        host: p.host, edgeIp: host, port, scheme, token: p.token,
        clientId: p.clientId, locationId: loc.locationId,
        cc: (perf.cc || (geo && geo.cc) || loc.cc || "").toUpperCase(),
        ip: perf.ip,
        isp: (geo && geo.isp) || perf.isp || "",
        city: (geo && geo.city) || perf.city || "",
        asn: (geo && geo.as) || "",
        residential: resInfo ? resInfo.residential : null,
        ipType: resInfo ? resInfo.label : "",
        latency: perf.ttfb, speed: perf.kbps, speedMeasured: true,
        at: Date.now()
      };
    }
  } catch (e) {
    await clearProxySetting(myOwner);
    throw e;
  } finally {
    if (trackTesting) PROXY_TESTING = false;
  }
  await clearProxySetting(myOwner);
  throw new Error(lastErr || "连不上");
}
/* 没被采用的 client 在后台删掉，把账号槽位腾出来给下一轮/下次用 */
function cleanupLosers(list, winner) {
  for (const c of list) {
    const cid = c && c.p && c.p.clientId;
    if (!cid) continue;
    if (winner && cid === winner.clientId) continue;
    api("/network/remove-client", { client_id: cid }, c.acc.apiKey, 15000)
      .catch(() => { /* 后台清理，失败无所谓 */ });
  }
}

/* 连接后短窗复查：新 client 有时刚抽到就被服务端回收（免费号槽位抖动），
 * 用户表现为「连上没多久就断了」。等 2 分钟心跳太慢，这里在 15 秒后探一次，
 * 不通就立刻触发体检走恢复，不用干等。
 * 只做一次、只针对刚提交的这个 client；期间换过节点/被断开就作废。 */
function scheduleEarlyCheck(cur, ep) {
  setTimeout(async () => {
    try {
      const epoch = (ep === undefined) ? ABORT_EPOCH : ep;
      if (epoch !== ABORT_EPOCH) return;              // 已经被断开
      const st = await getState();
      if (!st.enabled || !st.current) return;
      if (st.current.clientId !== cur.clientId) return; // 已经换了别的节点
      if (st.leakLocked || RECOVERING || RUNNING_N > 0) return;
      const trace = await traceIp(RECOVER_PROBE_MS);
      // 复查期间可能发生了断网锁定 / 换节点，再确认一次才动手
      const now = await getState();
      if (!now.enabled || !now.current || now.current.clientId !== cur.clientId ||
          now.leakLocked || RECOVERING || RUNNING_N > 0) return;
      if (trace.ok) {
        // 复查顺便比出口 IP：变了按防泄露处理
        const expected = now.current.ip || now.lastExitIp;
        if (expected && trace.ip && trace.ip !== expected) {
          await guardExitIp(expected, trace.ip, "连接后复查");
        }
        return;
      }
      // 一次探活不通就当soft fail，交给体检的二次确认机制判断，
      // 避免单次抖动把刚连上的好节点换掉
      notify("刚连接的节点可能不通，正在复查…");
      await checkHealth();
    } catch (e) { /* 复查失败不影响已建立的连接，交给定时心跳 */ }
  }, 15000);
}

async function commitCurrent(cur, ep) {
  const st = await getState();
  // 传了代次就校验：期间用户点过断开，就别把连接写回去
  if (ep !== undefined && ep !== ABORT_EPOCH) return false;
  // 同一个节点重连不要在「最近连接」里堆一串重复项
  const keyOf = (n) => [n.clientId || "", n.ip || "", n.port || ""].join("|");
  const prev = (st.history || []).filter((n) => n && keyOf(n) !== keyOf(cur));
  // 最近连接只留 3 个：多了面板放不下，用户也只会点最近那几台
  const history = [cur, ...prev].slice(0, 3);
  await patch({
    enabled: true, current: cur, lastError: null, history,
    // 记住这次连的是什么，重启后优先按原样接回来
    lastLocationId: cur.locationId || st.lastLocationId || null,
    lastClientId: cur.clientId || null,
    userDisconnected: false,
    restartCleared: false,
    releasedLeak: false,
    resumeFailed: false,
    recoverFailed: false,
    // 连上了就解除断网锁定（黑洞代理已在 applyAndTest/applyProxy 时被替换）
    leakLocked: false, leakReason: null,
    lastExitIp: cur.ip || st.lastExitIp || null
  });
  setBadge(cur.cc);
  // 城市/ISP 不影响判断，放后台慢慢补，不拖慢抽卡
  if (!cur.city || !cur.isp) enrichGeo(cur).catch(() => {});
  // 刚连上的 client 有可能被服务端秒回收（免费号常见），等心跳 2 分钟才发现
  // 太久。安排一次短窗复查：15s 后探一次，不通就走体检快速换节点。
  scheduleEarlyCheck(cur, ep);
  // 连接已落地：启动出口 IP 实时看门狗（默认每 3 秒比对，变了立即断网保护）。
  // 抽卡期会被 stopExitWatch 暂停，这里重新拉起正好对齐新节点。
  startExitWatch().catch(() => {});
  // 必须显式返回 true：调用方是 `if (!committed) 回滚`，
  // 少了这一行，成功也会被当成失败 —— 节点测好了却被回滚删掉，
  // 面板上就是「已采用」瞬间变「未连接」。
  return true;
}

/* 后台补城市、ISP 和住宅类型（cdn-cgi/trace 只给国家码），统一走 geoOf 复用缓存和备用源 */
async function enrichGeo(cur) {
  if (!cur || !cur.ip || (cur.city && cur.isp && cur.ipType)) return;
  try {
    const g = await geoOf(cur.ip, 5000);
    if (!g) return;
    const res = assessResidential(g);
    const st = await getState();
    if (!st.current || st.current.ip !== cur.ip) return;   // 已经换掉了就别改
    const next = {
      ...st.current,
      cc: (g.cc || st.current.cc || "").toUpperCase(),
      city: g.city || st.current.city || "",
      isp: g.isp || st.current.isp || "",
      asn: g.as || st.current.asn || "",
      residential: st.current.residential !== null && st.current.residential !== undefined
        ? st.current.residential
        : res.residential,
      ipType: st.current.ipType || res.label || ""
    };
    const history = (st.history || []).map((h) => (h.ip === next.ip ? next : h));
    await patch({ current: next, history });
  } catch (e) { /* 补不到就算了 */ }
}

/* ============================================================
 * 取消
 * ------------------------------------------------------------
 * 抽卡过程中再点一次圆钮 = 取消。用自增序号做「代次」标记：
 * 取消时把 RUN_SEQ 加一，正在跑的那次循环每轮检查 seq !== RUN_SEQ，
 * 发现不是自己这一代就立刻收手。比 AbortController 简单，也不用
 * 把 signal 传进每一层。
 * ============================================================ */

let RUN_SEQ = 0;

/* 同时在飞的抽卡数。不能用布尔 —— 自动恢复和用户手动抽卡可能重叠，
 * 先结束的那个把布尔置 false，后一个就再也取消不掉了。 */
let RUNNING_N = 0;

/* 本轮已经测出合格节点、正在写状态。这时候取消没有意义 ——
 * 剩下的只是几十毫秒的 storage 写入，取消掉等于把好不容易抽到的好节点白扔，
 * 面板上就表现为「已采用」瞬间变成「已取消」。 */
let HAS_WINNER = false;

/* 用户主动断开时自增。所有在飞的流程（抽卡、自动恢复、重启接回）都要比对它：
 * 代号变了就说明「用户已经不要这个连接了」，必须立刻放弃，而且**不许回写状态**。
 * 没有这层保护时会出现：心跳触发自动恢复 → 用户点断开 → 恢复流程抽完照样连回去，
 * 表现成「断开变成了重新抽卡」。 */
let ABORT_EPOCH = 0;

function cancelRun() {
  // 已经测出合格节点了：这时候取消只会把好节点扔掉，直接忽略
  if (HAS_WINNER) return false;
  if (RUNNING_N > 0) {
    RUN_SEQ++;
    notify("正在取消…");
    return true;
  }
  // 恢复流程里两次抽卡之间 RUNNING_N 是 0，但用户看到的还是「正在恢复」的转圈。
  // 这时候点圆钮必须能停住，否则观感就是「点了没反应、一直在抽卡」。
  if (RECOVERING) {
    ABORT_EPOCH++;               // 作废恢复流程，它会立刻收手
    notify("正在停止自动恢复…");
    return true;
  }
  return false;
}

/* ============================================================
 * 探测调度（连接测试 / 测速）
 * ------------------------------------------------------------
 * chrome.proxy 是全局单例：抽卡过程中代理会被临时指向每一个候选节点。
 * 这期间做「测速」，测到的是候选节点，还会被 guardExitIp 判成
 * 「出口 IP 变了」直接断网 —— 用户只是手快多点了一下，网就没了。
 *
 * 所以探测不和抽卡真并行，但也不让用户白点一次：
 *   1) 抽卡中请求探测 → 排队，抽卡一结束立刻自动跑（面板显示「排队中」）
 *   2) 重复点击 / 两个入口同时请求 → 合并成一次，共享同一个结果（带宽有限）
 *   3) 探测跑到一半用户开始抽卡 → 结果作废，绝不拿它去锁网
 * ============================================================ */
let PROBE_EPOCH = 0;        // 每次抽卡开始 +1，在飞的探测据此作废
let PROBE_INFLIGHT = null;  // 正在排队 / 正在跑的探测（Promise，去重用）
let PROBE_STATE = "idle";   // idle | queued | running

/* 等抽卡 / 自动恢复收尾。超过 maxMs 就放弃，别让面板无限转圈。 */
async function probeWaitIdle(maxMs = 60000) {
  const t0 = nowMs();
  let told = false;
  while (RUNNING_N > 0 || RECOVERING) {
    if (nowMs() - t0 > maxMs) return false;
    if (!told) {
      told = true;
      PROBE_STATE = "queued";
      notify("抽卡中 · 测速已排队，抽完自动开始", { probe: "queued" });
    }
    await sleep(150);
  }
  return true;
}

function runProbe(fn) {
  if (PROBE_INFLIGHT) return PROBE_INFLIGHT;
  PROBE_STATE = "queued";
  PROBE_INFLIGHT = (async () => {
    try {
      if (!(await probeWaitIdle())) {
        return { ok: false, queued: false, error: "抽卡还在进行，稍后再测" };
      }
      PROBE_STATE = "running";
      notify("正在测速…", { probe: "running" });
      return await fn();
    } finally {
      PROBE_STATE = "idle";
      PROBE_INFLIGHT = null;
    }
  })();
  return PROBE_INFLIGHT;
}

async function randomConnect(opts = {}) {
  const seq = ++RUN_SEQ;
  RUNNING_N++;
  HAS_WINNER = false;
  // 抽卡一开始就把在飞的探测作废：它测的是候选节点，结果不能拿来判 IP、更不能锁网
  PROBE_EPOCH++;
  // 同理暂停出口 IP 看门狗：抽卡会摘代理、把代理临时指向候选，
  // 此时探到的 IP 不代表当前出口，继续比对必然误判成「IP 变了」而锁网。
  // 这就是「抽卡中代理断了自动换节点」的正确接入方式：不调 autoRecover
  // （它会另起一轮抽卡把当前这轮顶掉），而是由下面的 drawProxy 失败 →
  // reschedule(i) 让这个账号立刻重抽。
  stopExitWatch();
  keepaliveOn();
  // 落盘「正在抽卡」：即使 SW 真被浏览器回收，冷启动也能认出这是中断而非没点过
  try { await patch({ drawInProgress: true, drawSeq: seq }); } catch (e) {}
  try {
    return await randomConnectBody(opts, seq);
  } finally {
    HAS_WINNER = false;
    RUNNING_N = Math.max(0, RUNNING_N - 1);
    try {
      const s = await getState();
      if ((s.drawSeq || 0) <= seq) await patch({ drawInProgress: false, drawSeq: 0 });
    } catch (e) {}
    keepaliveOff();
    // 抽卡彻底退出（RUNNING_N 归零）后再拉起出口看门狗，避免 commitCurrent/restorePrev 内
    // 调用 startExitWatch 时因 RUNNING_N > 0 被静默跳过。
    if (RUNNING_N === 0 && !RECOVERING) startExitWatch().catch(() => {});
  }
}

async function randomConnectBody(opts, seq) {
  // 调用方（自动恢复 / 重启接回）会把自己的代次传下来：这样用户在这条链路
  // 中途点了断开，本次抽卡自己就会失效，而不是「子流程用新代次跑完并写回状态」。
  const ep = opts.ep !== undefined ? opts.ep : ABORT_EPOCH;
  const killed = () => seq !== RUN_SEQ || ep !== ABORT_EPOCH;
  // 只有「既没被新一轮取代、也没被用户断开」时才允许回写状态。
  // 只查 ep 不够：用户点「换一个」时旧流程的 ep 没变，但它已经被新一轮取代了，
  // 这时候回写 enabled:false 会把新一轮刚连好的东西抹掉。
  const mine = () => seq === RUN_SEQ && ep === ABORT_EPOCH;

  // 控制权检查放在摘代理之前：控制权若在别的扩展/策略手里，我们设的代理不会生效，
  // 后面所有测速都测的是那条别人的出口，抽到的「达标节点」全是假的（官方 proxy-control
  // 修的就是这个）。必须先失败，别白烧 API 额度更别造出假连接。
  const ctl = await assertProxyControl();
  if (!ctl.ok) return ctl;

  const st0 = await getState();
  // 记下「抽卡前正在用的节点」。抽卡一开始必须把代理摘掉（测新候选要用全局单例的
  // chrome.proxy），但抽失败时如果什么都不做，用户就从「有个能用的节点」直接掉到
  // 「完全没代理」—— 表现就是「连上了，然后自己断了」。所以失败时把它恢复回去。
  // 自动恢复/重启接回要传 restore:false：那时候这个节点本来就是坏的，恢复它没意义。
  const prevNode = (opts.restore !== false && st0.enabled && st0.current && st0.current.token)
    ? st0.current : null;
  const excludeIp = (prevNode && prevNode.ip) ? String(prevNode.ip) : "";
  const wasLocked = !!st0.leakLocked;
  const ccs = (opts.ccs && opts.ccs.length) ? opts.ccs
            : (st0.selectedCCs && st0.selectedCCs.length ? st0.selectedCCs : ["US"]);
  // 家宽模式 & 抽卡模式：调用方没显式指定就按设置走（家宽模式默认开）
  const homeMode = opts.homeMode !== undefined ? !!opts.homeMode : (st0.homeMode !== false);
  const pinMode = opts.pinMode !== undefined ? !!opts.pinMode : (st0.pinMode === true);
  // 测速参数：按当前抽卡模式（平抽 / 钉住）分别读取对应那一套参数，面板改完立刻生效
  const tune = tuneOf({
    warmupMs: opts.warmupMs !== undefined ? opts.warmupMs : (pinMode ? (st0.pinWarmupMs ?? 18000) : st0.warmupMs),
    dlMs: opts.dlMs !== undefined ? opts.dlMs : (pinMode ? (st0.pinDlMs ?? 12000) : st0.dlMs),
    minSpeed: opts.minSpeed !== undefined ? opts.minSpeed : (pinMode ? (st0.pinMinSpeed ?? 300) : st0.minSpeed),
    maxLatency: opts.maxLatency !== undefined ? opts.maxLatency : (pinMode ? (st0.pinMaxLatency ?? 2500) : st0.maxLatency),
    geoMs: opts.geoMs !== undefined ? opts.geoMs : st0.geoMs
  });
  const testOpts = { ...opts, homeMode, pinMode, excludeIp, tune, ep, guard: () => !killed() };

  // 先把上一轮留下的（可能是坏的）代理摘掉，否则接下来的 API 调用会走那个
  // 坏代理直接 Failed to fetch，整个流程卡死。
  await clearProxySetting();

  // 早期准备阶段（建号 / 拉地区）若失败或被取消，必须恢复原来的代理或黑洞锁，
  // 不能让 clearProxySetting() 后把原连接/断网保护静默丢掉。
  const recoverEarlyExit = async () => {
    if (ep !== ABORT_EPOCH || RUNNING_N > 1) return;
    if (prevNode) {
      try {
        await applyProxy(prevNode.edgeIp || prevNode.host, prevNode.port,
          prevNode.scheme || "http", prevNode.token);
        await patch({ enabled: true, current: prevNode });
        setBadge(prevNode.cc);
        startExitWatch().catch(() => {});
        return;
      } catch (e) { /* 挂回失败落到下方 */ }
    }
    if (wasLocked) {
      await applyBlackhole();
      setBadgeLocked(st0.leakReason);
    }
  };

  // 进来就已经被作废了（用户点了断开 / 又开了新一轮）：别再去建号抽卡，
  // 建号有额度，白烧一次就是几十秒 + 一次 429 风险。
  if (killed()) {
    await recoverEarlyExit();
    return { ok: false, cancelled: true };
  }

  // 先保证有账号。首次使用一个账号都没有时，这里会静默并行建 3 个，
  // 不用用户去点「新建账号」。必须排在 loadLocations 之前 ——
  // 拉地区列表需要账号 Key，没账号会直接抛错。
  let accs, info, locs;
  try {
    const res = await ensureAccounts(PARALLEL_ACCOUNTS);
    accs = res.accs; info = res.info;
    if (!accs.length) throw new Error("没有可用账号（建号被限流，请更换出口 IP 后重试）");

    // 建号阶段（可能几十秒）里被取消了，直接收手。
    if (killed()) {
      await recoverEarlyExit();
      return { ok: false, cancelled: true, acct: info };
    }

    locs = await loadLocations();
    if (killed()) {
      await recoverEarlyExit();
      return { ok: false, cancelled: true, acct: info };
    }
  } catch (e) {
    await recoverEarlyExit();
    throw e;
  }

  const notes = [];
  const pending = [];    // 已抽出、待测的候选
  const losers = [];     // 测过但没采用的，稍后清理槽位
  let drawing = 0;       // 还在飞行的抽卡请求数
  let round = 0;         // = 各账号里抽得最多的次数（只用于面板显示）
  // 每个账号独立计数：谁被淘汰谁立刻再抽，不等别的账号。
  // 账号免费版只有 1 个槽位，同一账号同时最多只允许有一个在飞/待测的候选。
  const attempts = accs.map(() => 0);
  const busy = accs.map(() => false);
  const failStreak = accs.map(() => 0); // 连续抽卡 API 失败次数（渐进退避，防瞬时网络抖动打光次数）
  let scheduled = 0;        // 已排期、还没开始的重抽（别被主循环的「没在飞」误判成收工）
  let done = false;      // 已经选定了，之后飞回来的候选直接销毁
  // 按 5 分钟时间预算持续抽卡，不再按固定轮数提前封顶（仅内部自动恢复/接回传入 maxTry 时按其上限）
  const maxRounds = opts.maxTry || 0;
  const budgetMs = opts.budgetMs || DRAW_BUDGET_MS;
  // 0 = 不按轮数封顶，只看 5 分钟时间预算；内部自动恢复传了 maxTry 就按它的轮数走
  // 轮次上限按「每个账号抽了几次」算，不是整批一起算
  const canMoreRounds = (i) => !maxRounds || (attempts[i] || 0) < maxRounds;
  const tStart = Date.now();
  let picked = null;
  let pickedAcc = null;      // 抽中它的账号，回滚时要它才能删 client

  /* 槽位固定 3 格：没账号的位置显示「缺号」，
     不能让 popup 少画一格，否则「3 个账号」这件事就说不清了 */
  const slots = [];
  for (let i = 0; i < PARALLEL_ACCOUNTS; i++) {
    slots.push(accs[i]
      ? { name: accs[i].name || "账号", state: "idle", cc: "" }
      : { name: "缺号", state: "missing", cc: "" });
  }
  const push = (text) => notify(text, {
    slots: slots.map((s) => ({ ...s })), round, maxRound: maxRounds, acct: info
  });

  /* 收尾：把没用的候选槽位还回去，摘掉代理，返回「已取消」。
     如果这一代已经被作废（用户点了断开 / 又开了新的一轮），就不许动状态，
     否则会把别人刚连好的东西抹掉。 */
  /* 抽卡没抽出结果时，把抽卡前那个节点挂回去。
   * 不这么做的话，用户会从「有个能用的节点」直接掉到「完全没代理」，
   * 而面板还停在上一次的状态 —— 看起来就是「连上了，然后自己断了」。 */
  let prevGone = false;   // 上一轮的 client 在抽卡腾槽位时被服务端删了
  const restorePrev = async (forCancel = false) => {
    if (!prevNode) return false;
    const stopCheck = () => forCancel ? (ep !== ABORT_EPOCH || RUNNING_N > 1) : killed();
    try {
      // 抽卡撞 client_limit_exceeded 时会 clearSlots 腾槽位，里面可能包含
      // 当前正在用的那个 client。直接挂回旧代理 = 假连接：面板显示旧 IP、
      // 角标显示已连接，但 token 早已失效，任何请求都不通 —— 用户看到的就是
      // 「抽到一个坏的，之前的也没了」。挂回前先并行问各账号，确认它还在。
      if (prevNode.clientId) {
        const alive = await Promise.all((st0.accounts || []).map(async (a) => {
          try {
            const { status, data } = await api("/network/proxies", null, a.apiKey, 12000);
            return status === 200 &&
              (data.clients || []).some((c) => c.client_id === prevNode.clientId);
          } catch (e) { return false; }
        }));
        if (stopCheck()) return false;
        if (!alive.some(Boolean)) { prevGone = true; return false; }
      }
      await applyProxy(prevNode.edgeIp || prevNode.host, prevNode.port,
        prevNode.scheme || "http", prevNode.token);
      // applyProxy 会把代理挂上去。如果这期间用户点了断开，disconnect 摘掉的
      // 代理会被这里重新挂回 —— 断开后又开始走代理，且面板显示未连接。
      if (stopCheck()) { await clearProxySetting(); return false; }
      await patch({ enabled: true, current: prevNode, lastError: null });
      setBadge(prevNode.cc);
      // 旧节点成功挂回，重新接上实时监测
      startExitWatch().catch(() => {});
      return true;
    } catch (e) {
      return false;
    }
  };

  const cancelled = async () => {
    done = true;
    const kill = [];
    for (const c of pending) if (c && c.p && c.p.clientId) kill.push(c);
    pending.length = 0;
    for (const c of kill) {
      api("/network/remove-client", { client_id: c.p.clientId }, c.acc.apiKey, 15000)
        .catch(() => {});
    }
    // 已经测过、还没回收的候选（含刚测完就被打断的那个）也要把槽位还回去。
    // 免费号每个账号只有 1 个槽位，占着不放下次抽卡就是 client_limit_exceeded。
    for (const c of losers) {
      if (!c || !c.p || !c.p.clientId) continue;
      if (picked && c.p.clientId === picked.clientId) continue;   // 上面已经删过
      api("/network/remove-client", { client_id: c.p.clientId }, c.acc.apiKey, 15000)
        .catch(() => {});
    }
    losers.length = 0;
    for (const s of slots) if (s.state !== "win") s.state = "drop";
    // 区分「被用户取消（cancelRun，ep 未变且没有新一轮在跑）」与「被断开/被新一轮取代」：
    //   - 仅取消且之前连着节点 → 自动恢复回原节点（避免「换一个→取消」把原代理搞丢）
    //   - 仅取消且之前处于断网锁定 → 补挂回黑洞代理防泄露
    //   - 仅取消且之前未连接 → 清代理、落未连接
    //   - 被断开 / 被新一轮取代 → 不碰代理和状态，避免覆盖对方
    if (ep === ABORT_EPOCH && RUNNING_N <= 1) {
      if (prevNode) {
        const restored = await restorePrev(true);
        if (!restored) {
          await clearProxySetting();
          await patch({ enabled: false, current: null, lastError: null });
          setBadge(null);
        }
      } else if (wasLocked) {
        await applyBlackhole();
        setBadgeLocked(st0.leakReason);
      } else {
        await clearProxySetting();
        await patch({ enabled: false, current: null, lastError: null });
        setBadge(null);
      }
    }
    push("已取消");
    return {
      ok: false, cancelled: true,
      slots: slots.map((s) => ({ ...s })), acct: info
    };
  };

  /* 单个账号重抽：谁被淘汰谁立刻再抽一个，不等另外两个账号。
   * 免费版每个账号只有 1 个 client 槽位，所以 busy[i] 保证同账号同时
   * 最多只有一个在飞/待测的候选；busy 只在「这个候选被判死」时清掉。 */
  /* 淘汰后重排这个账号的下一次抽卡。
   * 不等其它账号；但同账号之间留 REDRAW_MIN_GAP_MS，否则 API 一快速失败
   * 就会在微任务里无限同步重抽（实测 1 秒能打 20 万次请求，直接把服务端打爆）。 */
  /* delayMs：重抽间隔（默认 400ms 防空转）。
   * cb：重抽前异步准备（退槽 / 换新号）。
   * requireReplacement=true：cb 必须返回新账号才继续抽；若换号失败（如自动建号关闭或 429），
   * 直接让这个失效槽位退场，防止 401/套餐受限账号每 400ms 死循环空转 5 分钟。 */
  const reschedule = (i, delayMs, cb, requireReplacement = false) => {
    busy[i] = false;
    scheduled++;
    setTimeout(async () => {
      // scheduled 必须覆盖 cb、等待 PROXY_TESTING 和 startDraw 全程：若先减掉，主循环会以为
      // 「没在飞、没排期」而提前收工（done=true）。
      try {
        if (done || killed() || Date.now() - tStart > budgetMs) return;
        if (cb) {
          try {
            const replacement = await cb();
            if (replacement && replacement.apiKey) {
              accs[i] = replacement;
              failStreak[i] = 0;
            } else if (requireReplacement) {
              slots[i].state = "fail";
              push("账号 " + (i + 1) + " 无法换号，本轮跳过");
              return;
            }
          } catch (e) {
            if (requireReplacement) {
              slots[i].state = "fail";
              return;
            }
          }
        }
        startDraw(i);
      } finally {
        scheduled--;
      }
    }, delayMs === undefined ? REDRAW_MIN_GAP_MS : delayMs);
  };

  const startDraw = (i) => {
    const acc = accs[i];
    if (!acc || done || killed() || busy[i]) return false;
    if (!canMoreRounds(i) || Date.now() - tStart > budgetMs) return false;
    let loc;
    try {
      if (opts.locationId) loc = locs.find((l) => l.locationId === opts.locationId);
      // 上次的地区要是没节点了（下架/维护），回落到用户选的地区，别直接判死
      if (!loc) loc = pickLocation(locs, ccs);
    } catch (e) {
      notes.push("没地区：" + (e.message || e));
      slots[i].state = "fail";
      return false;
    }
    if (!loc) { slots[i].state = "fail"; return false; }

    attempts[i]++;
    round = Math.max(round, ...attempts);
    busy[i] = true;
    slots[i].state = "drawing";
    slots[i].cc = loc.cc || "";
    drawing++;
    push("账号 " + (i + 1) + " 第 " + attempts[i] + " 次抽卡");
    // 当前正在用的节点：清槽位时必须跳过它（免费号 1 槽位，删了就再也
    // 恢复不回去，表现为「抽卡后原来能用的节点突然没了」）。不属这个账号的
    // 话 /network/proxies 列表里本就没有它，传进去也不会误保护，安全。
    const protectId = prevNode && prevNode.clientId ? prevNode.clientId : null;
    (async () => {
      const providerId = pinMode ? await nextPinnedProvider(acc.apiKey, loc, homeMode) : null;
      if (done || killed()) {
        drawing--;
        slots[i].state = "drop";
        return null;
      }
      const p = await drawProxy(acc, loc, seq, protectId, providerId);
      return { p, providerId };
    })()
      .then((res) => {
        if (!res) return;
        const { p, providerId } = res;
        drawing--;              // 这一次的抽卡请求已经落地
        failStreak[i] = 0;
        if (done || killed()) {
          // 结果已经定了（或已取消），这个候选白抽了，立刻把槽位还回去
          slots[i].state = "drop";
          api("/network/remove-client", { client_id: p.clientId }, acc.apiKey, 15000)
            .catch(() => {});
          push("回收多余候选");
          return;
        }
        slots[i].state = "queued";
        pending.push({ acc, loc, p, providerId, i, at: nowMs() });
        push((providerId ? "优选候选就绪 " : "候选就绪 ") + (loc.cc || ""));
      })
      .catch((e) => {
        drawing--;              // 必须先扣旧的那次，再开新的，否则在飞计数会算错
        slots[i].state = "fail";
        notes.push((loc.cc || "?") + " 抽卡失败：" + (e.message || e));
        // 服务端每分钟速率限制（免费号约 5 次/分钟）：
        // 只要仍在 5 分钟总预算内，冷却后自动继续抽，不再直接放弃导致第 5~6 轮就提前失败。
        if (e && e.rateLimited) {
          const coolMs = (e.retryAfterMs && e.retryAfterMs > 0)
            ? Math.min(e.retryAfterMs, 65000)
            : 15000;
          if (Date.now() - tStart + coolMs < budgetMs && canMoreRounds(i)) {
            slots[i].state = "cooldown";
            push("账号 " + (i + 1) + " 触发限流，冷却 " + Math.round(coolMs / 1000) + "s 后继续");
            reschedule(i, coolMs);
          } else {
            slots[i].state = "limited";
            notes.push("账号 " + (i + 1) + " 被服务端限流：" + (e.message || ""));
            push("账号 " + (i + 1) + " 被限流，跳过");
          }
          return;
        }
        // 账号 Key 失效 / 套餐限制：这个账号重抽一万次也没用。检测能否自动
        // 建一个新账号把它换掉——换不成则让该槽位退场，绝不每 400ms 空转。
        if (e && (e.keyInvalid || e.upgradeRequired)) {
          push("账号 " + (i + 1) + " 不可用，尝试换号");
          reschedule(i, REDRAW_MIN_GAP_MS, () => tryReplaceAccount(acc), true);
          return;
        }
        // 槽位被在用节点占着：这个账号本轮到此为止（换号或等下次连接再处理），
        // 别空转到 5 分钟预算耗尽。
        if (e && e.slotBlocked) return;
        push("抽卡失败 " + (loc.cc || ""));
        // 瞬时网络/API 错误按连续失败次数渐进退避（400ms → 1200ms → 2500ms），
        // 防止短暂抖动 1 秒内把所有抽卡次数耗光。
        failStreak[i]++;
        const backoff = failStreak[i] <= 1 ? REDRAW_MIN_GAP_MS : (failStreak[i] === 2 ? 1200 : 2500);
        reschedule(i, backoff);
      });
    return true;
  };

  notify(acctSummary(info), { slots: slots.map((s) => ({ ...s })), round: 0, acct: info });
  accs.forEach((_, i) => startDraw(i));

  let tested = 0;
  while (true) {
    // 时间预算是第一优先级：哪怕还有抽卡请求在飞，到点也收手。
    // 以前只在 drawing === 0 时查时间，单个 auth-client 能挂 30 秒，
    // 就会明显越过预算。
    if (!picked && Date.now() - tStart > budgetMs) {
      notes.push("超过 " + Math.round(budgetMs / 1000) + "s 预算，停止重试");
      break;
    }
    /* 攒够 2 个候选（或抽卡已全部结束、只剩 1 个）就并发预筛：
     * 3 个账号的候选同时打延迟，谁快谁上，死的和慢的当场淘汰，
     * 不再一个一个排队、每个白等 10~18 秒。
     * 只剩 1 个时最多等 3 秒，免得另一个账号抽得特别慢把整轮拖住。 */
    const waited = pending.length ? (nowMs() - (pending[0].at || 0)) : 0;
    const canScreen = pending.length >= 2 ||
      (pending.length >= 1 && (drawing === 0 || waited > 1200));

    if (canScreen) {
      const batch = pending.splice(0, PARALLEL_ACCOUNTS);
      for (const c of batch) { losers.push(c); slots[c.i].state = "testing"; }
      push("并发测速 " + batch.length + " 个候选");

      let screened;
      try {
        screened = await screenCandidates(batch, tuneOf(testOpts.tune || testOpts),
          { homeMode: !!testOpts.homeMode, pinMode: !!testOpts.pinMode, excludeIp, guard: () => !killed() });
      } catch (e) {
        // 预筛本身出错（PAC 挂不上等）：退回串行逐个测，不让整轮作废
        screened = batch.map((c) => ({ c, ok: true, ip: "", cc: "", ttfb: 0, skipped: true }));
      }
      // 预筛期间被取消 / 被新一轮取代：这批结果已经无意义，别再删 client、别再重抽，
      // 更别把旧候选当失败处理（会把新一轮的状态搅乱）。
      if (killed()) break;

      // 连都连不上（拿不到出口 IP）的：当场淘汰、槽位还回去，等退槽完成（最多 2.5s）再重抽，
      // 避免 auth-client 抢在 remove-client 之前撞 client_limit_exceeded 多打 3 次 API。
      for (const s of screened) {
        if (s.ok) continue;
        const isDcErr = /机房|云厂商|Tor/.test(s.err || "");
        const isDriftErr = /漂移|不稳定/.test(s.err || "");
        if (s.c && s.c.providerId) markBadProvider(s.c.providerId, isDcErr && !isDriftErr);
        if (s.ip && (isDcErr || isDriftErr)) markBadExitIp(s.ip, isDcErr && !isDriftErr);
        slots[s.c.i].state = "fail";
        notes.push((s.c.loc.cc || "?") + " " + (s.err || "连不上"));
        push((s.c.loc.cc || "?") + " 连不上");
        let rmTask = null;
        if (s.c.p && s.c.p.clientId) {
          rmTask = api("/network/remove-client", { client_id: s.c.p.clientId }, s.c.acc.apiKey, 15000)
            .catch(() => {});
        }
        reschedule(s.c.i, REDRAW_MIN_GAP_MS, rmTask ? () => withDeadline(rmTask, 800) : null);
      }

      // 按延迟从快到慢，逐个补「下载速度」这一项。
      // 下载必须串行：三条通道抢的是同一条本地带宽，同时下载会让速度读数全部失真。
      for (const s of screened) {
        if (!s.ok) continue;
        if (killed()) break;
        const c = s.c;
        tested++;
        slots[c.i].state = "testing";
        push("下载测速 " + (c.loc.cc || "?") +
          (s.ttfb ? " · 延迟 " + s.ttfb + "ms" : ""));
        let cur = null;
        try {
          cur = await applyAndTest(c.p, c.loc, { ...testOpts, known: s }, tested - 1);
        } catch (e) {
          // 测到一半用户点了断开：不用记失败原因，直接收手
          if (e && e.aborted) { slots[c.i].state = "drop"; break; }
          const errMsg = (e && e.message) || "";
          const isDcErr = /机房|云厂商|Tor/.test(errMsg);
          const isDriftErr = /漂移|不稳定/.test(errMsg);
          if (c.providerId) markBadProvider(c.providerId, isDcErr && !isDriftErr);
          if (s.ip && (isDcErr || isDriftErr)) markBadExitIp(s.ip, isDcErr && !isDriftErr);
          notes.push(c.loc.cc + " " + (e.message || e));
          slots[c.i].state = "fail";
          push((c.loc.cc || "?") + " 不合格");
          // 不合格的候选先退槽（最多等 2.5s），再重抽，减少撞槽位限额
          let rmTask = null;
          if (c.p && c.p.clientId) {
            rmTask = api("/network/remove-client", { client_id: c.p.clientId }, c.acc.apiKey, 15000)
              .catch(() => {});
          }
          reschedule(c.i, REDRAW_MIN_GAP_MS, rmTask ? () => withDeadline(rmTask, 800) : null);
        }
        if (cur) {
          cur.accountId = c.acc && c.acc.id ? c.acc.id : null;
          picked = cur; pickedAcc = c.acc; slots[c.i].state = "win";
          HAS_WINNER = true;                 // 从这一刻起取消不再生效
          push("达标，已连接");
          break;
        }
      }

      if (picked) break;
      if (killed()) break;                       // 测完才发现被取消，立刻收手
      // 被淘汰的账号已经各自重抽；这里只管继续等下一批候选 ready
      continue;
    }
    // 没有在飞的抽卡、没有待测候选、也没有排期中的重抽：所有账号都到顶或时间到
    if (drawing === 0 && !scheduled) {
      if (killed()) break;
      if (Date.now() - tStart > budgetMs) {
        notes.push("超过 " + Math.round(budgetMs / 1000) + "s 预算，停止重试");
      }
      break;
    }
    await sleep(60);
  }

  if (killed()) return await cancelled();

  if (picked) {
    done = true;
    // 写状态前再校验一次代次：抽到达标的瞬间用户可能正好点了断开
    const committed = await commitCurrent(picked, ep);
    if (!committed) {
      if (picked.clientId) {
        api("/network/remove-client", { client_id: picked.clientId }, (pickedAcc || accs[0]).apiKey, 15000)
          .catch(() => {});
      }
      return await cancelled();
    }
    // 待测队列里剩下的候选一起回收
    for (const c of pending) { losers.push(c); if (c.i != null) slots[c.i].state = "drop"; }
    pending.length = 0;
    cleanupLosers(losers, picked);
    push("已连接 " + picked.cc);
    return {
      ok: true, current: picked, attempt: round,
      slots: slots.map((s) => ({ ...s })),
      acct: info,
      notes: notes.slice(-4)
    };
  }

  done = true;
  // 超时/没找到合格节点：队列里还没测的候选也要回收，别占着账号槽位
  for (const c of pending) {
    if (c && c.p && c.p.clientId) {
      api("/network/remove-client", { client_id: c.p.clientId }, c.acc.apiKey, 15000)
        .catch(() => {});
    }
  }
  pending.length = 0;
  await clearProxySetting();
  const tail = notes.slice(-4).join("；") || "无候选";
  // 这一轮已经作废（用户断开 / 被新一轮取代）就别写失败状态，免得覆盖别人的结果
  let kept = false;
  if (mine()) {
    kept = await restorePrev();
    if (kept) {
      await patch({ lastError: "这次没抽到合格的，已保留原来的节点（" + tail + "）" });
      push("没抽到合格的，保留原节点");
    } else if (wasLocked) {
      // 从断网保护态点「重连上网」但没抽到合格节点：必须把黑洞代理挂回去，
      // 不能因为抽卡前摘了代理就放任直连泄露。
      await applyBlackhole();
      setBadgeLocked(st0.leakReason);
      await patch({ lastError: "重连未抽到合格节点，仍保持断网保护（" + tail + "）" });
    } else {
      const why = prevGone
        ? "原节点已被服务端回收，这次也没抽到合格的（" + tail + "）"
        : tail;
      await patch({ enabled: false, current: null, lastError: why });
      setBadge(null);
    }
  }
  if (kept) {
    const err = new Error("这次没抽到合格的节点，已保留原来的节点");
    err.kept = true;
    err.slots = slots.map((s) => ({ ...s }));
    err.acct = info;
    throw err;
  }
  push("未找到合格节点");
  const err = new Error("抽了 " + round + " 轮都没合格的：" + tail);
  err.slots = slots.map((s) => ({ ...s }));
  err.acct = info;
  throw err;
}

/* ============================================================
 * 直接连回历史里的某个节点
 * ------------------------------------------------------------
 * 历史记录里存着完整的凭据（token / clientId / 边缘 IP / 端口），
 * 只要服务端还没回收那个 client，就能原地接回 —— 出口 IP 完全不变，
 * 也不用抽卡。只有它已经被回收了，才回落到「同地区重抽一台」。
 * ============================================================ */

/* 把一条已知节点原地挂上：先在所有账号里找到真正拥有这个 client 的那个，
 * 再沿用历史里记的出口信息挂代理，不重新测速。
 *
 * 手动「最近连接」和启动自动接回以前各有各的实现，结果自动那边只查
 * 「当前账号 / 第一个账号」，client 属于别的账号时就被误判成失效，
 * 白白走抽卡回落（更糟的是用错 apiKey 查不到还照样挂上错误 token）。
 * 两条路径统一走这里，不再漂移。 */
async function attachKnownNode(node, st, ep, opts = {}) {
  if (!node || !node.token || !node.edgeIp) {
    return { ok: false, error: "这条记录不完整，重新抽一个吧" };
  }

  let owner = null;
  let queried = 0;
  const allAccs = st.accounts || [];
  const probeAcc = async (acc) => {
    try {
      const { status, data } = await api("/network/proxies", null, acc.apiKey, 15000);
      if (status === 200) {
        queried++;
        if ((data.clients || []).some((c) => c.client_id === node.clientId)) return acc;
      }
    } catch (e) { /* 这个账号查不到 */ }
    return null;
  };
  // 优先查记录里记住的所属账号（只需 1 次 API）；没有或未命中再并发查其余账号
  const hinted = node.accountId ? allAccs.find((a) => a.id === node.accountId) : null;
  if (hinted) {
    owner = await probeAcc(hinted);
    if (ep !== ABORT_EPOCH) return { ok: false, aborted: true };
  }
  if (!owner) {
    const rest = hinted ? allAccs.filter((a) => a.id !== hinted.id) : allAccs;
    if (rest.length) {
      const hits = await Promise.all(rest.map((a) => probeAcc(a)));
      if (ep !== ABORT_EPOCH) return { ok: false, aborted: true };
      owner = hits.find(Boolean) || null;
    }
  }

  // 查过但没有一个账号拥有它 = 真被回收了，别再赌。
  // 一个账号都没查通（API 暂时不可用）时，自动接回允许「盲挂」靠代理实测兜底，
  // 手动路径不盲挂 —— 用户点了才有网，不必替他赌。
  if (!owner && !(opts.blindWhenUnknown && queried === 0)) {
    return { ok: false, error: "这个节点已被服务端回收" };
  }

  try {
    const p = {
      host: node.host,
      httpPort: node.scheme === "https" ? Math.max(1, node.port - 1) : node.port,
      httpsPort: node.scheme === "https" ? node.port : node.port + 1,
      token: node.token,
      clientId: node.clientId
    };
    const loc = { locationId: node.locationId, cc: node.cc, name: node.cc };
    // 原地接回：不测速，直接沿用历史里记的出口信息，挂上就用
    const fresh = await applyAndTest(p, loc,
      { homeMode: st.homeMode === true, ep, skipTest: true, known: node }, 0);
    if (owner && owner.id) fresh.accountId = owner.id;
    else if (node.accountId) fresh.accountId = node.accountId;
    if (ep !== ABORT_EPOCH) return { ok: false, aborted: true };
    // 接回验证（手动点最近连接 / 自动接回都走）：必须真的能通，且出口 IP 和
    // 历史记录里的一致才算接回成功。只 ping 不够——ping 通但出口已经换成另一台
    // provider，就等于接回了一个不是用户点的那个 IP。
    // 验证失败一定要把刚挂上的代理摘掉，绝不能留下「面板说接回成功、实际走的
    // 是另一个出口」的假连接。出口变了按防泄露开关处理（默认断网保护）。
    if (opts.verify) {
      const trace = await traceWithRetry(RECOVER_PROBE_MS);
      if (ep !== ABORT_EPOCH) return { ok: false, aborted: true };
      if (!trace.ok) {
        await clearProxySetting();
        return {
          ok: false, verifyFailed: true,
          error: "接回后探活不通（已换入口重试 " + trace.attempts + " 次）"
        };
      }
      const expected = node.ip || st.lastExitIp;
      if (expected && trace.ip && trace.ip !== expected) {
        await clearProxySetting();
        const g = await guardExitIp(expected, trace.ip, "接回验证");
        return {
          ok: false, ipChanged: true, locked: !!(g && g.locked), measuredIp: trace.ip,
          error: "出口 IP 已变：原 " + expected + "，现 " + trace.ip +
            (g && g.locked ? "，已断网保护" : "，未接回")
        };
      }
    }
    if (!(await commitCurrent(fresh, ep))) return { ok: false, aborted: true };
    return { ok: true, step: opts.step || "reuse", current: fresh };
  } catch (e) {
    if ((e && e.aborted) || ep !== ABORT_EPOCH) return { ok: false, aborted: true };
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function connectNode(node) {
  if (!node || !node.token || !node.edgeIp) {
    return { ok: false, error: "这条记录不完整，重新抽一个吧" };
  }
  // 和抽卡同样先确认控制权：否则挂上去的是别人能随时覆盖的值，
  // 「接回成功」只是 storage 里的一厢情愿，实际并没走这个节点。
  const ctl = await assertProxyControl();
  if (!ctl.ok) return ctl;

  // 接回阶段会切换 chrome.proxy 并探活：隔离出口看门狗、定时体检、断网审计与在飞测速，
  // 避免切换瞬间看门狗看到新旧 IP 不同误触发断网锁死。
  // 仅包裹 attachKnownNode 阶段，回落到 randomConnect 前先归还 RUNNING_N，不污染抽卡计数。
  const ep = ABORT_EPOCH;
  let reused = false;
  RUNNING_N++;
  PROBE_EPOCH++;
  stopExitWatch();
  keepaliveOn();
  try {
    // 断网保护中用户点「最近连接」= 明确要用代理恢复联网，直接解除拦截。
    const st0 = await getState();
    if (st0.leakLocked) await unlockNetwork(false);

    const st = await getState();
    const r = await attachKnownNode(node, st, ep, { verify: true });
    if (r.ok) { reused = true; return { ok: true, step: "reuse", current: r.current }; }
    if (r.aborted) return { ok: false, aborted: true };

    // 探活不通 / 出口 IP 变了都不能回落抽卡：用户点的是「接回这个 IP」，
    // 必须如实说没接上、为什么没接上，不能偷偷换成别的 IP 冒充接回。
    if (r.verifyFailed || r.ipChanged) return { ok: false, ...r };
  } finally {
    RUNNING_N = Math.max(0, RUNNING_N - 1);
    keepaliveOff();
    if (reused && RUNNING_N === 0 && !RECOVERING) startExitWatch().catch(() => {});
  }

  // 回落：那个 client 被服务端回收了，按同样的地区重新抽一台
  const respin = await randomConnect({
    locationId: node.locationId || undefined,
    maxTry: 2, budgetMs: 45000, ep
  });
  if (respin && respin.ok) return { ok: true, step: "respin", current: respin.current };
  return respin || { ok: false, error: "连接失败" };
}

async function disconnect() {
  // 先作废所有在飞的流程（抽卡 / 自动恢复 / 重启接回），否则它们跑完会把连接又挂回去
  ABORT_EPOCH++;
  RUN_SEQ++;
  stopExitWatch();   // 用户主动断开：别让在飞的探测又把代理或状态改回去

  // 先摘代理、落状态 —— 用户点断开必须立刻见效。
  // 用户主动断开 = 明确想正常上网，绝不能触发断网保护。
  await clearProxySetting();
  await patch({
    enabled: false, current: null, lastError: null,
    userDisconnected: true,      // 手动断开 = 明确意图，重启后别再自己连回去
    restartCleared: false,
    releasedLeak: false,
    resumeFailed: false,
    recoverFailed: false,
    recovering: false,
    leakLocked: false, leakReason: null,
    healthFailCount: 0,
    recoverAttempts: 0
  });
  setBadge(null);

  // 故意**不**清服务端槽位：清掉的话「最近连接」就永远接不回原节点了
  // （client 一旦删除，那个 IP 就再也拿不回来，只能同地区重抽）。
  // 免费号每账号 1 个槽位，留着它不影响什么；下次真要抽新的时候
  // drawProxy 撞到 client_limit_exceeded 会自动清一次再重试。
}

const ACTION_TITLE = "UR 代理切换器 · 点击打开面板";

function setBadge(cc) {
  try {
    if (cc) {
      chrome.action.setBadgeText({ text: String(cc).slice(0, 3) });
      chrome.action.setBadgeBackgroundColor({ color: "#0ea5e9" });
    } else {
      chrome.action.setBadgeText({ text: "" });
    }
    // 工具栏图标 hover 也说明当前状态，不用点开面板才知道
    chrome.action.setTitle({
      title: cc ? ACTION_TITLE + "（已连接 " + cc + "）" : ACTION_TITLE
    });
  } catch (e) { /* ignore */ }
}

/* 断网保护：图标角标 + hover 标题都要说清楚，面板没打开时也能看见 */
function setBadgeLocked(reason) {
  try {
    chrome.action.setBadgeText({ text: "!!" });
    chrome.action.setBadgeBackgroundColor({ color: "#fb7185" });
    chrome.action.setTitle({
      title: "UR 代理切换器 · 已断网保护" +
        (reason ? "：" + String(reason).slice(0, 60) : "") + " · 点击放行或重连"
    });
  } catch (e) { /* ignore */ }
}

/* ============================================================
 * 断网保护（kill switch）
 * ------------------------------------------------------------
 * Chrome 扩展关不掉系统网卡，但可以把 chrome.proxy 指向一个没人监听的
 * 端口（127.0.0.1:1），让所有网页流量连接失败 —— 事实上的断网。
 * 两个不能忘的点：
 *   1. 只拦被动断开。用户主动点断开是想正常上网，绝不能锁。
 *   2. 锁定必须能解开：恢复成功自动解锁 + 面板一个明确的「放行联网」入口，
 *      否则一旦恢复失败，用户就被永久锁死在没有网络的浏览器里。
 * ============================================================ */

/* 黑洞代理：bypass 里只留本地，API 域名也不能留 —— 锁定期扩展自己不联网，
 * 恢复动作由「放行 / 重连」显式触发，避免锁着的时候还偷偷放流量出去。 */
function applyBlackhole() {
  return new Promise((resolve) => {
    chrome.proxy.settings.set({
      value: {
        mode: "fixed_servers",
        rules: {
          singleProxy: { scheme: "http", host: "127.0.0.1", port: 1 },
          bypassList: ["localhost", "127.0.0.1", "[::1]"]
        }
      },
      scope: "regular"
    }, () => { void chrome.runtime.lastError; resolve(); });
  });
}

/* 系统通知：popup 关着也能提醒「断开了 / 出口变了」 */
function systemNotify(title, message) {
  try {
    chrome.notifications.create({
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title, message
    }, () => { void chrome.runtime.lastError; });
  } catch (e) { /* ignore */ }
}

/* 进入断网锁定：黑洞代理 + 落状态 + 提醒。
 * title 可覆盖通知标题——出口 IP 变化时要用专门标题，才不会被当成普通断网。 */
async function lockNetwork(reason, title) {
  stopExitWatch();   // 已锁网：停止探测，黑洞代理下探什么都没意义
  await applyBlackhole();
  await patch({
    leakLocked: true, leakReason: reason, enabled: false, current: null,
    userDisconnected: false, resumeFailed: false, recoverFailed: false,
    recovering: false, healthFailCount: 0, recoverAttempts: 0, lastError: reason
  });
  setBadgeLocked(reason);
  systemNotify(title || "代理已断开 · 已断网保护",
    reason + "。真实 IP 未泄露；到插件面板可放行联网或重连。");
  // 让正开着的面板也知道被锁了：progress 消息会触发 popup 刷新状态
  notify("已断网保护 · 真实 IP 未泄露", { forceRefresh: true });
}

/* 出口 IP 与最初连接的期望 IP 不一致时的处置：
 *   1) 接回验证（用户点历史节点发现旧 IP 已变）：不锁整个浏览器，只拒绝接回并如实提示；
 *   2) 静默自愈尝试：若只是代理设置被清空或瞬时抖动，原地重挂同一个节点并复核；
 *      只有「实测恢复为最初的 expected IP」才算自愈，绝不放过 IP 变化；
 *   3) 确认出口 IP 确实与最初不一致：
 *      - 开启断网保护（leakGuard !== false）：立即执行黑洞断网锁定（lockNetwork）；
 *      - 关闭断网保护（leakGuard === false）：若开了「自动换节点」则尝试自动换新节点，
 *        否则仅弹系统通知提醒。 */
async function guardExitIp(expected, measured, where) {
  if (!expected || !measured || expected === measured) {
    return { changed: false, locked: false };
  }
  const reason = "出口 IP 变化（" + where + "）：应为 " + expected + "，实测 " + measured;
  const st = await getState();

  // 1) 接回历史节点验证失败：attachKnownNode 已摘掉代理，绝不锁死整个浏览器
  if (where === "接回验证") {
    return { changed: true, locked: false, reason };
  }

  // 2) 静默自愈尝试：仅当本地代理设置确实被清空/篡改时，原地重挂原节点并复核；
  //    若代理本身一直在位却测出不同 IP，说明是真实出口漂移，绝不用旧连接复核吞掉告警！
  if (st.enabled && st.current && st.current.token && where !== "测速") {
    try {
      const chk = await selfCheck();
      if (!chk.ok || !chk.active) {
        const c = st.current;
        await applyProxy(c.edgeIp || c.host, c.port, c.scheme || "http", c.token);
        const recheck = await traceIp(4000, EXIT_WATCH_URL);
        if (recheck.ok && recheck.ip === expected) {
          return { changed: false, locked: false, healed: true };
        }
      }
    } catch (e) { /* 重挂失败，继续往下 */ }
  }

  // 3) 确认出口 IP 与最初不一致：只要开启了断网保护，立即断网锁定
  const latest = await getState();
  if (latest.leakGuard !== false && !latest.leakLocked) {
    await lockNetwork(reason, "出口 IP 变化 · 已断网保护");
    // 记下实际见到的 IP，避免解锁重连前反复比对同一个变化再弹一次
    await patch({ lastExitIp: measured });
    return { changed: true, locked: true, reason };
  }

  // 4) 断网保护已关闭：若开启了「自动换节点」则尝试换新节点，否则仅弹窗通知
  if (latest.autoRecover !== false && where !== "测速" && !RECOVERING && RUNNING_N === 0) {
    const rec = await autoRecover(latest);
    if (rec && rec.ok && rec.current) {
      await patch({ lastExitIp: rec.current.ip || measured, silentRetriedAt: 0 });
      systemNotify("出口变化 · 已自动换节点",
        "原出口 " + expected + " 变为 " + measured + "，已自动切换到 " +
        (rec.current.cc || "") + " · " + (rec.current.ip || "") + "。");
      return { changed: true, locked: false, recovered: true, current: rec.current };
    }
  }
  systemNotify("出口 IP 变化", reason + "。防泄露开关已关，当前未断网，请检查代理是否被覆盖。");
  return { changed: true, locked: false, reason };
}

/* ============================================================
 * 出口 IP 实时看门狗（EXIT_WATCH）
 * ------------------------------------------------------------
 * 心跳 alarm 最快 1 分钟，「刚连上没多久出口被偷偷换掉 / 代理被别的东西
 * 清成直连」这个窗口期太长。这里在连接成功后默认每 3 秒轻量探一次出口 IP，
 * 与当前节点的期望 IP 比对，一变就走 guardExitIp 立即断网保护。
 *
 * 两个关键约束：
 *   1) 只发一个极小的 trace 请求拿 IP，不做下载、不查归属，避免拖慢网络；
 *   2) 抽卡 / 恢复期间代理会被临时摘掉或指向候选节点，探到的不是当前出口，
 *      必须暂停（randomConnect 会 stopExitWatch，恢复流程同理），否则会
 *      把候选节点的 IP 当成「当前出口变了」而误锁网。
 *
 * MV3 的 service worker 会被回收：探测本身就是网络活动，并复用抽卡那套
 * keepalive 引用计数；即便仍被回收，bootResume 也会按落盘状态重新拉起。
 * ============================================================ */
const EXIT_WATCH_PROBE_MS = 5000;    // 单次探测超时；BUSY 标志挡住 tick 堆积
const EXIT_WATCH_FAIL_LIMIT = 2;     // 连续探测失败几次交给正式体检（它有自己的二次确认）
const REQ_PROBE_COOLDOWN_MS = 800;   // 请求触发实时探测的最小冷却（防单页 100 个请求并发打爆代理）

let EXIT_WATCH_TIMER = null;
let EXIT_WATCH_FIRST = null;
let EXIT_WATCH_EPOCH = 0;            // 代次：stop 时 +1，作废在飞的探测结果
let EXIT_WATCH_FAILS = 0;
let EXIT_WATCH_BUSY = false;
let EXIT_WATCH_KA = false;           // 是否持有 keepalive 引用（与 start/stop 配对）
let EXIT_WATCH_LAST = null;          // 最近一次实时监控结果，供面板实时展示
const EXIT_WATCH_URL = "https://chatgpt.com/cdn-cgi/trace";
let EXIT_WATCH_ENABLED = false;      // 内存快路径标志：onBeforeRequest 零开销判断
let EXIT_WATCH_DONE_AT = 0;          // 上次探测完成时间戳（请求触发节流用）

function pushExitWatch(info) {
  EXIT_WATCH_LAST = info;
  notify("", { exitWatch: info });
}

function stopExitWatch() {
  EXIT_WATCH_EPOCH++;                // 在飞的 tick 看到代次变了会直接收手
  EXIT_WATCH_FAILS = 0;
  EXIT_WATCH_BUSY = false;
  EXIT_WATCH_ENABLED = false;
  if (EXIT_WATCH_FIRST) { clearTimeout(EXIT_WATCH_FIRST); EXIT_WATCH_FIRST = null; }
  if (EXIT_WATCH_TIMER) {
    clearInterval(EXIT_WATCH_TIMER);
    EXIT_WATCH_TIMER = null;
  }
  if (EXIT_WATCH_KA) { keepaliveOff(); EXIT_WATCH_KA = false; }
  if (EXIT_WATCH_LAST) pushExitWatch(null);
}

async function exitWatchTick(gen, trigger = "定时") {
  if (EXIT_WATCH_BUSY || gen !== EXIT_WATCH_EPOCH) return;
  EXIT_WATCH_BUSY = true;
  try {
    const st = await getState();
    if (gen !== EXIT_WATCH_EPOCH) return;
    if (!st.enabled || !st.current || st.leakLocked || st.userDisconnected) {
      stopExitWatch(); return;
    }
    // 抽卡/恢复期代理不属于当前节点，探了也只是候选的出口，跳过。
    // 不清 FAILS：这几秒不算「探测失败」，别因为抽卡把节点累进体检。
    if (RUNNING_N > 0 || RECOVERING) return;
    const gap = Number(st.exitWatchMs);
    if (!gap || gap <= 0) { stopExitWatch(); return; }

    // 1) 毫秒级本地代理位检查：一旦代理设置被清空/篡改，不等网络超时直接介入
    try {
      const curP = await new Promise((r) => chrome.proxy.settings.get({}, (d) => r(d && d.value)));
      const sp = curP && curP.rules && curP.rules.singleProxy;
      const wantPort = Number(st.current.port);
      if (!curP || curP.mode !== "fixed_servers" || !sp || (wantPort && Number(sp.port) !== wantPort)) {
        const c = st.current;
        await applyProxy(c.edgeIp || c.host, c.port, c.scheme || "http", c.token);
      }
    } catch (e) { /* 交由下方实测判定 */ }
    if (gen !== EXIT_WATCH_EPOCH) return;

    // 2) 严格仅走 https://chatgpt.com/cdn-cgi/trace 实测真实出口 IP 与延迟（不做备用兜底）
    const t0 = nowMs();
    const trace = await traceIp(EXIT_WATCH_PROBE_MS, EXIT_WATCH_URL);
    const rtt = Math.max(0, Math.round(nowMs() - t0));
    if (gen !== EXIT_WATCH_EPOCH) return;

    // 探测这几秒里可能换节点 / 断网 / 开始抽卡，再对齐一次才动手
    const now = await getState();
    if (!now.enabled || !now.current || now.leakLocked || now.userDisconnected ||
        RUNNING_N > 0 || RECOVERING) return;
    if (now.current.clientId !== st.current.clientId) {
      // 期间换了节点（自动恢复等）：旧期望值作废，按新节点重新起一轮
      startExitWatch().catch(() => {});
      return;
    }
    const exp2 = now.current.ip || now.lastExitIp;
    if (trace.ok) {
      EXIT_WATCH_FAILS = 0;
      const match = !!(exp2 && trace.ip && trace.ip === exp2);
      pushExitWatch({
        running: true, at: Date.now(), ok: true, trigger,
        ip: trace.ip || null, expected: exp2 || null, match,
        rtt, fails: 0, intervalMs: gap
      });
      if (exp2 && trace.ip && !match) {
        await guardExitIp(exp2, trace.ip, trigger === "请求" ? "请求实时监测" : "出口实时监测");
        const locked = await getState();
        if (locked.leakLocked) stopExitWatch();   // 已锁网，别再探了
      }
      return;
    }
    // 单次探测失败不算数（URnetwork 首连偶发慢），连续两次才交给正式体检。
    // checkHealth 自带二次确认 + 静默重挂 + 退避，不会误杀抖动。
    EXIT_WATCH_FAILS++;
    pushExitWatch({
      running: true, at: Date.now(), ok: false, trigger,
      ip: null, expected: exp2 || null, match: false,
      rtt: 0, fails: EXIT_WATCH_FAILS, intervalMs: gap
    });
    if (EXIT_WATCH_FAILS >= EXIT_WATCH_FAIL_LIMIT) {
      EXIT_WATCH_FAILS = 0;
      const hc = await checkHealth();
      // 体检确认代理正常时，立刻把监控条恢复为绿色一致，不再卡在黄色「重试中」
      if (hc && hc.ok && !hc.skipped && gen === EXIT_WATCH_EPOCH) {
        pushExitWatch({
          running: true, at: Date.now(), ok: true, trigger: "体检确认",
          ip: hc.ip || exp2 || null, expected: exp2 || null, match: true,
          rtt: 0, fails: 0, intervalMs: gap
        });
      }
    }
  } catch (e) {
    /* 单次探测异常不影响已建立的连接，下一 tick 再来 */
  } finally {
    EXIT_WATCH_DONE_AT = Date.now();
    EXIT_WATCH_BUSY = false;
  }
}

/* 请求级实时触发：只要浏览器标签页发起任何真实 HTTP/HTTPS 请求（页面跳转、XHR/Fetch、子框架），
 * 在满足单飞 + 800ms 冷却的前提下 0ms 立即触发一次出口 IP 核验，不等定时轮询周期。
 * tabId < 0（扩展自身后台请求）与本地地址自动跳过，零自激循环、未连接时零开销。 */
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (!EXIT_WATCH_ENABLED || !ACTIVE_TOKEN) return;
    if (RUNNING_N > 0 || RECOVERING || PROXY_TESTING || EXIT_WATCH_BUSY) return;
    if (!details || typeof details.tabId !== "number" || details.tabId < 0) return;
    const url = details.url || "";
    if (!/^https?:\/\//i.test(url)) return;
    if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(url)) return;
    if (Date.now() - EXIT_WATCH_DONE_AT < REQ_PROBE_COOLDOWN_MS) return;
    exitWatchTick(EXIT_WATCH_EPOCH, "请求").catch(() => {});
  },
  { urls: ["<all_urls>"], types: ["main_frame", "sub_frame", "xmlhttprequest"] }
);

async function startExitWatch() {
  const st = await getState();
  if (!st.enabled || !st.current || st.leakLocked || st.userDisconnected ||
      RUNNING_N > 0 || RECOVERING) return false;
  const gap = Number(st.exitWatchMs);
  if (!gap || gap <= 0) return false;
  stopExitWatch();                   // 先停旧代次，避免两个 timer 并存
  const gen = EXIT_WATCH_EPOCH;
  EXIT_WATCH_ENABLED = true;
  if (!EXIT_WATCH_KA) { keepaliveOn(); EXIT_WATCH_KA = true; }
  pushExitWatch({
    running: true, at: 0, ok: true, trigger: "启动",
    ip: st.current.ip || null, expected: st.current.ip || st.lastExitIp || null,
    match: true, rtt: st.current.latency || 0, fails: 0, intervalMs: gap
  });
  // 启动后 600ms 立即首探一次，面板打开即可看到实时结果，不必干等满一个周期
  EXIT_WATCH_FIRST = setTimeout(() => { EXIT_WATCH_FIRST = null; exitWatchTick(gen, "首探"); }, 600);
  EXIT_WATCH_TIMER = setInterval(() => { exitWatchTick(gen, "定时"); }, Math.max(1000, gap));
  return true;
}

/* 兜底复活：若 SW 曾被强行回收或电脑休眠唤醒导致定时器丢失，在心跳或打开面板时自动拉起 */
async function ensureExitWatchAlive(st) {
  if (EXIT_WATCH_TIMER || RUNNING_N > 0 || RECOVERING) return;
  const s = st || await getState();
  if (s.enabled && s.current && !s.leakLocked && !s.userDisconnected && Number(s.exitWatchMs) > 0) {
    startExitWatch().catch(() => {});
  }
}

/* 解除锁定：恢复系统代理（直连）。放行是用户明确知情的操作。 */
async function unlockNetwork(alsoForget = true) {
  stopExitWatch();
  await clearProxySetting();
  const p = {
    leakLocked: false, leakReason: null, recovering: false,
    healthFailCount: 0, recoverAttempts: 0, recoverFailed: false, resumeFailed: false
  };
  if (alsoForget) {
    p.enabled = false; p.current = null; p.lastError = null;
    p.userDisconnected = true;   // 放行后别再自动接回去，否则又会触发锁定
    p.restartCleared = false;
    p.releasedLeak = true;       // 放行联网后不诱导「恢复连接」回刚才出错的旧节点
  }
  await patch(p);
  setBadge(null);
}

/* 断网保护状态校验：storage 的 leakLocked 必须和真实的 chrome.proxy 设置一致。
 *
 * 只信 storage 会出两类问题：浏览器重启 / 其他操作把黑洞代理清了，面板仍显示
 * 「已断网保护」但流量其实直连（泄露）；或者黑洞代理还在、状态却丢了，面板
 * 显示未连接，用户以为没锁。面板每次打开先跑这个，把两者对齐。 */
async function auditLeakGuard() {
  const st = await getState();
  const cur = await new Promise((r) => chrome.proxy.settings.get({}, (d) => r(d && d.value)));
  const sp = cur && cur.rules && cur.rules.singleProxy;
  const isBlackhole = !!(cur && cur.mode === "fixed_servers" && sp &&
    String(sp.host) === "127.0.0.1" && Number(sp.port) === 1);
  let locked = !!st.leakLocked;
  let fixed = null;

  // 正在抽卡 / 恢复时别乱动代理，等那一轮自己收尾
  const quiet = RUNNING_N === 0 && !RECOVERING;

  if (locked && !isBlackhole && quiet) {
    // 状态说锁了、代理却不是黑洞：立刻补挂，否则真实 IP 已经在出去了
    await applyBlackhole();
    fixed = "blackhole-restored";
  } else if (!locked && isBlackhole && quiet && !st.enabled && !st.current) {
    // 代理是黑洞、状态没锁、也没有连接记录：上次写状态那一步丢了，认领回来
    await patch({
      leakLocked: true,
      leakReason: st.leakReason || "检测到断网保护已生效（状态已自动对齐）",
      enabled: false, current: null, userDisconnected: false, lastError: null
    });
    locked = true;
    fixed = "lock-adopted";
    setBadgeLocked(st.leakReason || "检测到断网保护已生效（状态已自动对齐）");
  }

  const now = await getState();
  return {
    ok: true, locked, fixed, isBlackhole,
    reason: locked ? (now.leakReason || "代理意外断开，已断网保护") : null
  };
}

/* 自检：确认 chrome.proxy 里挂的是本扩展的节点。
 *
 * 以前这里把任何不匹配都写成「被其他扩展覆盖」，但用户机器上根本没有别的插件，
 * 真正原因绝大多数是：本扩展自己抽卡/恢复时先把代理摘了、浏览器刚重启还没补挂、
 * 或者系统策略接管。所以这里只陈述实测到的状态，并标 busy / 可恢复，
 * 让调用方决定是「静默补挂」还是「如实提示」，不再无证据地甩锅。 */
async function selfCheck() {
  const st = await getState();
  const raw = await new Promise((r) => chrome.proxy.settings.get({}, (d) => r(d || {})));
  const cur = raw && raw.value;
  if (!st.enabled) {
    return { ok: true, active: false };
  }
  const sp = cur && cur.rules && cur.rules.singleProxy;
  const mode = (cur && cur.mode) || "未知";
  const control = (raw && raw.levelOfControl) || "";

  // 本扩展正在抽卡 / 恢复 / 刚摘掉代理准备重挂：这是正常过程，不是故障
  if (RUNNING_N > 0 || RECOVERING || (PROXY_OFF_AT && Date.now() - PROXY_OFF_AT < 4000)) {
    return {
      ok: false, active: false, busy: true, mode, control,
      error: "正在切换节点，代理短暂未挂上"
    };
  }

  if (!cur || mode !== "fixed_servers" || !sp) {
    let error;
    if (control === "not_controllable") {
      error = "代理被系统策略锁定（模式 " + mode + "），本扩展无法覆盖";
    } else if (control === "controlled_by_other_extensions") {
      error = "代理正被其他扩展控制（模式 " + mode + "），请关闭冲突代理插件";
    } else if (mode === "system") {
      error = "代理设置已清空，当前走直连（常见于浏览器重启或节点切换）";
    } else {
      error = "代理模式不是本扩展设置的（模式 " + mode + "），正在重挂当前节点";
    }
    return { ok: false, active: false, mode, control, error };
  }

  const want = st.current && st.current.port;
  if (want && Number(sp.port) !== Number(want)) {
    return {
      ok: false, active: true, mode, control, host: sp.host, port: sp.port,
      error: "代理端口与当前节点不一致（实际 " + sp.port + " / 期望 " + want +
        "），正在重挂当前节点"
    };
  }
  return { ok: true, active: true, host: sp.host, port: sp.port, scheme: sp.scheme };
}

/* ============================================================
 * 健康检查 + 自动恢复
 * ------------------------------------------------------------
 * URnetwork 的 API 不暴露流量用量（plan 里只有 pro 标志，用量类端点全 404），
 * 所以按「代理还能不能用」来判断 —— 额度耗尽、节点下线、账号失效，
 * 表现都是代理不通，处理方式也一样：
 *   同地区重抽 → 换选中地区重抽 → 自动建号 → 沿用上次地区重连
 * ============================================================ */

const HEALTH_ALARM = "ur-health";
// 1 分钟，对齐 ur.io 官方文档里浏览器扩展的心跳周期：被动断开后最多 1 分钟发现。
// 误判靠三层兜住：8 秒超时 + 换入口重试 + 3 秒二次确认，再连续 2 次才算真断开
// （官方是连续 3 次，我们用 2 次但有上面三层重试，等价且恢复更快）。
const HEALTH_PERIOD_MIN = 1;
const HEALTH_FAIL_LIMIT = 2;

/* 单次探活与校验连接超时：统一 5 秒，避免重启校验或自动恢复长时间卡住 */
const RECOVER_PROBE_MS = 5000;

/* 二次确认间隔：第一次探活失败等 1.5 秒再探一次确认 */
const RECOVER_CONFIRM_MS = 1500;

let RECOVERING = false;

/* 恢复失败后的冷却时间：3 → 6 → 12 → 24 → 30 分钟封顶。
 * 没有这层退避时，一轮恢复失败后 healthFailCount 仍 ≥ 阈值，下一个心跳
 * （3 分钟后）会立刻再跑一整轮：3 次抽卡 + 可能建新账号，白撞服务端限流，
 * 而且面板会一直转「正在恢复」，看起来像卡死。 */
const RECOVER_BACKOFF_MIN = [0, 3, 6, 12, 24, 30];

function recoverBackoffMs(attempts) {
  const n = Math.min(Math.max(Number(attempts) || 0, 0), RECOVER_BACKOFF_MIN.length - 1);
  return RECOVER_BACKOFF_MIN[n] * 60e3;
}

/* 本机到底有没有网。恢复流程第 3 步要建新账号，而「本机断网」和
 * 「节点/账号坏了」表现一样，都是代理不通 —— 不先分辨就把建号额度烧了。
 *
 * 关键：fetch 走的是 chrome.proxy，而 api.bringyour.com 故意不能进
 * bypassList（国内直连不通）。所以这里必须**先把代理摘掉**再探。
 * 否则代理坏掉时这个「直连探测」必然失败，被当成「本机没网」，
 * 自动恢复在第 0 步就直接放弃 —— 永远轮不到换节点/建号。
 * 探完不恢复：autoRecover 后面本来就要抽卡（也会摘代理）；
 * 真没网时留着坏代理只会让整个浏览器断网，摘掉反而还能直连上网。 */
async function hasDirectNet(timeoutMs = RECOVER_PROBE_MS) {
  await clearProxySetting();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(API_BASE + "/", {
      method: "GET", signal: ctrl.signal, cache: "no-store", credentials: "omit"
    });
    return r.status > 0;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(t);
  }
}

async function pingProxy(timeoutMs = 8000, url = META_URL) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url + "?_t=" + Date.now(), {
      signal: ctrl.signal, cache: "no-store", credentials: "omit"
    });
    return r.ok;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(t);
  }
}

/* 心跳用的轻量探活：一次请求同时拿到「通不通」和「出口 IP 是谁」。
 * 只 ping 不解析 IP，就发现不了「代理还挂着、但出口被偷偷换了」。 */
async function traceIp(timeoutMs = 8000, url = TRACE_URL) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url + "?_t=" + Date.now(), {
      signal: ctrl.signal, cache: "no-store", credentials: "omit"
    });
    if (!r.ok) return { ok: false };
    const o = parseTrace(await r.text());
    return { ok: !!o.ip, ip: o.ip || null, cc: (o.loc || "").toUpperCase(), colo: o.colo || "" };
  } catch (e) {
    return { ok: false };
  } finally {
    clearTimeout(t);
  }
}

/* 带重试的探活：URnetwork 隧道首连偶发 8~15 秒，单次超时就把好节点判死，
 * 正是「明明一切正常却进自动恢复」「自动接回老失败」的来源。
 * 两次探测换不同 Cloudflare 入口，任意一次通就算通；只有两次都不通才判失败。 */
async function pingWithRetry(timeoutMs = RECOVER_PROBE_MS, gapMs = RECOVER_CONFIRM_MS) {
  const urls = [META_URL, MYIP_URL];
  for (let i = 0; i < urls.length; i++) {
    if (await pingProxy(timeoutMs, urls[i])) return { ok: true, attempts: i + 1 };
    if (i + 1 < urls.length) await sleep(gapMs);
  }
  return { ok: false, attempts: urls.length };
}

async function traceWithRetry(timeoutMs = RECOVER_PROBE_MS, gapMs = RECOVER_CONFIRM_MS) {
  const urls = [TRACE_URL, TRACE_URL_ALT];
  let last = { ok: false };
  for (let i = 0; i < urls.length; i++) {
    last = await traceIp(timeoutMs, urls[i]);
    if (last.ok) return { ...last, attempts: i + 1 };
    if (i + 1 < urls.length) await sleep(gapMs);
  }
  return { ...last, attempts: urls.length };
}

/* 自动接回专用的「还通着」快检：只读真实代理设置 + 探一次出口，不改写任何东西。
 *
 * 这里不能复用 selfCheck()：bootResume 为了防止并发会先把 RECOVERING 置 true，
 * 而 selfCheck 把 RECOVERING 当成「正在切换节点」返回 busy / active:false，
 * 于是自动接回永远跳过这条 0 次 API 的快路径，把本来好好的连接摘掉重挂 ——
 * 「手动点最近连接能接回、自动接回却老失败」主要就栽在这儿。
 * 端口必须和当前节点一致；host 允许是边缘池里的另一台入口，不强求相等。 */
async function proxyStillOn(cur, timeoutMs = RECOVER_PROBE_MS) {
  if (!cur || !cur.token) return false;
  const v = await new Promise((r) => chrome.proxy.settings.get({}, (d) => r(d && d.value)));
  const sp = v && v.rules && v.rules.singleProxy;
  if (!v || v.mode !== "fixed_servers" || !sp) return false;
  if (cur.port && Number(sp.port) !== Number(cur.port)) return false;
  ACTIVE_TOKEN = cur.token;
  // 单次 5 秒严格超时快检：同时确认连通性与出口 IP 一致，绝不连环重试拖成十几秒
  const t0 = nowMs();
  const trace = await traceIp(timeoutMs, EXIT_WATCH_URL);
  if (!trace.ok) return false;
  if (cur.ip && trace.ip && trace.ip !== cur.ip) return false;
  const rtt = Math.max(0, Math.round(nowMs() - t0));
  pushExitWatch({
    running: true, at: Date.now(), ok: true, trigger: "启动核验",
    ip: trace.ip || cur.ip || null, expected: cur.ip || null, match: true,
    rtt, fails: 0, intervalMs: 3000
  });
  return true;
}

/* 体检代次隔离 / 防重入：心跳 alarm、出口实时看门狗、面板手动体检可能
 * 同时触发 checkHealth。没有这层闸门，两次体检会各跑一遍抽卡/恢复，
 * 后一次把前一次刚写好的状态抹掉，面板就是「恢复中⇄已连接」来回跳。
 * 和抽卡共用 ABORT_EPOCH 代次语义：用户一点断开，在飞的体检立刻收手。 */
let HEALTH_RUNNING = false;
async function checkHealth(opts = {}) {
  if (HEALTH_RUNNING) return { ok: true, skipped: "体检进行中" };
  HEALTH_RUNNING = true;
  try {
    return await checkHealthBody(opts);
  } finally {
    HEALTH_RUNNING = false;
  }
}

async function checkHealthBody(opts = {}) {
  // probeOnly：面板打开时只探一下活、同步状态，不累加失败次数、不触发恢复。
  const probeOnly = !!opts.probeOnly;
  // pingProxy / reapply 都可能跑好几秒。期间用户点「断开」必须立刻生效，
  // 不能等这轮体检跑完又把代理挂回去、还把状态写回「已连接」。
  // 和抽卡/恢复用同一套代次机制：每个 await 之后都查一次。
  const ep = ABORT_EPOCH;
  const aborted = () => ep !== ABORT_EPOCH;
  const st = await getState();
  if (aborted()) return { ok: true, skipped: "已断开" };
  // 已经断网锁定了：别再体检，也别再抽卡放行流量。
  // 解锁只有两条路——用户点「放行联网」，或用户点「重连」。
  if (st.leakLocked) return { ok: true, skipped: "已断网保护中" };
  if (!st.enabled || !st.current) return { ok: true, skipped: "未连接" };
  if (RECOVERING) return { ok: true, skipped: "正在恢复中" };
  // 用户正在抽卡（或刚连上还在测）：这时候探活一定不通（代理被临时摘掉了），
  // 判成失败就会触发自动恢复，而自动恢复会开新一轮抽卡把用户这轮顶掉 ——
  // 表现就是「已采用」瞬间变成「已取消」。
  if (RUNNING_N > 0) return { ok: true, skipped: "正在抽卡" };

  const trace = await traceIp(RECOVER_PROBE_MS);
  if (aborted()) return { ok: true, skipped: "已断开" };
  if (trace.ok) {
    // 心跳也主动比出口 IP：ping 通不等于还是原来那条出口。
    // 这里发现的「被动换出口」和测速走同一套防泄露逻辑。
    const cur = await getState();
    const expected = (cur.current && cur.current.ip) || cur.lastExitIp;
    if (expected && trace.ip && trace.ip !== expected) {
      const g = await guardExitIp(expected, trace.ip, "心跳探测");
      if (aborted()) return { ok: true, skipped: "已断开" };
      if (g.locked) return { ok: false, locked: true, error: g.reason };
    }
    if (cur.healthFailCount || cur.recoverAttempts || cur.recoverFailed || cur.resumeFailed) {
      await patch({
        healthFailCount: 0, recoverAttempts: 0,
        recoverFailed: false, resumeFailed: false, lastError: null
      });
    }
    return { ok: true, ip: trace.ip };
  }

  // 第一次不通不算数：URnetwork 首连偶发慢，等 3 秒换备用入口再探一次确认。
  // 两次都失败才算真断开，避免面板动不动就进「正在自动恢复」。
  if (!probeOnly && !(Number(st.healthFailCount) || 0)) {
    await sleep(RECOVER_CONFIRM_MS);
    if (aborted()) return { ok: true, skipped: "已断开" };
    const again = await traceIp(RECOVER_PROBE_MS, TRACE_URL_ALT);
    if (aborted()) return { ok: true, skipped: "已断开" };
    if (again.ok) {
      const cur = await getState();
      const expected = (cur.current && cur.current.ip) || cur.lastExitIp;
      if (expected && again.ip && again.ip !== expected) {
        const g = await guardExitIp(expected, again.ip, "心跳探测");
        if (g.locked) return { ok: false, locked: true, error: g.reason };
      }
      return { ok: true, ip: again.ip, confirmedAfterRetry: true };
    }
  }

  // 面板打开时的轻量体检：只报告结果。绝不让「打开一次面板 = 失败一次」
  // 把 healthFailCount 累到阈值，莫名其妙进自动恢复。
  if (probeOnly) return { ok: false, probeOnly: true, ip: null };

  // 先看代理设置本身还在不在。被别的扩展覆盖、浏览器重启清掉、端口被改，
  // 表现都是「不通」，但按原节点重新挂一次就好了 —— 完全不用抽卡。
  const chk = await selfCheck();
  if (aborted()) return { ok: true, skipped: "已断开" };
  if (!chk.active || !chk.ok) {
    const c = st.current;
    try {
      await applyProxy(c.edgeIp || c.host, c.port, c.scheme || "http", c.token);
      // applyProxy 本身就会把代理挂上去。如果这期间用户点了断开，
      // disconnect 摘掉的代理会被这里重新挂回 —— 必须自己补一刀。
      if (aborted()) { await clearProxySetting(); return { ok: true, skipped: "已断开" }; }
      if ((await pingWithRetry()).ok) {
        if (aborted()) { await clearProxySetting(); return { ok: true, skipped: "已断开" }; }
        await patch({
          healthFailCount: 0, recoverAttempts: 0, recoverFailed: false, lastError: null,
          lastRecover: { at: Date.now(), step: "reapply", cc: c.cc, ip: c.ip },
          lastExitIp: c.ip || st.lastExitIp || null
        });
        // 这就是「静默自动重试一次」：代理设置被清掉后原地挂回去，
        // 出口 IP 没变，用户无感，不需要弹窗。
        return { ok: true, step: "reapply" };
      }
    } catch (e) { /* 挂不上，往下走完整恢复 */ }
    if (aborted()) { await clearProxySetting(); return { ok: true, skipped: "已断开" }; }
  } else {
    // 代理设置还在、只是前两次 CF 探活没通：改探官方心跳端点 MYIP_URL 做最终确认，
    // 避免再重复打同一域名（省 9~15 秒），通了就清零失败计数。
    const alive = await pingProxy(Math.min(RECOVER_PROBE_MS, 6000), MYIP_URL);
    if (aborted()) return { ok: true, skipped: "已断开" };
    if (alive) {
      const cur = await getState();
      if ((cur.healthFailCount || 0) || (cur.recoverAttempts || 0)) {
        await patch({
          healthFailCount: 0, recoverAttempts: 0, recoverFailed: false, lastError: null
        });
      }
      return { ok: true, step: "confirmed-alive", attempts: 1 };
    }
  }

  if (aborted()) return { ok: true, skipped: "已断开" };
  // storage 可能被外部写坏（NaN / 负数 / 字符串），先归一再累加，
  // 避免 NaN 一路传下去导致永远不进恢复、或负计数让退避算错。
  const fails = Math.max(0, Number(st.healthFailCount) || 0) + 1;
  await patch({ healthFailCount: fails });
  if (fails < HEALTH_FAIL_LIMIT) {
    return { ok: false, fails, willRecover: false };
  }

  // 退避：上一轮恢复刚失败过就再等等，别每 3 分钟重抽一轮把建号额度烧光
  const wait = recoverBackoffMs(st.recoverAttempts || 0);
  const since = Date.now() - (st.lastRecoverTryAt || 0);
  if (wait > 0 && since < wait) {
    return {
      ok: false, fails, willRecover: false, cooling: true,
      nextInMin: Math.ceil((wait - since) / 60000)
    };
  }

  // pingProxy 可能跑了 8 秒，期间用户完全可能已经点了断开。
  // 用刚才那个 st 去恢复，就会把用户刚断掉的连接又连回来。
  const now = await getState();
  if (!now.enabled || !now.current) return { ok: true, skipped: "已断开" };
  if (now.userDisconnected) return { ok: true, skipped: "用户已断开" };

  // 用户关闭了「代理断了自动换节点」：前面已尝试原地重挂原节点且仍不通，
  // 这里绝不擅自换新 IP；开了断网保护就锁网，否则落为断开并通知。
  if (now.autoRecover === false) {
    if (now.leakGuard !== false && !now.leakLocked) {
      await lockNetwork("代理已断开（自动换节点已关闭），已断网保护");
      return { ok: false, locked: true, error: "已断网保护" };
    }
    stopExitWatch();
    await clearProxySetting();
    await patch({
      enabled: false, current: null, recovering: false,
      resumeFailed: false, recoverFailed: true,
      lastError: "代理已断开（自动换节点未开启）"
    });
    setBadge(null);
    systemNotify("代理已断开", "当前节点已失效，自动换节点未开启，当前走直连。可到插件面板重连。");
    return { ok: false, error: "代理已断开" };
  }

  const res = await autoRecover(now);
  if (res && res.ok && res.current) {
    const oldIp = now.lastExitIp || (now.current && now.current.ip);
    const newIp = res.current.ip;
    await patch({ lastExitIp: newIp || oldIp || null, silentRetriedAt: 0 });
    if (oldIp && newIp && oldIp !== newIp) {
      // 用户主动开启了「代理断了自动换节点」：换新节点后 IP 必然变化，
      // 保留新连接并用系统通知明确告知新旧 IP，不再自相矛盾地锁网。
      // （若需要严格锁死原 IP，关闭「自动换节点」并保持「断网保护」开启即可。）
      systemNotify("已自动切换新节点",
        "原节点断开，已自动切换到 " + (res.current.cc || "") + " · " + newIp +
        "（原 IP " + oldIp + "）。");
      notify("已自动换节点 · " + (res.current.cc || "") + " " + newIp);
      return res;
    }
    notify("已自动恢复 · " + (res.current.cc || "") + " " + (newIp || ""));
    return res;
  }

  // 以下情况都不该触发断网锁死或清除连接态：
  //   - outOfData：流量耗尽，保持代理不回落 direct，也不锁网（允许去充值）
  //   - offline  ：本机暂时断网（休眠/切 Wi-Fi），不存在真实 IP 泄露，等联网后自动复连
  //   - aborted  ：用户手动取消/断开了本轮恢复
  //   - busy     ：已有抽卡或恢复在跑
  if (res && (res.outOfData || res.offline || res.aborted || res.busy)) return res;

  // 静默重试 + 完整恢复都失败 = 真的断开了。
  // 开了防泄露就锁网并把真实 IP 藏住；关了就照老样子放开直连，但都要弹窗。
  const final = await getState();
  if (aborted() || final.userDisconnected || (final.enabled === false && !final.current)) return res;
  if (final.leakGuard !== false && !final.leakLocked) {
    await lockNetwork("代理断开且自动恢复失败，已断网保护");
    return { ok: false, locked: true, error: "已断网保护" };
  }
  // 防泄露关闭：如实落「已断开」，不能再让面板假装已连接（图标不消失的那个 bug）
  stopExitWatch();
  await clearProxySetting();
  await patch({
    enabled: false, current: null, recovering: false,
    resumeFailed: false, recoverFailed: true,
    lastError: "代理已断开且自动恢复失败"
  });
  setBadge(null);
  systemNotify("代理已断开", "自动恢复失败，当前未走代理。可到插件面板重连。");
  return res;
}

async function autoRecover(st) {
  if (RECOVERING) return { ok: false, busy: true };
  // 用户正在抽卡：别插一脚去开新一轮，那会把用户这轮直接顶掉
  if (RUNNING_N > 0) return { ok: false, busy: true, error: "正在抽卡，稍后再恢复" };
  RECOVERING = true;
  const ep = ABORT_EPOCH;                 // 这一轮恢复属于哪一代
  const aborted = () => ep !== ABORT_EPOCH;
  const lastLoc = st.current && st.current.locationId;
  const ccs = st.selectedCCs && st.selectedCCs.length ? st.selectedCCs : ["US"];
  const notes = [];

  // 用户中途断开就立刻收手，绝不回写状态
  const stop = () => {
    if (!aborted()) return null;
    RECOVERING = false;
    return { ok: false, aborted: true, error: "用户已断开，停止自动恢复" };
  };

  try {
    if (aborted()) return { ok: false, aborted: true };
    await patch({
      recovering: true, lastRecoverTryAt: Date.now(),
      lastError: "代理不通，正在自动恢复…"
    });

    // 0) 先分清「本机没网」和「节点/账号坏了」—— 两者表现完全一样，都是代理不通。
    //    本机断网（如休眠唤醒、切 Wi-Fi）时把原代理挂回防联网瞬间直连泄露，
    //    不锁网、不烧建号额度，等联网后下一次体检自动复连。
    if (!(await hasDirectNet())) {
      const c = st.current;
      if (c && c.token && !aborted()) {
        try { await applyProxy(c.edgeIp || c.host, c.port, c.scheme || "http", c.token); } catch (e) {}
      }
      await patch({
        recovering: false,
        lastError: "本机网络暂时不通，联网后将自动复连"
      });
      return { ok: false, offline: true, error: "本机网络不通", notes };
    }
    if (aborted()) return { ok: false, aborted: true };

    // 探活失败先查当前节点所属账号的剩余流量（< 1 MiB 视为今日流量耗尽）。
    // 旧账号保留在列表里（每日流量会自动刷新，后续可切回）：
    //   1) 先在现有账号池里找还有余量的账号切换；
    //   2) 都没有余量且开启了「自动建新账号」时，自动建新号并切换（createAccount 会保留所有旧号）；
    //   3) 切号/建号后立刻自动重连；仅当未开自动建号或建号失败时才报 outOfData。
    const curAccId = (st.current && st.current.accountId) || st.currentAccountId;
    const accNow = (st.accounts || []).find((a) => a.id === curAccId)
                || (st.accounts || [])[0];
    if (accNow) {
      const bal = await fetchBalance(accNow.apiKey);
      if (aborted()) return stop() || { ok: false, aborted: true };
      if (bal && bal.ok && bal.total > 0 && bal.available < 1024 * 1024) {
        notes.push("账号 " + (accNow.name || "") + " 今日流量已耗尽");
        // 1) 优先从现有账号池中找一个还有余量的账号（保留旧账号）
        let nextAcc = null;
        const others = (st.accounts || []).filter((a) => a && a.id !== accNow.id);
        for (const cand of others) {
          if (aborted()) return stop() || { ok: false, aborted: true };
          try {
            const b2 = await fetchBalance(cand.apiKey);
            if (b2 && b2.ok && (b2.total === 0 || b2.available >= 1024 * 1024)) {
              nextAcc = cand;
              break;
            }
          } catch (e) { /* 查下一个 */ }
        }
        if (nextAcc) {
          await patch({ currentAccountId: nextAcc.id, outOfData: false });
          notes.push("已切到有余量的账号 " + (nextAcc.name || ""));
        } else if (st.autoCreateAccount !== false) {
          // 2) 现有账号都耗尽 → 自动建新号并切换（不缓存限流，换 IP 即可重试）
          try {
            nextAcc = await createAccount();
            await patch({ outOfData: false });
            notes.push("已自动建新账号 " + (nextAcc.name || "") + "（旧账号已保留）");
          } catch (e) {
            notes.push("流量耗尽自动建号失败：" + (e.message || e));
          }
        }
        if (aborted()) return stop() || { ok: false, aborted: true };
        if (nextAcc) {
          try {
            const r = await randomConnect({
              locationId: lastLoc || undefined, ccs, maxTry: 3, ep, restore: false
            });
            if (aborted()) return stop() || { ok: false, aborted: true };
            if (r && r.ok) {
              await patch({
                recovering: false, healthFailCount: 0, recoverAttempts: 0,
                recoverFailed: false, outOfData: false,
                lastRecover: {
                  at: Date.now(), step: "new-account",
                  account: nextAcc.name, cc: r.current.cc, ip: r.current.ip
                }
              });
              systemNotify("流量耗尽 · 已自动切号重连",
                "原账号 " + (accNow.name || "") + " 今日流量已用完（已保留），已切到 " +
                (nextAcc.name || "") + " 并连上 " + (r.current.cc || "") + " · " + (r.current.ip || "") + "。");
              return { ok: true, step: "new-account", account: nextAcc, current: r.current };
            }
          } catch (e) {
            if (aborted()) return stop() || { ok: false, aborted: true };
            notes.push("切号重连失败：" + (e.message || e));
          }
        }
        // 未开自动建号或建号/重连失败：保留代理并通知
        const c = st.current;
        try { await applyProxy(c.edgeIp || c.host, c.port, c.scheme || "http", c.token); } catch (e) {}
        await patch({
          recovering: false, recoverFailed: true, outOfData: true,
          lastError: "当前账号今日流量已用完（剩余不足 1 MiB），自动切号/建号未成功；旧账号已保留"
        });
        systemNotify("流量已用完", "当前账号今日流量不足 1 MiB，自动切号/建号失败。可手动切换其他账号或等明日刷新。");
        return { ok: false, outOfData: true, error: "流量已用完", notes };
      }
    }

    // 官方 hosted proxy 是「首次创建、后续一直复用」。服务端还留着同一个 client
    // 时，换边缘重挂比抽新卡更快、更省额度，出口 IP 也不变 —— 先试这一条。
    if (st.current && st.current.clientId && st.current.token) {
      try {
        const sNow = await getState();
        const reuse = await attachKnownNode(sNow.current, sNow, ep,
          { step: "reuse", blindWhenUnknown: true, verify: true });
        if (aborted()) return stop() || { ok: false, aborted: true };
        if (reuse.ok) {
          await patch({
            recovering: false, healthFailCount: 0, recoverAttempts: 0,
            recoverFailed: false, resumeFailed: false, silentRetriedAt: 0,
            lastRecover: {
              at: Date.now(), step: "reuse",
              cc: reuse.current.cc, ip: reuse.current.ip
            }
          });
          notify("已原地接回 " + reuse.current.cc + " · " + reuse.current.ip);
          return { ok: true, step: "reuse", current: reuse.current };
        }
        notes.push("原地接回：" + (reuse.error || "未成功"));
      } catch (e) {
        if (aborted()) return stop() || { ok: false, aborted: true };
        notes.push("原地接回：" + (e.message || e));
      }
    }
    if (aborted()) return { ok: false, aborted: true };

    // 1) 同地区重抽（最理想：地区不变，只是换一台机器）
    if (lastLoc) {
      try {
        const r = await randomConnect({ locationId: lastLoc, maxTry: 2, ep, restore: false });
        if (aborted()) return stop() || { ok: false, aborted: true };
        if (r && r.ok) {
          await patch({
            recovering: false, healthFailCount: 0, recoverAttempts: 0, recoverFailed: false,
            lastRecover: { at: Date.now(), step: "respin", cc: r.current.cc, ip: r.current.ip }
          });
          return { ok: true, step: "respin", current: r.current };
        }
        notes.push("同地区重抽：" + ((r && r.error) || "被取消"));
      } catch (e) {
        if (aborted()) return stop() || { ok: false, aborted: true };
        // 抽卡失败但原节点还在用：别再往下换地区/建号了，不然越换越糟
        if (e && e.kept) {
          await patch({ recovering: false, recoverFailed: false, lastError: e.message });
          return { ok: false, kept: true, error: e.message };
        }
        notes.push("同地区重抽：" + (e.message || e));
      }
    }

    // 2) 换到你选的其他地区重抽
    if (aborted()) return { ok: false, aborted: true };
    try {
      const r = await randomConnect({ ccs, maxTry: 2, ep, restore: false });
      if (aborted()) return stop() || { ok: false, aborted: true };
      if (r && r.ok) {
        await patch({
          recovering: false, healthFailCount: 0, recoverAttempts: 0, recoverFailed: false,
          lastRecover: { at: Date.now(), step: "respin-cc", cc: r.current.cc, ip: r.current.ip }
        });
        return { ok: true, step: "respin-cc", current: r.current };
      }
      notes.push("换地区重抽：" + ((r && r.error) || "被取消"));
    } catch (e) {
      if (aborted()) return stop() || { ok: false, aborted: true };
      if (e && e.kept) {
        await patch({ recovering: false, recoverFailed: false, lastError: e.message });
        return { ok: false, kept: true, error: e.message };
      }
      notes.push("换地区重抽：" + (e.message || e));
    }

    // 3) 都不行 → 建新账号，然后沿用之前的地区重连
    if (aborted()) return { ok: false, aborted: true };

    if (st.autoCreateAccount === false) {
      await patch({
        recovering: false, recoverFailed: true,
        recoverAttempts: (st.recoverAttempts || 0) + 1,
        lastError: "代理不通，自动建号未开启"
      });
      return { ok: false, error: "需要新账号，但「自动建号」没开", notes };
    }

    let acc;
    try {
      acc = await createAccount();
      notes.push("已建新账号 " + acc.name);
    } catch (e) {
      if (aborted()) return { ok: false, aborted: true };
      await patch({
        recovering: false, recoverFailed: true,
        recoverAttempts: (st.recoverAttempts || 0) + 1,
        lastError: "自动建号失败：" + (e.message || e)
      });
      return { ok: false, error: "建号失败：" + (e.message || e), notes };
    }

    if (aborted()) return { ok: false, aborted: true };
    try {
      // 沿用之前的地区偏好，不改变用户的设置
      const r = await randomConnect({ ccs, maxTry: 3, ep, restore: false });
      if (aborted()) return stop() || { ok: false, aborted: true };
      if (r && r.ok) {
        await patch({
          recovering: false, healthFailCount: 0, recoverAttempts: 0, recoverFailed: false,
          lastRecover: { at: Date.now(), step: "new-account", account: acc.name, cc: r.current.cc, ip: r.current.ip }
        });
        return { ok: true, step: "new-account", account: acc, current: r.current };
      }
      notes.push("新账号重连失败：" + ((r && r.error) || "被取消"));
    } catch (e) {
      if (aborted()) return stop() || { ok: false, aborted: true };
      notes.push("新账号重连失败：" + (e.message || e));
    }

    await patch({
      recovering: false, recoverFailed: true,
      recoverAttempts: (st.recoverAttempts || 0) + 1,
      lastError: notes.join("；")
    });
    return { ok: false, error: notes.join("；"), notes };
  } finally {
    RECOVERING = false;
    // 被作废的路径是直接 return 的，没走各分支的 patch，这里补一下。
    // 顺便记一次失败，让退避生效 —— 否则用户手动停掉后，下一个心跳
    // （3 分钟后）又会立刻从头抽一轮。
    if (aborted()) {
      await patch({
        recovering: false,
        recoverAttempts: (st.recoverAttempts || 0) + 1
      });
    }
  }
}

/* ============================================================
 * 重启自动接回
 * ------------------------------------------------------------
 * Chrome 重启后 service worker 从冷启动开始：chrome.proxy 的设置有时还在、
 * 有时被清掉，上次那个 client 也可能已经被服务端回收。三级策略，越靠前越快：
 *   1. 代理设置还在 + 出口还通   → 什么都不做（0 次 API 调用）
 *   2. 上次的 client 还活着      → 用同一个 client 重新挂上（出口 IP 不变）
 *   3. 都不行                    → 按上次的地区重新抽卡
 * 用户手动断开过（userDisconnected）或关掉了 autoConnect，一律放弃。
 * ============================================================ */

const RESUME_GUARD_MS = 5 * 60e3;   // 同一个 SW 生命周期内最多试一次
let RESUMING = false;

async function resumeLast(st, allowDraw = true) {
  const ep = ABORT_EPOCH;
  const cur = st.current;
  if (!cur || !cur.token) return null;

  // 1) 设置还在 + 出口还通 → 什么都不改（0 次 API 调用）
  //    必须用 proxyStillOn 而不是 selfCheck：bootResume 置的 RECOVERING 会让
  //    selfCheck 误报 busy，自动接回就永远跳过快路径，把好连接摘掉重挂。
  if (await proxyStillOn(cur)) {
    if (ep !== ABORT_EPOCH) return { ok: false, aborted: true };
    return { ok: true, step: "still-on", current: cur };
  }

  // 2) 上次的 client 还活着 → 原地接回。
  //    和「手动点击最近连接」共用 attachKnownNode，账号查找 / 挂代理 / 落状态
  //    完全一致；自动这边只在 API 全查不通时多给一次「盲挂实测」的机会。
  //    走到这里说明代理确实不通了，才开始报「正在接回」。
  await patch({ recovering: true });
  notify("正在接回上次的节点…");

  const reuse = await attachKnownNode(cur, st, ep,
    { step: "reuse-client", blindWhenUnknown: true, verify: true });
  if (reuse.ok) {
    if (ep !== ABORT_EPOCH) return { ok: false, aborted: true };
    return reuse;
  }
  if (reuse.aborted) return { ok: false, aborted: true };
  // 出口 IP 变化不回落重抽；但旧节点单纯离线（verifyFailed）时，若允许重抽则继续走第 3 步同地区重抽
  if (reuse.ipChanged) return { ok: false, ...reuse };
  if (reuse.verifyFailed && !allowDraw) return { ok: false, ...reuse };

  // 3) 兜底：按上次的地区重抽
  //    allowDraw=false 时跳过：这一步要建号/抽卡，会烧额度，由护栏控制频率。
  //    但走不到这里之前，1/2 步（快检 + 原地接回）每次唤醒都会跑。
  if (!allowDraw) {
    await patch({
      recovering: false, resumeFailed: true,
      lastError: "代理不通，节点已被回收；稍后会自动重新抽卡"
    });
    return { ok: false, step: "guarded", error: "还没到重抽的时间窗口" };
  }
  try {
    const r = await randomConnect({
      locationId: st.lastLocationId || cur.locationId || undefined,
      maxTry: 2, budgetMs: 45000, ep, restore: false
    });
    if (ep !== ABORT_EPOCH) return { ok: false, aborted: true };
    // randomConnect 被取消是「正常返回 ok:false」，不抛错。以前这里把普通失败
    // 也当成 aborted，bootResume 就不写 resumeFailed，面板仍显示假「已连接」。
    if (!r || !r.ok) {
      const why = (r && (r.error || r.lastError)) || "节点已失效，稍后会自动重抽";
      await patch({ lastError: "重启后自动接回失败：" + why, resumeFailed: true });
      return { ok: false, step: "fail", error: String(why) };
    }
    return { ok: true, step: "respin", current: r.current };
  } catch (e) {
    if ((e && e.aborted) || ep !== ABORT_EPOCH) return { ok: false, aborted: true };
    // 注意：这里不清 enabled，也不清 current —— 留着让定时体检继续自愈，
    // 否则启动瞬间网络没起来一次失败就把连接状态彻底废掉了。
    // 但要打上 resumeFailed，让面板显示「接回失败」而不是继续假装已连接。
    await patch({
      lastError: "重启后自动接回失败：" + (e.message || e),
      resumeFailed: true
    });
    return { ok: false, step: "fail", error: String((e && e.message) || e) };
  }
}

async function bootResume(reason) {
  const st = await getState();
  if (st.leakLocked) return { ok: true, skipped: "已断网保护中，等用户放行" };
  if (!st.enabled || !st.current || !st.current.token) {
    setBadge(null);
    return { ok: true, skipped: "未连接" };
  }
  ACTIVE_TOKEN = st.current.token;
  chrome.storage.local.set({ activeToken: st.current.token }).catch(() => {});
  setBadge(st.current.cc);

  if (st.userDisconnected) return { ok: true, skipped: "上次是手动断开" };
  if (st.autoConnect === false) return { ok: true, skipped: "重启自动连接已关闭" };
  if (RESUMING || RECOVERING) return { ok: true, skipped: "正在恢复中" };
  if (RUNNING_N > 0) return { ok: true, skipped: "正在抽卡" };

  // 护栏只拦「重新抽卡」这个会烧额度的动作。
  // 前两步（代理设置还在不在 / client 还活着就原地接回）很便宜，每次唤醒都该跑 ——
  // 否则扩展更新后 Chrome 会把代理清掉，护栏又刚好在窗口内，就永远接不回来，
  // 面板还一直显示「已连接」，实际根本不通。
  const guarded = Date.now() - (st.resumeAt || 0) < RESUME_GUARD_MS;

  RESUMING = true;
  RECOVERING = true;
  // 通知正开着的面板：后台正在核验/接回，别假装「已连接」
  notify("正在校验上次连接…", { forceRefresh: true });
  // resumeAt 只由「真的走到重抽 / 重抽失败」的那一轮推进。以前每次唤醒都刷新它，
  // 5 分钟护栏被不断续期，自动接回就永远卡在 guarded，该抽的时候也抽不了。
  await patch({ lastError: null });
  try {
    // resumeLast 内部已是完整三级链（5s快检 → 原地接回 → 同地区重抽），
    // 只跑 1 轮，不再外层套 3 次循环把「校验连接中」拖到一两分钟。
    const r = await resumeLast(st, !guarded);
    if (r && (r.step === "respin" || r.step === "fail")) {
      await patch({ resumeAt: Date.now() });
    }
    if (r && r.ok) {
      // 「还通着」是后台唤醒时的例行确认，不是真的接回，别去改「上次自动恢复」
      const quiet = r.step === "still-on";
      const p = {
        recovering: false, healthFailCount: 0, recoverAttempts: 0,
        recoverFailed: false, resumeFailed: false
      };
      if (!quiet) {
        p.lastRecover = {
          at: Date.now(),
          step: r.step === "respin" ? "boot-respin" : "boot-reuse",
          cc: r.current.cc, ip: r.current.ip
        };
      }
      await patch(p);
      if (!quiet) notify("已接回 " + r.current.cc + " · " + r.current.ip);
      // 浏览器/扩展重启后 service worker 是全新的，旧 timer 已经没了；
      // 只要接回成功（含 still-on「还通着」），就重新拉起出口 IP 看门狗。
      startExitWatch().catch(() => {});
    } else {
      const now = await getState();
      // 非用户主动断开、非断网锁定、非被取消的接回失败：
      //   - 开启了断网保护（leakGuard !== false）且并非本机断网 → 立即黑洞锁网防启动泄露；
      //   - 未开断网保护 → 落 resumeFailed 并清角标，面板如实显示「接回失败 / 恢复连接」。
      if (!now.leakLocked && !now.userDisconnected && !(r && r.aborted)) {
        const errTxt = (r && r.error) || now.lastError || "重启后没能接回上次的节点";
        if (now.leakGuard !== false && !(r && r.offline)) {
          await lockNetwork("重启后自动接回失败：" + errTxt);
        } else {
          await patch({
            recovering: false,
            resumeFailed: true,
            lastError: errTxt
          });
          setBadge(null);
        }
      } else {
        await patch({ recovering: false });
      }
      stopExitWatch();
    }
    return r || { ok: false };
  } finally {
    RESUMING = false;
    RECOVERING = false;
    // RECOVERING 归零后再拉起看门狗，避免 try 块内 startExitWatch 因 RECOVERING===true 被跳过
    if (RUNNING_N === 0) startExitWatch().catch(() => {});
    // 无论接回成功还是失败，都通知打开的面板立刻刷新成最终真实状态
    notify("", { forceRefresh: true });
  }
}

/* 定时体检 */
chrome.alarms.get(HEALTH_ALARM, (a) => {
  if (!a) chrome.alarms.create(HEALTH_ALARM, { periodInMinutes: HEALTH_PERIOD_MIN });
});
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === HEALTH_ALARM) {
    ensureExitWatchAlive().catch(() => {});
    checkHealth().catch(() => {});
  }
});

/* ============================================================
 * 连接测试 + 测速（只读探测，不改代理）
 * ------------------------------------------------------------
 * 自检代理是否真的挂上 + 实测出口 IP / 延迟 / 下载。
 * 出口 IP 只要实测到了就比对——速度不合格是性能问题，IP 变了是安全问题。
 * 这个函数不直接回消息，只返回结果：调度、去重、排队都由 runProbe 负责。
 * ============================================================ */
async function runTest() {
  const ep0 = PROBE_EPOCH;          // 记住探测开始时是第几代
  const stt = await getState();
  let check = await selfCheck();
  if (stt.leakLocked) {
    return { ok: false, locked: true, error: "当前处于断网保护，先放行或重连" };
  }
  if (!stt.enabled || !stt.current) {
    return { ok: false, notConnected: true, error: "当前未连接代理" };
  }
  // 自检没过就原地重挂一次再测。大多数情况是扩展自己切换节点时把代理摘了，
  // 或浏览器刚重启还没补挂 —— 不是别的扩展在抢。重挂成功就继续测，
  // 用户不会看到一个没有证据的「被覆盖」提示。
  // 只有本扩展真的在抽卡/恢复时才不插手；刚摘代理那种 busy 正是要修的情况
  if (!check.ok && RUNNING_N === 0 && !RECOVERING && stt.current.token) {
    try {
      const c = stt.current;
      await applyProxy(c.edgeIp || c.host, c.port, c.scheme || "http", c.token);
      check = await selfCheck();
    } catch (e) { /* 重挂失败，下面照实把自检结果回给面板 */ }
  }
  const tune = tuneOf(stt);
  const exit = await testExit({ tune });
  const curIp = stt.current.ip || stt.lastExitIp;
  const ipMatch = !!(exit.ip && curIp && exit.ip === curIp);
  let ipChanged = false, locked = false, lockReason = null;

  // 测到一半用户开始抽卡 / 开始恢复：这条测量测的是候选节点，直接作废。
  // 以前没有这层判断，抽卡中手点一下测速就会「出口 IP 变化 → 断网」。
  if (PROBE_EPOCH !== ep0 || RUNNING_N > 0 || RECOVERING) {
    return { ok: false, stale: true, exit, check,
      error: "测速期间开始了抽卡，本次结果已作废" };
  }

  if (exit.ip && curIp && !ipMatch) {
    const g = await guardExitIp(curIp, exit.ip, "测速");
    ipChanged = g.changed;
    locked = g.locked;
    lockReason = g.reason;
  }
  if (locked) {
    return { ok: false, locked: true, ipChanged: true, error: lockReason,
      exit, check, ipMatch: false, currentIp: curIp || null,
      measuredIp: exit.ip || null, tune };
  }
  // 测速通过且出口 IP 一致时，把最新延迟/速度/城市回写到 current 和 history，
  // 关闭再打开面板仍能看到最新实测指标。
  if (exit.ok && ipMatch && stt.current) {
    try {
      const latest = await getState();
      if (latest.enabled && latest.current && latest.current.ip === exit.ip &&
          PROBE_EPOCH === ep0 && RUNNING_N === 0 && !RECOVERING) {
        const updated = {
          ...latest.current,
          latency: exit.latency || latest.current.latency,
          speed: exit.speed || latest.current.speed,
          city: exit.city || latest.current.city || "",
          isp: exit.org || latest.current.isp || "",
          speedMeasured: true
        };
        const history = (latest.history || []).map((h) =>
          (h && h.ip === updated.ip && h.clientId === updated.clientId) ? updated : h);
        await patch({ current: updated, history });
      }
    } catch (e) { /* 回写失败不影响本次返回 */ }
  }
  return { ok: exit.ok, exit, check, ipMatch, ipChanged,
    currentIp: curIp || null, measuredIp: exit.ip || null, tune };
}

/* ============================================================
 * 消息
 * ============================================================ */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg && msg.type) {
        case "getState": {
          const st = await getState();
          ensureExitWatchAlive(st).catch(() => {});
          sendResponse({
            ok: true,
            state: {
              ...st,
              // 同步内存里的实时运行态，避免重启/重载后 bootResume 正在校验时面板误显示已连接
              recovering: !!(st.recovering || RECOVERING || RESUMING),
              verifying: !!(RESUMING && !st.recovering),
              exitWatch: EXIT_WATCH_LAST
            }
          });
          break;
        }
        case "exitWatchNow": {
          if (EXIT_WATCH_TIMER) {
            exitWatchTick(EXIT_WATCH_EPOCH).catch(() => {});
          } else {
            await startExitWatch();
          }
          sendResponse({ ok: true, exitWatch: EXIT_WATCH_LAST });
          break;
        }
        case "leakStatus":
          // 面板打开时先按真实代理设置校验一次，避免只信 storage 造成状态脱节
          sendResponse(await auditLeakGuard());
          break;
        case "random":
          sendResponse(await randomConnect(msg.opts || {}));
          break;
        case "connectNode":
          sendResponse(await connectNode(msg.node));
          break;
        case "disconnect":
          await disconnect();
          sendResponse({ ok: true });
          break;
        case "releaseLeak": {
          // 用户在锁定面板点「放行联网」：明确知情后恢复直连。
          await unlockNetwork(true);
          sendResponse({ ok: true });
          break;
        }
        case "cancel":
          sendResponse({ ok: cancelRun() });
          break;
        case "test":
          // 连接测试 + 测速本来就是一件事（自检代理 + 实测出口 IP / 延迟 / 下载）。
          // 抽卡中点击不打断抽卡、也不测候选节点：排队，抽完立刻自动跑；
          // 同时点两次只测一次，两个入口共享同一份结果。
          sendResponse(await runProbe(runTest));
          break;
        case "selfCheck":
          sendResponse({ ok: true, check: await selfCheck() });
          break;
        case "checkHealth":
          sendResponse(await checkHealth(msg || {}));
          break;
        case "recoverNow": {
          // 手动触发要绕过退避（用户明确点了），但没连接时别乱抽卡
          const s = await getState();
          if (!s.enabled || !s.current) { sendResponse({ ok: true, skipped: "未连接" }); break; }
          if (RECOVERING) { sendResponse({ ok: false, busy: true }); break; }
          sendResponse(await autoRecover(s));
          break;
        }
        case "resume":
          // 手动触发「接回上次的节点」，绕过时间护栏
          await patch({ resumeAt: 0 });
          sendResponse(await bootResume("manual"));
          break;
        case "locations":
          sendResponse({ ok: true, locations: await loadLocations(!!msg.force) });
          break;
        case "createAccount":
          sendResponse({ ok: true, account: await createAccount() });
          break;
        case "importKey":
          sendResponse({ ok: true, account: await importAccountByKey(msg.key, msg.name) });
          break;
        case "selectAccount":
          await patch({ currentAccountId: msg.id });
          sendResponse({ ok: true });
          break;
        case "balance": {
          const st = await getState();
          const a = (st.accounts || []).find((x) => x.id === (msg.id || st.currentAccountId))
                 || (st.accounts || [])[0];
          sendResponse(await fetchBalance(a && a.apiKey));
          break;
        }
        case "removeAccount": {
          await withAccountLock(async () => {
            const st = await getState();
            const gone = (st.accounts || []).find((a) => a.id === msg.id);
            // 删之前先把它在服务端占的 client 槽位还回去，否则那个免费号
            // 会一直挂着 1 个槽位，下次抽卡撞 client_limit_exceeded。
            if (gone) { try { await clearSlots(gone.apiKey); } catch (e) { /* ignore */ } }
            const accounts = st.accounts.filter((a) => a.id !== msg.id);
            const currentAccountId = st.currentAccountId === msg.id
              ? (accounts[0] ? accounts[0].id : null)
              : (st.currentAccountId || (accounts[0] ? accounts[0].id : null));
            // 同步清理属于已删账号的历史记录（其服务端槽位已被 clearSlots 释放，不可再恢复）
            const history = (st.history || []).filter((h) => !h || h.accountId !== msg.id);
            await patch({ accounts, currentAccountId, history });
          });
          sendResponse({ ok: true });
          break;
        }
        case "setCCs":
          await patch({ selectedCCs: msg.ccs || [] });
          sendResponse({ ok: true });
          break;
        case "setOpts": {
          // 白名单：面板只该改「设置」，不该能改 enabled / current / accounts
          // 这些连接状态（写错一个键就能让面板和后台状态对不上）。
          const allow = ["autoRecover", "autoCreateAccount", "autoRetry", "autoConnect",
            "homeMode", "pinMode", "warmupMs", "dlMs", "minSpeed", "maxLatency",
            "pinWarmupMs", "pinDlMs", "pinMinSpeed", "pinMaxLatency",
            "geoMs", "selectedCCs", "leakGuard", "exitWatchMs"];
          const o = {};
          for (const k of allow) if (msg.opts && Object.prototype.hasOwnProperty.call(msg.opts, k)) {
            o[k] = msg.opts[k];
          }
          if (Object.prototype.hasOwnProperty.call(o, "exitWatchMs")) {
            const v = Number(o.exitWatchMs);
            o.exitWatchMs = (!isFinite(v) || v <= 0) ? 0 : Math.min(60000, Math.max(3000, Math.round(v)));
          }
          await patch(o);
          if (Object.prototype.hasOwnProperty.call(o, "exitWatchMs")) {
            if (o.exitWatchMs > 0) startExitWatch().catch(() => {});
            else stopExitWatch();
          }
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: "未知指令 " + (msg && msg.type) });
      }
    } catch (e) {
      sendResponse({
        ok: false,
        error: String((e && e.message) || e),
        code: (e && e.code) || null,
        slots: (e && e.slots) || null,
        acct: (e && e.acct) || null
      });
    }
  })();
  return true;
});

/* ============================================================
 * 国旗图标后台预加载与 CacheStorage 缓存
 * ------------------------------------------------------------
 * 扩展启动或拉取地区列表后，空闲时批量预拉取 https://flagcdn.com/{cc}.svg
 * 写入扩展共享的 CacheStorage（ur-flags-v1），popup 打开时直接从缓存读取，
 * 既不打包本地文件、又做到秒开与断网锁定态可用。
 * 抽卡 / 测速 / 恢复 / 断网锁定时自动让路，绝不抢占核心流程带宽。
 * ============================================================ */
const FLAG_CACHE_NAME = "ur-flags-v1";
const FLAG_HOT_CCS = ["us", "jp", "sg", "hk", "tw", "de", "gb", "kr", "ca", "au", "fr", "nl"];
let FLAG_PRELOADING = false;

async function preloadFlags(extraCCs = []) {
  if (FLAG_PRELOADING || typeof caches === "undefined") return;
  if (RUNNING_N > 0 || RECOVERING || PROXY_TESTING) return;
  FLAG_PRELOADING = true;
  try {
    const st = await getState();
    if (st.leakLocked) return;
    const set = new Set(FLAG_HOT_CCS);
    for (const cc of (st.selectedCCs || [])) set.add(String(cc || "").toLowerCase());
    for (const h of (st.history || [])) if (h && h.cc) set.add(String(h.cc).toLowerCase());
    for (const l of (st.locations || [])) if (l && l.cc) set.add(String(l.cc).toLowerCase());
    for (const cc of (extraCCs || [])) set.add(String(cc || "").toLowerCase());

    const list = [...set].filter((cc) => /^[a-z]{2}$/.test(cc));
    if (!list.length) return;

    const cache = await caches.open(FLAG_CACHE_NAME);
    const missing = [];
    for (const cc of list) {
      const url = "https://flagcdn.com/" + cc + ".svg";
      if (!(await cache.match(url))) missing.push(url);
    }
    if (!missing.length) return;

    // 温和并发（每次 6 个），抽卡或锁网开始时立刻停手让路
    let idx = 0;
    const worker = async () => {
      while (idx < missing.length) {
        if (RUNNING_N > 0 || RECOVERING || PROXY_TESTING) return;
        const url = missing[idx++];
        const ctrl = new AbortController();
        const to = setTimeout(() => ctrl.abort(), 6000);
        try {
          const r = await fetch(url, { signal: ctrl.signal, credentials: "omit" });
          if (r && r.ok) await cache.put(url, r);
        } catch (e) { /* 单个失败忽略，下次启动再补 */ }
        finally { clearTimeout(to); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, missing.length) }, worker));
  } catch (e) { /* ignore */ }
  finally { FLAG_PRELOADING = false; }
}

/* ============================================================
 * 启动 / 重启
 * ============================================================ */

chrome.runtime.onStartup.addListener(() => {
  setTimeout(() => { preloadFlags().catch(() => {}); }, 2500);
  (async () => {
    const st = await getState();
    // 浏览器真正重启且用户关闭了「重启自动接回」：清空上次运行态和代理，
    // 保留 history[0] 供面板一键「恢复连接」，不再假装已连接。
    if (!st.leakLocked && st.autoConnect === false && st.enabled) {
      stopExitWatch();
      await clearProxySetting();
      await patch({
        enabled: false, current: null, recovering: false,
        restartCleared: true,
        resumeFailed: false, recoverFailed: false, lastError: null
      });
      setBadge(null);
      return;
    }
    await bootResume("startup");
  })().catch(() => {});
});

chrome.runtime.onInstalled.addListener((d) => {
  // 更新或重新加载扩展：代理设置会被清掉，之前连着就接回来
  if (d && (d.reason === "update" || d.reason === "install")) {
    setTimeout(() => { bootResume(d.reason).catch(() => {}); }, 800);
  }
});

(async () => {
  const st = await cleanupColdStart();

  // 上次是断网锁定状态：浏览器重启后必须继续锁着，不能偷偷放流量出去，
  // 否则防泄露就成了摆设。解锁只能靠用户面板上的明确操作。
  if (st.leakLocked) {
    await applyBlackhole();
    setBadgeLocked(st.leakReason);
    return;
  }

  if (!st.enabled || !st.current || !st.current.token) {
    setBadge(null);
    setTimeout(() => { preloadFlags().catch(() => {}); }, 1500);
    return;
  }

  // 先检查当前浏览器代理是否还挂着同一节点：
  //   alreadySet=true  → 浏览器没关，只是 MV3 SW 空闲唤醒，不重置代理栈（防断流）
  //   alreadySet=false → 浏览器重启/扩展重载导致代理已被清掉
  const c = st.current;
  const wantHost = String(c.edgeIp || c.host || "");
  const wantPort = Number(c.port);
  let alreadySet = false;
  try {
    const curProxy = await new Promise((r) => chrome.proxy.settings.get({}, (d) => r(d && d.value)));
    const sp = curProxy && curProxy.rules && curProxy.rules.singleProxy;
    alreadySet = !!(curProxy && curProxy.mode === "fixed_servers" && sp &&
      String(sp.host) === wantHost && Number(sp.port) === wantPort);
  } catch (e) { /* ignore */ }

  // 用户关闭了「重启自动接回」且代理确实不在了（说明浏览器重启过）：
  // 不偷偷补挂代理，落为未连接状态，由面板主圆钮提供一键「恢复连接」。
  if (st.autoConnect === false && !alreadySet) {
    await patch({
      enabled: false, current: null, recovering: false,
      restartCleared: true,
      resumeFailed: false, recoverFailed: false, lastError: null
    });
    setBadge(null);
    return;
  }

  // SW 冷启动：先把认证 token 和角标恢复好（onAuthRequired 要立刻能用）
  ACTIVE_TOKEN = st.current.token;
  chrome.storage.local.set({ activeToken: st.current.token }).catch(() => {});
  setBadge(st.current.cc);

  if (alreadySet) {
    // 只是 SW 空闲唤醒，代理一直在位：拉起出口看门狗即可，不打断现有连接
    startExitWatch().catch(() => {});
  } else if (!st.userDisconnected) {
    try { await applyProxy(c.edgeIp || c.host, c.port, c.scheme, c.token); } catch (e) { /* ignore */ }
  }

  // 浏览器重启时 onStartup 会先触发，这里兜一次；有护栏不会重复跑
  bootResume("boot").catch(() => {});
  setTimeout(() => { preloadFlags().catch(() => {}); }, 2500);
})();
