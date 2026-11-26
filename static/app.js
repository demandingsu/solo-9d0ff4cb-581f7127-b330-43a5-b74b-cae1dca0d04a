/* 展厅播放器黑屏排查台前端逻辑（原生 JS，无构建依赖）。
 * 服务端保存案例状态；每次录入/重启/更正都是局部更新后重渲染，
 * 因而更正一条旧读数不会影响重启状态或其他读数。
 *
 * 保存/重启一致性约定（修复“保存慢时登记重启会锁住刚填检查”）：
 * - drafts[cid] 是本页输入框文本的最新意图（含清空后的 ""），重渲染不丢输入；
 * - 每个检查一条串行保存链：同一项的保存按发出顺序完成，较早发出的响应
 *   即使晚到也不会把该项或其他项的读数改回去；不同检查的链互不阻塞，
 *   一项慢保存时其他项仍可先保存；
 * - 登记重启前，先按页面上每项“最后一次填写/清空”把所有重启前检查
 *   flush 成功，再 POST /api/restart；等候期间连点只生效一次；
 * - 任一项保存失败就不登记重启：停留在重启前，标红失败项、保留输入，
 *   可行内重试或改完再次点「登记重启」，已成功的读数继续生效。
 */
"use strict";

let DATA = null;

/* ---- 保存协调状态 ---- */
const drafts = Object.create(null);    // cid -> 输入框最新文本（"" 表示已清空）
const confirmed = Object.create(null); // cid -> 最近一次确认已在服务端保存的值
const saveUi = Object.create(null);    // cid -> {phase:'saving'|'saved'|'error', message?}
const saveActors = Object.create(null); // cid -> 该项的串行保存 actor 运行态
let opSeq = 0;                         // 保存请求的全局发出序号
let lastAppliedSeq = 0;                // 已用于更新派生视图的最大序号
let epoch = 0;                         // 重置/换表后作废旧请求
let restartInFlight = false;           // 重启登记流程进行中（连点合并）

const $ = (id) => document.getElementById(id);

function esc(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function fmtDuration(sec) {
  if (sec == null) return "—";
  const s = Number(sec);
  if (!isFinite(s)) return "—";
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  return r === 0 ? `${m} 分钟` : `${m} 分 ${r} 秒`;
}

function phaseLabel(p) {
  return p === "post" ? "重启后" : "重启前";
}

function toast(msg, isError) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast" + (isError ? " error" : "");
  t.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { t.hidden = true; }, 4200);
}

async function api(path, options) {
  const resp = await fetch(path, Object.assign({
    headers: { "Content-Type": "application/json" },
  }, options || {}));
  let payload = null;
  const text = await resp.text();
  if (text) {
    try { payload = JSON.parse(text); } catch (_e) { payload = { error: text }; }
  }
  if (!resp.ok) {
    const err = new Error((payload && (payload.error || payload.errors && payload.errors.join("；")))
      || `请求失败（${resp.status}）`);
    err.status = resp.status;
    err.payload = payload;
    throw err;
  }
  return payload;
}

/* ---------------- 本地编辑/已保存值同步 ---------------- */
function serverReading(cid) {
  const v = DATA && DATA.state && DATA.state.readings ? DATA.state.readings[cid] : null;
  return v == null ? "" : String(v);
}

/* 输入框若还在 DOM 中，以它的当前文本为最终意图；否则用 drafts。 */
function currentInputValue(cid) {
  const inp = $(`input-${cid}`);
  if (inp) return inp.value;
  if (Object.prototype.hasOwnProperty.call(drafts, cid)) return drafts[cid];
  return serverReading(cid);
}

/* 用权威状态（GET /api/state、重启/重置/换表响应）重建 confirmed。
 * 不清空 drafts：保存失败后刷新状态也要保留用户输入。 */
function syncConfirmedFromData() {
  if (!DATA || !DATA.table) return;
  DATA.table.checks.forEach((c) => {
    const v = DATA.state.readings[c.id];
    confirmed[c.id] = v == null ? "" : String(v);
  });
}

/* 重置/载入新表时清空全部本地编辑与保存链状态。 */
function resetLocalEdits() {
  Object.keys(drafts).forEach((k) => delete drafts[k]);
  Object.keys(confirmed).forEach((k) => delete confirmed[k]);
  Object.keys(saveUi).forEach((k) => delete saveUi[k]);
  Object.keys(saveActors).forEach((k) => delete saveActors[k]);
  opSeq = 0;
  lastAppliedSeq = 0;
  epoch += 1;
}

async function refresh() {
  try {
    DATA = await api("/api/state");
    syncConfirmedFromData();
    render();
  } catch (e) {
    $("matrix-slot").innerHTML =
      `<p class="loading" style="color:var(--red)">载入状态失败：${esc(e.message)}</p>`;
  }
}

/* ---------------- 渲染：顶部元信息 ---------------- */
function renderMeta() {
  const t = DATA.table;
  $("table-meta").textContent =
    `${t.title} · ${t.faults.length} 种故障 · ${t.checks.length} 项检查 · 重启耗时 ${fmtDuration(t.restart_seconds)}`;
  document.title = t.title || "黑屏排查";
}

/* ---------------- 渲染：状态横幅（无匹配 / 已查明） ---------------- */
function renderBanner() {
  const a = DATA.analysis;
  const slot = $("banner-slot");

  if (a.status === "single" && a.fault) {
    const f = a.fault;
    slot.innerHTML = `
      <div class="hero hero-green">
        <h2>✅ 只剩一种故障，已查明</h2>
        <div class="fault-result">
          <div><span class="fid">${esc(f.id)}</span><span class="fname">${esc(f.name)}</span></div>
          ${f.hint ? `<p class="hint">🛠 处置建议：${esc(f.hint)}</p>` : ""}
        </div>
        <div style="margin-top:12px">
          <button class="btn-solid" id="btn-new-case">🔄 开始下一台排查</button>
        </div>
      </div>`;
    $("btn-new-case").onclick = doReset;
    return;
  }

  if (a.status === "none") {
    const bad = (a.diagnostics || []).filter((d) => !d.matches_any);
    const conflict = bad.length === 0 && (a.diagnostics || []).length > 0;
    slot.innerHTML = `
      <div class="hero hero-red">
        <h2>⚠️ 实测读数与所有故障都不符，请核对</h2>
        <p class="lead">当前没有任何故障能同时满足已录入的读数。请检查测量方法、单位、取值或是否有录入错误（标红的输入框），可直接更正旧读数。</p>
        ${bad.length ? `<ul class="diagnostic-list">
          ${bad.map((d) => `<li class="bad">「${esc(d.check_id)}」录入的 <strong>${esc(d.value)}</strong> 不在该检查任何故障的预期读数中。</li>`).join("")}
        </ul>` : ""}
        ${conflict ? `<p class="lead" style="margin-top:8px">每条读数单独看都能对应某些故障，但没有故障能同时满足全部读数，存在相互矛盾的检查结果。</p>` : ""}
      </div>`;
    return;
  }

  slot.innerHTML = "";
}

/* ---------------- 渲染：推荐下一步 ---------------- */
function nextStepLabel(n) {
  if (!n) return "—";
  if (n.kind === "resolved" && n.fault) return `已查明：${n.fault.id} ${n.fault.name}`;
  if (n.kind === "check" && n.check) return `做 ${n.check.id}「${n.check.name}」（${fmtDuration(n.seconds)}）`;
  if (n.kind === "restart") return `登记重启（${fmtDuration(n.seconds)}）`;
  if (n.kind === "stop") return "结束检查，汇总分不清的故障组";
  return n.kind;
}

function renderRecommendation() {
  const a = DATA.analysis;
  const slot = $("recommend-slot");
  if (a.status !== "ready" || !a.recommendation) {
    slot.innerHTML = "";
    return;
  }
  const r = a.recommendation;
  const guaranteed = !!a.guaranteed;
  const cls = guaranteed ? "hero-blue" : "hero-amber";

  let actionHtml = "";
  if (r.kind === "check" && r.check) {
    const c = r.check;
    actionHtml = `
      <div class="rec-action">
        <div class="rec-icon">🔎</div>
        <div>
          <div class="rec-title">${esc(c.id)} · ${esc(c.name)}</div>
          <div class="rec-meta">
            <span class="badge ${c.phase === "post" ? "badge-post" : "badge-pre"}">${phaseLabel(c.phase)}</span>
            <span>预计耗时 ${fmtDuration(c.seconds)}</span>
          </div>
        </div>
        <div class="rec-time">
          <div class="num">${guaranteed ? fmtDuration(a.worst_remaining_seconds) : fmtDuration(a.policy_worst_seconds)}</div>
          <div class="cap">${guaranteed ? "最坏剩余耗时" : "最坏到结论/分组"}</div>
        </div>
      </div>
      <button class="btn-solid" id="btn-locate-${esc(c.id)}">👇 定位并录入该检查</button>`;
  } else if (r.kind === "restart") {
    const restartBtn = restartInFlight
      ? `<button class="btn-solid btn-restart" id="btn-restart-hero" disabled aria-busy="true">⏳ 登记重启中：正在保存读数…</button>`
      : `<button class="btn-solid btn-restart" id="btn-restart-hero">🔴 登记重启（仅一次）</button>`;
    actionHtml = `
      <div class="rec-action">
        <div class="rec-icon">🔁</div>
        <div>
          <div class="rec-title">登记并执行一次重启</div>
          <div class="rec-meta"><span>重启耗时 ${fmtDuration(r.seconds || DATA.table.restart_seconds)}</span>
          <span class="badge badge-warn">最多一次 · 重启后不能补做重启前检查</span></div>
        </div>
        <div class="rec-time">
          <div class="num">${guaranteed ? fmtDuration(a.worst_remaining_seconds) : fmtDuration(a.policy_worst_seconds)}</div>
          <div class="cap">${guaranteed ? "最坏剩余耗时（含重启）" : "最坏到结论/分组"}</div>
        </div>
      </div>
      ${restartBtn}`;
  } else {
    actionHtml = `
      <div class="rec-action">
        <div class="rec-icon">🛑</div>
        <div><div class="rec-title">剩余检查已无法进一步区分当前故障</div>
        <div class="rec-meta">建议结束排查，按下方故障组安排人工复核/替换验证</div></div>
      </div>`;
  }

  let branchHtml = "";
  if (r.kind === "check" && Array.isArray(r.branches) && r.branches.length) {
    branchHtml = `
      <details class="branch-preview">
        <summary>查看适应性预案：不同读数后的下一步（${r.branches.length} 种预期结果）</summary>
        <ul>
          ${r.branches.map((b) => `
            <li>若读数为 <strong>${esc(b.reading)}</strong>
              <span class="muted">→ ${b.candidate_count} 种候选 [${b.candidate_ids.map(esc).join(", ")}]</span>
              <span class="arrow">⇒</span> ${esc(nextStepLabel(b.next))}
            </li>`).join("")}
        </ul>
      </details>`;
  } else if (r.kind === "restart" && r.next_after_restart) {
    branchHtml = `<p class="branch-preview" style="display:block">重启后的首选：<strong>${esc(nextStepLabel(r.next_after_restart))}</strong></p>`;
  }

  const heading = guaranteed
    ? "🧭 推荐下一步（最坏剩余耗时最短）"
    : "⚠️ 无法保证唯一查明 — 尽力缩小范围的推荐";
  const lead = guaranteed
    ? `极小极大计算：按推荐执行并随读数调整，无论实际是哪种故障，最坏再用 <strong>${fmtDuration(a.worst_remaining_seconds)}</strong> 即可唯一查明。`
    : `受阶段与“最多一次重启”限制，不存在保证唯一查明的检查顺序。下面优先把最坏情况下仍分不清的故障组降到最小，预计 <strong>${fmtDuration(a.policy_worst_seconds)}</strong> 后可得到确定结果或下方分组。`;

  slot.innerHTML = `
    <div class="hero ${cls}">
      <h2>${heading}</h2>
      <p class="lead">${lead}</p>
      ${actionHtml}
      ${branchHtml}
    </div>`;

  if (r.kind === "check" && r.check) {
    const btn = $(`btn-locate-${r.check.id}`);
    if (btn) btn.onclick = () => {
      const input = $(`input-${r.check.id}`);
      const row = $(`row-${r.check.id}`);
      if (row) row.scrollIntoView({ behavior: "smooth", block: "center" });
      if (input && !input.disabled) setTimeout(() => input.focus(), 250);
    };
  }
  const rb = $("btn-restart-hero");
  if (rb) rb.onclick = doRestart;
}

/* ---------------- 渲染：歧义组 ---------------- */
function renderGroups() {
  const groups = DATA.analysis.ambiguous_groups || [];
  const slot = $("groups-slot");
  if (!groups.length) { slot.innerHTML = ""; return; }
  slot.innerHTML = `
    <section class="hero hero-amber">
      <h2>🧩 仍分不清的故障组（${groups.length} 组）</h2>
      <p class="lead">即使把当前仍可做/仍可达的检查全部做完，同组故障的预期读数也完全一致，无法保证唯一查明：</p>
      <div class="group-list">
        ${groups.map((g, i) => `
          <div class="group-row">
            <div class="group-label">故障组 ${i + 1} · ${g.length} 种</div>
            <div class="chips">
              ${g.map((f) => `<span class="chip"><span class="cid-tag">${esc(f.id)}</span>${esc(f.name)}</span>`).join("")}
            </div>
          </div>`).join("")}
      </div>
    </section>`;
}

/* ---------------- 渲染：读数矩阵 + 录入 ---------------- */
function renderMatrix() {
  const t = DATA.table;
  const a = DATA.analysis;
  const readings = DATA.state.readings || {};
  const touched = new Set(DATA.state.touched || []);
  const restarted = !!DATA.state.restarted;
  const candidateIds = new Set(a.candidate_ids || []);
  const dimEnabled = a.status !== "none" && candidateIds.size > 0;
  const diagByCheck = {};
  (a.diagnostics || []).forEach((d) => { diagByCheck[d.check_id] = d; });

  const head = `
    <thead><tr>
      <th class="entry-head">检查项 / 实测录入</th>
      ${t.faults.map((f) => `
        <th class="fhead ${dimEnabled && !candidateIds.has(f.id) ? "dim" : ""}">
          <span class="fid">${esc(f.id)}</span>${esc(f.name)}
        </th>`).join("")}
    </tr></thead>`;

  const rows = t.checks.map((c) => {
    // 输入框值优先取本页最新意图 drafts，保存失败/重渲染都不会丢字。
    const val = Object.prototype.hasOwnProperty.call(drafts, c.id)
      ? drafts[c.id]
      : (readings[c.id] != null ? readings[c.id] : "");
    const diag = diagByCheck[c.id];
    const recorded = String(val).trim() !== "";
    const invalid = recorded && diag && !diag.matches_any;
    const ui = saveUi[c.id] || null;
    const saveFailed = !!(ui && ui.phase === "error");
    const saving = !!(ui && ui.phase === "saving");

    let disabled = false;
    let placeholder = "录入/选择实测读数";
    let lockBadge = "";
    if (c.phase === "post" && !restarted) {
      disabled = true;
      placeholder = "🔒 重启后才能做";
      lockBadge = `<span class="badge badge-lock">待重启</span>`;
    } else if (c.phase === "pre" && restarted && !touched.has(c.id)) {
      disabled = true;
      placeholder = "🔒 已重启，不能补做";
      lockBadge = `<span class="badge badge-lock">已错过</span>`;
    } else if (c.phase === "pre" && restarted && touched.has(c.id)) {
      lockBadge = `<span class="badge badge-done">可更正</span>`;
    }
    // 重启登记流程进行中：重启前输入仍保留可改？为保证 flush 快照一致，
    // 统一暂时禁用，避免“边保存边改”；流程很快，结束（失败）后恢复。
    if (restartInFlight && !restarted && c.phase === "pre") disabled = true;

    const matchIds = new Set(diag ? diag.matching_fault_ids : []);
    const warn = invalid
      ? `<div class="row-warn">该读数不在本检查的预期取值中，请核对（可直接更正）。</div>`
      : (recorded && c.phase === "pre" && restarted
          ? `<div class="row-hint-ok">已保留的重启前读数，可更正；重启状态与其他读数不受影响。</div>`
          : "");

    let saveHint = "";
    if (saving) {
      saveHint = `<span class="save-state saving" data-save-state="saving">⏳ 保存中…</span>`;
    } else if (saveFailed) {
      saveHint = `<span class="save-state failed" data-save-state="error" title="${esc(ui.message || "")}">⚠️ 保存失败</span>`;
    } else if (ui && ui.phase === "saved") {
      saveHint = `<span class="save-state saved" data-save-state="saved">✓ 已保存</span>`;
    }

    const errorBox = saveFailed ? `
      <div class="row-save-error" role="alert" data-save-error="${esc(c.id)}">
        <span>⚠️ 保存失败：${esc(ui.message || "网络错误")}。输入已保留，可改后自动保存，或点「重试」。</span>
        <button type="button" class="btn-retry-save" data-retry="${esc(c.id)}">重试保存</button>
      </div>` : "";

    const rowClasses = [
      recorded ? "row-recorded" : "",
      invalid ? "row-invalid" : "",
      saveFailed ? "row-save-failed" : "",
      saving ? "row-saving" : "",
    ].filter(Boolean).join(" ");

    return `
      <tbody id="row-${esc(c.id)}" class="${rowClasses}" data-save-state="${ui ? esc(ui.phase) : "idle"}">
        <tr>
          <td class="entry-cell">
            <div class="check-name">
              <span class="check-id">${esc(c.id)}</span>${esc(c.name)}
              <span class="badge ${c.phase === "post" ? "badge-post" : "badge-pre"}">${phaseLabel(c.phase)}</span>
              <span class="muted" style="font-weight:400;font-size:12px">${fmtDuration(c.seconds)}</span>
              ${lockBadge}
            </div>
            ${c.detail ? `<div class="check-detail">${esc(c.detail)}</div>` : ""}
            <div class="entry-row">
              <input list="dl-${esc(c.id)}" id="input-${esc(c.id)}" data-cid="${esc(c.id)}"
                value="${esc(val)}" placeholder="${esc(placeholder)}"
                ${disabled ? "disabled" : ""} autocomplete="off"
                aria-invalid="${saveFailed || invalid ? "true" : "false"}"
                class="${invalid || saveFailed ? "invalid" : ""} ${saveFailed ? "save-failed" : ""}" />
              ${saveHint}
              <datalist id="dl-${esc(c.id)}">
                ${(c.options || []).map((o) => `<option value="${esc(o)}"></option>`).join("")}
              </datalist>
              <button class="btn-clear" data-clear="${esc(c.id)}" title="清空该读数（保留其他读数）"
                ${disabled ? "disabled" : ""}>✕</button>
            </div>
            ${errorBox}
            ${warn}
          </td>
          ${t.faults.map((f) => {
            const isCand = !dimEnabled || candidateIds.has(f.id);
            const isHit = recorded && matchIds.has(f.id);
            return `<td class="exp-cell ${isCand ? "candidate" : "dim"} ${isHit ? "hit" : ""}">${esc(c.expected[f.id] || "—")}</td>`;
          }).join("")}
        </tr>
      </tbody>`;
  }).join("");

  $("matrix-slot").innerHTML = `<table class="matrix">${head}${rows}</table>`;

  // 绑定录入事件
  $("matrix-slot").querySelectorAll("input[data-cid]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const cid = inp.dataset.cid;
      drafts[cid] = inp.value;
      // 用户开始修改失败项：先撤掉失败标红，change/重试会给出新结果
      if (saveUi[cid] && saveUi[cid].phase === "error") {
        saveUi[cid] = null;
        const row = $(`row-${cid}`);
        if (row) {
          row.classList.remove("row-save-failed");
          row.dataset.saveState = "idle";
          const box = row.querySelector(".row-save-error");
          if (box) box.remove();
          const tag = row.querySelector(".save-state.failed");
          if (tag) tag.remove();
        }
        inp.classList.remove("save-failed");
        inp.setAttribute("aria-invalid", "false");
      }
    });
    inp.addEventListener("change", () => {
      const cid = inp.dataset.cid;
      drafts[cid] = inp.value;
      requestSave(cid);
    });
    inp.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        const cid = inp.dataset.cid;
        drafts[cid] = inp.value;
        saveReading(cid, inp.value, true);
      }
    });
  });
  $("matrix-slot").querySelectorAll("button[data-clear]").forEach((btn) => {
    btn.addEventListener("click", () => clearReading(btn.dataset.clear));
  });
  $("matrix-slot").querySelectorAll("button[data-retry]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = btn.dataset.retry;
      const inp = $(`input-${cid}`);
      if (inp) { drafts[cid] = inp.value; inp.focus(); }
      requestSave(cid, { force: true });
    });
  });
}

/* ---------------- 渲染：侧栏状态/耗时/候选 ---------------- */
function renderSide() {
  const t = DATA.table;
  const s = DATA.state;
  const a = DATA.analysis;
  const restarted = !!s.restarted;

  const restartControl = restarted ? `
    <div><span class="badge badge-done">已登记重启（仅一次）</span></div>
    <div class="kv"><span class="k">重启耗时</span><span class="val">${fmtDuration(t.restart_seconds)}</span></div>
    <div class="restart-clock" id="restart-tick"
      data-registered="${s.restart_registered_at || ""}"
      data-server-now="${DATA.server_now || ""}">重启已计时：00:00</div>
  ` : restartInFlight ? `
    <button class="btn-solid btn-restart" id="btn-restart-side" disabled aria-busy="true">⏳ 登记重启中：正在保存重启前读数，请勿重复点击…</button>
    <p class="muted" style="margin:6px 0 0">正在把本页各项最后的填写/清空逐项保存，全部成功后才登记重启；较慢的项不会挡住其他项先保存，请勿重复点击。</p>
  ` : `
    <p class="muted" style="margin:6px 0 0">重启前检查请尽快记录；一旦重启，未录入的重启前检查将无法补做。</p>
    <button class="btn-solid btn-restart" id="btn-restart-side">🔴 登记重启（耗时 ${fmtDuration(t.restart_seconds)}，仅一次）</button>
  `;

  $("phase-card").innerHTML = `
    <h2>现场阶段</h2>
    <span class="phase-pill ${restarted ? "phase-post" : "phase-pre"}">
      ${restarted ? "🔁 已重启 · 重启后阶段" : "🕓 重启前阶段"}
    </span>
    <div class="restart-box">
      ${restartControl}
    </div>`;
  const sideBtn = $("btn-restart-side");
  if (sideBtn) sideBtn.onclick = doRestart;

  const spent = DATA.spent_seconds || 0;
  const wr = a.worst_remaining_seconds;
  $("time-card").innerHTML = `
    <h2>耗时账</h2>
    <div class="kv"><span class="k">已发生标准耗时</span><span class="val">${fmtDuration(spent)}</span></div>
    <div class="kv"><span class="k">最坏剩余耗时</span>
      <span class="val">${wr == null ? "不能保证查明" : fmtDuration(wr)}</span></div>
    ${wr != null ? `<div class="kv"><span class="k">最坏总耗时（已用+剩余）</span>
      <span class="val">${fmtDuration(spent + wr)}</span></div>` : ""}
    <p class="muted" style="margin:8px 0 0;font-size:12px">已发生耗时＝已录入检查耗时＋${restarted ? "已发生的重启耗时" : "0"}；推荐只优化“剩余”部分。</p>`;

  const cand = a.candidates || [];
  $("candidate-card").innerHTML = `
    <h2>当前候选故障（${cand.length}）</h2>
    ${cand.length ? `<div class="chips">
      ${cand.map((f) => `<span class="chip"><span class="cid-tag">${esc(f.id)}</span>${esc(f.name)}</span>`).join("")}
    </div>` : `<p class="muted" style="margin:4px 0 0">无候选 — 请核对读数。</p>`}
    ${a.status === "ready" && a.guaranteed ? `<p style="margin:10px 0 0"><span class="badge badge-ok">✅ 可保证唯一查明</span></p>` : ""}
    ${a.status === "ready" && !a.guaranteed ? `<p style="margin:10px 0 0"><span class="badge badge-warn">⚠️ 无法保证唯一查明</span></p>` : ""}`;
}

/* ---------------- 重渲染时保留输入焦点/光标 ---------------- */
function captureFocus() {
  const el = document.activeElement;
  if (el && el.id && el.id.indexOf("input-") === 0 && $("matrix-slot").contains(el)) {
    return { id: el.id, start: el.selectionStart, end: el.selectionEnd };
  }
  return null;
}

function restoreFocus(f) {
  if (!f) return;
  const el = $(f.id);
  if (el && !el.disabled) {
    el.focus();
    try {
      const len = el.value.length;
      const s = typeof f.start === "number" ? Math.min(f.start, len) : len;
      const e = typeof f.end === "number" ? Math.min(f.end, len) : len;
      el.setSelectionRange(s, e);
    } catch (_e) { /* 某些输入类型不支持选区 */ }
  }
}

function render() {
  if (!DATA) return;
  const focus = captureFocus();
  renderMeta();
  renderBanner();
  renderRecommendation();
  renderGroups();
  renderMatrix();
  renderSide();
  restoreFocus(focus);
}

/* ---------------- 保存管线：同项串行合并、跨项并行、过期响应不回滚 ----------------
 *
 * 每个检查一个 actor：同一时刻该项至多一个请求；请求在飞时又有新文本，
 * 结束后最多按最新值补发一次（“较早发出的保存晚到”在同项层面不可能
 * 乱序，因为同项请求严格串行）。不同检查的 actor 完全并行，一项慢不
 * 挡住其他项先保存。
 *
 * requestSave(cid, {force, value})：
 * - 已有同项请求在飞：调用方共享该请求（及可能的尾部最新值补发）的结果，
 *   因此“失焦自动保存”和紧接着的“登记重启屏障”不会重复保存同一值；
 * - 空闲且该值正是上次失败值：非 force 直接返回上次失败，不重发；
 *   force（行内“重试”、再次点「登记重启」、回车）会重新发起。
 */
function actorOf(cid) {
  if (!saveActors[cid]) {
    saveActors[cid] = { running: false, wanted: "", waiters: [], lastOutcome: null, ep: epoch };
  }
  return saveActors[cid];
}

function valueIsConfirmed(cid, value) {
  const known = Object.prototype.hasOwnProperty.call(confirmed, cid)
    ? confirmed[cid]
    : serverReading(cid);
  return value === known;
}

/* “保存中”只做行内定向更新，绝不整体重渲染：
 * 否则 change 事件（常发生在焦点转移途中）里同步重建矩阵会让焦点目标
 * 输入框被销毁，快速连续填写时可能丢掉下一项。 */
function paintSaving(cid) {
  saveUi[cid] = { phase: "saving" };
  const row = $(`row-${cid}`);
  if (!row) return;
  row.dataset.saveState = "saving";
  row.classList.add("row-saving");
  row.classList.remove("row-save-failed");
  const inp = $(`input-${cid}`);
  if (inp) {
    inp.classList.remove("save-failed");
    inp.setAttribute("aria-invalid", "false");
  }
  const errBox = row.querySelector(".row-save-error");
  if (errBox) errBox.remove();
  let pill = row.querySelector(".save-state");
  if (!pill && inp && inp.parentNode) {
    pill = document.createElement("span");
    pill.className = "save-state saving";
    inp.parentNode.insertBefore(pill, inp.nextSibling);
  }
  if (pill) {
    pill.className = "save-state saving";
    pill.dataset.saveState = "saving";
    pill.textContent = "⏳ 保存中…";
  }
}

function requestSave(cid, opts) {
  const options = opts || {};
  const force = !!options.force;
  const hasExplicit = Object.prototype.hasOwnProperty.call(options, "value");
  const value = hasExplicit ? (options.value == null ? "" : String(options.value)) : currentInputValue(cid);
  drafts[cid] = value;
  const a = actorOf(cid);

  if (a.running) {
    // 在飞：把意图更新为最新值；循环会在需要时补发，调用方等最终结果。
    a.wanted = value;
    return new Promise((resolve) => a.waiters.push(resolve));
  }

  // 空闲 + 同一失败值 + 非显式重试：复用失败结果，避免无意义重发。
  if (!force && saveUi[cid] && saveUi[cid].phase === "error"
      && saveUi[cid].failedValue === value) {
    return Promise.resolve({
      ok: false, cid, blocked: true,
      error: new Error(saveUi[cid].message || "保存失败"),
    });
  }

  a.running = true;
  a.ep = epoch;
  a.wanted = value;
  a.lastOutcome = null;
  // 先挂 waiter 再启动 actor：actor 可能在没有网络请求时同步结束。
  const waiter = new Promise((resolve) => a.waiters.push(resolve));
  runSaveActor(cid, a);
  return waiter;
}

async function runSaveActor(cid, a) {
  try {
    while (true) {
      const myEpoch = a.ep;
      const value = a.wanted == null ? "" : String(a.wanted);

      if (valueIsConfirmed(cid, value)) {
        if (saveUi[cid] && saveUi[cid].phase === "saving") saveUi[cid] = null;
        a.lastOutcome = { ok: true, cid, skipped: true };
        break;
      }

      const seq = ++opSeq;
      paintSaving(cid);

      try {
        // 空字符串与 ✕ 清空都落到 DELETE/PUT 空值；服务端两种写法都会删除该读数。
        const payload = value === ""
          ? await api(`/api/readings/${encodeURIComponent(cid)}`, { method: "DELETE" })
          : await api(`/api/readings/${encodeURIComponent(cid)}`, {
              method: "PUT",
              body: JSON.stringify({ value }),
            });

        // 重置/换表已发生：本次响应属于旧案例，整体丢弃。
        if (myEpoch !== epoch) {
          a.lastOutcome = { ok: true, cid, stale: true };
          break;
        }

        const rv = payload.state && payload.state.readings ? payload.state.readings[cid] : null;
        const serverVal = rv == null ? "" : String(rv);
        confirmed[cid] = serverVal;
        // 用户在请求发出后又改过（意图已前进）就不要用服务端旧值覆盖新意图。
        if (drafts[cid] === value) drafts[cid] = serverVal;

        applySavePayload(cid, payload, seq);
        saveUi[cid] = { phase: "saved" };
        render();
        a.lastOutcome = { ok: true, cid, seq };
      } catch (e) {
        if (myEpoch !== epoch) {
          a.lastOutcome = { ok: false, cid, stale: true, error: e };
          break;
        }
        saveUi[cid] = {
          phase: "error",
          message: e.message || "保存失败",
          status: e.status || 0,
          failedValue: value,
        };
        render();
        a.lastOutcome = { ok: false, cid, error: e };
      }

      // 请求期间意图又更新：按最新值再保存一次；否则本项收尾。
      if (a.wanted !== value) continue;
      break;
    }
  } catch (outerErr) {
    a.lastOutcome = a.lastOutcome || { ok: false, cid, error: outerErr };
  } finally {
    a.running = false;
    const result = a.lastOutcome || { ok: false, cid, error: new Error("保存未完成") };
    const ws = a.waiters.splice(0);
    ws.forEach((resolve) => resolve(result));
  }
}

/* 保存响应合并：
 * - 本 cid 的读数以“它自己的保存响应”为权威（同 cid 已串行，不会乱序）；
 * - touched 只做并集（服务端只增）；
 * - analysis/耗时等派生快照只接受“更晚发出”的响应，较早发出却晚到的
 *   响应直接跳过，避免把推荐/读数视图回滚到旧状态。 */
function applySavePayload(cid, payload, seq) {
  if (!DATA) {
    DATA = payload;
    lastAppliedSeq = seq;
    return;
  }

  if (payload.state && payload.state.readings) {
    if (Object.prototype.hasOwnProperty.call(payload.state.readings, cid)
        && payload.state.readings[cid] != null) {
      DATA.state.readings[cid] = payload.state.readings[cid];
    } else {
      delete DATA.state.readings[cid];
    }
  }
  if (payload.state && Array.isArray(payload.state.touched)) {
    payload.state.touched.forEach((id) => {
      if (!DATA.state.touched.includes(id)) DATA.state.touched.push(id);
    });
  }

  if (seq >= lastAppliedSeq) {
    lastAppliedSeq = seq;
    DATA.analysis = payload.analysis;
    DATA.spent_seconds = payload.spent_seconds;
    DATA.server_now = payload.server_now;
    if (payload.table) DATA.table = payload.table;
    if (payload.state && typeof payload.state.restarted === "boolean") {
      DATA.state.restarted = payload.state.restarted;
      DATA.state.restart_registered_at = payload.state.restart_registered_at;
    }
  }
}

/* 兼容旧调用签名 saveReading(cid, value, refocus)，也便于自动化直接调用。
 * 回车属于显式保存/重试，force=true。 */
async function saveReading(cid, value, refocus) {
  const outcome = await requestSave(cid, { force: true, value });
  if (refocus) {
    const inp = $(`input-${cid}`);
    if (inp && !inp.disabled) {
      inp.focus();
      const len = inp.value.length;
      try { inp.setSelectionRange(len, len); } catch (_e) {}
    }
  }
  if (outcome && outcome.ok === false && !outcome.stale && outcome.error) {
    toast(outcome.error.message || "保存失败", true);
    if (outcome.error.status === 409) refresh();
  }
  return outcome;
}

/* ✕ 清空：立即把输入意图置为 "" 并聚焦，走统一保存 actor
 * （空值使用 DELETE）。同项若有在飞保存也会串行合并，不会乱序。 */
function clearReading(cid) {
  drafts[cid] = "";
  const inp = $(`input-${cid}`);
  if (inp) inp.value = "";
  if (saveUi[cid] && saveUi[cid].phase === "error") saveUi[cid] = null;
  if (inp) inp.focus();
  return requestSave(cid, { force: true, value: "" });
}

/* ---------------- 登记重启：先 flush 全部重启前读数 ---------------- */
async function doRestart() {
  // 连点只算一次；已重启也不重复登记。
  if (restartInFlight) return;
  if (!DATA || !DATA.table) return;
  if (DATA.state && DATA.state.restarted) return;

  restartInFlight = true;

  // 先按当前 DOM 定稿每项输入，再渲染“保存中”禁用态。
  const preCids = DATA.table.checks
    .filter((c) => c.phase === "pre")
    .map((c) => c.id);
  preCids.forEach((cid) => {
    const inp = $(`input-${cid}`);
    if (inp) drafts[cid] = inp.value;
  });
  render();

  try {
    // 每项把“最后一次填写/清空”保存成功；不同项并行，慢项不阻塞其他项。
    // force=true：再次点击「登记重启」本身就是对失败项的显式重试；
    // 若失焦 change 已经发起同值请求，actor 会共享该在飞请求而不重发。
    const outcomes = await Promise.all(preCids.map((cid) => requestSave(cid, { force: true })));
    const failed = outcomes.filter((o) => o && o.ok === false && !o.stale);

    if (failed.length) {
      // 某项失败：绝不登记重启，停留在重启前；错误行已由保存管线标出，
      // drafts 保留输入。这里仅提示并滚动到第一个失败项。
      const n = failed.length;
      toast(`有 ${n} 项重启前读数保存失败，尚未登记重启。已保留输入，可修改后重试，或再次点击「登记重启」。`, true);
      setTimeout(() => {
        const cid = failed[0].cid;
        const row = $(`row-${cid}`);
        const inp = $(`input-${cid}`);
        if (row) row.scrollIntoView({ behavior: "smooth", block: "center" });
        if (inp && !inp.disabled) inp.focus();
      }, 60);
      return;
    }

    // 所有重启前变更均已保存成功，现在才登记唯一一次重启。
    DATA = await api("/api/restart", { method: "POST" });
    syncConfirmedFromData();
    toast("已登记重启：重启耗时已计入，重启后检查已解锁。");
  } catch (e) {
    // /api/restart 本身失败（含 409 重复登记）：读数都已保存，同步权威状态。
    toast(e.message || "登记重启失败，请重试。", true);
    try {
      DATA = await api("/api/state");
      syncConfirmedFromData();
    } catch (_e) { /* 保留当前视图 */ }
  } finally {
    restartInFlight = false;
    render();
  }
}

async function doReset() {
  if (restartInFlight) return;
  try {
    DATA = await api("/api/reset", { method: "POST" });
    resetLocalEdits();
    syncConfirmedFromData();
    render();
    toast("已重置，可以开始下一台排查。");
  } catch (e) {
    toast(e.message, true);
  }
}

/* ---------------- JSON 载入 ---------------- */
$("btn-upload").addEventListener("click", () => $("file-json").click());

$("file-json").addEventListener("change", async (ev) => {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  const errBox = $("load-error");
  errBox.hidden = true;
  try {
    const text = await file.text();
    let table;
    try { table = JSON.parse(text); }
    catch (e) { throw new Error(`JSON 解析失败：${e.message}`); }
    const payload = await api("/api/table/load", {
      method: "POST",
      body: JSON.stringify(table),
    });
    DATA = payload;
    resetLocalEdits();
    syncConfirmedFromData();
    render();
    toast(`已载入故障表：${DATA.table.title}`);
  } catch (e) {
    let msg = e.message;
    if (e.payload && e.payload.errors) msg = e.payload.errors.join("\n");
    errBox.textContent = "故障表载入失败：\n" + msg;
    errBox.hidden = false;
  } finally {
    ev.target.value = "";
  }
});

$("btn-restore").addEventListener("click", async () => {
  try {
    const raw = await (await fetch("/api/table/sample")).json();
    DATA = await api("/api/table/load", { method: "POST", body: JSON.stringify(raw) });
    resetLocalEdits();
    syncConfirmedFromData();
    render();
    toast("已恢复为服务端默认故障表。");
  } catch (e) {
    toast("恢复失败：" + e.message, true);
  }
});

$("btn-reset").addEventListener("click", doReset);

/* ---------------- 重启计时器（补充展示，不参与计算） ---------------- */
setInterval(() => {
  const tick = $("restart-tick");
  if (!tick) return;
  const registered = parseFloat(tick.dataset.registered);
  const serverNow = parseFloat(tick.dataset.serverNow);
  if (!registered) return;
  const offset = isFinite(serverNow) ? serverNow - Date.now() / 1000 : 0;
  let sec = Math.max(0, Math.floor(Date.now() / 1000 + offset - registered));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  tick.textContent = `⏱ 重启已计时 ${mm}:${ss}（标准重启耗时 ${fmtDuration(DATA ? DATA.table.restart_seconds : null)} 已计入）`;
}, 1000);

refresh();

/* 供自动化/调试观察保存协调状态（只读快照）。 */
window.__diagnosticsUi = {
  isRestarting: () => restartInFlight,
  saveState: (cid) => (saveUi[cid] ? saveUi[cid].phase : "idle"),
  draft: (cid) => drafts[cid],
  confirmed: (cid) => confirmed[cid],
};
