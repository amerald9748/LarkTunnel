"use strict";
// LarkTunnel query UI — vanilla JS, no deps.

const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else if (k === "html") n.innerHTML = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) n.setAttribute(k, v);
  }
  for (const kid of kids) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(kid));
  return n;
};

const state = { tables: [], views: [], fieldKey: "awb", mode: "contains", tz: "",
  parse: null };

// ---- console reporting ------------------------------------------------------
// 任务状态/结果/报错统一实时打进浏览器 console（F12 打开跟踪）。
const clog = (tag, ...a) => console.log(`[${tag}]`, ...a);
const cerr = (tag, ...a) => console.error(`[${tag}]`, ...a);

// 预演/写入结果明细表（console.table 一行一条记录）。
function ctable(tag, items) {
  if (!items || !items.length) return;
  console.table(items.map((it) => {
    const t = it.trip || {};
    const p = it.pallet || {};
    return {
      柜号: it.awb || "-", ISA: it.isa || "-", 动作: it.action,
      预约记录: it.record_id || "",
      出库计划: (t.do || "-") + (t.table ? `→${t.table}` : ""),
      出库计划记录: t.record_id || "",
      实际板数: (p.status || "-") + (p.value !== undefined ? `→${p.value}` : ""),
      说明: it.reason || t.note || p.note || "",
      报错: it.error || t.error || p.error || "",
    };
  }));
}

// Columns preferred (in order) for the summary table when present.
const PREFERRED = ["柜号/AWB", "目的地路线", "仓库供应商", "客户", "客户批次号",
  "箱数", "重量", "体积", "预计板数", "实际板数", "总板数", "派送状态",
  "预约时间", "出库时间", "送达时间", "ISA", "派送计划", "POD附件"];

function statusChipClass(v) {
  const s = String(v);
  if (/完成|成功|已送达|送达/.test(s)) return "ok";
  if (/异常|失败|拒/.test(s)) return "bad";
  if (/待|未|hold|Hold|进行|排队/.test(s)) return "warn";
  return "neu";
}

// ---- theme (自动 / 浅色 / 深色) --------------------------------------------
// The <head> script already stamped data-theme for the first paint; this only
// handles cycling + persistence + reacting to OS changes while in 自动.
const THEME_KEY = "larkTheme";
const THEME_MODES = [["auto", "🌗 自动"], ["light", "☀️ 浅色"], ["dark", "🌙 深色"]];

function applyTheme(mode) {
  const dark = mode === "dark" || (mode === "auto"
    && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const label = (THEME_MODES.find((t) => t[0] === mode) || THEME_MODES[0])[1];
  const btn = $("#themeBtn");
  if (btn) btn.textContent = label;
}

function initTheme() {
  let mode = "auto";
  try { mode = localStorage.getItem(THEME_KEY) || "auto"; } catch (e) { /* private mode */ }
  applyTheme(mode);
  $("#themeBtn").addEventListener("click", () => {
    const i = THEME_MODES.findIndex((t) => t[0] === mode);
    mode = THEME_MODES[(i + 1) % THEME_MODES.length][0];
    try { localStorage.setItem(THEME_KEY, mode); } catch (e) { /* ignore */ }
    applyTheme(mode);
    clog("主题", mode);
  });
  window.matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => { if (mode === "auto") applyTheme("auto"); });
}

// ---- tabs -------------------------------------------------------------------
function initTabs() {
  $("#tabs").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    [...$("#tabs").children].forEach((x) => x.classList.toggle("on", x === b));
    for (const pane of document.querySelectorAll(".tabpane"))
      pane.hidden = pane.id !== "tab-" + b.dataset.tab;
    refreshLockOverlay();
  });
}
function switchTab(name) {
  const b = [...$("#tabs").children].find((x) => x.dataset.tab === name);
  if (b) b.click();
}

// ---- bootstrap ------------------------------------------------------------
async function boot() {
  initTheme();
  initTabs();
  initSettings();
  await loadSettings();     // credentials / 授权 state gate everything else
  initDashboard();
  loadDashboard(false);     // home page: cached snapshot (server scans at start + hourly)
  bootSync();
  try {
    const r = await fetch("/api/tables").then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "加载表失败");
    state.tables = r.tables;
    state.tz = r.tz;
    $("#tzNote").textContent = "时间显示时区 " + r.tz;
    const badge = $("#envBadge");
    badge.hidden = false;
    badge.textContent = r.env === "dev" ? "DEV 测试环境" : "PROD 生产";
    badge.className = "envbadge " + (r.env === "dev" ? "dev" : "prod");
    const sel = $("#tableSel");
    sel.innerHTML = "";
    for (const t of r.tables) sel.append(el("option", { value: t.id }, `${t.label}`));
    // default to 3.1 if present
    const def = r.tables.find((t) => t.label === "3.1") || r.tables[0];
    if (def) sel.value = def.id;
    await loadViews();
  } catch (e) {
    showError(e.message);
  }
  wireEvents();
  updateModeTip();
}

async function loadViews() {
  const table = $("#tableSel").value;
  const vf = $("#viewFilter");
  vf.value = "";
  $("#viewCount").textContent = "…";
  try {
    const r = await fetch("/api/views?table=" + encodeURIComponent(table)).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "加载视图失败");
    state.views = r.views;
    $("#viewCount").textContent = `(${r.views.length})`;
    $("#viewFilter").placeholder = `输入关键字过滤 ${r.views.length} 个视图…`;
    renderViewOptions("");
  } catch (e) {
    $("#viewCount").textContent = "";
    showError(e.message);
  }
}

function renderViewOptions(filter) {
  const sel = $("#viewSel");
  const f = filter.trim().toLowerCase();
  const matches = state.views.filter((v) => !f || v.view_name.toLowerCase().includes(f));
  sel.innerHTML = "";
  sel.append(el("option", { value: "" }, "全表（不限视图）"));
  for (const v of matches) sel.append(el("option", { value: v.view_id }, v.view_name));
}

// ---- events ---------------------------------------------------------------
function wireEvents() {
  $("#tableSel").addEventListener("change", loadViews);
  $("#viewFilter").addEventListener("input", (e) => renderViewOptions(e.target.value));
  $("#fieldSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    state.fieldKey = b.dataset.k;
    [...$("#fieldSeg").children].forEach((x) => x.classList.toggle("on", x === b));
    // sensible default operator per field
    setMode(state.fieldKey === "awb" ? "contains" : "is");
    $("#valLabel").textContent = state.fieldKey === "awb" ? "柜号" : "ISA";
    $("#valInput").placeholder = state.fieldKey === "awb" ? "例如 CAJU5283296" : "例如 146246024984";
    updateModeTip();
  });
  $("#modeSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    setMode(b.dataset.m); updateModeTip();
  });
  $("#goBtn").addEventListener("click", runQuery);
  $("#valInput").addEventListener("keydown", (e) => { if (e.key === "Enter") runQuery(); });
  wireUpload();
}

// ---- upload + parse -------------------------------------------------------
function wireUpload() {
  const drop = $("#drop"), input = $("#fileInput");
  $("#pickBtn").addEventListener("click", (e) => { e.preventDefault(); input.click(); });
  input.addEventListener("change", () => { if (input.files[0]) parseFile(input.files[0]); });
  ["dragenter", "dragover"].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => {
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) parseFile(f);
  });
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(",")[1] || "");
    fr.onerror = () => reject(new Error("读取文件失败"));
    fr.readAsDataURL(file);
  });
}

// POST JSON with real upload-progress events (fetch cannot report them).
function postWithProgress(url, bodyObj, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.responseType = "json";
    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded, e.total);
    });
    xhr.onload = () => {
      if (xhr.status !== 200) return reject(new Error(`HTTP ${xhr.status}`));
      if (!xhr.response) return reject(new Error("服务器返回了无法解析的内容"));
      resolve(xhr.response);
    };
    xhr.onerror = () => reject(new Error("网络错误，传输中断"));
    xhr.send(JSON.stringify(bodyObj));
  });
}

async function parseFile(file) {
  const out = $("#parseOut");
  out.hidden = false;
  out.innerHTML = "";
  const ptext = el("span", {}, `读取文件 ${file.name} …`);
  const fill = el("div", { class: "pbar-fill" });
  out.append(
    el("div", { class: "filemeta" }, el("span", { class: "spinner" }), " ", ptext),
    el("div", { class: "pbar" }, fill));
  const MB = (n) => (n / 1048576).toFixed(2) + " MB";
  clog("解析", "开始", file.name, `${(file.size / 1024).toFixed(1)} KB`);
  let lastQ = 0; // last logged quarter (25% steps) — keep console terse
  try {
    const content_b64 = await fileToBase64(file);
    const r = await postWithProgress("/api/parse",
      { filename: file.name, content_b64, table: $("#tableSel").value },
      (loaded, total) => {
        const pct = Math.floor((loaded / total) * 100);
        fill.style.width = pct + "%";
        if (loaded >= total) {
          ptext.textContent = "传输完成 100%，服务器解析中…";
          fill.classList.add("indet");
        } else {
          ptext.textContent = `传输中 ${pct}%（${MB(loaded)} / ${MB(total)}）`;
        }
        const q = Math.floor(pct / 25);
        if (q > lastQ) {
          lastQ = q;
          clog("解析", `传输进度 ${Math.min(q * 25, 100)}%（${MB(loaded)} / ${MB(total)}）`);
        }
      });
    if (!r.ok) throw new Error(r.error || "解析失败");
    clog("解析", "完成", r.filename,
      `明细 ${(r.details || []).length} 条`, "识别字段:", r.fields);
    renderParsed(r);
  } catch (e) {
    cerr("解析", "失败:", e.message);
    out.innerHTML = "";
    out.append(el("div", { class: "filemeta" }, "⚠ " + e.message));
  }
}

const FIELD_ORDER = ["awb", "batch", "warehouse", "route", "appointment", "isa"];

function renderParsed(r) {
  const out = $("#parseOut");
  state.parse = r;                 // kept for the hand-off buttons
  out.innerHTML = "";
  const sheetTxt = (r.sheets || []).map((s) => `${s.name}(${s.rows}行)`).join("、");
  out.append(el("div", { class: "filemeta" },
    `${r.filename} · ${(r.size / 1024).toFixed(1)} KB · 工作表：${sheetTxt || "—"}` +
    (r.headers && r.headers.length ? ` · 表头行：第 ${r.headers[0].header_row} 行` : " · 未找到表头，已用正则扫描")));

  const grid = el("div", { class: "fields" });
  for (const key of FIELD_ORDER) {
    const f = r.fields[key] || { value: null, all: [], count: 0, source: null };
    if (key === "warehouse") { grid.append(warehouseCard(f, r.warehouse_options)); continue; }
    const card = el("div", { class: "fcard" },
      el("div", { class: "lbl" }, (r.labels && r.labels[key]) || key));
    if (f.value === null || f.value === undefined) {
      card.append(el("div", { class: "val null" }, "Null"));
    } else {
      card.append(el("div", { class: "val" }, String(f.value)));
      if (f.source) card.append(el("div", { class: "src" }, f.source));
      if (f.count > 1) {
        const more = el("div", { class: "more" }, `▸ 共识别到 ${f.count} 个不同值，点击展开`);
        const all = el("div", { class: "allvals", hidden: "" }, f.all.join("、"));
        more.addEventListener("click", () => {
          const isHidden = all.hasAttribute("hidden");
          if (isHidden) { all.removeAttribute("hidden"); more.textContent = `▾ 共 ${f.count} 个不同值`; }
          else { all.setAttribute("hidden", ""); more.textContent = `▸ 共识别到 ${f.count} 个不同值，点击展开`; }
        });
        card.append(more, all);
      }
    }
    grid.append(card);
  }
  out.append(grid);

  // one-click: feed a parsed value straight into the query above
  const awb = r.fields.awb && r.fields.awb.value;
  const isa = r.fields.isa && r.fields.isa.value;
  const row = el("div", { class: "userow" });
  const bAwb = el("button", {}, awb ? `用柜号 ${awb} 查询` : "用柜号查询（未识别）");
  bAwb.disabled = !awb;
  bAwb.addEventListener("click", () => useParsed("awb", awb));
  const bIsa = el("button", {}, isa ? `用 ISA ${isa} 查询` : "用 ISA 查询（未识别）");
  bIsa.disabled = !isa;
  bIsa.addEventListener("click", () => useParsed("isa", isa));
  row.append(bAwb, bIsa);
  out.append(row);

  renderDetails(out, r.details || []);
}

// Per-container table: each 柜号 with its own 预约号/预约时间, including
// grouped rows where one appointment covers several containers.
function renderDetails(out, details) {
  if (!details.length) return;
  const groups = new Set(details.filter((d) => d.grouped).map((d) => d.isa || "-"));
  out.append(el("div", { class: "dethead" },
    `📦 柜号明细 · ${details.length} 条` +
    (groups.size ? `（其中 ${groups.size} 个预约号为多柜分组）` : "")));

  // ---- hand-off to ①/② (this tab performs NO writes of its own) ----
  // The old 预演/上传到 5.6 buttons lived here and were a THIRD writer of
  // 5.6 + 出库计划, overlapping ①/②. Removed on purpose: parsing feeds the
  // dedicated tabs, which own their tables.
  const controls = el("div", { class: "up56" });
  const toCreate = el("button", { class: "primary" }, "→ 送到「① 新建预约」");
  toCreate.addEventListener("click", () => {
    const lines = details.filter((d) => d.isa && d.route && d.appointment)
      .map((d) => `${d.route}\t${d.isa}\t${d.appointment}`);
    if (!lines.length) { alert("没有可用行：需要同时有 目的地路线 + ISA + 预约时间"); return; }
    clog("解析", `送出 ${lines.length} 行到 ①新建预约`);
    sendToTab("create", lines);
  });
  const toSync = el("button", { class: "primary" }, "→ 送到「② 计划同步」");
  toSync.addEventListener("click", () => {
    const lines = details.filter((d) => d.awb && d.route).map((d) => {
      const pal = d.pallets != null ? d.pallets : "";
      const tail = d.isa && d.appointment ? `\t${d.isa}\t${d.appointment}` : "";
      return `${d.awb}\t${d.route}\t${pal}\t\t${tail}`.replace(/\t+$/, "");
    });
    if (!lines.length) { alert("没有可用行：需要 柜号 + 目的地路线"); return; }
    clog("解析", `送出 ${lines.length} 行到 ②计划同步（请补齐板数/箱数）`);
    sendToTab("sync", lines);
  });
  controls.append(toCreate, toSync, el("span", { class: "up56note" },
    "本页不写入任何表；② 需要的「实际板数 / 箱数」请在那边补齐后再预检"));
  out.append(controls);

  const cols = ["柜号", "目的地路线", "预约号 / ISA", "预约时间", "板数", "操作"];
  const thead = el("thead", {}, el("tr", {}, ...cols.map((c) => el("th", {}, c))));
  const tbody = el("tbody");
  for (const d of details) {
    const qBtn = el("button", { class: "mini" }, "查询");
    qBtn.addEventListener("click", () => useParsed("awb", d.awb));
    const tr = el("tr", {},
      el("td", {}, el("b", {}, d.awb)),
      el("td", {}, d.route || nullSpan()),
      el("td", {}, d.isa ? el("span", {},
        String(d.isa), d.grouped ? el("span", { class: "gtag" }, "分组") : null) : nullSpan()),
      el("td", {}, d.appointment || nullSpan()),
      el("td", {}, palletText(d)),
      el("td", {}, el("div", { class: "ops" }, qBtn)));
    tbody.append(tr);
  }
  out.append(el("div", { class: "dethint" },
    "本页只解析；写入请用上方按钮送到「① 新建预约」/「② 计划同步」执行"));
  out.append(el("div", { class: "tablewrap dettable" }, el("table", {}, thead, tbody)));
}

// NOTE: the 5.6 upload/dry-run/commit code that used to live here was removed
// 2026-08-04. It was a THIRD writer of 5.6 + 出库计划, overlapping ①新建预约
// and ②计划同步. 文件解析 now only parses and hands rows to those tabs.
// (Server side: upload_56.py [removed 2026-10-02] and /api/upload · /api/dryrun_56 · /api/commit_56
//  were retired at the same time.)

function nullSpan() { return el("span", { class: "nullcell" }, "Null"); }
function palletText(d) {
  if (d.pallets_raw && /[^\d.\s]/.test(d.pallets_raw)) return d.pallets_raw.trim(); // 13P-9 / 4箱
  if (d.pallets != null) return d.pallets + "P";
  if (d.pallets_raw) return d.pallets_raw.trim();
  return "—";
}

// 仓库供应商 card with a dropdown.
//   * parsed value is Null  -> dropdown ENABLED (manual pick) + console.log("Null")
//   * parsed value present   -> dropdown shows it and is DISABLED (locked from file)
function warehouseCard(f, options) {
  const isNull = f.value === null || f.value === undefined || f.value === "";
  const card = el("div", { class: "fcard" }, el("div", { class: "lbl" }, "仓库供应商"));

  const sel = el("select", { class: "whsel" });
  sel.append(el("option", { value: "" }, "（请选择仓库供应商）"));
  const opts = Array.isArray(options) ? options.slice() : [];
  if (!isNull && !opts.includes(f.value)) opts.unshift(f.value); // ensure it's selectable to show
  for (const o of opts) sel.append(el("option", { value: o }, o));

  if (isNull) {
    sel.disabled = false;          // 是 null -> 可选择
    sel.value = "";
    console.log("Null");           // 要求：仓库供应商为 null 时 console 返回 Null
    sel.addEventListener("change", () => {
      console.log("仓库供应商 已选择:", sel.value || "(未选)");
    });
    card.append(sel);
    card.append(el("div", { class: "src nullnote" }, "未从文件识别（Null）· 可手动选择"));
  } else {
    sel.value = f.value;
    sel.disabled = true;           // 不是 null -> 不可选择（来自文件，已锁定）
    card.append(sel);
    card.append(el("div", { class: "src" }, (f.source ? f.source + " · " : "") + "来自文件，已锁定"));
  }
  return card;
}

function useParsed(kind, value) {
  switchTab("query");   // 上传页的「查询」按钮跳到查询页执行
  [...$("#fieldSeg").children].find((b) => b.dataset.k === kind).click();
  $("#valInput").value = value;
  runQuery();
  $("#valInput").scrollIntoView({ behavior: "smooth", block: "center" });
}

function setMode(m) {
  state.mode = m;
  [...$("#modeSeg").children].forEach((x) => x.classList.toggle("on", x.dataset.m === m));
}

function updateModeTip() {
  const isAwb = state.fieldKey === "awb";
  let t = "";
  if (isAwb && state.mode === "contains")
    t = "提示：柜号在表里常带后缀（如 CAJU5283296A / …B），用「包含」可一并查到；要精确到某个柜号再切「精确」。";
  else if (isAwb) t = "精确匹配：仅返回柜号完全相等的行（不含带后缀的拆柜）。";
  else if (state.mode === "is") t = "按 ISA 精确匹配 3.1 中的记录。";
  else t = "按 ISA 模糊包含匹配。";
  $("#modeTip").textContent = t;
}

// ---- query + render -------------------------------------------------------
async function runQuery() {
  const value = $("#valInput").value.trim();
  if (!value) { $("#valInput").focus(); return; }
  const body = {
    table: $("#tableSel").value,
    view_id: $("#viewSel").value || null,
    field_key: state.fieldKey,
    value,
    mode: state.mode,
  };
  const btn = $("#goBtn");
  btn.disabled = true; btn.textContent = "查询中…";
  setStatus([el("span", {}, el("span", { class: "spinner" }), " 正在从飞书拉取…")], false);
  $("#results").innerHTML = "";
  clog("查询", "开始", `${state.fieldKey}=${value}`, `模式=${state.mode}`);
  try {
    const r = await fetch("/api/query", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "查询失败");
    clog("查询", "完成", `命中 ${r.count} 行（全表 ${r.total_found}）`,
      r.matched && r.matched.length ? `匹配值: ${r.matched.join(", ")}` : "");
    renderResults(r);
  } catch (e) {
    showError(e.message);
  } finally {
    btn.disabled = false; btn.textContent = "查询";
  }
}

function setStatus(nodes, isErr) {
  const s = $("#status");
  s.hidden = false; s.className = "status" + (isErr ? " err" : "");
  s.innerHTML = ""; nodes.forEach((n) => s.append(n));
}
function showError(msg) { cerr("错误", msg); setStatus([el("span", {}, "⚠ " + msg)], true); }

function renderResults(r) {
  const viewName = viewLabel(r.query.view_id);
  const bits = [
    el("span", { class: "pill" }, "命中 ", el("b", {}, String(r.count)), " 行"),
    el("span", { class: "pill" }, el("span", { class: "k" }, "字段 "), `${r.query.field} · ${r.query.operator === "contains" ? "包含" : "精确"} · “${r.query.value}”`),
    el("span", { class: "pill" }, el("span", { class: "k" }, "视图 "), viewName),
  ];
  if (r.view_filter) {
    bits.push(el("span", { class: "pill" }, el("span", { class: "k" }, "视图过滤 "),
      `全表 ${r.total_found} → 视图内 ${r.count}（排除 ${r.view_filter.excluded}）`));
    if (r.view_filter.unsupported && r.view_filter.unsupported.length) {
      bits.push(el("span", { class: "pill warnpill" },
        "⚠ 无法本地判定的条件：" + r.view_filter.unsupported.join("、") + "（结果可能偏宽）"));
    }
  }
  if (r.matched && r.matched.length)
    bits.push(el("span", { class: "pill" }, el("span", { class: "k" }, "匹配值 "), r.matched.join(" , ")));
  setStatus(bits, false);

  const results = $("#results");
  results.innerHTML = "";
  if (!r.count) {
    const why = r.view_filter && r.total_found
      ? `全表命中 ${r.total_found} 行，但都不在视图「${viewName}」的过滤条件内。换成「全表」或其它视图再试。`
      : "没有命中记录。可尝试：切换「包含」匹配，或确认柜号/ISA 是否正确。";
    results.append(el("div", { class: "empty" }, why));
    return;
  }

  // build name->display map per row
  const rows = r.rows.map((row) => {
    const map = {};
    for (const f of row.fields) map[f.name] = f.display;
    return { record_id: row.record_id, fields: row.fields, map };
  });

  // choose columns
  let cols = PREFERRED.filter((c) => rows.some((row) => row.map[c] !== undefined));
  if (cols.length < 3) {
    const freq = {};
    rows.forEach((row) => row.fields.forEach((f) => (freq[f.name] = (freq[f.name] || 0) + 1)));
    cols = Object.keys(freq).sort((a, b) => freq[b] - freq[a]).slice(0, 8);
  }

  const thead = el("thead", {}, el("tr", {}, ...cols.map((c) => el("th", {}, c))));
  const tbody = el("tbody");
  rows.forEach((row, i) => {
    const tr = el("tr", { class: "row" });
    cols.forEach((c) => {
      const val = row.map[c];
      let cell;
      if (c === "派送状态" && val) cell = el("td", {}, el("span", { class: "chip " + statusChipClass(val) }, val));
      else if (c === "POD附件") cell = el("td", {}, val ? el("span", { class: "pod" }, "📎 有") : el("span", { class: "nopod" }, "—"));
      else cell = el("td", {}, val !== undefined ? clip(val) : "—");
      tr.append(cell);
    });
    const detail = el("tr", { class: "detail", hidden: "" },
      el("td", { colspan: String(cols.length) },
        el("div", { class: "detail-inner" },
          el("div", { class: "rid" }, "record_id: " + row.record_id + " · 全部非空字段 " + row.fields.length),
          el("div", { class: "dl" }, ...row.fields.map((f) =>
            el("div", { class: "item" }, el("span", { class: "n" }, f.name), el("span", { class: "v" }, f.display)))))));
    tr.addEventListener("click", () => {
      const open = detail.hasAttribute("hidden") ? false : true;
      if (open) { detail.setAttribute("hidden", ""); tr.classList.remove("open"); }
      else { detail.removeAttribute("hidden"); tr.classList.add("open"); }
    });
    tbody.append(tr, detail);
  });

  results.append(el("div", { class: "tablewrap" }, el("table", {}, thead, tbody)));
}

function viewLabel(id) {
  if (!id) return "全表";
  const v = state.views.find((x) => x.view_id === id);
  return v ? v.view_name : id;
}
function clip(s) { s = String(s); return s.length > 60 ? s.slice(0, 58) + "…" : s; }

/* ═══════════════════════════════════════════════════════════════════════════
   ⚡ 预约同步 (appointment sync) — batch paste -> READ-ONLY plan -> explicit
   execute. Client-side validation mirrors webapp/appointment_sync.parse_line
   for INSTANT feedback; the server re-validates authoritatively.
   ═══════════════════════════════════════════════════════════════════════════ */
const sync = { meta: null, warehouse: null, plan: null, busy: false, planJobId: null };

// Destination: SHAPE check only — the real list is the LIVE 5.6 目的地
// options delivered by /api/sync/meta (sync.meta.dest_options). Never
// hardcode destinations here: XCAB etc. are managed in Lark, not in code.
const RE_DEST = /^[A-Z][A-Z0-9•\-]{1,7}$/;
const RE_ISA = /^\d{8,15}$/;
const RE_TIME = /^(\d{1,4})[/-](\d{1,2})[/-](\d{1,4})\s+\d{1,2}:\d{2}$/;

// Membership test against the live options; degrades to the shape check
// while meta is still loading (server re-validates at 预检 regardless).
function destKnown(d) {
  const opts = sync.meta && sync.meta.dest_options;
  return opts && opts.length ? opts.includes(d) : true;
}

// Mirror of parse_line(): returns {ok, msg} per line — same rejection rules.
function checkLine(raw) {
  const line = raw.replace(/ |　/g, " ").trim();
  if (!line) return null;                       // blank lines are skipped
  if (raw.includes("\t")) {
    const cells = raw.split("\t").map((c) => c.trim());
    while (cells.length && cells[cells.length - 1] === "") cells.pop();
    if (cells.includes(""))
      return { ok: false, msg: "存在空列 — 最后两列必须是 [实际板数] [箱数]" };
  }
  const t = line.split(/\s+/);
  if (t.length < 4) return { ok: false, msg: `只有 ${t.length} 列，需要 [柜号] [路线] [板数] [箱数]` };
  if (t.length === 5 || t.length === 6 || t.length > 8)
    return { ok: false, msg: "带预约时格式应为 [柜号] [路线] [板数] [箱数] [ISA] [日期] [时间] [时区可选]" };
  if (!RE_DEST.test(t[1].toUpperCase()))
    return { ok: false, msg: `路线「${t[1]}」格式不像仓点代码（如 YEG2 / XCAB）` };
  if (!/^\d+$/.test(t[2]) || !/^\d+$/.test(t[3]))
    return { ok: false, msg: "最后两列必须是 [实际板数] [箱数] 两个数字" };
  if (t[2].length >= 9 || t[3].length >= 9)
    return { ok: false, msg: "疑似 ISA 出现在板数/箱数位置 — 板数或箱数缺失？" };
  if (+t[2] < 1 || +t[2] > 99) return { ok: false, msg: `实际板数 ${t[2]} 超出 1-99` };
  if (t.length >= 7) {
    if (!RE_ISA.test(t[4])) return { ok: false, msg: `ISA「${t[4]}」应为 8-15 位数字` };
    if (!RE_TIME.test(t[5] + " " + t[6]))
      return { ok: false, msg: `预约时间「${t[5]} ${t[6]}」应为 MM/DD/YYYY HH:MM` };
    if (t.length === 8 && !/^[A-Z]{2,4}$/i.test(t[7]))
      return { ok: false, msg: `时区「${t[7]}」无法识别` };
    return { ok: true, msg: `✓ ${t[0]} → ${t[1].toUpperCase()} · ${t[2]}板 ${t[3]}箱 · ISA ${t[4]} @ ${t[5]} ${t[6]}${t[7] ? " " + t[7] : ""}` };
  }
  return { ok: true, msg: `✓ ${t[0]} → ${t[1].toUpperCase()} · ${t[2]}板 ${t[3]}箱（无预约信息 — 仅核对）` };
}

async function bootSync() {
  try {
    const r = await fetch("/api/sync/meta").then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "加载失败");
    sync.meta = r;
    const seg = $("#whSeg");
    seg.innerHTML = "";
    for (const w of r.warehouses) {
      const note = !w.mapped ? "未配置预约流程（仅查询+板数核对）"
        : !w.trip_enabled ? `DEV 环境无 ${w.plan_table} 副本 — 预约/行程停用（仅板数核对）`
        : `预约账号 ${w.account} · ${w.plan_table}`;
      const b = el("button", { "data-w": w.key, title: note },
        w.label + (w.mapped && w.trip_enabled ? "" : " ⚠"));
      seg.append(b);
    }
    seg.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      sync.warehouse = b.dataset.w;
      [...seg.children].forEach((x) => x.classList.toggle("on", x === b));
      const w = r.warehouses.find((x) => x.key === sync.warehouse);
      $("#whTip").textContent = !w.mapped
        ? "⚠ 该仓库未配置预约账号/出库计划表 — 本次仅执行 3.1 查询与实际板数核对"
        : !w.trip_enabled
        ? `⚠ DEV 环境无「${w.plan_table}」副本表 — 预约/行程操作停用，仅板数核对（复制该表后可启用）`
        : `预约账号：${w.account} · 出库计划表：${w.plan_table}`;
      gateSyncPlan();
    });

    // ---- 新建预约 tab: its own warehouse selector (账号 mapping only) ----
    const seg56 = $("#whSeg56");
    seg56.innerHTML = "";
    for (const w of r.warehouses) {
      const b = el("button", { "data-w": w.key, title: w.account
        ? `预约账号 ${w.account}` : "未配置预约账号 — 无法创建" },
        w.label + (w.account ? "" : " ⚠"));
      seg56.append(b);
    }
    seg56.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      create56.warehouse = b.dataset.w;
      [...seg56.children].forEach((x) => x.classList.toggle("on", x === b));
      const w = r.warehouses.find((x) => x.key === create56.warehouse);
      $("#whTip56").textContent = w.account
        ? `将以预约账号「${w.account}」创建缺失的 5.6 预约`
        : "⚠ 该仓库未配置预约账号 — 所有行将被拦截";
      gateCreatePlan();
    });

    // ---- ③核对 tab: warehouse selector ----
    const segV = $("#whSegV");
    segV.innerHTML = "";
    for (const w of r.warehouses) {
      segV.append(el("button", { "data-w": w.key, title: w.plan_table || "无出库计划表" },
        w.label + (w.trip_enabled ? "" : " ⚠")));
    }
    segV.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      verifyState.warehouse = b.dataset.w;
      [...segV.children].forEach((x) => x.classList.toggle("on", x === b));
      const w = r.warehouses.find((x) => x.key === verifyState.warehouse);
      $("#whTipV").textContent = w.trip_enabled
        ? `核对链路：3.1 → ${w.plan_table} → 5.6（应有账号 ${w.account}）`
        : `⚠ ${w.plan_table ? "DEV 环境无该出库计划表副本" : "该仓库无出库计划表"} — 无法核对`;
      gateVerify();
    });

    // ---- 📦 库存导入 tab: warehouse = the literal 3.1 仓库供应商 value ----
    // Every option here is usable (even TOR-1140: import only writes the
    // select value; appointment routing is irrelevant on this tab). The
    // server re-validates against the LIVE 3.1 options at plan time.
    const segImp = $("#whSegImp");
    segImp.innerHTML = "";
    for (const w of r.warehouses) {
      segImp.append(el("button", { "data-w": w.key,
        title: `写入 3.1 仓库供应商 = ${w.key}` }, w.label));
    }
    segImp.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      importState.warehouse = b.dataset.w;
      [...segImp.children].forEach((x) => x.classList.toggle("on", x === b));
      $("#whTipImp").textContent = `每条新记录写入 仓库供应商 = ${importState.warehouse}`;
      gateImportPlan();
    });
  } catch (e) {
    $("#whTip").textContent = "⚠ " + e.message;
  }
  const ta = $("#syncInput");
  ta.addEventListener("input", () => { renderLineChecks(); gateSyncPlan(); });
  // Tab key inserts a real \t (matching Excel-pasted rows) instead of moving focus.
  ta.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    const [s, epos] = [ta.selectionStart, ta.selectionEnd];
    ta.value = ta.value.slice(0, s) + "\t" + ta.value.slice(epos);
    ta.selectionStart = ta.selectionEnd = s + 1;
    renderLineChecks(); gateSyncPlan();
  });
  $("#syncPlanBtn").addEventListener("click", planSync);
  $("#syncExecBtn").addEventListener("click", execSync);
  $("#chkAll").addEventListener("change", (e) => {
    document.querySelectorAll("#syncResults input.rowchk:not(:disabled)")
      .forEach((c) => { c.checked = e.target.checked; });
    updateExecCount();
  });

  // ---- 新建预约 tab wiring ----
  const cta = $("#createInput");
  cta.addEventListener("input", () => { renderCreateLineChecks(); gateCreatePlan(); });
  cta.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    const [s, epos] = [cta.selectionStart, cta.selectionEnd];
    cta.value = cta.value.slice(0, s) + "\t" + cta.value.slice(epos);
    cta.selectionStart = cta.selectionEnd = s + 1;
    renderCreateLineChecks(); gateCreatePlan();
  });
  $("#createPlanBtn").addEventListener("click", planCreate56);
  $("#createExecBtn").addEventListener("click", execCreate56);

  // ---- ③核对 tab wiring ----
  $("#verifyInput").addEventListener("input", gateVerify);
  $("#verifyBtn").addEventListener("click", runVerify);

  // ---- 📦 库存导入 tab wiring ----
  wireImportTab();

  // ---- 🗑️ 删除日志 tab wiring ----
  initAudit();

  reattachJob();   // resume a job that was running when the page reloaded
}

function lineChecks() {
  return $("#syncInput").value.split("\n")
    .map((raw, i) => ({ n: i + 1, raw, res: checkLine(raw) }))
    .filter((x) => x.res !== null);
}

function renderLineChecks() {
  const mount = $("#syncLines");
  mount.innerHTML = "";
  for (const { n, res } of lineChecks()) {
    mount.append(el("div", { class: "linechk " + (res.ok ? "ok" : "bad") },
      el("span", { class: "ln" }, "第" + n + "行"), res.msg));
  }
}

// 查询按钮门槛：已选仓库 + 至少一行 + 所有行通过校验（按规范：格式修好前不处理）。
function gateSyncPlan() {
  const checks = lineChecks();
  const bad = checks.filter((c) => !c.res.ok).length;
  const ok = !!sync.warehouse && checks.length > 0 && bad === 0 && !sync.busy;
  $("#syncPlanBtn").disabled = !ok;
  $("#syncGoTip").textContent = !sync.warehouse ? "请先选择仓库供应商"
    : checks.length === 0 ? "请粘贴到仓明细"
    : bad ? `有 ${bad} 行格式错误 — 修正或删除后才能查询` : "只读预检，不写入任何数据";
}

/* ---- job polling & progress panel ----------------------------------------
   plan/commit run as SERVER-SIDE background jobs (they are long chains of
   Feishu calls). The POST returns a job id immediately; we poll ~2×/s for
   {stage, done/total, current row, elapsed} so the operator always sees that
   — and what — is running. Poll failures don't kill the job: we keep trying
   and say so. */
const POLL_MS = 500;

function showProgress(kind) {
  $("#syncProgress").hidden = false;
  $("#progStage").textContent = kind === "commit" ? "提交写入任务…" : "启动预检…";
  $("#progCount").textContent = "";
  $("#progElapsed").textContent = "";
  $("#progCurrent").textContent = "";
  $("#progFill").style.width = "0%";
  $("#progFill").classList.add("indet");
}

function updateProgress(job, netTrouble) {
  $("#progStage").textContent = job.stage || "…";
  const { done, total } = job;
  if (total > 0) {
    $("#progFill").classList.remove("indet");
    $("#progFill").style.width = Math.round((done / total) * 100) + "%";
    $("#progCount").textContent = `${done} / ${total} 行`;
  } else {
    $("#progFill").classList.add("indet");   // batch write phases: no row count
    $("#progCount").textContent = "";
  }
  $("#progElapsed").textContent = `已用 ${Math.round(job.elapsed)} 秒`;
  $("#progCurrent").textContent = netTrouble
    ? "⚠ 服务器暂时无响应，继续重试中…（任务仍在服务端运行）"
    : (job.current || "");
}

function hideProgress() { $("#syncProgress").hidden = true; }

// Poll until the job reaches a terminal state. Tolerates transient poll
// failures (server busy / brief network blips) — the job itself is unaffected.
async function pollJob(jobId, kind) {
  let failures = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    let r;
    try {
      r = await fetch("/api/sync/job?id=" + encodeURIComponent(jobId))
        .then((x) => x.json());
      if (!r.ok) throw new Error(r.error || "poll failed");
      failures = 0;
    } catch (e) {
      failures++;
      if (failures >= 120)   // ~1 min of continuous failure: give up the WAIT
        throw new Error("与服务器失去联系超过 1 分钟 — 任务可能仍在执行，"
          + "请稍后刷新页面查看结果");
      updateProgress({ stage: "连接中断，重试…", done: 0, total: 0,
        elapsed: 0, current: "" }, true);
      continue;
    }
    const job = r.job;
    updateProgress(job, false);
    if (job.state === "done") return job;
    if (job.state === "error") throw new Error(job.error || "任务失败");
  }
}

function rememberJob(id, kind) { sessionStorage.setItem("larkSyncJob", JSON.stringify({ id, kind })); }
function forgetJob() { sessionStorage.removeItem("larkSyncJob"); }

function renderPlanOutcome(r) {
  sync.plan = r;
  const s = r.summary;
  clog("预检", "完成（只读）", `行=${s.lines} 可执行=${s.actionable} 警告=${s.warnings} 拦截=${s.blocked}`);
  setSyncStatus([
    el("span", { class: "pill" }, "共 ", el("b", {}, String(s.lines)), " 行"),
    el("span", { class: "pill" }, "可执行 ", el("b", {}, String(s.actionable))),
    el("span", { class: "pill" + (s.warnings ? " warnpill" : "") }, `⚠ 警告 ${s.warnings}`),
    el("span", { class: "pill" + (s.blocked || s.match_errors || s.parse_errors ? " warnpill" : "") },
      `⛔ 拦截/错误 ${s.blocked + s.match_errors + s.parse_errors}`),
    el("span", { class: "pill" }, `账号 ${r.account || "—"} · 计划表 ${r.plan_table || "—"} · 环境 ${r.env.toUpperCase()}`),
  ]);
  renderSyncRows(r, false);
}

async function planSync() {
  const btn = $("#syncPlanBtn");
  sync.busy = true; btn.disabled = true; btn.textContent = "查询中…";
  $("#execBar").hidden = true;
  $("#syncWarnings").hidden = true;
  $("#syncResults").innerHTML = "";
  $("#syncStatus").hidden = true;
  showProgress("plan");
  clog("预检", "开始", `仓库=${sync.warehouse}`);
  try {
    const r = await fetch("/api/sync/plan", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ warehouse: sync.warehouse, text: $("#syncInput").value }),
    }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "预检失败");
    rememberJob(r.job.id, "plan");
    sync.planJobId = r.job.id;      // 执行 reuses this plan's snapshots
    const job = await pollJob(r.job.id, "plan");
    forgetJob();
    hideProgress();
    renderPlanOutcome(job.result);
  } catch (e) {
    hideProgress();
    cerr("预检", "失败:", e.message);
    setSyncStatus([el("span", {}, "⚠ " + e.message)], true);
  } finally {
    sync.busy = false;
    btn.textContent = "查询并预检（只读）";
    gateSyncPlan();
    // renderSyncRows() ran while busy was still true, so updateExecCount()
    // disabled 执行. Re-sync it now that busy is cleared — otherwise the
    // button stays greyed out until a checkbox is clicked.
    updateExecCount();
  }
}

function setSyncStatus(nodes, isErr) {
  const s = $("#syncStatus");
  s.hidden = false; s.className = "status" + (isErr ? " err" : "");
  s.innerHTML = ""; nodes.forEach((n) => s.append(n));
}

// Action chips. NOTE: these are 出库计划 (delivery-plan) operations — this tab
// never creates 预约/appointments (that's ①新建预约). Wording matters: an
// earlier draft said 「新建行程」 here, which read as "creating appointments".
const ACTION_LABEL = {
  fill_pallets: (a) => `填 3.1 实际板数=${a.value}`,
  update_isa_time: (a) => `更新已关联预约 → ISA ${a.isa} @ ${a.time}`,
  link_trip: () => "挂到出库计划",
  create_trip: () => "新建出库计划(5.x)",
  // attach = the 出库计划 had no appointment; relink = newest-wins repoint
  // onto an EXISTING 5.6 record carrying the pasted ISA
  set_trip_isa: (a) => a.mode === "relink" ? "改挂到已有预约" : "出库计划补挂预约",
  // one appointment had several 出库计划 -> fold onto the kept one
  merge_trips: (a) => `合并重复出库计划 → 保留 ${a.keep}（移入 ${a.move_rows.length} 件`
    + (a.delete.length ? `，删除空计划 ${a.delete.length}` : "")
    + (a.detach.length ? `，解除关联 ${a.detach.length}` : "") + "）",
};
const PLAN_LABEL = {
  has_plan_match: ["ok", "✓ 计划一致"],
  has_plan_mismatch: ["warn", "计划不一致"],
  has_plan: ["neu", "已有出库计划"],
  has_plan_no_isa: ["warn", "出库计划缺预约"],
  no_plan: ["bad", "无出库计划"],
  no_plan_table: ["neu", "不适用"],
  no_dev_plan_table: ["neu", "DEV 停用"],
  isa_missing: ["bad", "预约不存在"],
  link_existing: ["brand", "挂到现有出库计划"],
  create_trip: ["brand", "建出库计划(预约已存在)"],
  already_on_trip: ["ok", "✓ 已在出库计划中"],
};

function planCell(row) {
  const p = row.plan || {};
  const [cls, label] = PLAN_LABEL[p.status] || ["neu", p.status || "—"];
  const bits = [el("span", { class: "chip " + cls }, label)];
  if (p.current_isa) bits.push(el("div", { class: "sub" },
    `现挂 ISA ${p.current_isa} @ ${p.current_time || "无时间"}`));
  if (p.isa_record_id && !p.current_isa) bits.push(el("div", { class: "sub" },
    "复用已存在的预约"));
  if (p.trip_total !== undefined && p.trip_total !== null)
    bits.push(el("div", { class: "sub" }, `出库计划合计约 ${p.trip_total} 板`));
  return el("div", {}, ...bits);
}

function renderSyncRows(r, committed) {
  const mount = $("#syncResults");
  mount.innerHTML = "";
  const cols = ["", "行", "柜号", "路线", "板数", "箱数", "ISA / 时间", "3.1 匹配", "派送计划", "动作", "警告 / 说明"];
  const thead = el("thead", {}, el("tr", {}, ...cols.map((c) => el("th", {}, c))));
  const tbody = el("tbody");

  for (const row of r.rows) {
    const p = row.parsed || {};
    const m = row.match || {};
    const err = row.parse_error || row.match_error;
    const actionable = row.actions.length > 0 && row.blockers.length === 0 && !err;

    // ---- checkbox ----
    const chk = el("input", { type: "checkbox", class: "rowchk", "data-line": row.line_no });
    if (!actionable || committed) chk.disabled = true;
    else chk.checked = true;
    chk.addEventListener("change", updateExecCount);

    // ---- pallets cell: 提供 / 预计 / 现有 ----
    const palBits = [String(p.pallets ?? "—")];
    if (m.estimated != null) palBits.push(`预计 ${m.estimated}`);
    if (m.actual_existing) palBits.push(`现值「${m.actual_existing}」`);
    const palletCellNode = el("div", {}, palBits[0],
      ...palBits.slice(1).map((t) => el("div", { class: "sub" }, t)));

    // ---- boxes cell ----
    const boxNode = el("div", {}, String(p.boxes ?? "—"),
      m.boxes != null ? el("div", { class: "sub" + (Number(m.boxes) !== p.boxes ? " subbad" : "") },
        `3.1: ${m.boxes}`) : null);

    // ---- ISA/time ----
    const isaNode = p.isa
      ? el("div", {}, String(p.isa), el("div", { class: "sub" }, `${p.time}${p.tz ? " " + p.tz : ""}`))
      : el("span", { class: "nullcell" }, "—");

    // ---- match cell ----
    const matchNode = err
      ? el("span", { class: "chip bad", title: err }, row.parse_error ? "格式错误" : "匹配失败")
      : el("div", {}, el("span", { class: "chip ok" }, "✓ " + (m.awb || "")),
          m.batch ? el("div", { class: "sub" }, m.batch) : null);

    // ---- actions ----
    let actNode;
    const c = row.commit || {};
    if (committed && row.approved) {
      if (c.error) actNode = el("span", { class: "chip bad", title: c.error }, "✗ 失败");
      else if (c.skipped) actNode = el("span", { class: "chip warn", title: c.skipped }, "跳过");
      else if (c.verified === true) actNode = el("span", { class: "chip ok" }, "✓ 已写入并回读核实");
      else if (c.verified === false) actNode = el("span", { class: "chip bad" }, "⚠ 写入后核实未通过");
      else actNode = el("span", { class: "chip neu" }, "无需改动");
    } else if (err) {
      actNode = el("span", { class: "nullcell" }, "—");
    } else if (row.blockers.length) {
      actNode = el("div", {}, ...row.blockers.map((b) => el("div", { class: "chip bad", title: b }, "⛔ " + clip(b))));
    } else if (!row.actions.length) {
      actNode = el("span", { class: "chip neu" }, "无需改动");
    } else {
      actNode = el("div", { class: "actlist" }, ...row.actions.map((a) =>
        el("div", { class: "chip brand" }, (ACTION_LABEL[a.type] || (() => a.type))(a))));
    }

    // ---- warnings / notes ----
    const wNode = el("div", { class: "warnlist" },
      ...row.warnings.map((w) => el("div", { class: "wline" }, "⚠ " + w)),
      ...(row.notes || []).map((n) => el("div", { class: "nline" }, n)),
      err ? el("div", { class: "wline bad" }, "✗ " + err) : null,
      ...(committed && c.checks ? c.checks.map((ck) =>
        el("div", { class: ck.ok ? "nline" : "wline" },
          `${ck.ok ? "✓" : "✗"} ${ck.what}${ck.ok ? "" : `（回读=${ck.got}）`}`)) : []));

    const tr = el("tr", { class: err ? "rowbad" : row.warnings.length ? "rowwarn" : "" },
      el("td", {}, chk),
      el("td", {}, String(row.line_no)),
      el("td", {}, el("b", {}, p.awb || "?")),
      el("td", {}, p.dest || "—"),
      el("td", {}, palletCellNode),
      el("td", {}, boxNode),
      el("td", {}, isaNode),
      el("td", {}, matchNode),
      el("td", {}, err ? el("span", { class: "nullcell" }, "—") : planCell(row)),
      el("td", {}, actNode),
      el("td", { class: "wcol" }, wNode));
    tbody.append(tr);
  }
  mount.append(el("div", { class: "tablewrap" }, el("table", { class: "synctable" }, thead, tbody)));

  if (!committed) {
    const n = r.rows.filter((x) => x.actions.length && !x.blockers.length
      && !x.parse_error && !x.match_error).length;
    $("#execBar").hidden = n === 0;
    updateExecCount();
  } else {
    $("#execBar").hidden = true;
  }
}

function updateExecCount() {
  const n = document.querySelectorAll("#syncResults input.rowchk:checked:not(:disabled)").length;
  $("#syncExecBtn").textContent = `执行选中更新（${n} 行）`;
  $("#syncExecBtn").disabled = n === 0 || sync.busy;
  $("#execTip").textContent = n ? "将按左侧勾选执行 — 双重确认后才写入" : "没有勾选可执行的行";
}

function execSync() {
  if (!sync.plan) return;
  const approvals = [...document.querySelectorAll("#syncResults input.rowchk:checked:not(:disabled)")]
    .map((c) => Number(c.dataset.line))
    .map((n) => {
      const row = sync.plan.rows.find((x) => x.line_no === n);
      return { line_no: n, sig: row.sig };
    });
  if (!approvals.length) return;

  // Confirmation summary: exactly what will be written, grouped by type.
  const counts = {};
  for (const a of approvals) {
    const row = sync.plan.rows.find((x) => x.line_no === a.line_no);
    for (const act of row.actions)
      counts[act.type] = (counts[act.type] || 0) + 1;
  }
  const NAMES = { fill_pallets: "填 3.1 实际板数", update_isa_time: "更新已关联预约ISA/时间",
    link_trip: "挂到出库计划", create_trip: "新建出库计划(5.x)",
    set_trip_isa: "出库计划挂/改挂预约", merge_trips: "合并重复出库计划" };
  const lines = Object.entries(counts).map(([k, v]) => `  · ${NAMES[k] || k} × ${v}`);
  const envLabel = sync.plan.env === "dev" ? "DEV 测试环境（dev 副本表）" : "‼ PROD 生产环境";
  if (!confirm(`确认执行以下写入？\n\n环境：${envLabel}\n仓库：${sync.plan.warehouse}` +
    `（账号 ${sync.plan.account || "—"}）\n\n${lines.join("\n")}\n\n共 ${approvals.length} 行。`))
    return;

  runCommit(approvals);
}

function renderCommitOutcome(r) {
  sync.plan = r;
  const done = r.rows.filter((x) => (x.commit || {}).done && !(x.commit || {}).skipped).length;
  const verified = r.rows.filter((x) => (x.commit || {}).verified === true).length;
  const failed = r.rows.filter((x) => (x.commit || {}).error).length;
  const skipped = r.rows.filter((x) => (x.commit || {}).skipped).length;
  (failed ? cerr : clog)("执行", "完成", `成功=${done} 回读核实=${verified} 失败=${failed} 跳过=${skipped}`);
  const rc = r.recheck || {};
  const rcPill = rc.mode === "fast"
    ? el("span", { class: "pill" + (rc.changed ? " warnpill" : ""), title: "执行前只回读预检时记下的记录并与快照比对；有变化的行被拒绝" },
        `⚡ 快速复检 ${rc.records} 条记录` + (rc.changed ? ` · ${rc.changed} 行情况已变化` : ""))
    : el("span", { class: "pill", title: "预检结果已过期或不可复用，执行前重新完整预检" }, "复检：完整重检");
  setSyncStatus([
    el("span", { class: "pill" }, "✅ 已执行 ", el("b", {}, String(done))),
    el("span", { class: "pill" }, "回读核实 ", el("b", {}, String(verified))),
    failed ? el("span", { class: "pill warnpill" }, `✗ 失败 ${failed}`) : null,
    skipped ? el("span", { class: "pill warnpill" }, `跳过 ${skipped}`) : null,
    rcPill,
  ].filter(Boolean), failed > 0);
  renderSyncRows(r, true);
  renderWarningsSummary(r);
}

// warn before closing the page while a COMMIT is in flight (the job keeps
// running server-side; reopening re-attaches, but the operator should know)
window.addEventListener("beforeunload", (e) => {
  const j = sessionStorage.getItem("larkSyncJob");
  const kind = j ? JSON.parse(j).kind : null;
  if ((kind === "commit" && sync.busy) || (kind === "c56commit" && create56.busy)
      || (kind === "impcommit" && importState.busy)) {
    e.preventDefault();
    e.returnValue = "";
  }
});

async function runCommit(approvals) {
  const btn = $("#syncExecBtn");
  sync.busy = true; btn.disabled = true; btn.textContent = "执行中…";
  $("#syncStatus").hidden = true;
  showProgress("commit");
  clog("执行", "开始", `行=${approvals.length}`, `环境=${sync.plan.env}`);
  try {
    const r = await fetch("/api/sync/commit", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ warehouse: sync.warehouse, text: $("#syncInput").value,
        approvals, env: sync.plan.env, plan_job_id: sync.planJobId || null }),
    }).then((x) => x.json());
    if (!r.ok) {
      if (r.busy) {
        // another commit is running (other tab / earlier click) — attach to
        // it for visibility instead of failing into the void
        cerr("执行", r.error);
        setSyncStatus([el("span", {}, "⚠ " + r.error + " — 已跟踪其进度")], true);
        const latest = await fetch("/api/sync/job?id=latest").then((x) => x.json());
        if (latest.ok && latest.job.state === "running")
          await pollJob(latest.job.id, "commit").catch(() => {});
        hideProgress();
        sync.busy = false; updateExecCount();
        return;
      }
      throw new Error(r.error || "执行失败");
    }
    rememberJob(r.job.id, "commit");
    const job = await pollJob(r.job.id, "commit");
    forgetJob();
    hideProgress();
    renderCommitOutcome(job.result);
  } catch (e) {
    hideProgress();
    cerr("执行", "失败:", e.message);
    setSyncStatus([el("span", {}, "⚠ 执行失败：" + e.message)], true);
    sync.busy = false; updateExecCount();
    return;
  }
  sync.busy = false;
}

// Page-refresh re-attach: if a job was in flight when the tab reloaded,
// resume polling it and render its result when it lands.
async function reattachJob() {
  const raw = sessionStorage.getItem("larkSyncJob");
  if (!raw) return;
  let saved;
  try { saved = JSON.parse(raw); } catch { forgetJob(); return; }
  let r;
  try {
    r = await fetch("/api/sync/job?id=" + encodeURIComponent(saved.id))
      .then((x) => x.json());
  } catch { return; }        // server unreachable — keep the id for next load
  if (!r.ok) { forgetJob(); return; }
  const job = r.job;
  if (job.state === "running") {
    const isC56 = saved.kind.startsWith("c56");
    const isImp = saved.kind.startsWith("imp");
    const isCommit = saved.kind.endsWith("commit");
    clog("恢复", `重新连接到进行中的${isCommit ? "写入" : "预检"}任务`, job.id);
    if (isC56) { switchTab("create"); create56.busy = true; }
    else if (isImp) { switchTab("import"); importState.busy = true; }
    else sync.busy = true;
    showProgress(isCommit ? "commit" : "plan");
    updateProgress(job, false);
    try {
      const finished = await pollJob(job.id, saved.kind);
      hideProgress();
      if (saved.kind === "commit") renderCommitOutcome(finished.result);
      else if (saved.kind === "plan") { sync.planJobId = job.id; renderPlanOutcome(finished.result); }
      else if (isImp) renderImport(finished.result, saved.kind === "impcommit");
      else renderC56(finished.result, saved.kind === "c56commit");
      const wkey = finished.result && finished.result.warehouse;
      if (wkey && !isC56 && !isImp) restoreWarehouse(wkey);
      if (wkey && isC56) {
        const b = [...$("#whSeg56").children].find((x) => x.dataset.w === wkey);
        if (b && !b.classList.contains("on")) b.click();
      }
      if (wkey && isImp) {
        const b = [...$("#whSegImp").children].find((x) => x.dataset.w === wkey);
        if (b && !b.classList.contains("on")) b.click();
      }
    } catch (e) {
      hideProgress();
      (isC56 ? setCreateStatus : isImp ? setImpStatus : setSyncStatus)(
        [el("span", {}, "⚠ " + e.message)], true);
    }
    forgetJob();
    if (isC56) create56.busy = false;
    else if (isImp) importState.busy = false;
    else sync.busy = false;
    gateSyncPlan();
    gateCreatePlan();
    gateImportPlan();
    updateExecCount();       // clear the busy-time disable (see planSync)
    updateCreateExec();
  } else {
    forgetJob();             // finished while we were away — results were seen
  }
}

function restoreWarehouse(key) {
  const seg = $("#whSeg");
  const b = [...seg.children].find((x) => x.dataset.w === key);
  if (b && !b.classList.contains("on")) b.click();
}

/* ═══════════════════════════════════════════════════════════════════════════
   ➕ 新建预约（仅 5.6）— paste [目的地] [ISA] [时间] lines, create the ISAs
   that don't exist yet. Mirrors webapp/appointment_create.parse_line for
   instant validation; server re-validates. Reuses the shared job progress.
   ═══════════════════════════════════════════════════════════════════════════ */
const create56 = { warehouse: null, plan: null, busy: false };

function checkCreateLine(raw) {
  const line = raw.replace(/ |　/g, " ").trim();
  if (!line) return null;
  const t = line.split(/\s+/);
  if (t.length < 4 || t.length > 5)
    return { ok: false, msg: `列数 ${t.length} 无法解析 — 需要 [目的地] [ISA] [日期] [时间] [时区可选]` };
  if (!RE_DEST.test(t[0].toUpperCase()))
    return { ok: false, msg: `目的地「${t[0]}」格式不像仓点代码（如 YEG2 / XCAB）` };
  if (!destKnown(t[0].toUpperCase()))
    return { ok: false, msg: `目的地「${t[0]}」不是 5.6 的现有选项 — `
      + "如需新仓点请先在飞书 5.6 表的「目的地」字段添加选项" };
  if (!RE_ISA.test(t[1]))
    return { ok: false, msg: `ISA「${t[1]}」应为 8-15 位数字` };
  if (!RE_TIME.test(t[2] + " " + t[3]))
    return { ok: false, msg: `预约时间「${t[2]} ${t[3]}」应为 MM/DD/YYYY HH:MM` };
  if (t.length === 5 && !/^[A-Z]{2,4}$/i.test(t[4]))
    return { ok: false, msg: `时区「${t[4]}」无法识别` };
  return { ok: true, msg: `✓ ${t[0].toUpperCase()} · ISA ${t[1]} @ ${t[2]} ${t[3]}${t[4] ? " " + t[4] : ""}` };
}

function createLineChecks() {
  return $("#createInput").value.split("\n")
    .map((raw, i) => ({ n: i + 1, res: checkCreateLine(raw) }))
    .filter((x) => x.res !== null);
}

function renderCreateLineChecks() {
  const mount = $("#createLines");
  mount.innerHTML = "";
  for (const { n, res } of createLineChecks()) {
    mount.append(el("div", { class: "linechk " + (res.ok ? "ok" : "bad") },
      el("span", { class: "ln" }, "第" + n + "行"), res.msg));
  }
}

function gateCreatePlan() {
  const checks = createLineChecks();
  const bad = checks.filter((c) => !c.res.ok).length;
  const ok = !!create56.warehouse && checks.length > 0 && bad === 0 && !create56.busy;
  $("#createPlanBtn").disabled = !ok;
  $("#createGoTip").textContent = !create56.warehouse ? "请先选择仓库供应商"
    : checks.length === 0 ? "请粘贴预约明细"
    : bad ? `有 ${bad} 行格式错误 — 修正或删除后才能查询` : "只读预检：逐个检查 ISA 是否已存在";
}

function setCreateStatus(nodes, isErr) {
  const s = $("#createStatus");
  s.hidden = false; s.className = "status" + (isErr ? " err" : "");
  s.innerHTML = ""; nodes.forEach((n) => s.append(n));
}

const C56_LABEL = {
  create: ["brand", "待新建"],
  exists: ["ok", "已存在 · 跳过"],
  dup: ["neu", "同批重复"],
  block: ["bad", "拦截"],
};

function renderC56(r, committed) {
  create56.plan = r;
  const s = r.summary;
  setCreateStatus(committed ? [
    el("span", { class: "pill" }, "✅ 已创建 ",
      el("b", {}, String(r.rows.filter((x) => (x.commit || {}).record_id).length))),
    el("span", { class: "pill" }, "回读核实 ",
      el("b", {}, String(r.rows.filter((x) => (x.commit || {}).verified).length))),
    el("span", { class: "pill" }, `已存在跳过 ${s.exists} · 重复 ${s.dup} · 拦截 ${s.block}`),
    r.latency && r.latency.created ? el("span", { class: "pill" },
      `搜索索引延迟 均值 ${r.latency.avg}s（最大 ${r.latency.max}s）`) : null,
  ].filter(Boolean) : [
    el("span", { class: "pill" }, "共 ", el("b", {}, String(s.lines)), " 行"),
    el("span", { class: "pill" }, "待新建 ", el("b", {}, String(s.create))),
    el("span", { class: "pill" }, `已存在 ${s.exists} · 同批重复 ${s.dup}`),
    el("span", { class: "pill" + (s.block ? " warnpill" : "") }, `⛔ 拦截 ${s.block}`),
    el("span", { class: "pill" + (s.warnings ? " warnpill" : "") }, `⚠ 警告 ${s.warnings}`),
    el("span", { class: "pill" }, `账号 ${r.account || "—"} · 环境 ${r.env.toUpperCase()}`),
  ]);

  const mount = $("#createResults");
  mount.innerHTML = "";
  const cols = ["", "行", "目的地", "ISA", "预约时间", "状态", "说明"];
  const thead = el("thead", {}, el("tr", {}, ...cols.map((c) => el("th", {}, c))));
  const tbody = el("tbody");
  for (const row of r.rows) {
    const p = row.parsed || {};
    const chk = el("input", { type: "checkbox", class: "rowchk56", "data-line": row.line_no });
    if (row.action !== "create" || committed) chk.disabled = true;
    else chk.checked = true;
    chk.addEventListener("change", updateCreateExec);

    let stat;
    const c = row.commit || {};
    if (committed && c.record_id) {
      stat = el("span", { class: "chip ok" },
        c.verified ? "✓ 已创建并核实" : "✓ 已创建（索引未及时可见）");
    } else if (committed && c.error) {
      stat = el("span", { class: "chip bad", title: c.error }, "✗ 失败");
    } else if (committed && c.skipped) {
      stat = el("span", { class: "chip warn", title: c.skipped }, "跳过");
    } else {
      const [cls, label] = C56_LABEL[row.action] || ["neu", row.action];
      stat = el("span", { class: "chip " + cls }, label);
    }

    const notes = el("div", { class: "warnlist" },
      ...row.warnings.map((w) => el("div", { class: "wline" }, "⚠ " + w)),
      ...row.blockers.map((b) => el("div", { class: "wline bad" }, "⛔ " + b)),
      ...(row.notes || []).map((n) => el("div", { class: "nline" }, n)),
      row.existing ? el("div", { class: "nline" },
        `表内: ${row.existing.dest || "?"} @ ${row.existing.time || "?"} · `
        + `${row.existing.account || "?"} (${row.existing.record_id})`) : null,
      committed && c.record_id ? el("div", { class: "nline" },
        `record ${c.record_id}`
        + (c.search_visible_after != null ? ` · 搜索 ${c.search_visible_after}s 后可见` : "")) : null,
      committed && (c.error || c.note) ? el("div", { class: "wline bad" }, c.error || c.note) : null);

    tbody.append(el("tr", { class: row.action === "block" ? "rowbad" : row.warnings.length ? "rowwarn" : "" },
      el("td", {}, chk),
      el("td", {}, String(row.line_no)),
      el("td", {}, p.dest || "—"),
      el("td", {}, el("b", {}, p.isa != null ? String(p.isa) : "?")),
      el("td", {}, p.time ? p.time + (p.tz ? " " + p.tz : "") : "—"),
      el("td", {}, stat),
      el("td", { class: "wcol" }, notes)));
  }
  mount.append(el("div", { class: "tablewrap" }, el("table", { class: "synctable" }, thead, tbody)));

  $("#createExecBar").hidden = committed || s.create === 0;
  if (!committed) updateCreateExec();
  if (committed) renderCreate56Warnings(r);
}

function updateCreateExec() {
  const n = document.querySelectorAll("#createResults input.rowchk56:checked:not(:disabled)").length;
  $("#createExecBtn").textContent = `创建缺失的预约（${n} 条）`;
  $("#createExecBtn").disabled = n === 0 || create56.busy;
  $("#createExecTip").textContent = n ? "只创建勾选行 — 已存在的 ISA 绝不重复创建" : "没有待新建的行";
}

function renderCreate56Warnings(r) {
  const mount = $("#createWarnings");
  mount.innerHTML = "";
  const ws = r.warnings_summary || [];
  mount.hidden = false;
  if (!ws.length) {
    mount.append(el("div", { class: "warnhead ok" }, "✅ 创建完毕 — 无警告"));
    return;
  }
  mount.append(el("div", { class: "warnhead" }, `⚠ 警告汇总（${ws.length} 条）`));
  const list = el("div", { class: "warnitems" });
  for (const w of ws) list.append(el("div", { class: "wline" }, "⚠ " + w));
  mount.append(list);
}

/* ═══════════════════════════════════════════════════════════════════════════
   ③ 核对 — read-only audit: 3.1 → 出库计划 → 预约 for each pasted 柜号.
   ═══════════════════════════════════════════════════════════════════════════ */
const verifyState = { warehouse: null, busy: false };

const FLAG_LABEL = {
  ok: ["ok", "✓ 正确"],
  missing: ["bad", "无出库计划"],
  no_isa: ["bad", "出库计划无预约"],
  isa_diff: ["bad", "ISA 不符"],
  time_diff: ["warn", "时间不符"],
  dest_diff: ["bad", "目的地不符"],
  acct_diff: ["warn", "预约账号不符"],
  multi_trip: ["warn", "挂多个出库计划"],
  multi_plan: ["bad", "预约有多个出库计划(应1对1)"],
  shared: ["neu", "与其它行共用预约"],
};

function gateVerify() {
  const n = $("#verifyInput").value.split("\n").filter((l) => l.trim()).length;
  const ok = !!verifyState.warehouse && n > 0 && !verifyState.busy;
  $("#verifyBtn").disabled = !ok;
  $("#verifyGoTip").textContent = !verifyState.warehouse ? "请先选择仓库供应商"
    : n === 0 ? "请粘贴要核对的柜号" : `将核对 ${n} 行（只读）`;
}

function setVerifyStatus(nodes, isErr) {
  const s = $("#verifyStatus");
  s.hidden = false; s.className = "status" + (isErr ? " err" : "");
  s.innerHTML = ""; nodes.forEach((n) => s.append(n));
}

function renderVerify(r) {
  const s = r.summary;
  setVerifyStatus([
    el("span", { class: "pill" }, "柜号 ", el("b", {}, String(s.lines)),
      " · 库存行 ", el("b", {}, String(s.rows))),
    el("span", { class: "pill" + (s.problems ? " warnpill" : "") },
      s.problems ? `✗ 问题 ${s.problems}` : "✓ 全部正确"),
    s.errors ? el("span", { class: "pill warnpill" }, `查询失败 ${s.errors}`) : null,
    el("span", { class: "pill" }, `链路 3.1 → ${r.plan_table || "—"} → 5.6 · ${r.env.toUpperCase()}`),
  ].filter(Boolean), s.problems > 0);

  const mount = $("#verifyResults");
  mount.innerHTML = "";
  const cols = ["柜号", "3.1 路线", "板数(实/预)", "出库计划", "挂到的预约", "结论"];
  const thead = el("thead", {}, el("tr", {}, ...cols.map((c) => el("th", {}, c))));
  const tbody = el("tbody");

  for (const res of r.results) {
    if (res.error) {
      tbody.append(el("tr", { class: "rowbad" },
        el("td", {}, el("b", {}, res.awb || "?")),
        el("td", { colspan: "5" }, "✗ " + res.error)));
      continue;
    }
    for (const row of res.rows) {
      const flags = row.flags.length ? row.flags : ["ok"];
      const a = row.appointment;
      const exp = res.expected || {};
      const worst = flags.some((f) => (FLAG_LABEL[f] || [])[0] === "bad") ? "rowbad"
        : flags.some((f) => (FLAG_LABEL[f] || [])[0] === "warn") ? "rowwarn" : "";
      tbody.append(el("tr", { class: worst },
        el("td", {}, el("b", {}, row.awb || res.awb),
          row.batch ? el("div", { class: "sub" }, row.batch) : null),
        el("td", {}, row.route || "—"),
        el("td", {}, `${row.actual || "空"} / ${row.estimated ?? "—"}`,
          row.boxes != null ? el("div", { class: "sub" }, `${row.boxes} 箱`) : null),
        el("td", {}, row.trip
          ? el("div", {}, el("span", { class: "chip neu" }, "✓ 已挂"),
              el("div", { class: "sub" }, row.trip.record_id))
          : el("span", { class: "chip bad" }, "无")),
        el("td", {}, a
          ? el("div", {}, el("b", {}, String(a.isa ?? "?")),
              el("div", { class: "sub" }, `${a.dest || "?"} @ ${a.time || "?"} · ${a.account || "?"}`),
              exp.isa && a.isa !== exp.isa
                ? el("div", { class: "sub subbad" }, `期望 ISA ${exp.isa}`) : null,
              exp.time && a.time !== exp.time
                ? el("div", { class: "sub subbad" }, `期望时间 ${exp.time}`) : null)
          : el("span", { class: "nullcell" }, "—")),
        el("td", {}, el("div", { class: "actlist" },
          ...flags.map((f) => {
            const [cls, label] = FLAG_LABEL[f] || ["neu", f];
            return el("span", { class: "chip " + cls }, label);
          }),
          row.shared_with && row.shared_with.length
            ? el("div", { class: "sub" }, `共用于 ${row.shared_with.length} 个其它库存行`) : null))));
    }
  }
  mount.append(el("div", { class: "tablewrap" }, el("table", { class: "synctable" }, thead, tbody)));
}

async function runVerify() {
  const btn = $("#verifyBtn");
  verifyState.busy = true; btn.disabled = true; btn.textContent = "核对中…";
  $("#verifyResults").innerHTML = "";
  $("#verifyStatus").hidden = true;
  showProgress("plan");
  clog("核对", "开始", `仓库=${verifyState.warehouse}`);
  try {
    const r = await fetch("/api/verify", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ warehouse: verifyState.warehouse,
        text: $("#verifyInput").value }),
    }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "核对失败");
    rememberJob(r.job.id, "verify");
    const job = await pollJob(r.job.id, "plan");
    forgetJob();
    hideProgress();
    renderVerify(job.result);
    clog("核对", "完成（只读）", job.result.summary);
  } catch (e) {
    hideProgress();
    cerr("核对", "失败:", e.message);
    setVerifyStatus([el("span", {}, "⚠ " + e.message)], true);
  } finally {
    verifyState.busy = false; btn.textContent = "开始核对（只读）"; gateVerify();
  }
}

// Hand-off from 文件解析: push parsed rows into ① or ② and switch tabs.
function sendToTab(which, lines) {
  if (!lines.length) return;
  if (which === "create") {
    $("#createInput").value = lines.join("\n");
    switchTab("create");
    renderCreateLineChecks(); gateCreatePlan();
  } else {
    $("#syncInput").value = lines.join("\n");
    switchTab("sync");
    renderLineChecks(); gateSyncPlan();
  }
}

async function planCreate56() {
  const btn = $("#createPlanBtn");
  create56.busy = true; btn.disabled = true; btn.textContent = "查询中…";
  $("#createExecBar").hidden = true;
  $("#createWarnings").hidden = true;
  $("#createResults").innerHTML = "";
  $("#createStatus").hidden = true;
  showProgress("plan");
  clog("新建预约·预检", "开始", `仓库=${create56.warehouse}`);
  try {
    const r = await fetch("/api/create56/plan", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ warehouse: create56.warehouse, text: $("#createInput").value }),
    }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "预检失败");
    rememberJob(r.job.id, "c56plan");
    const job = await pollJob(r.job.id, "plan");
    forgetJob();
    hideProgress();
    renderC56(job.result, false);
    clog("新建预约·预检", "完成（只读）", job.result.summary);
  } catch (e) {
    hideProgress();
    cerr("新建预约·预检", "失败:", e.message);
    setCreateStatus([el("span", {}, "⚠ " + e.message)], true);
  } finally {
    create56.busy = false;
    btn.textContent = "查询并预检（只读）";
    gateCreatePlan();
    updateCreateExec();      // same re-sync as planSync — see comment there
  }
}

async function execCreate56() {
  if (!create56.plan) return;
  const approvals = [...document.querySelectorAll("#createResults input.rowchk56:checked:not(:disabled)")]
    .map((c) => Number(c.dataset.line))
    .map((n) => ({ line_no: n, sig: create56.plan.rows.find((x) => x.line_no === n).sig }));
  if (!approvals.length) return;
  const envLabel = create56.plan.env === "dev" ? "DEV 测试环境" : "‼ PROD 生产环境";
  if (!confirm(`确认在 5.6 新建 ${approvals.length} 条预约？\n\n环境：${envLabel}\n`
    + `预约账号：${create56.plan.account}\n\n已存在的 ISA 会在写入前再次核查，绝不重复创建。`))
    return;
  const btn = $("#createExecBtn");
  create56.busy = true; btn.disabled = true; btn.textContent = "创建中…";
  $("#createStatus").hidden = true;
  showProgress("commit");
  clog("新建预约·执行", "开始", `行=${approvals.length}`);
  try {
    const r = await fetch("/api/create56/commit", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ warehouse: create56.warehouse, text: $("#createInput").value,
        approvals, env: create56.plan.env }),
    }).then((x) => x.json());
    if (!r.ok) {
      if (r.busy) {
        setCreateStatus([el("span", {}, "⚠ " + r.error + " — 已跟踪其进度")], true);
        const latest = await fetch("/api/sync/job?id=latest").then((x) => x.json());
        if (latest.ok && latest.job.state === "running")
          await pollJob(latest.job.id, "commit").catch(() => {});
        hideProgress();
        create56.busy = false; updateCreateExec();
        return;
      }
      throw new Error(r.error || "执行失败");
    }
    rememberJob(r.job.id, "c56commit");
    const job = await pollJob(r.job.id, "commit");
    forgetJob();
    hideProgress();
    renderC56(job.result, true);
  } catch (e) {
    hideProgress();
    cerr("新建预约·执行", "失败:", e.message);
    setCreateStatus([el("span", {}, "⚠ 执行失败：" + e.message)], true);
  }
  create56.busy = false; updateCreateExec(); gateCreatePlan();
}

/* ═══════════════════════════════════════════════════════════════════════════
   🗑️ 删除日志 — read-only search over the local audit store fed by
   tools/deletion-watcher (drive.file.bitable_record_changed_v1 events).
   Deleted records stay searchable by field-value clues via before_value.
   ═══════════════════════════════════════════════════════════════════════════ */
const auditState = { action: "record_deleted", busy: false };

const AUDIT_ACT_LABEL = {
  record_deleted: ["bad", "删除"],
  record_edited: ["warn", "编辑"],
  record_added: ["ok", "新增"],
  parse_error: ["neu", "解析失败"],
};
// Summary preference for the collapsed row (before_value field names).
// 柜号/AWB is NOT here — it has its own column (replaces record_id).
const AUDIT_KEY_FIELDS = ["目的地路线", "仓库供应商", "客户批次号",
  "箱数", "实际板数", "客户自单号"];

// The 柜号/AWB (or closest equivalent) of a logged row, for the AWB column.
function auditAwbOf(r) {
  const fields = [...(r.before || []), ...(r.after || [])];
  for (const f of fields) {
    const n = (f.name || "").toUpperCase();
    if ((n.includes("柜号") || n.includes("AWB")) && f.value) return f.value;
  }
  return null;
}

function fmtEpoch(ts) {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString("zh-CN", { hour12: false });
}

function initAudit() {
  $("#auditActSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    auditState.action = b.dataset.a;
    [...$("#auditActSeg").children].forEach((x) => x.classList.toggle("on", x === b));
  });
  $("#auditGoBtn").addEventListener("click", runAuditSearch);
  $("#auditQ").addEventListener("keydown", (e) => { if (e.key === "Enter") runAuditSearch(); });
  $("#chkAllAud").addEventListener("change", (e) => {
    document.querySelectorAll("#auditResults input.rowchkaud")
      .forEach((c) => { c.checked = e.target.checked; });
    updateAuditDel();
  });
  $("#auditDelBtn").addEventListener("click", deleteAuditRows);
  $("#auditHarvestBtn").addEventListener("click", runHarvest);
  $("#auditResolveBtn").addEventListener("click", resolveToken);
  $("#auditResolveIn").addEventListener("keydown", (e) => { if (e.key === "Enter") resolveToken(); });
  $("#auditCondPreviewBtn").addEventListener("click", () => condDelete(true));
  $("#auditCondDelBtn").addEventListener("click", () => condDelete(false));
  // editing the condition disarms the delete button until re-previewed
  $("#auditCondIn").addEventListener("input", () => {
    $("#auditCondDelBtn").disabled = true;
    audCond.count = null;
  });
  // guide examples: 「填入」 buttons drop their JSON into the condition input
  $("#auditHelp").addEventListener("click", (e) => {
    const b = e.target.closest("button.exfill"); if (!b) return;
    e.preventDefault();
    let cond = b.dataset.cond;
    if (b.dataset.dyn === "keep30") {           // keep last 30 days
      const d = new Date(Date.now() - 30 * 864e5);
      const pad = (n) => String(n).padStart(2, "0");
      cond = JSON.stringify({ to: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` });
    }
    $("#auditCondIn").value = cond;
    $("#auditCondDelBtn").disabled = true;
    audCond.count = null;
    $("#auditCondTip").textContent = "已填入示例 — 点「预览命中」查看会删多少条";
    $("#auditCondIn").focus();
  });
  loadAuditStatus();
}

async function resolveToken() {
  const t = $("#auditResolveIn").value.trim();
  const out = $("#auditResolveOut");
  if (!t) { out.textContent = ""; return; }
  out.textContent = "解析中…（首次会扫描全部表的字段元数据）";
  try {
    const r = await fetch("/api/audit/resolve", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: t }),
    }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "解析失败");
    const res = r.result;
    out.textContent = res.name
      ? `✅ ${res.kind}：${t} = ${res.name}${res.context ? `（${res.context}）` : ""}`
      : `❌ ${res.kind}：${t} — ${res.context || "未找到"}`;
    clog("删除日志", "解析", t, "->", res.name || res.context);
  } catch (e) {
    out.textContent = "⚠ " + e.message;
  }
}

// ---- condition-based bulk deletion (power user; local store only) ----
const audCond = { count: null };

function parseCond() {
  const raw = $("#auditCondIn").value.trim();
  if (!raw) throw new Error("请输入条件 JSON");
  let cond;
  try { cond = JSON.parse(raw); } catch (e) { throw new Error("JSON 无法解析：" + e.message); }
  if (typeof cond !== "object" || Array.isArray(cond)) throw new Error("条件必须是 JSON 对象");
  return cond;
}

async function condDelete(dryRun) {
  const tip = $("#auditCondTip");
  let cond;
  try { cond = parseCond(); } catch (e) { tip.textContent = "⚠ " + e.message; return; }
  if (!dryRun) {
    if (audCond.count === null) { tip.textContent = "⚠ 请先预览命中数"; return; }
    if (!confirm(`按条件从本地审计库删除 ${audCond.count} 条日志？\n\n条件：`
      + `${JSON.stringify(cond)}\n\n只影响本机 logs/audit.db，不影响飞书数据。不可恢复。`))
      return;
  }
  try {
    const r = await fetch("/api/audit/delete", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ where: cond, dry_run: dryRun }),
    }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "失败");
    if (dryRun) {
      audCond.count = r.count;
      $("#auditCondDelBtn").disabled = r.count === 0;
      tip.textContent = `预览：命中 ${r.count} 条 — ${r.count ? "确认后点「按条件删除」" : "无可删"}`;
    } else {
      tip.textContent = `✅ 已删除 ${r.deleted} 条（已 VACUUM 释放空间）`;
      audCond.count = null;
      $("#auditCondDelBtn").disabled = true;
      clog("删除日志", `条件删除 ${r.deleted} 条`, cond);
      await loadAuditStatus();
    }
  } catch (e) {
    tip.textContent = "⚠ " + e.message;
  }
}

async function runHarvest() {
  const btn = $("#auditHarvestBtn");
  btn.disabled = true; btn.textContent = "采集中…";
  showProgress("plan");
  clog("删除日志", "开始采集操作人名单（只读扫描）");
  try {
    const r = await fetch("/api/audit/harvest", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "采集失败");
    const job = await pollJob(r.job.id, "plan");
    hideProgress();
    const s = job.result;
    $("#auditHarvestTip").textContent =
      `✅ 扫描 ${s.tables_scanned} 张表 · 识别 ${s.found} 人 · 新增/更新 ${s.new_or_changed} · 共 ${s.total_known} 条对照`;
    clog("删除日志", "采集完成", s);
    if (s.sample_new && Object.keys(s.sample_new).length)
      console.table(s.sample_new);
  } catch (e) {
    hideProgress();
    cerr("删除日志", "采集失败:", e.message);
    $("#auditHarvestTip").textContent = "⚠ " + e.message;
  } finally {
    btn.disabled = false; btn.textContent = "🔄 采集操作人名单";
  }
}

function updateAuditDel() {
  const n = document.querySelectorAll("#auditResults input.rowchkaud:checked").length;
  $("#auditDelBtn").textContent = `删除选中日志（${n} 条）`;
  $("#auditDelBtn").disabled = n === 0;
}

async function deleteAuditRows() {
  const ids = [...document.querySelectorAll("#auditResults input.rowchkaud:checked")]
    .map((c) => Number(c.dataset.id));
  if (!ids.length) return;
  if (!confirm(`从本地审计库删除 ${ids.length} 条日志？\n\n只影响本机 logs/audit.db，`
    + `不影响飞书表格数据。删除后不可恢复（被删记录的内容随日志一起消失）。`))
    return;
  const btn = $("#auditDelBtn");
  btn.disabled = true; btn.textContent = "删除中…";
  try {
    const r = await fetch("/api/audit/delete", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "删除失败");
    clog("删除日志", `已清理 ${r.deleted} 条本地日志`);
    $("#chkAllAud").checked = false;
    await loadAuditStatus();
    await runAuditSearch();          // re-render remaining rows
  } catch (e) {
    cerr("删除日志", "清理失败:", e.message);
    setAuditStatus([el("span", {}, "⚠ " + e.message)], true);
    btn.disabled = false; updateAuditDel();
  }
}

async function loadAuditStatus() {
  const note = $("#auditStatusNote");
  try {
    const r = await fetch("/api/audit/status").then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "状态读取失败");
    const s = r.status;
    const alive = s.watcher_alive;
    const bits = [];
    bits.push(alive ? "🟢 监听器在线" : "🔴 监听器离线（离线期间的删除不会入库）");
    bits.push(`已存事件 ${s.total}（删除 ${s.deleted}）`);
    if (s.earliest) bits.push(`覆盖 ${fmtEpoch(s.earliest)} ~ ${fmtEpoch(s.latest)}`);
    const gb = (s.db_bytes || 0) / 1024 ** 3;
    bits.push(`日志体积 ${gb >= 1 ? gb.toFixed(2) + " GB" : ((s.db_bytes || 0) / 1048576).toFixed(1) + " MB"}`);
    if (s.db_over_limit)
      bits.push(`‼ 日志已超 ${(s.db_max_bytes / 1024 ** 3).toFixed(1)} GB 上限 — 请归档/清理 logs/audit.db`);
    if (!s.subscribed) bits.push("⚠ 尚未订阅 Base 事件 — 见 docs/60 Safety/Deletion Tracking.md 激活清单");
    note.textContent = bits.join(" · ");
    if (s.db_over_limit) cerr("删除日志", `审计库超过上限：${gb.toFixed(2)} GB`);
    const sel = $("#auditTable");
    const seen = new Set([""]);
    for (const t of s.per_table || []) {
      if (seen.has(t.table_id)) continue;
      seen.add(t.table_id);
      sel.append(el("option", { value: t.table_id }, t.label || t.table_id));
    }
    clog("删除日志", "状态", s);
  } catch (e) {
    note.textContent = "⚠ " + e.message;
  }
}

function setAuditStatus(nodes, isErr) {
  const s = $("#auditStatus");
  s.hidden = false; s.className = "status" + (isErr ? " err" : "");
  s.innerHTML = ""; nodes.forEach((n) => s.append(n));
}

async function runAuditSearch() {
  const btn = $("#auditGoBtn");
  auditState.busy = true; btn.disabled = true; btn.textContent = "搜索中…";
  $("#auditResults").innerHTML = "";
  try {
    const r = await fetch("/api/audit/search", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        q: $("#auditQ").value.trim(),
        action: auditState.action,
        table_id: $("#auditTable").value || null,
        limit: 300,
      }),
    }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "搜索失败");
    renderAudit(r.rows || []);
    clog("删除日志", "搜索完成", `命中 ${r.rows.length} 条`);
  } catch (e) {
    cerr("删除日志", "失败:", e.message);
    setAuditStatus([el("span", {}, "⚠ " + e.message)], true);
  } finally {
    auditState.busy = false; btn.disabled = false; btn.textContent = "搜索";
  }
}

function renderAudit(rows) {
  setAuditStatus([
    el("span", { class: "pill" }, "命中 ", el("b", {}, String(rows.length)), " 条"),
    el("span", { class: "pill" }, "动作 " + (auditState.action === "all" ? "全部"
      : (AUDIT_ACT_LABEL[auditState.action] || [])[1] || auditState.action)),
    el("span", { class: "pill" }, "本地审计库 · 只读"),
  ], false);

  const mount = $("#auditResults");
  mount.innerHTML = "";
  $("#auditDelBar").hidden = rows.length === 0;
  $("#chkAllAud").checked = false;
  if (!rows.length) {
    mount.append(el("div", { class: "empty" },
      "没有命中。注意：只有监听器运行期间发生的操作才在库里 — 订阅之前的历史删除请用 Base 的「历史记录」。"));
    return;
  }
  const cols = ["", "时间", "动作", "表", "操作人", "柜号/AWB", "关键字段"];
  const thead = el("thead", {}, el("tr", {}, ...cols.map((c) => el("th", {}, c))));
  const tbody = el("tbody");

  for (const r of rows) {
    const [cls, label] = AUDIT_ACT_LABEL[r.action] || ["neu", r.action];
    const chk = el("input", { type: "checkbox", class: "rowchkaud", "data-id": r.id });
    chk.addEventListener("change", updateAuditDel);
    chk.addEventListener("click", (e) => e.stopPropagation());
    const fields = (r.action === "record_added" ? r.after : r.before) || [];
    const byName = {};
    for (const f of fields) byName[f.name] = f.value;
    const keyBits = AUDIT_KEY_FIELDS.filter((k) => byName[k] !== undefined && byName[k] !== "")
      .map((k) => `${k}=${byName[k]}`);
    const summary = keyBits.length ? keyBits.join(" · ")
      : fields.slice(0, 4).map((f) => `${f.name}=${f.value}`).join(" · ") || "—";

    const awb = auditAwbOf(r);
    const tr = el("tr", { class: r.action === "record_deleted" ? "rowbad" : "" },
      el("td", {}, chk),
      el("td", {}, fmtEpoch(r.ts)),
      el("td", {}, el("span", { class: "chip " + cls }, label)),
      el("td", {}, r.table_label || r.table_id),
      el("td", {}, r.operator_name || r.operator_open_id || "—"),
      el("td", {}, awb ? el("b", {}, awb) : el("span", { class: "sub" }, r.record_id || "—")),
      el("td", { class: "wcol" }, clip(summary)));

    const detailFields = [];
    if (r.before && r.before.length) {
      detailFields.push(el("div", { class: "rid" }, `删除/修改前字段（${r.before.length}）`));
      detailFields.push(el("div", { class: "dl" }, ...r.before.map((f) =>
        el("div", { class: "item" }, el("span", { class: "n" }, f.name),
          el("span", { class: "v" }, f.value || "—")))));
    }
    if (r.after && r.after.length) {
      detailFields.push(el("div", { class: "rid" }, `修改后字段（${r.after.length}）`));
      detailFields.push(el("div", { class: "dl" }, ...r.after.map((f) =>
        el("div", { class: "item" }, el("span", { class: "n" }, f.name),
          el("span", { class: "v" }, f.value || "—")))));
    }
    const detail = el("tr", { class: "detail", hidden: "" },
      el("td", { colspan: String(cols.length) },
        el("div", { class: "detail-inner" },
          el("div", { class: "rid" },
            `record ${r.record_id || "?"} · event ${r.event_id || "?"} · `
            + `revision ${r.revision || "?"} · 入库 ${fmtEpoch(r.received_at)}`),
          ...detailFields)));
    tr.addEventListener("click", () => {
      const open = !detail.hasAttribute("hidden");
      if (open) { detail.setAttribute("hidden", ""); tr.classList.remove("open"); }
      else { detail.removeAttribute("hidden"); tr.classList.add("open"); }
    });
    tbody.append(tr, detail);
  }
  mount.append(el("div", { class: "tablewrap" }, el("table", { class: "synctable" }, thead, tbody)));
  updateAuditDel();
}

/* ═══════════════════════════════════════════════════════════════════════════
   📦 库存导入 — upload 收货派送计划 -> per-route aggregation -> READ-ONLY plan
   -> tick rows -> commit (3.1 batch_create) with read-back verify.
   Mirrors webapp/inventory_import.py; server is authoritative.
   ═══════════════════════════════════════════════════════════════════════════ */
const importState = { warehouse: null, plan: null, busy: false, file: null };

// Container id from a file name, e.g. "BEAU6279991  收货派送计划.xlsx".
const RE_IMP_CONTAINER = /([A-Z]{4}\d{7}[A-Z]?)(?![A-Z])/;
const RE_IMP_AWBNUM = /(\d{3}-\d{7})/;

function wireImportTab() {
  const drop = $("#dropImp"), input = $("#fileImp");
  $("#pickImpBtn").addEventListener("click", (e) => { e.preventDefault(); input.click(); });
  input.addEventListener("change", () => { if (input.files[0]) takeImportFile(input.files[0]); });
  ["dragenter", "dragover"].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => {
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) takeImportFile(f);
  });
  $("#impAwb").addEventListener("input", gateImportPlan);
  $("#impBatch").addEventListener("input", gateImportPlan);
  $("#impPlanBtn").addEventListener("click", planImport);
  $("#impExecBtn").addEventListener("click", execImport);
  $("#chkAllImp").addEventListener("change", (e) => {
    document.querySelectorAll("#impResults input.rowchkimp:not(:disabled)")
      .forEach((c) => { c.checked = e.target.checked; });
    updateImpExec();
  });
}

async function takeImportFile(f) {
  if (!/\.(xlsx|xlsm)$/i.test(f.name)) {
    $("#impFileNote").textContent = "⚠ 只支持 .xlsx / .xlsm（旧版 .xls 请另存为 .xlsx）";
    return;
  }
  try {
    const b64 = await fileToBase64(f);
    importState.file = { name: f.name, b64 };
    $("#impFileNote").textContent = `已选择 ${f.name}（${(f.size / 1024).toFixed(1)} KB）`;
    clog("导入", "文件就绪", f.name);
    // Auto-fill the AWB from the file name — editable, never overwrites input.
    if (!$("#impAwb").value.trim()) {
      const up = f.name.toUpperCase();
      const m = RE_IMP_CONTAINER.exec(up) || RE_IMP_AWBNUM.exec(up);
      if (m) { $("#impAwb").value = m[1]; clog("导入", "从文件名识别柜号", m[1]); }
    }
  } catch (e) {
    importState.file = null;
    $("#impFileNote").textContent = "⚠ 读取文件失败：" + e.message;
  }
  gateImportPlan();
}

function gateImportPlan() {
  const ok = !!importState.warehouse && !!importState.file
    && $("#impAwb").value.trim() && $("#impBatch").value.trim() && !importState.busy;
  $("#impPlanBtn").disabled = !ok;
  $("#impGoTip").textContent = !importState.warehouse ? "请先选择仓库供应商"
    : !importState.file ? "请上传收货派送计划 .xlsx"
    : !$("#impAwb").value.trim() ? "请填写柜号 / AWB"
    : !$("#impBatch").value.trim() ? "请填写客户批次号"
    : "只读预检：解析文件、查重 3.1、校验选项 — 不写入任何数据";
}

function setImpStatus(nodes, isErr) {
  const s = $("#impStatus");
  s.hidden = false; s.className = "status" + (isErr ? " err" : "");
  s.innerHTML = ""; nodes.forEach((n) => s.append(n));
}

function importPayload() {
  return {
    filename: importState.file.name,
    content_b64: importState.file.b64,
    awb: $("#impAwb").value.trim(),
    batch: $("#impBatch").value.trim(),
    warehouse: importState.warehouse,
  };
}

async function planImport() {
  const btn = $("#impPlanBtn");
  importState.busy = true; btn.disabled = true; btn.textContent = "解析中…";
  $("#impExecBar").hidden = true;
  $("#impWarnings").hidden = true;
  $("#impResults").innerHTML = "";
  $("#impStatus").hidden = true;
  showProgress("plan");
  clog("导入·预检", "开始", `仓库=${importState.warehouse}`);
  try {
    const r = await fetch("/api/import/plan", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(importPayload()),
    }).then((x) => x.json());
    if (!r.ok) throw new Error(r.error || "预检失败");
    rememberJob(r.job.id, "impplan");
    const job = await pollJob(r.job.id, "plan");
    forgetJob();
    hideProgress();
    renderImport(job.result, false);
    clog("导入·预检", "完成（只读）", job.result.summary);
  } catch (e) {
    hideProgress();
    cerr("导入·预检", "失败:", e.message);
    setImpStatus([el("span", {}, "⚠ " + e.message)], true);
  } finally {
    importState.busy = false;
    btn.textContent = "解析并预检（只读）";
    gateImportPlan();
    updateImpExec();       // same busy-time re-sync as planSync
  }
}

const IMP_LABEL = {
  create: ["brand", "待新建"],
  exists: ["ok", "已存在 · 跳过"],
  block: ["bad", "拦截"],
};

function renderImport(r, committed) {
  importState.plan = r;
  const s = r.summary;
  const t = r.totals || {};
  setImpStatus(committed ? [
    el("span", { class: "pill" }, "✅ 已创建 ",
      el("b", {}, String(r.rows.filter((x) => (x.commit || {}).record_id).length))),
    el("span", { class: "pill" }, "回读核实 ",
      el("b", {}, String(r.rows.filter((x) => (x.commit || {}).verified === true).length))),
    el("span", { class: "pill" }, `已存在跳过 ${s.exists} · 拦截 ${s.block}`),
    el("span", { class: "pill" }, `环境 ${r.env.toUpperCase()}`),
  ] : [
    el("span", { class: "pill" }, "路线 ", el("b", {}, String(s.dests)),
      " · 明细 ", el("b", {}, String(t.rows ?? "—")), " 行"),
    el("span", { class: "pill" }, "待新建 ", el("b", {}, String(s.create))),
    el("span", { class: "pill" + (s.exists ? " warnpill" : "") }, `已存在 ${s.exists}`),
    el("span", { class: "pill" + (s.block ? " warnpill" : "") }, `⛔ 拦截 ${s.block}`),
    el("span", { class: "pill" + (s.warnings ? " warnpill" : "") }, `⚠ 警告 ${s.warnings}`),
    el("span", { class: "pill" },
      `文件合计 ${t.boxes} 箱 · ${t.weight} kg · ${t.volume} m³`),
    el("span", { class: "pill" },
      `工作表「${r.sheet}」表头第 ${r.header_row} 行 · 环境 ${r.env.toUpperCase()}`),
  ], false);

  const mount = $("#impResults");
  mount.innerHTML = "";
  const cols = ["", "目的地路线", "明细行", "箱数", "重量 (kg)", "体积 (m³)", "状态", "说明"];
  const thead = el("thead", {}, el("tr", {}, ...cols.map((c) => el("th", {}, c))));
  const tbody = el("tbody");
  for (const row of r.rows) {
    const chk = el("input", { type: "checkbox", class: "rowchkimp", "data-dest": row.dest });
    if (row.action !== "create" || committed) chk.disabled = true;
    else chk.checked = true;
    chk.addEventListener("change", updateImpExec);

    let stat;
    const c = row.commit || {};
    if (committed && c.record_id) {
      stat = el("span", { class: c.verified === true ? "chip ok" : "chip bad" },
        c.verified === true ? "✓ 已创建并回读核实" : "⚠ 已创建但核实未通过");
    } else if (committed && c.error) {
      stat = el("span", { class: "chip bad", title: c.error }, "✗ 失败");
    } else if (committed && c.skipped) {
      stat = el("span", { class: "chip warn", title: c.skipped }, "跳过");
    } else {
      const [cls, label] = IMP_LABEL[row.action] || ["neu", row.action];
      stat = el("span", { class: "chip " + cls }, label);
    }

    const notes = el("div", { class: "warnlist" },
      ...row.warnings.map((w) => el("div", { class: "wline" }, "⚠ " + w)),
      ...row.blockers.map((b) => el("div", { class: "wline bad" }, "⛔ " + b)),
      ...(row.notes || []).map((n) => el("div", { class: "nline" }, n)),
      committed && c.record_id ? el("div", { class: "nline" }, `record ${c.record_id}`) : null,
      committed && (c.error || c.note) ? el("div", { class: "wline bad" }, c.error || c.note) : null,
      ...(committed && c.checks ? c.checks.filter((k) => !k.ok).map((k) =>
        el("div", { class: "wline" }, `✗ ${k.what}（回读=${k.got}）`)) : []));

    tbody.append(el("tr", { class: row.action === "block" ? "rowbad" : row.warnings.length ? "rowwarn" : "" },
      el("td", {}, chk),
      el("td", {}, el("b", {}, row.dest)),
      el("td", {}, String(row.plan_rows)),
      el("td", {}, String(row.boxes)),
      el("td", {}, String(row.weight)),
      el("td", {}, String(row.volume)),
      el("td", {}, stat),
      el("td", { class: "wcol" }, notes)));
  }
  mount.append(el("div", { class: "tablewrap" }, el("table", { class: "synctable" }, thead, tbody)));

  $("#impExecBar").hidden = committed || s.create === 0;
  if (!committed) updateImpExec();
  if (committed) renderImpWarnings(r);
}

function updateImpExec() {
  const n = document.querySelectorAll("#impResults input.rowchkimp:checked:not(:disabled)").length;
  $("#impExecBtn").textContent = `创建选中记录（${n} 条）`;
  const noFile = !importState.file;
  $("#impExecBtn").disabled = n === 0 || importState.busy || noFile;
  $("#impExecTip").textContent = noFile ? "页面已刷新，文件内容丢失 — 请重新选择文件并预检"
    : n ? `将在 3.1 新建 ${n} 条记录 — 双重确认后才写入` : "没有待新建的行";
}

function execImport() {
  if (!importState.plan || !importState.file) return;
  const approvals = [...document.querySelectorAll("#impResults input.rowchkimp:checked:not(:disabled)")]
    .map((c) => c.dataset.dest)
    .map((d) => {
      const row = importState.plan.rows.find((x) => x.dest === d);
      return { dest: d, sig: row.sig };
    });
  if (!approvals.length) return;
  const p = importState.plan;
  const envLabel = p.env === "dev" ? "DEV 测试环境（dev 副本表）" : "‼ PROD 生产环境";
  const lines = approvals.map((a) => {
    const row = p.rows.find((x) => x.dest === a.dest);
    return `  · ${row.dest}：${row.boxes} 箱 · ${row.weight} kg · ${row.volume} m³`;
  });
  if (!confirm(`确认在 3.1 新建 ${approvals.length} 条库存记录？\n\n环境：${envLabel}\n`
    + `柜号：${p.awb} · 批次：${p.batch} · 仓库：${p.warehouse}\n\n${lines.join("\n")}\n\n`
    + `写入前会重新查重 — 已存在的路线绝不重复创建。`))
    return;
  runImportCommit(approvals);
}

async function runImportCommit(approvals) {
  const btn = $("#impExecBtn");
  importState.busy = true; btn.disabled = true; btn.textContent = "创建中…";
  $("#impStatus").hidden = true;
  showProgress("commit");
  clog("导入·执行", "开始", `路线=${approvals.length}`, `环境=${importState.plan.env}`);
  try {
    const r = await fetch("/api/import/commit", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...importPayload(), approvals, env: importState.plan.env }),
    }).then((x) => x.json());
    if (!r.ok) {
      if (r.busy) {
        setImpStatus([el("span", {}, "⚠ " + r.error + " — 已跟踪其进度")], true);
        const latest = await fetch("/api/sync/job?id=latest").then((x) => x.json());
        if (latest.ok && latest.job.state === "running")
          await pollJob(latest.job.id, "commit").catch(() => {});
        hideProgress();
        importState.busy = false; updateImpExec();
        return;
      }
      throw new Error(r.error || "执行失败");
    }
    rememberJob(r.job.id, "impcommit");
    const job = await pollJob(r.job.id, "commit");
    forgetJob();
    hideProgress();
    renderImport(job.result, true);
    clog("导入·执行", "完成", job.result.summary);
  } catch (e) {
    hideProgress();
    cerr("导入·执行", "失败:", e.message);
    setImpStatus([el("span", {}, "⚠ 执行失败：" + e.message)], true);
  }
  importState.busy = false; updateImpExec(); gateImportPlan();
}

function renderImpWarnings(r) {
  const mount = $("#impWarnings");
  mount.innerHTML = "";
  const ws = r.warnings_summary || [];
  mount.hidden = false;
  if (!ws.length) {
    mount.append(el("div", { class: "warnhead ok" }, "✅ 导入完毕 — 无警告"));
    return;
  }
  mount.append(el("div", { class: "warnhead" }, `⚠ 警告汇总（${ws.length} 条）— 请人工复核`));
  const list = el("div", { class: "warnitems" });
  for (const w of ws) list.append(el("div", { class: "wline" }, "⚠ " + w));
  mount.append(list);
  const btn = el("button", { class: "mini" }, "复制警告");
  btn.addEventListener("click", () => {
    navigator.clipboard.writeText(ws.join("\n"));
    btn.textContent = "已复制";
  });
  mount.append(btn);
}

// 规范要求：所有警告在最后集中呈现（W1/W2/W3 + 错误），一目了然可复制。
function renderWarningsSummary(r) {
  const mount = $("#syncWarnings");
  mount.innerHTML = "";
  const ws = r.warnings_summary || [];
  const errs = r.rows.filter((x) => (x.commit || {}).error)
    .map((x) => `第${x.line_no}行 ${(x.parsed || {}).awb || ""}: ${x.commit.error}`);
  const skips = r.rows.filter((x) => (x.commit || {}).skipped && x.approved)
    .map((x) => `第${x.line_no}行 ${(x.parsed || {}).awb || ""}: ${x.commit.skipped}`);
  if (!ws.length && !errs.length && !skips.length) {
    mount.hidden = false;
    mount.append(el("div", { class: "warnhead ok" }, "✅ 执行完毕 — 无警告"));
    return;
  }
  mount.hidden = false;
  mount.append(el("div", { class: "warnhead" },
    `⚠ 警告汇总（${ws.length + errs.length + skips.length} 条）— 请人工复核`));
  const list = el("div", { class: "warnitems" });
  for (const w of ws) list.append(el("div", { class: "wline" }, "⚠ " + w));
  for (const s of skips) list.append(el("div", { class: "wline" }, "⏭ " + s));
  for (const e2 of errs) list.append(el("div", { class: "wline bad" }, "✗ " + e2));
  mount.append(list);
  const btn = el("button", { class: "mini" }, "复制警告");
  btn.addEventListener("click", () => {
    navigator.clipboard.writeText([...ws, ...skips, ...errs].join("\n"));
    btn.textContent = "已复制";
  });
  mount.append(btn);
}

/* ═══════════════════════════════════════════════════════════════════════════
   ⚙ 设置 — credentials (DPAPI store, server-side), operator, team 授权,
   runtime. Also owns the LOCK overlay and the desktop heartbeat.
   The App Secret is write-only from here: it goes up once, never comes back.
   ═══════════════════════════════════════════════════════════════════════════ */
const settings = { data: null, locked: false, lockReason: "", envPick: "prod" };
const ACCESS_CHECK_MS = 5 * 60 * 1000;
const PING_MS = 20 * 1000;

async function api(url, body) {
  const r = await fetch(url, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
}

function tip(sel, text, kind) {
  const n = $(sel); if (!n) return;
  n.textContent = text || "";
  n.className = n.className.replace(/\b(okmsg|badmsg)\b/g, "").trim();
  if (kind) n.classList.add(kind === "ok" ? "okmsg" : "badmsg");
}

function initSettings() {
  $("#whoChip").addEventListener("click", () => switchTab("settings"));
  $("#lockSettingsBtn").addEventListener("click", () => switchTab("settings"));
  $("#lockLoginBtn").addEventListener("click", lockLogin);
  $("#lockKey").addEventListener("keydown", (e) => { if (e.key === "Enter") lockLogin(); });
  $("#credTestBtn").addEventListener("click", testCredentials);
  $("#credSaveBtn").addEventListener("click", saveCredentials);
  $("#credClearBtn").addEventListener("click", clearCredentials);
  $("#operatorSaveBtn").addEventListener("click", async () => {
    const r = await api("/api/settings", { operator_name: $("#setOperator").value.trim() });
    if (r.ok) { applySettings(r); flash($("#operatorSaveBtn"), "已保存"); }
  });
  $("#accessKeySaveBtn").addEventListener("click", saveAccessKey);
  $("#accessCheckBtn").addEventListener("click", () => checkAccess(true));
  $("#authTableSaveBtn").addEventListener("click", async () => {
    const r = await api("/api/settings", { auth_table: $("#setAuthTable").value.trim() });
    if (!r.ok) return tip("#accessResult", "⚠ " + r.error, "bad");
    applySettings(r); tip("#accessResult", "✓ 授权表已保存", "ok"); loadMembers();
  });
  $("#authTableCreateBtn").addEventListener("click", createAuthTable);
  $("#authUpgradeBtn").addEventListener("click", upgradeAuthTable);
  $("#issueBtn").addEventListener("click", issueKey);
  $("#membersBtn").addEventListener("click", loadMembers);
  $("#ownerBox").addEventListener("toggle", (e) => { if (e.target.open) loadMembers(); });
  $("#opsBox").addEventListener("toggle", (e) => { if (e.target.open) loadOps(); });
  $("#envSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    settings.envPick = b.dataset.env;
    [...$("#envSeg").children].forEach((x) => x.classList.toggle("on", x === b));
  });
  $("#runSaveBtn").addEventListener("click", async () => {
    const r = await api("/api/settings", { env: settings.envPick, port: $("#setPort").value.trim() || 8787 });
    if (!r.ok) return tip("#runInfo", "⚠ " + r.error, "bad");
    applySettings(r);
    tip("#runInfo", r.restart_needed ? "✓ 已保存 — 下次启动桌面程序时生效（当前进程保持 " +
      (settings.data.env || "").toUpperCase() + " · 端口 " + settings.data.port + "）" : "✓ 已保存", "ok");
  });
  setInterval(() => checkAccess(false), ACCESS_CHECK_MS);
  setInterval(() => fetch("/api/ping").catch(() => {}), PING_MS);   // desktop shell heartbeat
}

function flash(btn, text) {
  const old = btn.textContent; btn.textContent = text;
  setTimeout(() => { btn.textContent = old; }, 1500);
}

async function loadSettings() {
  let r;
  try { r = await api("/api/settings"); } catch (e) { return; }
  if (!r.ok) return;
  applySettings(r);
  if (!r.credentials.configured) {
    // only ever true on an admin/source machine: distributed builds carry credentials
    switchTab("settings");
    $("#credPanel").hidden = false;
    $("#credPanel").classList.add("attention");
    tip("#credStatus", "尚未配置飞书应用凭据 — 请填写 App ID / App Secret 后「验证并保存」", "bad");
  }
}

function applySettings(r) {
  const d = settings.data = Object.assign({}, settings.data || {}, r);
  const st = d.settings || {};
  const cred = d.credentials || {};
  const acc = d.access || {};
  // ---- credentials ----
  if (cred.configured) {
    const src = { dpapi: "本机加密存储", env: "环境变量", bundled: "程序内置（打包时写入）",
      legacy: "config/secrets.txt（旧方式）" }[cred.source] || cred.source;
    tip("#credStatus", `✓ 已配置：${cred.app_id} · 密钥 ${cred.secret_hint} · 来源：${src}`, "ok");
    if (!$("#setAppId").value) $("#setAppId").value = cred.app_id || "";
  } else if (!$("#credStatus").textContent) {
    tip("#credStatus", "未配置凭据", "bad");
  }
  $("#credClearBtn").disabled = cred.source !== "dpapi";
  $("#credClearBtn").title = cred.source === "dpapi" ? "删除本机加密保存的 App ID / Secret" : "仅可清除本机加密存储的凭据";
  // ---- operator ----
  if (document.activeElement !== $("#setOperator")) $("#setOperator").value = st.operator_name || "";
  // ---- access ----
  $("#accessKeyHint").textContent = st.access_key_set ? `（已保存 ${st.access_key_hint}，重新输入可替换）` : "（未设置）";
  $("#setAuthTable").value = st.auth_table || "";
  tip("#accessMode", acc.mode === "team"
    ? (acc.ok ? `✓ 团队模式 · 已授权：${acc.name || "—"}` : `✗ 团队模式 · 未授权：${acc.reason || ""}`)
    : "单机模式 — 未配置授权表，不校验授权码（管理员可在下方创建授权表启用团队模式）",
    acc.mode === "team" ? (acc.ok ? "ok" : "bad") : null);
  applyLock(acc);
  applyPerms(acc);
  // ---- auth table provenance (baked config vs local override) ----
  const src = d.auth_table_source;
  tip("#authTableNote", src === "config"
    ? `授权表来自 config.js（打包固化）：${d.auth_table}` + (d.frozen ? "" : " — 本地设置可覆盖，仅限源码运行")
    : src === "settings" ? `授权表来自本机设置：${d.auth_table}（打包前请写入 config.js authTable）`
    : "未配置授权表 — 单机模式");
  $("#authUpgradeBtn").hidden = !(acc.mode === "team" && acc.role_field === false);
  if (d.frozen) { $("#setAuthTable").disabled = true; $("#authTableSaveBtn").disabled = true; }
  // ---- runtime ----
  settings.envPick = st.env || "prod";
  [...$("#envSeg").children].forEach((x) => x.classList.toggle("on", x.dataset.env === settings.envPick));
  if (document.activeElement !== $("#setPort")) $("#setPort").value = st.port || 8787;
  if (!$("#runInfo").textContent || !$("#runInfo").classList.contains("okmsg"))
    tip("#runInfo", `当前进程：${(d.env || "").toUpperCase()} · 端口 ${d.port} · 版本 ${d.version}` +
      (d.frozen ? " · 桌面程序" : " · 源码运行") + `\n数据目录：${d.data_dir}\n执行记录：${d.ops_log}`);
  // ---- topbar chip ----
  const chip = $("#whoChip");
  chip.hidden = false;
  const who = acc.name || st.operator_name || "";
  if (!cred.configured) { chip.textContent = "⚠ 未配置凭据"; chip.className = "whochip bad"; }
  else if (acc.mode === "team" && !acc.ok) { chip.textContent = "🔒 未授权"; chip.className = "whochip bad"; }
  else { chip.textContent = (who ? "👤 " + who : "👤 未署名") + (acc.mode === "team" ? ` · ${acc.role || "已授权"}` : ""); chip.className = "whochip" + (who ? "" : " dim"); }
}

// feature -> nav tab. Hidden tabs are courtesy; the server refuses the routes.
const FEATURE_TAB = { dashboard: "dashboard", import: "import", create: "create", sync: "sync",
  verify: "verify", audit: "audit", query: "query", parse: "upload" };

function applyPerms(acc) {
  const perms = (acc && acc.mode === "team" && acc.ok) ? (acc.perms || []) : Object.keys(FEATURE_TAB).concat("admin");
  const isAdmin = perms.includes("admin");
  let activeHidden = false;
  for (const b of $("#tabs").children) {
    const feat = Object.keys(FEATURE_TAB).find((f) => FEATURE_TAB[f] === b.dataset.tab);
    if (!feat) continue;                         // ⚙ 设置 always visible
    const hide = !perms.includes(feat);
    b.hidden = hide;
    if (hide && b.classList.contains("on")) activeHidden = true;
  }
  if (activeHidden) {
    const first = [...$("#tabs").children].find((b) => !b.hidden && b.dataset.tab !== "settings");
    if (first) first.click();
  }
  $("#ownerBox").hidden = !isAdmin;
  $("#runPanel").hidden = !isAdmin;
  // credentials are the admin's business (members run a build that carries them)
  $("#credPanel").hidden = !isAdmin;
}

function applyLock(acc) {
  settings.locked = acc && acc.mode === "team" && !acc.ok;
  settings.lockReason = (acc && acc.reason) || "";
  $("#lockReason").textContent = settings.lockReason || "此电脑的授权已停用或未设置";
  refreshLockOverlay();
}

function refreshLockOverlay() {
  const ov = $("#lockOverlay"); if (!ov) return;
  const onSettings = !!document.querySelector('#tabs button.on[data-tab="settings"]');
  ov.hidden = !(settings.locked && !onSettings);
}

async function checkAccess(force) {
  try {
    const r = await api("/api/access/status" + (force ? "?force=1" : ""));
    if (!r.ok) return;
    applySettings({ access: r.access });
    if (force) tip("#accessResult", r.access.ok ? "✓ 授权有效" + (r.access.name ? "：" + r.access.name : "")
      : "✗ " + (r.access.reason || "未授权"), r.access.ok ? "ok" : "bad");
  } catch (e) { /* offline: keep current state */ }
}

async function testCredentials() {
  const btn = $("#credTestBtn"); btn.disabled = true; btn.textContent = "测试中…";
  const body = $("#setAppSecret").value ? { app_id: $("#setAppId").value.trim(), app_secret: $("#setAppSecret").value } : {};
  try {
    const r = await api("/api/settings/test", body);
    const t = r.test || {};
    tip("#credResult", t.ok ? `✓ 连接成功：${t.app_id} · 可访问 Base（${t.tables} 张表）· ${t.ms} ms · ${t.host}`
      : "✗ " + (t.error || r.error || "失败"), t.ok ? "ok" : "bad");
  } catch (e) { tip("#credResult", "✗ " + e.message, "bad"); }
  btn.disabled = false; btn.textContent = "测试连接";
}

async function saveCredentials() {
  const id = $("#setAppId").value.trim(), sec = $("#setAppSecret").value;
  if (!id || !sec) return tip("#credResult", "请填写 App ID 和 App Secret", "bad");
  const btn = $("#credSaveBtn"); btn.disabled = true; btn.textContent = "验证中…";
  try {
    const r = await api("/api/settings/credentials", { app_id: id, app_secret: sec });
    if (!r.ok) { tip("#credResult", "✗ 未保存：" + (r.error || "失败"), "bad"); }
    else {
      $("#setAppSecret").value = "";
      $("#credPanel").classList.remove("attention");
      tip("#credResult", `✓ 已验证并保存（Base 可访问，${r.test.tables} 张表）— 立即生效`, "ok");
      await loadSettings();
      bootSync();                       // meta needs credentials
    }
  } catch (e) { tip("#credResult", "✗ " + e.message, "bad"); }
  btn.disabled = false; btn.textContent = "验证并保存";
}

async function clearCredentials() {
  if (!confirm("清除本机加密保存的 App ID / App Secret？\n\n之后本机将无法访问飞书，直到重新填写。")) return;
  const r = await api("/api/settings/credentials/clear", {});
  if (r.ok) { $("#setAppId").value = ""; tip("#credStatus", "", null); tip("#credResult", "已清除本机凭据", "ok"); await loadSettings(); }
}

async function lockLogin() {
  const key = $("#lockKey").value.trim();
  if (!key) return tip("#lockResult", "请输入授权码", "bad");
  const btn = $("#lockLoginBtn"); btn.disabled = true; btn.textContent = "验证中…";
  try {
    const r = await api("/api/settings", { access_key: key });
    if (!r.ok) throw new Error(r.error || "失败");
    const acc = r.access || {};
    if (acc.ok) {
      $("#lockKey").value = "";
      tip("#lockResult", `✓ 欢迎，${acc.name || ""}（${acc.role || "已授权"}）`, "ok");
      applySettings(r);
      bootSync();                       // meta may have been refused while locked
    } else {
      tip("#lockResult", "✗ " + (acc.reason || "授权无效"), "bad");
      applySettings(r);
    }
  } catch (e) { tip("#lockResult", "✗ " + e.message, "bad"); }
  btn.disabled = false; btn.textContent = "登录";
}

async function saveAccessKey() {
  const key = $("#setAccessKey").value.trim();
  if (!key) return tip("#accessResult", "请输入授权码", "bad");
  const r = await api("/api/settings", { access_key: key });
  if (!r.ok) return tip("#accessResult", "⚠ " + r.error, "bad");
  $("#setAccessKey").value = "";
  applySettings(r);
  const acc = r.access || {};
  tip("#accessResult", acc.mode === "single" ? "✓ 已保存（当前为单机模式，未校验）"
    : acc.ok ? `✓ 授权有效：${acc.name || ""}` : "✗ " + (acc.reason || "未授权"),
    acc.mode === "single" || acc.ok ? "ok" : "bad");
}

async function createAuthTable() {
  const name = prompt("将在当前 Base 中新建一张授权表（字段：授权码 / 姓名 / 状态 / 到期 / 备注 / 最近使用）。\n\n" +
    "这是对生产 Base 的一次写入（只新增一张表，不动现有表）。\n\n表名：", "LarkTunnel 授权表");
  if (name === null) return;
  const r = await api("/api/access/create_table", { confirm: true, name });
  if (!r.ok) return tip("#accessResult", "⚠ " + r.error, "bad");
  applySettings(r);
  tip("#accessResult", `✓ 已创建授权表 ${r.table} 并保存。现在为自己签发一枚授权码并填入上方，否则本机也会被锁定。`, "ok");
  loadMembers();
}

async function issueKey() {
  const name = $("#issueName").value.trim();
  if (!name) return tip("#issueResult", "请填写成员姓名", "bad");
  const r = await api("/api/access/issue", { name, note: $("#issueNote").value.trim(), expiry: $("#issueExpiry").value.trim(),
    role: $("#issueRole").value });
  if (!r.ok) return tip("#issueResult", "⚠ " + r.error, "bad");
  const out = $("#issueResult"); out.innerHTML = ""; out.className = "tip okmsg";
  out.append(el("span", {}, `✓ 已为「${r.name}」签发 ${r.role || ""} 授权码（只显示这一次，请立即交给本人）： `),
    el("code", { class: "keycode" }, r.key), " ",
    (() => { const b = el("button", { class: "mini" }, "复制"); b.addEventListener("click", () => { navigator.clipboard.writeText(r.key); b.textContent = "已复制"; }); return b; })());
  $("#issueName").value = ""; $("#issueNote").value = ""; $("#issueExpiry").value = "";
  loadMembers();
}

async function loadMembers() {
  const out = $("#membersOut");
  if (!(settings.data && settings.data.settings && settings.data.settings.auth_table)) {
    out.innerHTML = ""; out.append(el("div", { class: "tip" }, "未配置授权表")); return;
  }
  out.innerHTML = ""; out.append(el("div", { class: "tip" }, "加载中…"));
  let r;
  try { r = await api("/api/access/members"); } catch (e) { r = { ok: false, error: e.message }; }
  out.innerHTML = "";
  if (!r.ok) return out.append(el("div", { class: "tip badmsg" }, "⚠ " + r.error));
  if (!r.members.length) return out.append(el("div", { class: "tip" }, "授权表为空 — 先签发授权码"));
  const tbl = el("table", { class: "members" });
  tbl.append(el("thead", {}, el("tr", {}, ...["姓名", "状态", "角色", "授权码", "到期", "备注", "最近使用", ""].map((h) => el("th", {}, h)))));
  const tb = el("tbody");
  for (const m of r.members) {
    const on = m.status === "启用";
    const isAdmin = m.role === "管理员";
    const roleBtn = el("button", { class: "mini", title: r.role_field === false ? "先升级授权表" : "切换角色",
      disabled: r.role_field === false ? "disabled" : undefined },
      r.role_field === false ? "管理员（旧表）" : (m.role || "成员") + " ⇄");
    roleBtn.addEventListener("click", async () => {
      const next = isAdmin ? "成员" : "管理员";
      if (!confirm(`把「${m.name || m.key}」的角色改为「${next}」？`)) return;
      roleBtn.disabled = true;
      const rr = await api("/api/access/set_role", { record_id: m.record_id, role: next });
      if (!rr.ok) { alert(rr.error); roleBtn.disabled = false; return; }
      loadMembers(); checkAccess(true);
    });
    const btn = el("button", { class: "mini" + (on ? " off" : "") }, on ? "停用" : "启用");
    btn.addEventListener("click", async () => {
      if (on && !confirm(`停用「${m.name || m.key}」？其电脑上的工具将在几分钟内锁定，服务端拒绝一切读写。`)) return;
      btn.disabled = true;
      const rr = await api("/api/access/set_status", { record_id: m.record_id, active: !on });
      if (!rr.ok) { alert(rr.error); btn.disabled = false; return; }
      loadMembers(); checkAccess(true);
    });
    tb.append(el("tr", { class: on ? "" : "rowoff" },
      el("td", {}, m.name || "—"),
      el("td", {}, el("span", { class: "chip " + (on ? "ok" : "bad") }, m.status || "—")),
      el("td", {}, roleBtn),
      el("td", {}, el("code", {}, (m.key || "").slice(0, 6) + "…")),
      el("td", {}, m.expiry || "—"), el("td", {}, m.note || "—"), el("td", {}, m.seen || "—"),
      el("td", {}, btn)));
  }
  tbl.append(tb);
  out.append(el("div", { class: "tablewrap" }, tbl));
}

async function upgradeAuthTable() {
  if (!confirm("为授权表添加「角色」字段（管理员 / 成员），并把当前授权码对应的成员设为管理员？\n\n" +
    "这是对 Base 中授权表结构的一次修改（只加一列，不动其他表）。之后未设置角色的成员默认为「成员」。")) return;
  const r = await api("/api/access/upgrade", { confirm: true });
  if (!r.ok) return tip("#accessResult", "⚠ " + r.error, "bad");
  applySettings({ access: r.access });
  tip("#accessResult", `✓ 授权表已升级${r.field_added ? "（已添加角色字段）" : "（角色字段已存在）"}` +
    (r.self_admin ? "，你已是管理员" : "，未找到你的授权码对应行 — 请在成员列表手动设为管理员"), "ok");
  loadMembers();
}

async function loadOps() {
  const out = $("#opsOut"); out.innerHTML = "";
  let r;
  try { r = await api("/api/ops/log?n=40"); } catch (e) { r = { ok: false }; }
  if (!r.ok || !r.entries.length) return out.append(el("div", { class: "tip" }, "暂无记录"));
  const FLOW = { sync: "② 计划同步", create56: "① 新建预约", import: "📦 库存导入" };
  const tbl = el("table", { class: "members" });
  tbl.append(el("thead", {}, el("tr", {}, ...["时间", "操作人", "流程", "环境", "仓库", "结果", "耗时"].map((h) => el("th", {}, h)))));
  const tb = el("tbody");
  for (const e2 of r.entries) {
    const s = e2.summary || {};
    const res = "summary" in e2 && "approved" in s
      ? `执行 ${s.done}/${s.approved} · 核实 ${s.verified}` + (s.failed ? ` · 失败 ${s.failed}` : "") + (s.skipped ? ` · 跳过 ${s.skipped}` : "")
      : JSON.stringify(s);
    tb.append(el("tr", {}, el("td", {}, e2.when), el("td", {}, e2.operator || "—"), el("td", {}, FLOW[e2.flow] || e2.flow),
      el("td", {}, (e2.env || "").toUpperCase()), el("td", {}, e2.warehouse || "—"), el("td", {}, res), el("td", {}, e2.elapsed + " s")));
  }
  tbl.append(tb);
  out.append(el("div", { class: "tablewrap" }, tbl));
}

/* ═══════════════════════════════════════════════════════════════════════════
   🏠 仪表盘 — per-warehouse reminders computed server-side (dashboard.py)
   from the 3.1 view. The page only renders the cached snapshot; the server
   rebuilds it at start and every N minutes, "立即刷新" forces a rebuild.
   ═══════════════════════════════════════════════════════════════════════════ */
const dash = { data: null, filter: "all", timer: null, pending: false };
const DASH_POLL_MS = 5 * 60 * 1000;        // re-read the server cache (no Feishu I/O)
const ALERT_META = {                 // labels come from the server (snapshot.alerts)
  urgent: { label: "加急处理", icon: "🚨", cls: "a-urgent" },
  plan: { label: "安排计划", icon: "📋", cls: "a-plan" },
  age: { label: "库龄超期", icon: "⏳", cls: "a-age" },
  pod: { label: "回收POD", icon: "📮", cls: "a-pod" },
  pallets: { label: "检查拆空板数", icon: "🧮", cls: "a-pallets" },
};
function alertLabel(k) { return (dash.data && dash.data.snapshot && dash.data.snapshot.alerts[k]) || ALERT_META[k].label; }
const DASH_COLS = ["客户批次号", "柜号/AWB", "目的地路线", "预计板数", "箱数", "库存异常", "客户自单号", "内部备注"];

function initDashboard() {
  $("#dashRefreshBtn").addEventListener("click", () => loadDashboard(true));
  $("#dashFilter").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    dash.filter = b.dataset.f;
    [...$("#dashFilter").children].forEach((x) => x.classList.toggle("on", x === b));
    renderDashboard();
  });
  if (!dash.timer) dash.timer = setInterval(() => loadDashboard(false), DASH_POLL_MS);
  // coming back to the tab after a while: pick up a newer server snapshot
  $("#tabs").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b && b.dataset.tab === "dashboard" && dash.data
        && Date.now() / 1000 - (dash.data.fetched_at || 0) > 600) loadDashboard(false);
  });
}

async function loadDashboard(force) {
  if (dash.pending) return;
  dash.pending = true;
  const btn = $("#dashRefreshBtn");
  if (force) { btn.disabled = true; btn.textContent = "刷新中…"; }
  try {
    const r = await api("/api/dashboard" + (force ? "?refresh=1" : ""));
    if (!r.ok) {
      $("#dashUpdated").textContent = (r.locked ? "🔒 " : "⚠ ") + (r.error || "无法读取");
      return;
    }
    dash.data = r;
    renderDashboard();
    if (r.refreshing && !r.snapshot) setTimeout(() => loadDashboard(false), 2000);   // startup scan running
  } catch (e) {
    $("#dashUpdated").textContent = "⚠ " + e.message;
  } finally {
    dash.pending = false;
    btn.disabled = false; btn.textContent = "立即刷新";
  }
}

function fmtClock(ts) {
  if (!ts) return "—";
  const d = new Date(ts * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function daysText(h) {
  if (h == null) return "—";
  return h >= 48 ? (h / 24).toFixed(1) + " 天" : Math.round(h) + " 小时";
}

function renderDashboard() {
  const d = dash.data; if (!d) return;
  const snap = d.snapshot;
  const upd = $("#dashUpdated");
  if (!snap) {
    upd.textContent = d.refreshing ? "⏳ 正在读取 3.1 视图…" : (d.error ? "⚠ " + d.error : "尚无数据");
    $("#dashSummary").innerHTML = ""; $("#dashPanels").innerHTML = "";
    $("#dashError").hidden = true;
    return;
  }
  upd.textContent = `更新于 ${snap.generated_text}（读取 ${snap.meta.fetch_s ?? "?"} s）· 每 ${d.refresh_minutes} 分钟自动刷新 · 下次约 ${d.next_at_text || fmtClock(d.next_at)}`
    + (d.refreshing ? " · 刷新中…" : "");
  const err = $("#dashError");
  err.hidden = !d.error;
  err.textContent = d.error ? `⚠ 最近一次刷新失败：${d.error} —— 显示的是 ${snap.generated_text} 的数据` : "";
  const rl = snap.rules;
  $("#dashLegend").textContent = `规则：安排计划 = 无派送计划且到仓 > ${rl.plan_after_h} h · 库龄超期 = 无派送计划且库龄 > ${rl.age_after_h} h`
    + ` · 回收POD = 预约已过 > ${rl.pod_after_h} h · 检查拆空板数 = 无实际板数且到仓 > ${rl.pallets_after_h} h。`
    + `等级 1–10：无派送计划按库龄（拆柜后；未拆柜按到仓时长）≥${rl.age_ladder_h.join("/")} h 逐级，`
    + `有派送计划按预约已过时长 ≥${rl.wait_ladder_h.join("/")} h 逐级`
    + (snap.urgent_tags ? `；加急处理 = 库存异常含 ${snap.urgent_tags.join(" / ")}，始终显示且直接 10 级` : "")
    + (snap.excluded_tags ? `；含 ${snap.excluded_tags.join(" / ")} 的行不显示` : "");
  for (const b of $("#dashFilter").children)
    if (b.dataset.f !== "all" && ALERT_META[b.dataset.f]) b.textContent = ALERT_META[b.dataset.f].icon + " " + alertLabel(b.dataset.f);

  // ---- summary tiles ----
  const s = snap.summary;
  const sum = $("#dashSummary"); sum.innerHTML = "";
  const tile = (num, label, cls) => el("div", { class: "tile" + (cls ? " " + cls : "") },
    el("div", { class: "num" }, String(num)), el("div", { class: "lbl" }, label));
  sum.append(tile(s.records, "在仓记录"), tile(s.alert_rows, "需处理"));
  if (s.excluded) sum.append(tile(s.excluded, `已隐藏（${(s.excluded_tags || []).join("/")}）`, "quietnum"));
  for (const k of Object.keys(ALERT_META)) sum.append(tile(s.counts[k] ?? 0, ALERT_META[k].icon + " " + alertLabel(k)));
  sum.append(el("div", { class: "tile" }, el("div", { class: "num" },
    el("span", { class: "sevbadge sev-" + (s.max_severity || 1) }, String(s.max_severity))), el("div", { class: "lbl" }, "最高等级")));
  if (s.quiet.length) sum.append(el("div", { class: "tile quiet" },
    el("div", { class: "lbl" }, "无提醒的仓库"), el("div", { class: "qnames" }, s.quiet.join(" · "))));

  // ---- one panel per warehouse ----
  const mount = $("#dashPanels"); mount.innerHTML = "";
  let shown = 0;
  for (const w of snap.warehouses) {
    const rows = dash.filter === "all" ? w.rows : w.rows.filter((r) => r.alerts.includes(dash.filter));
    if (!rows.length) continue;
    shown++;
    mount.append(renderWarehousePanel(w, rows));
  }
  if (!shown) mount.append(el("div", { class: "empty" },
    dash.filter === "all" ? "🎉 当前没有需要处理的提醒" : "该类型暂无提醒"));
}

function renderWarehousePanel(w, rows) {
  const head = el("div", { class: "dashph" },
    el("b", {}, w.name),
    el("span", { class: "pill" }, `在仓 ${w.records}`),
    el("span", { class: "pill" }, `需处理 ${rows.length}`),
    ...Object.keys(ALERT_META).filter((k) => w.counts[k]).map((k) =>
      el("span", { class: "achip " + ALERT_META[k].cls }, `${ALERT_META[k].icon} ${alertLabel(k)} ${w.counts[k]}`)),
    el("span", { class: "sevbadge sev-" + w.max_severity, title: "该仓库最高等级" }, "最高 " + w.max_severity));
  const tbl = el("table", { class: "dashtable" });
  tbl.append(el("thead", {}, el("tr", {}, ...["等级", "提醒", "依据", ...DASH_COLS].map((h) => el("th", {}, h)))));
  const tb = el("tbody");
  for (const r of rows) {
    const b = r.basis;
    const basis = el("div", { class: "basis" });
    const mark = (from) => (b.severity_from === from ? " ◀ 等级依据" : "");
    if (b.severity_from === "tag")
      basis.append(el("div", { class: "key" }, `${b.urgent_tags.join("、")} ◀ 等级依据`));
    if (b.has_plan && b.appt)
      basis.append(el("div", { class: b.severity_from === "wait" ? "key" : "" }, `预约 ${b.appt_text} · ` + (b.since_appt_h >= 0
        ? "已过 " + daysText(b.since_appt_h) : "还有 " + daysText(-b.since_appt_h)) + mark("wait")));
    if (b.hours != null || b.arrived_text)
      basis.append(el("div", { class: b.severity_from === "arrival" ? "key" : "" },
        (b.arrived_text ? `到仓 ${b.arrived_text} · ` : "") + `在仓 ${daysText(b.hours)}` + mark("arrival")));
    basis.append(el("div", { class: b.severity_from === "age_field" ? "key" : "" },
      b.unloaded ? (b.age_h != null ? `库龄 ${daysText(b.age_h)}（拆柜后）` + mark("age_field") : "库龄 —")
                 : "未拆柜（实际板数为空），库龄未起算"));
    if (b.has_plan) basis.append(el("div", { class: "sub" }, "计划：" + clip(b.plan_text)));
    tb.append(el("tr", {},
      el("td", {}, el("span", { class: "sevbadge sev-" + r.severity }, String(r.severity))),
      el("td", {}, el("div", { class: "achips" }, ...r.alerts.map((k) =>
        el("span", { class: "achip " + ALERT_META[k].cls }, `${ALERT_META[k].icon} ${ALERT_META[k].label}`)))),
      el("td", {}, basis),
      ...DASH_COLS.map((c) => el("td", { class: c === "内部备注" ? "note" : (c === "柜号/AWB" ? "mono" : "") },
        r.fields[c] || "—"))));
    // alert chips carry the server label (threshold-aware)
    for (const chip of tb.lastChild.querySelectorAll(".achip")) {
      const k = Object.keys(ALERT_META).find((x) => chip.classList.contains(ALERT_META[x].cls));
      if (k) chip.textContent = `${ALERT_META[k].icon} ${alertLabel(k)}`;
    }
  }
  tbl.append(tb);
  return el("section", { class: "panel dashpanel" }, head, el("div", { class: "tablewrap flat" }, tbl));
}

boot();
