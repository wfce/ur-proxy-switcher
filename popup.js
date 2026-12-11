/* ============================================================
 * UR Proxy · popup
 * ============================================================ */

const $ = (id) => document.getElementById(id);

let S = {
  accounts: [], currentAccountId: null,
  locations: [], selectedCCs: ["US"],
  enabled: false, current: null, lastError: null, history: []
};
let BUSY = false;
let CC_DRAFT = new Set();
let toastTimer = null;
let tickTimer = null;
let tickRAF = null;
let PHASE = "";
let T0 = 0;
let ROUND = 0;
let SLOTS = [];          // [{name, state}] 3 个账号的实时状态
let ACCT = null;         // 后台上报的账号就绪情况 {total, ready, created, failed}
let MAXROUND = 0;        // 本次抽卡最多几轮（自动重试开着是 6）
let SPEED_ON = false;    // 测速进行中：只在这期间接收后台的实时进度
let SPEED_LIVE = null;   // 测速中逐项拿到的出口 IP / 城市 / 延迟 / 下载

const STATE_TEXT = {
  idle: "待命", drawing: "抽卡中", queued: "就绪",
  testing: "测速中", win: "已采用", fail: "淘汰", drop: "回收",
  missing: "缺号", creating: "建号中", limited: "限流", cooldown: "限流"
};
const PARALLEL_N = 3;   // 和后端 PARALLEL_ACCOUNTS 保持一致

/* 抽卡实际会用的那几个账号：当前账号优先，取前 3 个。
   必须和后端 ensureAccounts() 的排序一致，否则面板和实际用的账号会对不上。 */
function parallelAccounts() {
  const all = (S.accounts || []).slice();
  const cur = S.currentAccountId;
  all.sort((a, b) => (a.id === cur ? 0 : 1) - (b.id === cur ? 0 : 1));
  return all.slice(0, PARALLEL_N);
}

/* ---------------- 基础 ---------------- */

function send(type, payload = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, ...payload }, (resp) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve(resp || { ok: false, error: "无响应" });
    });
  });
}

function toast(msg, isErr = false) {
  const el = $("toast");
  el.textContent = msg;
  el.className = "toast show" + (isErr ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = "toast" + (isErr ? " err" : ""); }, 3200);
}

/* 主题内的确认弹窗，返回 Promise<boolean>。
   不用 window.confirm：扩展弹窗里样式不可控，而且会打断圆钮的动效。 */
let ASK_RESOLVE = null;
function ask(title, msgHtml, okText = "确定") {
  return new Promise((resolve) => {
    if (ASK_RESOLVE) { ASK_RESOLVE(false); ASK_RESOLVE = null; }  // 旧弹窗先关掉
    $("askTitle").textContent = title;
    $("askMsg").innerHTML = msgHtml;        // 只塞我们自己拼的字符串，没有外部输入
    $("askYes").textContent = okText;
    $("modalAsk").classList.remove("hidden");
    ASK_RESOLVE = resolve;
  });
}
function closeAsk(v) {
  $("modalAsk").classList.add("hidden");
  const r = ASK_RESOLVE;
  ASK_RESOLVE = null;
  if (r) r(v);
}

const FLAG_CACHE_NAME = "ur-flags-v1";
const FLAG_BLOB_URLS = new Map();   // cc(lowercase) → blob: URL（从 CacheStorage 预热）

async function warmFlagCache() {
  if (typeof caches === "undefined") return;
  try {
    const cache = await caches.open(FLAG_CACHE_NAME);
    const keys = await cache.keys();
    await Promise.all(keys.map(async (req) => {
      const m = /\/([a-z]{2})\.svg$/i.exec(req.url || "");
      if (!m) return;
      const cc = m[1].toLowerCase();
      if (FLAG_BLOB_URLS.has(cc)) return;
      try {
        const resp = await cache.match(req);
        if (!resp || !resp.ok) return;
        const blob = await resp.blob();
        if (blob && blob.size > 0) FLAG_BLOB_URLS.set(cc, URL.createObjectURL(blob));
      } catch (e) { /* ignore */ }
    }));
    // 把页面上已经渲染出来的国旗图切换为本地 blob 缓存
    for (const img of document.querySelectorAll("img.flag[data-cc]")) {
      const u = FLAG_BLOB_URLS.get(img.dataset.cc);
      if (u && img.getAttribute("src") !== u) img.src = u;
    }
  } catch (e) { /* ignore */ }
}

function ccFlagHtml(cc) {
  const s = String(cc || "").trim().toLowerCase();
  if (!/^[a-z]{2}$/.test(s)) return "";
  const src = FLAG_BLOB_URLS.get(s) || ("https://flagcdn.com/" + s + ".svg");
  return `<img class="flag" data-cc="${s}" src="${src}" alt="" loading="lazy">`;
}

function ccTagHtml(cc, fallback = "--") {
  const s = String(cc || "").trim().toUpperCase();
  if (!s) return fallback;
  const f = ccFlagHtml(s);
  return f ? f + "<span>" + s + "</span>" : s;
}

function setFlagEl(el, cc, fallback = "--") {
  if (!el) return;
  const s = String(cc || "").trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(s)) el.innerHTML = ccTagHtml(s, fallback);
  else el.textContent = s || fallback;
}

function ccName(cc) {
  const l = (S.locations || []).find((x) => x.cc === cc);
  return l ? l.name : cc;
}

function fmtTime(ts) {
  const d = new Date(ts);
  return d.getHours().toString().padStart(2, "0") + ":" +
         d.getMinutes().toString().padStart(2, "0");
}

function fmtSpeed(kbps) {
  if (kbps === null || kbps === undefined || !kbps) return "";
  return kbps >= 1024 ? (kbps / 1024).toFixed(1) + "MB/s" : Math.round(kbps) + "KB/s";
}

function shortName(n) {
  n = String(n || "账号");
  return n.length > 10 ? n.slice(0, 9) + "…" : n;
}

/* ---------------- 计时 ---------------- */

/* 高精度单调时钟（毫秒，可带小数）。
 *
 * 为什么不用 Date.now()：面板里的计时以前是 setInterval(200) + Date.now() 差值，
 * 但扩展页面的 Date.now() 会被浏览器量化（实测 2 秒一跳），setInterval 也会被
 * 节流 —— 结果圆钮上的秒数只出现 0.0 / 2.0 / 4.0 / 6.0 / 8.0，看起来像卡住。
 * performance.now() 是高精度单调计时器，不受时钟量化和系统校时影响。 */
function nowMs() {
  try {
    if (typeof performance !== "undefined" && performance &&
        typeof performance.now === "function") {
      return performance.now();
    }
  } catch (e) { /* ignore */ }
  return Date.now();
}

/* 圆钮上的秒数：0.0s / 0.1s / 0.2s … 只改文字，不变的东西不碰 DOM */
let lastTimerTxt = "";
function paintTimer() {
  const el = nowMs() - T0;
  // 防御：T0 没初始化（某些路径忘了 startTick）就显示 0.0s，
  // 绝不把 Date.now() 这种时间戳当秒数糊上去。
  const txt = (!T0 || el < 0 || el > 30 * 60 * 1000) ? "0.0s" : (el / 1000).toFixed(1) + "s";
  if (txt === lastTimerTxt) return;
  lastTimerTxt = txt;
  $("orbLabel").textContent = txt;
}

function startTick() {
  T0 = nowMs();
  lastTimerTxt = "";
  stopTick();
  tickTimer = setInterval(paintSub, 100);
  // 帧回调兜底：setInterval 被节流（后台标签 / 省电模式 / 弹层失焦）时，
  // 可见页面里的 requestAnimationFrame 仍是每帧一次，秒数才不会跳着走。
  const loop = () => {
    if (!tickTimer) return;
    paintTimer();
    tickRAF = requestAnimationFrame(loop);
  };
  tickRAF = requestAnimationFrame(loop);
}

function stopTick() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = null;
  if (tickRAF) cancelAnimationFrame(tickRAF);
  tickRAF = null;
}

function paintSub() {
  if (!BUSY) return;
  paintTimer();
  const head = PHASE || "正在抽卡";
  const rd = ROUND > 0 ? " · " + ROUND + (MAXROUND ? "/" + MAXROUND : "") + " 轮" : "";
  $("stSub").textContent = head + rd;
}

/* ---------------- 渲染：中央圆钮 ---------------- */

let RESTORE_BLOCKED_IP = "";  // 刚接回失败（探活不通/IP已变）的节点，不再继续显示「恢复连接」

/* 在以下场景将主圆钮显示为「恢复连接」（一键接回上次节点）：
 *   1. 连接后手动断开（userDisconnected 且非放行联网 releasedLeak）
 *   2. 浏览器重启自动接回失败（resumeFailed）
 *   3. 使用中意外断线、自动恢复失败（recoverFailed）
 *   4. 关闭「重启自动接回」时直接关浏览器重开（restartCleared）
 *
 * 以下操作发生后自动退出「恢复连接」，回归「连接」（抽新节点）：
 *   - 点了「放行联网」（releasedLeak）
 *   - 切换了其他国家（selectedCCs 不再包含上次节点）
 *   - 开启了「家宽模式」但上次节点明确是机房（residential === false）
 *   - 删除了上次节点所属账号
 *   - 刚才尝试接回该节点已失败（探活不通/出口已变）
 *   - 超过 2 小时或首次使用 */
const RESTORE_FRESH_MS = 2 * 60 * 60 * 1000;
function isNodeRestorable(node) {
  if (!node || !node.token || !node.edgeIp) return false;
  if (RESTORE_BLOCKED_IP && node.ip && node.ip === RESTORE_BLOCKED_IP) return false;
  if (node.at && Date.now() - node.at >= RESTORE_FRESH_MS) return false;
  if (S.homeMode === true && node.residential === false) return false;
  if (node.accountId && Array.isArray(S.accounts) && S.accounts.length &&
      !S.accounts.some((a) => a.id === node.accountId)) return false;
  const ccs = S.selectedCCs || [];
  if (ccs.length && node.cc && !ccs.includes(node.cc)) return false;
  return true;
}

function restoreCandidate() {
  if (S.leakLocked || BUSY || S.recovering) return null;
  if ((S.resumeFailed || S.recoverFailed) && isNodeRestorable(S.current)) {
    return S.current;
  }
  if (!S.enabled && !S.releasedLeak && (S.userDisconnected || S.restartCleared)) {
    const last = (S.history || [])[0];
    if (isNodeRestorable(last)) return last;
  }
  return null;
}

function renderOrb() {
  const orb = $("btnOrb");
  let st = "idle";
  if (S.leakLocked) st = "locked";                            // 断网保护中：红色锁定态
  else if (BUSY || S.recovering) st = "busy";
  else if (S.resumeFailed || S.recoverFailed) st = "err";   // 接回/恢复失败要如实报错，不能显示成已连接
  else if (S.enabled && S.current) st = "ok";
  else if (S.lastError) st = "err";
  orb.dataset.state = st;
  document.body.classList.toggle("on", st === "ok");
  document.body.classList.toggle("busy", st === "busy");

  const lab = $("orbLabel");
  lab.classList.toggle("timer", st === "busy");
  if (st === "busy") {
    if (!/\d/.test(lab.textContent || "")) {
      lab.textContent = "0.0s";
      lastTimerTxt = "0.0s";
    }
  } else {
    const cand = restoreCandidate();
    lab.textContent = st === "locked" ? "已断网"
      : st === "ok" ? "已连接"
      : cand ? "恢复连接"
      : st === "err" ? "重试"
      : "连接";
  }
  renderLockHint();
  renderAgain();
  renderWatchBar();
}

/* ---------------- 渲染：状态与指标 ---------------- */

function setMetric(el, text, cls) {
  el.textContent = text;
  el.className = cls || "";
}

function renderStatus() {
  const c = S.current;
  $("stIp").classList.remove("copyable");
  const homeTag = $("stHome");
  if (homeTag) {
    const showHome = !!(S.enabled && c && c.residential === true);
    homeTag.classList.toggle("hidden", !showHome);
    if (showHome) homeTag.textContent = c.ipType || "家宽";
  }

  // 断网保护中：如实显示，绝不能显示成「已连接」或普通「未连接」
  if (S.leakLocked) {
    $("stFlag").textContent = "!!";
    $("stIp").textContent = "已断网保护";
    $("stSub").textContent = S.leakReason || "代理意外断开，为防真实 IP 泄露已断网";
    setMetric($("mLat"), "--", "dim");
    setMetric($("mSpd"), "--", "dim");
    setMetric($("mGeo"), "--", "dim");
    renderOrb();
    return;
  }

  if (S.recovering && !BUSY) {
    $("stFlag").textContent = "..";
    $("stIp").textContent = S.verifying ? "校验连接中" : "自动恢复中";
    $("stSub").textContent = S.verifying
      ? "正在核验上次节点的实时连通性与出口 IP…"
      : "正在换节点 / 建账号，稍等";
    setMetric($("mLat"), "--", "dim");
    setMetric($("mSpd"), "--", "dim");
    setMetric($("mGeo"), "--", "dim");
    renderOrb();
    return;
  }

  if (BUSY) {
    renderOrb();
    return;   // 连接过程中由 progress 事件维护文字
  }

  // 重启没接回 / 自动恢复这一轮放弃：状态还是上次那个节点，但实际不通，
  // 必须如实显示，不能继续装作「已连接」。
  if ((S.resumeFailed || S.recoverFailed) && S.enabled && c) {
    setFlagEl($("stFlag"), c.cc);
    $("stIp").textContent = S.resumeFailed ? "接回失败" : "恢复失败";
    $("stSub").textContent = S.lastError ||
      (S.resumeFailed ? "重启后没能接回上次的节点，点圆钮重连" : "节点已不通，点圆钮重连");
    setMetric($("mLat"), "--", "dim");
    setMetric($("mSpd"), "--", "dim");
    setMetric($("mGeo"), "--", "dim");
    renderOrb();
    return;
  }

  if (S.enabled && c) {
    setFlagEl($("stFlag"), c.cc);
    $("stIp").textContent = c.ip || "已连接";
    $("stIp").classList.toggle("copyable", !!c.ip);
    const bits = [];
    if (c.city) bits.push(c.city);
    if (c.isp) bits.push(c.isp.slice(0, 22));
    if (!bits.length && c.edgeIp) bits.push(c.edgeIp);
    $("stSub").textContent = bits.join(" · ") || "已通过住宅代理出口";

    setMetric($("mLat"), c.latency ? c.latency + "ms" : "--",
      !c.latency ? "dim" : c.latency < 1000 ? "good" : c.latency < 2000 ? "" : "bad");
    setMetric($("mSpd"), c.speed ? fmtSpeed(c.speed) : "--",
      !c.speed ? "dim" : c.speed >= 1024 ? "good" : c.speed >= 500 ? "" : "bad");
    setMetric($("mGeo"), c.city || ccName(c.cc) || "--", "");
  } else {
    const cand = restoreCandidate();
    $("stFlag").textContent = "--";
    $("stIp").textContent = S.lastError ? "连接失败" : "未连接";
    $("stIp").classList.remove("copyable");
    $("stSub").textContent = S.lastError
      || (cand ? "上次 " + (cand.cc || "") + " · " + (cand.ip || "") + " · 点圆钮恢复，或点「换一个」重抽"
               : "点圆钮，3 个账号并行抽卡");
    setMetric($("mLat"), "--", "dim");
    setMetric($("mSpd"), "--", "dim");
    setMetric($("mGeo"), "--", "dim");
  }
  renderOrb();
}

/* 把 SLOTS 物化成固定 3 格（缺的标「缺号」），后续才能逐格改状态 */
function seedSlots() {
  const par = parallelAccounts();
  SLOTS = [];
  for (let i = 0; i < PARALLEL_N; i++) {
    SLOTS.push(par[i]
      ? { name: par[i].name || par[i].id, state: "idle" }
      : { name: "缺号", state: "missing" });
  }
}

/* ---------------- 渲染：3 账号槽位 ---------------- */

function renderSlots() {
  const box = $("slots");
  let arr = SLOTS && SLOTS.length ? SLOTS.slice(0, PARALLEL_N) : null;
  if (!arr) {
    const par = parallelAccounts();
    arr = [];
    for (let i = 0; i < PARALLEL_N; i++) {
      arr.push(par[i]
        ? { name: par[i].name || par[i].id, state: "idle" }
        : { name: "缺号", state: "missing" });
    }
  }
  // 无论后端回几个，永远画满 3 格
  while (arr.length < PARALLEL_N) arr.push({ name: "缺号", state: "missing" });

  box.innerHTML = arr.map((s, i) => {
    // 缺号格不要再写一遍「缺号」：名字和状态合成一行时会出现「2 缺号 缺号」
    const nm = s.state === "missing" ? "" : shortName(s.name);
    return `<div class="slot" data-s="${s.state || "idle"}" title="${s.name || ""}">
       <i></i>
       <div class="col">
         <span class="sn">${i + 1}${nm ? " " + nm : ""}</span>
         <span class="st">${STATE_TEXT[s.state] || "待命"}</span>
       </div>
     </div>`;
  }).join("");
}

/* ---------------- 渲染：地区 / 历史 / 账号 ---------------- */

function ccInfo(cc) {
  const l = (S.locations || []).find((x) => x.cc === cc);
  return { name: l ? l.name : cc, providers: l ? l.providers : 0 };
}

function renderCC() {
  const box = $("ccRow");
  const ccs = S.selectedCCs || [];
  const chips = ccs.map((cc) => {
    const info = ccInfo(cc);
    return `<button class="cc-chip" data-cc="${cc}" title="${info.name} · ${info.providers} 个节点，点击移除">
        <span class="cc-badge">${ccTagHtml(cc)}</span>
        <span class="cc-name">${info.name}</span>
        <span class="cc-x">×</span>
      </button>`;
  }).join("");
  box.innerHTML = (ccs.length ? chips : '<span class="cc-empty">未选地区 · 全地区随机</span>') +
    '<button class="cc-add" id="btnAddCC">+ 选择地区</button>';
  for (const el of box.querySelectorAll(".cc-chip")) {
    el.addEventListener("click", async () => {
      const cc = el.dataset.cc;
      const next = (S.selectedCCs || []).filter((x) => x !== cc);
      S.selectedCCs = next;
      await send("setCCs", { ccs: next });
      renderCC();
      renderStatus();
      toast("已移除 " + cc);
    });
  }
  const add = $("btnAddCC");
  if (add) add.addEventListener("click", openCC);
}

function renderHistory() {
  const ul = $("history");
  const h = S.history || [];
  $("histEmpty").classList.toggle("hidden", h.length > 0);
  ul.innerHTML = h.map((x, i) => {
    const isCur = S.enabled && S.current && x.ip === S.current.ip;
    const sub = [x.city, (x.isp || "").slice(0, 24)].filter(Boolean).join(" · ");
    const right = [x.latency ? x.latency + "ms" : "", fmtSpeed(x.speed)]
      .filter(Boolean).join("<br>");
    return `<li class="hrow${isCur ? " cur" : ""}" data-i="${i}"
                data-loc="${x.locationId || ""}"
                data-ip="${x.ip || ""}" data-cc="${x.cc || ""}"
                title="${isCur ? "当前正在使用" : "点击原地接回这个节点"}">
      <span class="cc">${ccTagHtml(x.cc, "??")}</span>
      <div class="meta">
        <div class="ip">${x.ip || ""}</div>
        <div class="sub2">${sub || fmtTime(x.at || Date.now())}</div>
      </div>
      <span class="ms">${right}</span>
      <span class="go">›</span>
    </li>`;
  }).join("");
  for (const li of ul.querySelectorAll(".hrow")) {
    li.addEventListener("click", () => {
      // 传整条记录：里面有 token / clientId / 边缘 IP，才能原地接回同一个节点
      connectToNode(h[Number(li.dataset.i)]);
    });
  }
}

/* ---------------- 一键连接某个历史节点 ---------------- */

/* 等后台把当前这一轮跑完（取消是协作式的，要等它自己收手） */
function waitIdle(maxMs = 9000) {
  return new Promise((resolve) => {
    const t0 = nowMs();
    const tick = () => {
      if (!BUSY || nowMs() - t0 > maxMs) resolve();
      else setTimeout(tick, 120);
    };
    tick();
  });
}

async function connectToNode(x, opts = {}) {
  if (!x) { toast("这条记录不完整"); return; }
  // 断网锁定 / 恢复失败时，S.enabled/current 是「断开前」的残留，
  // 此时点历史节点是真要接回，不能被「已在用」挡掉。
  if (!S.leakLocked && !S.recoverFailed && !S.resumeFailed &&
      S.enabled && S.current && x.ip && S.current.ip === x.ip) {
    toast("已经在用这个节点了");
    return;
  }

  // 正在抽卡：问一句要不要打断
  if (BUSY) {
    const ok = await ask(
      "正在抽卡",
      "现在正在抽卡，要取消当前这一轮，改连 <b>" + (x.cc || "该地区") +
      "</b> 的节点吗？",
      "取消并连接");
    if (!ok) return;
    await send("cancel");
    await waitIdle();
  } else if (!opts.silent && !S.resumeFailed && !S.recoverFailed && !S.leakLocked &&
             S.enabled && S.current) {
    const ok = await ask(
      "切换节点",
      "当前连接 <b>" + (S.current.cc || "") + " · " + (S.current.ip || "") +
      "</b><br>要换成 <b>" + (x.cc || "") + " · " + (x.ip || "") + "</b> 吗？" +
      "<br><span style=\"color:var(--mute)\">优先原地接回这台机器（IP 不变）；" +
      "如果它已经被回收，会在同地区重抽一台。</span>",
      "切换");
    if (!ok) return;
  }

  BUSY = true;
  PHASE = "接回节点";
  setFlagEl($("stFlag"), x.cc, "··");
  $("stIp").textContent = "接回中";
  $("stSub").textContent = "正在接回 " + (x.cc || "") + " · " + (x.ip || "") + "…";
  setMetric($("mLat"), "--", "dim");
  setMetric($("mSpd"), "--", "dim");
  setMetric($("mGeo"), "--", "dim");
  // 必须起表：后台进度消息会调 paintSub()，少了这一步 T0=0，
  // 圆钮上就会冒出「1796922339.1s」这种把时间戳当秒数的数字。
  startTick();
  renderOrb();

  const r = await send("connectNode", { node: x });
  stopTick();
  BUSY = false;

  if (r && r.ok && r.current) {
    RESTORE_BLOCKED_IP = "";
    S.current = r.current;
    S.enabled = true;
    S.lastError = null;
    await refresh();
    if (r.step === "reuse") {
      toast("已接回原节点 · " + r.current.cc + " · " + r.current.ip);
    } else {
      toast("原节点已被回收，同地区重抽了一台 · " + r.current.cc + " · " + r.current.ip);
    }
  } else if (r && r.aborted) {
    await refresh();
  } else {
    if (r && (r.verifyFailed || r.ipChanged) && x && x.ip) RESTORE_BLOCKED_IP = x.ip;
    S.lastError = (r && r.error) || "接回失败";
    await refresh();
    toast(S.lastError, true);
  }
  renderAll();
}

function renderAccount() {
  // 设置页底部亮出版本号：改完扩展有没有真的「重新加载」，一眼就能看出来
  const vEl = $("verNo");
  if (vEl && !vEl.dataset.set) {
    try { vEl.textContent = chrome.runtime.getManifest().version; vEl.dataset.set = "1"; } catch (e) {}
  }
  const el = $("accLabel");
  const par = parallelAccounts();
  const total = (S.accounts || []).length;

  // 抽卡期间以后台上报的为准：这时 S.accounts 可能还没刷新（刚建的号还没读回来）
  const ready = (BUSY && ACCT && ACCT.ready != null) ? ACCT.ready : par.length;

  if (!total && !ready) {
    el.textContent = "无账号";
    el.className = "accmini warn";
    return;
  }
  const bits = [ready + "/" + PARALLEL_N + " 账号"];
  if (par[0]) bits.push(shortName(par[0].name));
  if (BUSY && ACCT && ACCT.created) bits.push("新建 " + ACCT.created);
  if (BUSY && ACCT && ACCT.failed) bits.push("失败 " + ACCT.failed);
  if (total > PARALLEL_N) bits.push("共 " + total + " 个");

  el.textContent = bits.join(" · ");
  el.className = "accmini" + (ready < PARALLEL_N ? " warn" : "");
}

function renderWatchBar() {
  const bar = $("watchBar");
  const txt = $("watchText");
  if (!bar || !txt) return;
  const connected = !!(S.enabled && S.current && !S.leakLocked && !S.resumeFailed &&
    !S.recoverFailed && !BUSY && !S.recovering);
  if (!connected) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  const gap = S.exitWatchMs !== undefined ? Number(S.exitWatchMs) : 3000;
  if (!gap || gap <= 0) {
    bar.dataset.s = "off";
    bar.title = "点击打开设置开启出口 IP 实时监控";
    txt.textContent = "出口实时监控已关闭 · 点击开启";
    return;
  }
  const w = S.exitWatch;
  bar.title = "发起网络请求即时核验出口 IP（点击立即复核）";
  if (!w || !w.at) {
    bar.dataset.s = "ok";
    txt.textContent = "请求实时监控中 · 发起请求即时核验";
    return;
  }
  if (!w.ok) {
    bar.dataset.s = "warn";
    txt.textContent = "请求实时监控 · 探活超时，重试中…";
    return;
  }
  if (w.expected && w.ip && !w.match) {
    bar.dataset.s = "bad";
    txt.textContent = "出口 IP 异常变化：" + w.ip;
    return;
  }
  bar.dataset.s = "ok";
  const ago = Math.max(0, Math.round((Date.now() - w.at) / 1000));
  const agoStr = ago <= 2 ? "刚刚" : ago + "秒前";
  const rttStr = w.rtt ? " · " + w.rtt + "ms" : "";
  txt.textContent = "请求实时监控 · 出口一致" + rttStr + " · " + agoStr;
}

function renderDrawMode() {
  const btn = $("btnDrawMode");
  const lab = $("drawModeLabel");
  if (!btn || !lab) return;
  const pin = S.pinMode === true;
  btn.classList.toggle("on", pin);
  lab.textContent = pin ? "优选" : "平抽";
  btn.title = pin
    ? "当前：优选模式（find-providers2） · 点击切回平抽"
    : "当前：平抽模式 · 点击切换为优选模式（find-providers2）";
}

function renderAll() {
  renderStatus();
  renderWatchBar();
  renderDrawMode();
  renderSlots();
  renderCC();
  renderHistory();
  renderAccount();
  renderAgain();
}

/* ---------------- 数据刷新 ---------------- */

async function refresh() {
  // 先按真实代理设置校验断网保护：只信 storage 会出现「显示已保护其实直连」
  // 或「黑洞还在却显示未连接」。后台会顺手把两者对齐。
  let lk = null;
  try { lk = await send("leakStatus"); } catch (e) {}
  const r = await send("getState");
  if (r.ok) {
    S = { ...S, ...r.state };
    if (lk && lk.ok) {
      S.leakLocked = lk.locked;
      if (lk.reason) S.leakReason = lk.reason;
    }
    syncSwitches();
    renderAll();
    renderRecoverInfo();
  }
}

/* 把设置同步到弹层里的开关（刷新和打开弹层都要调） */
function syncSwitches() {
  const map = {
    optAutoRecover: S.autoRecover !== false,
    optAutoCreate: S.autoCreateAccount !== false,
    optAutoRetry: S.autoRetry !== false,
    optAutoConnect: S.autoConnect !== false,
    optHomeMode: S.homeMode !== false,
    optHomeQuick: S.homeMode !== false,    // 首页那个快捷开关，两处必须同步（默认开）
    optLeakGuard: S.leakGuard !== false,   // 断网保护，默认开
    optLeakQuick: S.leakGuard !== false,   // 首页断网保护快捷开关，两处同步
    optExitWatch: S.exitWatchMs === undefined || Number(S.exitWatchMs) > 0
  };
  for (const id of Object.keys(map)) {
    const el = $(id);
    if (el) el.checked = map[id];
  }
  renderHomeHint();
  syncTune();
}

function renderHomeHint() {
  const el = $("homeHint");
  if (!el) return;
  if (S.homeMode !== false) {
    el.textContent = "家宽模式已开：并行查询 proxycheck.io + ip-api.com 双源交叉核验，任一家判定非家宽即直接淘汰。";
    el.className = "hint warn";
  } else {
    el.textContent = "";
    el.className = "hint";
  }
}

/* ---------------- 测速阈值（平抽 / 钉住各自独立） ---------------- */

const TUNE_DEFAULTS_FLAT = {
  warmupMs: 10000, dlMs: 8000, minSpeed: 300, maxLatency: 2000
};
const TUNE_DEFAULTS_PIN = {
  warmupMs: 18000, dlMs: 12000, minSpeed: 300, maxLatency: 2500
};
const PIN_KEY_MAP = {
  warmupMs: "pinWarmupMs",
  dlMs: "pinDlMs",
  minSpeed: "pinMinSpeed",
  maxLatency: "pinMaxLatency"
};

function activeTuneDefaults() {
  return S.pinMode === true ? TUNE_DEFAULTS_PIN : TUNE_DEFAULTS_FLAT;
}
function tuneStorageKey(baseKey) {
  return S.pinMode === true ? (PIN_KEY_MAP[baseKey] || baseKey) : baseKey;
}

function syncTune() {
  const set = (id, v) => { const el = $(id); if (el) el.value = v; };
  const pin = S.pinMode === true;
  const defs = activeTuneDefaults();
  const titleEl = $("tuneTitle");
  if (titleEl) titleEl.textContent = pin ? "测速阈值（优选模式）" : "测速阈值（平抽模式）";

  const wVal = S[tuneStorageKey("warmupMs")] ?? defs.warmupMs;
  const dVal = S[tuneStorageKey("dlMs")] ?? defs.dlMs;
  const sVal = S[tuneStorageKey("minSpeed")] ?? defs.minSpeed;
  const lVal = S[tuneStorageKey("maxLatency")] ?? defs.maxLatency;

  set("numWarmup", Math.round(wVal / 1000));
  set("numDl", Math.round(dVal / 1000));
  set("numSpeed", sVal);
  set("numLatency", lVal);
}

/* 毫秒在界面上用「秒」显示，所以带一个 scale */
function bindTune(id, key, scale, label) {
  const el = $(id);
  if (!el) return;
  el.addEventListener("change", async () => {
    const v = Number(el.value);
    if (!isFinite(v) || v <= 0) { syncTune(); toast("数值不对，已还原", true); return; }
    const stored = Math.round(v * (scale || 1));
    const skey = tuneStorageKey(key);
    S[skey] = stored;
    await send("setOpts", { opts: { [skey]: stored } });
    syncTune();
    const modeTag = S.pinMode === true ? "（优选）" : "（平抽）";
    toast("已保存" + modeTag + "：" + label + " " + v + (scale === 1000 ? " 秒" : ""));
  });
  el.addEventListener("blur", syncTune);
}

/* ---------------- 余额 ---------------- */

function fmtBytes(n) {
  if (!n || n <= 0) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + " " + u[i];
}

async function loadBalance() {
  const bEl = $("accBalance"), tEl = $("accTotal"), pEl = $("accPlan");
  const bar = $("accBar"), note = $("accNote");
  if (!bEl) return;
  bEl.textContent = "查询中…";
  bEl.className = "";
  tEl.textContent = "";
  pEl.textContent = "";
  pEl.className = "hide";
  bar.style.width = "0%";
  bar.className = "";
  note.textContent = "";

  const r = await send("balance");

  if (!r || !r.ok) {
    bEl.textContent = "查不到";
    bEl.className = "free";
    note.textContent = r && r.error ? r.error : "";
    return;
  }

  // 新接口：真实配额
  if (r.source === "subscription") {
    const pct = r.total > 0 ? Math.max(0, Math.min(1, r.available / r.total)) : 0;
    const usedPct = (1 - pct) * 100;
    bEl.textContent = fmtBytes(r.available) || "0 B";
    bEl.className = pct < 0.05 ? "bad" : pct < 0.2 ? "warn" : "";
    tEl.textContent = " / " + (fmtBytes(r.total) || "--");
    if (r.plan) {
      pEl.textContent = r.plan;
      pEl.className = r.plan.toLowerCase() === "free" ? "hide" : "";
    }
    bar.style.width = (pct * 100).toFixed(1) + "%";
    bar.className = pct < 0.05 ? "bad" : pct < 0.2 ? "warn" : "";

    const bits = [];
    if (r.total > 0) bits.push("已用 " + usedPct.toFixed(usedPct < 1 ? 2 : 1) + "%");
    if (r.open > 0) bits.push("传输中 " + fmtBytes(r.open));
    if (r.guest) bits.push("游客账号");
    if (r.updateTime) {
      const d = new Date(r.updateTime);
      if (!isNaN(d)) bits.push("更新 " + fmtTime(d.getTime()));
    }
    note.textContent = bits.join(" · ");
    if (pct < 0.05) note.textContent += " · 流量快用完了，抽卡会开始失败，建议新建账号";
    return;
  }

  // 兜底：余额码
  if (!r.count) {
    bEl.textContent = "无余额码（免费额度）";
    bEl.className = "free";
    return;
  }
  if (r.known && r.bytes > 0) {
    bEl.textContent = fmtBytes(r.bytes);
    bEl.className = "";
  } else {
    bEl.textContent = r.count + " 个余额码";
    bEl.className = "";
  }
}

function renderRecoverInfo() {
  const el = $("recoverHint");
  if (!el) return;
  const r = S.lastRecover;
  if (!r) { el.textContent = ""; return; }
  const step = {
    respin: "同地区换节点", "respin-cc": "换地区重抽",
    "new-account": "新建账号后重连",
    "boot-reuse": "重启后接回原节点", "boot-respin": "重启后按原地区重抽"
  }[r.step] || r.step;
  el.textContent = "上次自动恢复：" + fmtTime(r.at) + " · " + step +
    (r.ip ? " → " + r.ip : "") + (r.account ? "（" + r.account + "）" : "");
}

async function ensureLocations() {
  if (S.locations && S.locations.length) return;
  if (!S.accounts || !S.accounts.length) return;
  const r = await send("locations");
  if (r.ok) {
    S.locations = r.locations || [];
    renderCC();
    renderStatus();
  }
}

/* ---------------- 动作 ---------------- */

async function onOrb() {
  // 抽卡中 / 后台恢复中再点一次 = 取消
  if (BUSY || S.recovering) {
    const r = await send("cancel");
    if (r && r.ok) {
      PHASE = "取消中";
      $("stSub").textContent = "正在取消…";
      renderOrb();
    }
    return;
  }
  // 断网锁定中：点圆钮 = 明确放行联网（按钮本身就是明确意图，不再二次确认）
  if (S.leakLocked) {
    await releaseGuard();
    return;
  }
  // 接回/恢复失败：点圆钮 = 恢复之前的连接（若无凭据则重抽），不能误走断开
  if (S.resumeFailed || S.recoverFailed) {
    const cand = restoreCandidate();
    if (cand) return connectToNode(cand, { silent: true });
    return onRandom();
  }
  // 正常已连接：点圆钮 = 主动断开
  if (S.enabled && S.current) return onDisconnect();
  // 未连接：有上次可用节点且地区未变 → 一键恢复之前连接；否则抽新节点
  const cand = restoreCandidate();
  if (cand) return connectToNode(cand, { silent: true });
  return onRandom();
}

/* 锁定态下的圆钮点击文案；放行入口就靠圆钮，避免再加按钮占空间 */
function renderLockHint() {
  const cancel = document.querySelector(".orb-cancel");
  if (cancel) cancel.textContent = S.leakLocked ? "放行联网" : "点此取消";
}

/* 放行联网：圆钮和独立红按钮共用的入口。
 * 以前先弹一次确认，用户反馈「点了放行还要再确认一遍」太烦；
 * 红色按钮/圆钮上的「放行联网」本身就是明确意图，直接放行。 */
async function releaseGuard() {
  await send("releaseLeak");
  await refresh();
  toast("已放行联网 · 现在是直连");
  return true;
}

async function onRandom(opts = {}) {
  if (BUSY) return;
  // 没有账号也直接连：后台 ensureAccounts() 会静默并行建 3 个，不用用户手动点
  BUSY = true;
  PHASE = "准备中";
  ROUND = 0;
  MAXROUND = 0;
  ACCT = null;
  seedSlots();
  $("btnOrb").disabled = false;      // 保持可点，点它就是取消
  $("stIp").textContent = "抽卡中";
  $("stFlag").textContent = "··";
  $("stSub").textContent = "准备中…";
  setMetric($("mLat"), "--", "dim");
  setMetric($("mSpd"), "--", "dim");
  setMetric($("mGeo"), "--", "dim");
  renderSlots();
  renderOrb();
  startTick();

  const r = await send("random", { opts });

  stopTick();
  BUSY = false;

  if (r.slots) SLOTS = r.slots;
  if (r.acct) ACCT = r.acct;

  if (r.cancelled) {
    // 后台在「这一代已被新一轮取代 / 用户已断开」时只返回 cancelled:true，
    // 不会再写状态。这里别自作主张把 UI 清成未连接，否则会出现
    // 「后台其实已经连上了、面板却显示未连接」。一切以后台真实状态为准。
    await refresh();
    toast("已取消");
    return;
  }

  if (r.ok) {
    RESTORE_BLOCKED_IP = "";
    S.current = r.current;
    S.enabled = true;
    S.lastError = null;
    await refresh();
    const sp = r.current.speed ? " · " + fmtSpeed(r.current.speed) : "";
    const extra = r.attempt > 1 ? "（第 " + r.attempt + " 轮）" : "";
    toast("已连接 " + r.current.cc + " · " + r.current.ip + " · " +
          r.current.latency + "ms" + sp + extra);
  } else {
    S.lastError = r.error;
    S.enabled = false;
    await refresh();
    toast(r.error || "抽卡失败", true);
  }
  renderAll();
}

async function onDisconnect() {
  if (BUSY) return;
  BUSY = true;
  await send("disconnect");
  BUSY = false;
  SLOTS = [];
  PHASE = "";
  toast("已断开");
  await refresh();
}

/* ---------------- 实时测速 ---------------- */

/* 测速过程中的实时指标。后台每拿到一项就推一条 progress：
 * 出口 IP → 城市 → 延迟 → 下载速度，逐项写到状态行和指标卡，
 * 不用等整轮测完才知道「现在这条路到底是什么情况」。 */
function paintSpeedLive(msg) {
  if (!SPEED_ON) return;
  const d = SPEED_LIVE || (SPEED_LIVE = {});
  if (msg.ip) { d.ip = msg.ip; $("stIp").textContent = msg.ip; }
  if (msg.cc) { d.cc = msg.cc; setFlagEl($("stFlag"), msg.cc); }
  if (msg.city) { d.city = msg.city; setMetric($("mGeo"), msg.city, ""); }
  if (msg.latency) {
    d.latency = msg.latency;
    setMetric($("mLat"), msg.latency + "ms",
      msg.latency < 1000 ? "good" : msg.latency < 2000 ? "" : "bad");
  }
  if (msg.speed) {
    d.speed = msg.speed;
    setMetric($("mSpd"), fmtSpeed(msg.speed),
      msg.speed >= 1024 ? "good" : msg.speed >= 500 ? "" : "bad");
  }
  const phases = {
    ip: "出口 IP 已拿到 · 正在测延迟…",
    latency: "延迟已拿到 · 正在测下载…",
    speed: "正在测下载速度…"
  };
  if (phases[msg.phase]) $("stSub").textContent = phases[msg.phase];
}

/* 测当前连接的出口 IP / 延迟 / 下载速度，并把结果直接写回状态行和指标卡。
 * 和抽卡不同：测速不动代理、不换节点，只测「现在这条路到底行不行」。
 * 出口 IP 一旦和记录不符，后台按防泄露开关（默认开）直接断网；
 * 这里收到 locked 就立刻刷新成锁定态，不能继续显示旧指标。 */
let SPEED_SEQ = 0;
async function onSpeed() {
  const btn = $("btnSpeed");
  const label = $("speedLabel");
  if (btn.disabled) return;
  const seq = ++SPEED_SEQ;
  // 抽卡中也能点：不打断抽卡，后台排队，抽完立刻自动测。
  // 不能真并行 —— chrome.proxy 是全局单例，抽卡正把代理指向候选节点，
  // 这时候测到的是候选节点，还会被判成「出口 IP 变了」直接断网。
  const queued = BUSY || S.recovering;
  btn.disabled = true;
  btn.classList.add("measuring");
  label.textContent = queued ? "排队中" : "测速中";

  // 清掉上次残留：现在显示的每一项都必须是这次实测的
  SPEED_ON = true;
  SPEED_LIVE = {};
  if (queued) {
    // 抽卡正在用状态行，别抢它的文案；排队提示走 toast
    toast("抽卡中 · 测速已排队，抽完自动开始");
  } else {
    $("stFlag").textContent = "..";
    $("stIp").textContent = "测速中";
    $("stSub").textContent = "正在探测出口 IP…";
    setMetric($("mLat"), "--", "dim");
    setMetric($("mSpd"), "--", "dim");
    setMetric($("mGeo"), "--", "dim");
  }

  try {
    const r = await send("test");
    if (seq !== SPEED_SEQ) return;              // 又点了一次 / 状态变了，丢弃旧结果
    SPEED_ON = false;                            // 后台 forceRefresh 时别让旧进度盖掉锁定态

    if (r && r.locked) {
      toast(r.error || "出口 IP 变化，已断网保护", true);
      await refresh();
      return;
    }

    // 测到一半开始了抽卡：这条结果测的是候选节点，后台已作废，别再拿去改面板
    if (r && r.stale) {
      toast(r.error || "测速期间开始了抽卡，本次结果已作废", true);
      await refresh();
      return;
    }

    if (!r || !r.ok || !r.exit || !r.exit.ok) {
      const why = (r && r.error) || (r && r.exit && r.exit.error) || "测速失败";
      $("stSub").textContent = why;
      toast(why, true);
      return;
    }

    const e = r.exit;
    // 结果实时写到指标卡：出口 IP 放状态行，延迟 / 下载 / 城市放指标
    setFlagEl($("stFlag"), e.cc);
    $("stIp").textContent = e.ip || "--";
    $("stSub").textContent = [e.city, e.org && e.org.slice(0, 24)].filter(Boolean).join(" · ") || "实时测速完成";
    setMetric($("mLat"), e.latency ? e.latency + "ms" : "--",
      !e.latency ? "dim" : e.latency < 1000 ? "good" : e.latency < 2000 ? "" : "bad");
    setMetric($("mSpd"), fmtSpeed(e.speed),
      !e.speed ? "dim" : e.speed >= 1024 ? "good" : e.speed >= 500 ? "" : "bad");
    setMetric($("mGeo"), e.city || ccName(e.cc) || e.cc || "--", "");

    // 「有问题就提示」：按严重程度逐条检查，先说最要命的
    const problems = [];
    if (r.check && !r.check.ok) {
      // 后台已经给出实测到的真实原因，直接显示，别再加前缀或猜「被覆盖」
      problems.push(r.check.error || "代理设置异常");
    } else if (r.ipChanged || (r.currentIp && e.ip && !r.ipMatch)) {
      // 防泄露关掉时后台只通知不断网，这里仍要明确提示变化
      problems.push("出口 IP 变了：应为 " + (r.currentIp || "") + "，实测 " + e.ip);
    }
    const tune = r.tune || {};
    if (e.latency && tune.maxLatency && e.latency > tune.maxLatency) {
      problems.push("延迟偏高：" + e.latency + "ms");
    }
    if (e.speed && tune.minSpeed && e.speed < tune.minSpeed) {
      problems.push("下载偏慢：" + fmtSpeed(e.speed));
    }
    if (problems.length) {
      toast("测速异常 · " + problems.join("；"), true);
    } else {
      toast("测速正常 · " + e.ip + " · " + e.latency + "ms · " + fmtSpeed(e.speed));
    }
  } catch (err) {
    if (seq === SPEED_SEQ) toast("测速失败：" + ((err && err.error) || "请求超时"), true);
  } finally {
    if (seq === SPEED_SEQ) {
      SPEED_ON = false;
      btn.disabled = false;
      btn.classList.remove("measuring");
      label.textContent = "测速";
    }
  }
}

/* 「换一个」按钮的文案跟着状态走。
 * 断开按钮删掉之后，「怎么断开」这件事得在这里说清楚 —— 圆钮本身就是开关。 */
function renderAgain() {
  const btn = $("btnAgain");
  const sub = $("againSub");
  if (!btn || !sub) return;
  const busy = BUSY || S.recovering;
  btn.classList.toggle("spin", !!busy);
  // 取消只留圆钮一个入口（它自己写着「点此取消」）。这里以前文案写
  // 「再点一次取消」，可点击事件实际是 BUSY 直接 return —— 点了没反应，
  // 用户以为卡死。抽卡中干脆置灰，并如实告诉用户去点圆钮。
  btn.disabled = !!busy;
  const title = $("againTitle");
  if (S.leakLocked) {
    sub.textContent = "已断网保护 · 换一个会重连并解除拦截";
    if (title) title.textContent = "重连上网";
  } else {
    if (title) title.textContent = "换一个";
    if (busy) sub.textContent = "抽卡中 · 点圆钮可取消";
    else if (S.enabled && S.current && !S.resumeFailed && !S.recoverFailed) sub.textContent = "同地区重抽一台 · 点圆钮可断开";
    else if (restoreCandidate()) sub.textContent = "放弃上次节点 · 重新抽一个";
    else sub.textContent = "随机抽一个节点";
  }
  // 断网保护态：把「测速」换成独立的红色「放行联网」按钮。
  // 以前放行只藏在圆钮里 8.5px 的小字，重新打开面板很容易以为没有恢复入口。
  const spd = $("btnSpeed"), rel = $("btnRelease");
  if (spd) spd.classList.toggle("hidden", !!S.leakLocked);
  if (rel) rel.classList.toggle("hidden", !S.leakLocked);
}

/* ---------------- 地区弹层 ---------------- */

const HOT_CC = ["US", "JP", "SG", "HK", "TW", "DE", "GB", "KR", "CA", "AU", "FR", "NL"];

function openCC() {
  CC_DRAFT = new Set(S.selectedCCs || []);
  $("ccSearch").value = "";
  renderHot();
  renderCCGrid("");
  $("modalCC").classList.remove("hidden");
  setTimeout(() => $("ccSearch").focus(), 30);
}

/* 热门地区：只列当前可用的 */
function renderHot() {
  const box = $("ccHot");
  const avail = new Set((S.locations || []).filter((l) => l.providers > 0).map((l) => l.cc));
  const hot = HOT_CC.filter((cc) => avail.has(cc));
  if (!hot.length) { box.innerHTML = ""; return; }
  box.innerHTML = hot.map((cc) =>
    `<button class="hot-chip${CC_DRAFT.has(cc) ? " on" : ""}" data-cc="${cc}">${ccTagHtml(cc)}</button>`
  ).join("");
  for (const el of box.querySelectorAll(".hot-chip")) {
    el.addEventListener("click", () => {
      const cc = el.dataset.cc;
      if (CC_DRAFT.has(cc)) CC_DRAFT.delete(cc); else CC_DRAFT.add(cc);
      el.classList.toggle("on", CC_DRAFT.has(cc));
      syncPicked();
    });
  }
}

/* 已选区（带 × 可删） */
function syncPicked() {
  const box = $("ccPicked");
  const arr = [...CC_DRAFT];
  $("ccCount").textContent = arr.length ? "已选 " + arr.length + " 个" : "未选地区（全地区随机）";
  if (!arr.length) { box.innerHTML = ""; box.classList.add("empty-row"); return; }
  box.classList.remove("empty-row");
  box.innerHTML = arr.map((cc) =>
    `<span class="pick" data-cc="${cc}">${ccTagHtml(cc)}<i class="x">×</i></span>`
  ).join("");
  for (const el of box.querySelectorAll(".pick")) {
    el.addEventListener("click", () => {
      const cc = el.dataset.cc;
      CC_DRAFT.delete(cc);
      renderCCGrid($("ccSearch").value);
    });
  }
  // 热门区的选中态跟着变
  for (const el of $("ccHot").querySelectorAll(".hot-chip")) {
    el.classList.toggle("on", CC_DRAFT.has(el.dataset.cc));
  }
}

function renderCCGrid(q) {
  const grid = $("ccGrid");
  const kw = (q || "").trim().toLowerCase();
  let locs = (S.locations || []).slice();
  if (kw) {
    locs = locs.filter((l) =>
      l.cc.toLowerCase().includes(kw) ||
      (l.name || "").toLowerCase().includes(kw));
  }
  if (!locs.length) {
    grid.innerHTML = '<div class="empty" style="grid-column:1/-1">' +
      (S.locations && S.locations.length ? "没有匹配的地区" : "地区列表还没加载") + '</div>';
    syncPicked();
    return;
  }
  grid.innerHTML = locs.map((l) => {
    const on = CC_DRAFT.has(l.cc);
    return `<button class="cc-item${on ? " on" : ""}" data-cc="${l.cc}">
      <span class="box"></span>
      <span class="nm">${ccFlagHtml(l.cc)}${l.name || l.cc}</span>
      <span class="n">${l.providers}</span>
    </button>`;
  }).join("");
  for (const el of grid.querySelectorAll(".cc-item")) {
    el.addEventListener("click", () => {
      const cc = el.dataset.cc;
      if (CC_DRAFT.has(cc)) CC_DRAFT.delete(cc); else CC_DRAFT.add(cc);
      el.classList.toggle("on", CC_DRAFT.has(cc));
      syncPicked();
    });
  }
  syncPicked();
}

async function saveCC() {
  const ccs = [...CC_DRAFT];
  S.selectedCCs = ccs;
  await send("setCCs", { ccs });
  $("modalCC").classList.add("hidden");
  renderCC();
  renderStatus();
  toast(ccs.length ? "已选 " + ccs.length + " 个地区" : "未选地区，将全地区随机");
}

/* ---------------- 账号弹层 ---------------- */

function openAcc() {
  syncSwitches();
  renderRecoverInfo();
  renderAccList();
  $("importBox").classList.add("hidden");
  $("modalAcc").classList.remove("hidden");
  loadBalance();
}

function renderAccList() {
  const ul = $("accList");
  const par = parallelAccounts();
  const parIds = par.map((a) => a.id);
  const total = S.accounts.length;

  // 顶部提示：明确「够不够 3 个」
  const hint = $("accHint");
  if (hint) {
    const short = PARALLEL_N - par.length;
    hint.textContent = short > 0
      ? "抽卡需要 " + PARALLEL_N + " 个账号，当前只有 " + par.length +
        " 个，还差 " + short + " 个（抽卡时会自动新建）。"
      : "抽卡会同时使用下面标了 1/2/3 的 " + PARALLEL_N + " 个账号，每个账号各抽 1 个候选。";
    hint.className = "hint" + (short > 0 ? " warn" : "");
  }

  if (!total) {
    ul.innerHTML = '<li class="empty">还没有账号 —— 直接点主页圆钮，会自动建 3 个</li>';
    return;
  }
  ul.innerHTML = S.accounts.map((a) => {
    const on = a.id === S.currentAccountId;
    const idx = parIds.indexOf(a.id);
    const tag = idx >= 0 ? String(idx + 1) : "·";
    return `<li class="acc-row${on ? " on" : ""}" data-id="${a.id}">
      <span class="idx${idx >= 0 ? " used" : ""}">${tag}</span>
      <span class="nm">${a.name || a.id}${on ? ' <em class="cur">当前</em>' : ""}</span>
      <span class="del" data-del="${a.id}" title="删除">×</span>
    </li>`;
  }).join("");
  for (const li of ul.querySelectorAll(".acc-row")) {
    li.addEventListener("click", async (e) => {
      if (e.target.dataset.del) return;
      await send("selectAccount", { id: li.dataset.id });
      SLOTS = [];
      await refresh();
      renderAccList();
    });
  }
  for (const el of ul.querySelectorAll("[data-del]")) {
    el.addEventListener("click", async (e) => {
      e.stopPropagation();
      await send("removeAccount", { id: el.dataset.del });
      SLOTS = [];
      await refresh();
      renderAccList();
      toast("已删除账号");
    });
  }
}

async function onCreateAcc() {
  const btn = $("btnCreateAcc");
  btn.disabled = true;
  btn.textContent = "建号中…";
  const r = await send("createAccount");
  btn.disabled = false;
  btn.textContent = "新建账号";
  if (r.ok) {
    SLOTS = [];
    await refresh();
    renderAccList();
    S.locations = [];
    await ensureLocations();
    toast("新账号 " + r.account.name + "（共 " + S.accounts.length + " 个）");
  } else {
    toast(r.error || "建号失败", true);
  }
}

async function onImportKey() {
  const key = $("importKey").value.trim();
  if (!key) { toast("先粘贴 Key", true); return; }
  const btn = $("btnDoImport");
  btn.disabled = true;
  const r = await send("importKey", { key });
  btn.disabled = false;
  if (r.ok) {
    SLOTS = [];
    await refresh();
    renderAccList();
    $("importBox").classList.add("hidden");
    $("importKey").value = "";
    S.locations = [];
    await ensureLocations();
    toast("已导入 " + r.account.name);
  } else {
    toast(r.error || "导入失败", true);
  }
}

/* ---------------- 后台进度 ---------------- */

try {
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "progress") return;
    // 探测（连接测试 / 测速）的排队与开始信号：只动测速按钮文案，
    // 绝不能写进 PHASE —— 抽卡中会把「第 2 轮」这种进度盖掉。
    if (msg.probe) {
      if (SPEED_ON) {
        const lb = $("speedLabel");
        if (lb) lb.textContent = msg.probe === "queued" ? "排队中" : "测速中";
      }
      return;
    }
    // 测速中的实时数据：只更新指标卡，不掺进抽卡进度渲染
    if (msg.speedLive) { paintSpeedLive(msg); return; }
    // 出口 IP 实时监控心跳：更新监控条和实时延迟（不干扰手动测速与抽卡）
    if (Object.prototype.hasOwnProperty.call(msg, "exitWatch")) {
      S.exitWatch = msg.exitWatch;
      renderWatchBar();
      if (!SPEED_ON && !BUSY && msg.exitWatch && msg.exitWatch.ok && msg.exitWatch.rtt &&
          S.enabled && S.current && !S.leakLocked) {
        setMetric($("mLat"), msg.exitWatch.rtt + "ms",
          msg.exitWatch.rtt < 1000 ? "good" : msg.exitWatch.rtt < 2000 ? "" : "bad");
      }
      return;
    }
    // 城市 / ISP 晚一步查到了：后台已回填，刷新一下就能看到
    if (msg.geoBackfill) { refresh(); return; }
    if (msg.slots) SLOTS = msg.slots;
    if (msg.round) ROUND = msg.round;
    if (msg.maxRound) MAXROUND = msg.maxRound;
    // 后端正在新建账号：把「缺号」那几格翻成「建号中」
    if (msg.acct) { ACCT = msg.acct; renderAccount(); }
    if (msg.acct && msg.acct.creating) {
      for (const s of SLOTS) {
        if (s.state === "missing") s.state = "creating";
      }
    }
    if (msg.text) PHASE = msg.text;
    // 后台要求强制刷新（如刚进入断网锁定），面板开着也能立刻看到
    if (msg.forceRefresh) refresh();
    if (BUSY) {
      renderSlots();
      paintSub();
    }
  });
} catch (e) { /* ignore */ }

/* ---------------- 事件 ---------------- */

$("btnOrb").addEventListener("click", onOrb);
$("btnDrawMode").addEventListener("click", async () => {
  const next = !(S.pinMode === true);
  S.pinMode = next;
  await send("setOpts", { opts: { pinMode: next } });
  renderDrawMode();
  syncTune();
  toast(next ? "抽卡模式：优选（find-providers2）" : "抽卡模式：平抽");
});
$("btnAgain").addEventListener("click", () => {
  // 抽卡中再点「换一个」不做任何事。
  // 这里原来被我改成「等同取消」，结果用户点两下就把刚测好的节点丢掉，
  // 面板显示「已采用 → 已取消」。取消只留圆钮一个入口（它自己写着「点此取消」）。
  if (BUSY) return;
  onRandom();
});
$("btnSpeed").addEventListener("click", onSpeed);
$("watchBar").addEventListener("click", async () => {
  const gap = S.exitWatchMs !== undefined ? Number(S.exitWatchMs) : 3000;
  if (!gap || gap <= 0) { openAcc(); return; }
  $("watchText").textContent = "正在复核出口 IP…";
  await send("exitWatchNow");
});
$("btnRelease").addEventListener("click", releaseGuard);
$("btnAccount").addEventListener("click", openAcc);
$("btnPickCC").addEventListener("click", openCC);

$("ccSearch").addEventListener("input", (e) => renderCCGrid(e.target.value));
$("btnCcSave").addEventListener("click", saveCC);
$("btnCcAll").addEventListener("click", () => {
  CC_DRAFT = new Set((S.locations || []).filter((l) => l.providers > 0).map((l) => l.cc));
  renderCCGrid($("ccSearch").value);
});
$("btnCcNone").addEventListener("click", () => {
  CC_DRAFT = new Set();
  renderCCGrid($("ccSearch").value);
});

$("btnCreateAcc").addEventListener("click", onCreateAcc);
$("btnImportKey").addEventListener("click", () => {
  $("importBox").classList.toggle("hidden");
  if (!$("importBox").classList.contains("hidden")) $("importKey").focus();
});
$("btnDoImport").addEventListener("click", onImportKey);

$("optAutoRecover").addEventListener("change", async (e) => {
  S.autoRecover = e.target.checked;
  await send("setOpts", { opts: { autoRecover: e.target.checked } });
  toast(e.target.checked ? "已开启：代理断了自动换节点" : "已关闭自动恢复");
});
$("optAutoCreate").addEventListener("change", async (e) => {
  S.autoCreateAccount = e.target.checked;
  await send("setOpts", { opts: { autoCreateAccount: e.target.checked } });
  toast(e.target.checked ? "已开启：换不出来时自动建号" : "已关闭自动建号");
});
$("optAutoRetry").addEventListener("change", async (e) => {
  S.autoRetry = e.target.checked;
  await send("setOpts", { opts: { autoRetry: e.target.checked } });
  toast(e.target.checked ? "已开启：抽不到自动继续抽（最多 5 分钟）" : "已关闭自动重试（最多 3 轮）");
});
$("optAutoConnect").addEventListener("change", async (e) => {
  S.autoConnect = e.target.checked;
  await send("setOpts", { opts: { autoConnect: e.target.checked } });
  toast(e.target.checked ? "已开启：重启浏览器自动接回上次节点" : "已关闭：重启后不自动连接");
});
/* 断网保护：设置里和首页各有一个开关，共用同一入口，两处同步 */
async function setLeakGuard(on) {
  S.leakGuard = on;
  await send("setOpts", { opts: { leakGuard: on } });
  syncSwitches();
  toast(on ? "断网保护已开：代理意外断开或出口漂移即断网" : "断网保护已关：断开后走直连");
}
$("optLeakGuard").addEventListener("change", (e) => setLeakGuard(e.target.checked));
$("optLeakQuick").addEventListener("change", (e) => setLeakGuard(e.target.checked));

/* 家宽模式：设置里和首页各有一个开关，共用这一个入口，改完两处一起同步 */
async function setHomeMode(on) {
  S.homeMode = on;
  await send("setOpts", { opts: { homeMode: on } });
  syncSwitches();
  renderStatus();
  toast(on ? "家宽模式已开：只抽住宅宽带" : "已关闭家宽模式");
}
$("optHomeMode").addEventListener("change", (e) => setHomeMode(e.target.checked));
$("optHomeQuick").addEventListener("change", (e) => setHomeMode(e.target.checked));

/* 测速阈值 */
bindTune("numWarmup", "warmupMs", 1000, "首连超时");
bindTune("numDl", "dlMs", 1000, "下载超时");
bindTune("numSpeed", "minSpeed", 1, "速度下限");
bindTune("numLatency", "maxLatency", 1, "延迟上限");

/* 出口 IP 实时监控开关（开=请求即时核验+空闲保底；关=0） */
$("optExitWatch").addEventListener("change", async (e) => {
  const on = e.target.checked;
  const stored = on ? 3000 : 0;
  S.exitWatchMs = stored;
  await send("setOpts", { opts: { exitWatchMs: stored } });
  renderWatchBar();
  toast(on ? "已开启出口 IP 实时监控" : "已关闭出口 IP 实时监控");
});

/* 点击出口 IP 一键复制 */
$("stIp").addEventListener("click", async () => {
  const ip = (S.enabled && S.current && S.current.ip) || "";
  if (!ip || $("stIp").textContent !== ip) return;
  try {
    await navigator.clipboard.writeText(ip);
    toast("已复制出口 IP：" + ip);
  } catch (e) {
    toast("复制失败", true);
  }
});

$("btnTuneReset").addEventListener("click", async () => {
  const defs = activeTuneDefaults();
  const patchOpts = {};
  for (const k of Object.keys(defs)) {
    const sk = tuneStorageKey(k);
    S[sk] = defs[k];
    patchOpts[sk] = defs[k];
  }
  await send("setOpts", { opts: patchOpts });
  syncTune();
  toast("已恢复" + (S.pinMode === true ? "优选模式" : "平抽模式") + "默认阈值");
});

for (const el of document.querySelectorAll("[data-close]")) {
  el.addEventListener("click", () => $(el.dataset.close).classList.add("hidden"));
}
for (const id of ["modalCC", "modalAcc"]) {
  $(id).addEventListener("click", (e) => {
    if (e.target.id === id) $(id).classList.add("hidden");
  });
}

$("askYes").addEventListener("click", () => closeAsk(true));
$("askNo").addEventListener("click", () => closeAsk(false));
$("modalAsk").addEventListener("click", (e) => {
  if (e.target.id === "modalAsk") closeAsk(false);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    $("modalCC").classList.add("hidden");
    $("modalAcc").classList.add("hidden");
    if (!$("modalAsk").classList.contains("hidden")) closeAsk(false);
  }
});

/* ---------------- 启动 ---------------- */

// 监听后台关键状态落盘变化：bootResume / checkHealth / lockNetwork 完成时面板自动实时同步
try {
  const WATCH_KEYS = new Set([
    "enabled", "current", "recovering", "resumeFailed", "recoverFailed",
    "leakLocked", "leakReason", "lastError", "restartCleared"
  ]);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || BUSY) return;
    if (Object.keys(changes).some((k) => WATCH_KEYS.has(k))) {
      refresh();
    }
  });
} catch (e) { /* ignore */ }

(async () => {
  warmFlagCache();
  await refresh();
  await ensureLocations();
  renderAll();
  // 打开面板时若显示已连接但最近 5 秒内没有实测结果（例如刚重启浏览器或刚重载插件），
  // 立即触发一次实时出口核验，让用户立刻看到真实连通状态。
  if (S.enabled && S.current && !S.leakLocked && !S.recovering && !S.resumeFailed && !S.recoverFailed) {
    const fresh = S.exitWatch && S.exitWatch.at && (Date.now() - S.exitWatch.at < 5000);
    if (!fresh && (S.exitWatchMs === undefined || Number(S.exitWatchMs) > 0)) {
      send("exitWatchNow").catch(() => {});
    }
  }
  const c = await send("selfCheck");
  if (c.ok && c.check && !c.check.ok) {
    // 接回失败 / 恢复失败时，selfCheck 报的只是症状不是原因，
    // 别用它把后台给的真实原因盖掉。
    if (!S.resumeFailed && !S.recoverFailed && !S.leakLocked) {
      $("stSub").textContent = c.check.error;
      if (!c.check.busy) toast("代理没生效，正在检查…");
      send("checkHealth", { probeOnly: true }).then(() => refresh());
    }
  }
})();
